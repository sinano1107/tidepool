import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { containerRuntimeFor } from "../../src/cgroup-container.js";
import {
  type ContainedProcess,
  type ContainerRuntime,
  type ContainerUnit,
  type ProcessContainer,
  ProcessContainers,
  type PtyFn,
} from "../../src/process-container.js";
import { workerArea } from "../../src/worker-area.js";
import { FakeWorkerArea } from "../fakes.js";
import { tempDir } from "../temp-dir.js";
import { liveGroups, processGroupContainerRuntime } from "./process-group-container.js";

/** 容器の contract suite(ADR 0099 決定5 / issue #464)。実カーネルの
 *  容器機構の上で、**公開 seam だけ**を通して敵対的子孫を回収する:
 *  `ProcessContainers` の `open` / `spawn` / `forceReclaim` / `reclaimed` /
 *  `preflight`。内部関数は import しない。
 *
 *  `npm test` の対象外(ADR 0027 の線 — 実 process を起こし、delegated な cgroup
 *  を要る)。`npm run canary:container` が唯一の実行契機で、機構ごとに一度と
 *  CLI / OS の更新時に走らせる。
 *
 *  測る機構は `TIDEPOOL_CANARY_RUNTIME` が選ぶ(既定 `cgroup` = src の Linux 実装)。
 *  issue #465 の macOS 測定は `process-group` を差す — 候補は `src` ではなく
 *  `./process-group-container.ts` に居る。**canary の assert は機構によらず同じ**で、
 *  機構ごとに差し替わるのは検証側が読む kernel の面だけである(macOS には `/proc` が
 *  無いので `ps` を読む)。ただし canary 4 の `preflight()` の半分は、boot 時の前提検査を
 *  持つ機構でしか意味を持たない — 持たない候補では恒真で、残骸の比較だけが効く。
 *
 *  **PID を数えるのは検証側だけである**。敵対的 process には自分の PID を
 *  `$CANARY_PIDS` へ書かせ、回収後に1つも残っていないことをここで assert する。
 *  容器機構の側は PID を1つも見ない(一回限りの process scan は回収済み観測に
 *  数えない — ADR 0099 決定3)。 */

/** 測る機構と、その機構を測るために検証側が読む面。 */
interface CanaryProbe {
  /** この機構を測れる platform。他の platform では `beforeAll` が fail する。 */
  platform: NodeJS.Platform;
  runtime: ContainerRuntime;
  /** その process が runner とは別の session に居ること(setsid が本当に効いたこと)。 */
  escapedSession(pid: number): boolean;
  /** session を分けた孫を1つ起こす shell 断片。 */
  daemonScript: string;
  /** 前の run / 前の canary が残した残骸。`beforeAll` の snapshot と比較する。 */
  residue(): string[];
}

/** `/proc/<pid>/cgroup` の `0::` 行が指す cgroup ディレクトリ。検証側の読みであって、
 *  容器機構の内部を import しているわけではない(kernel の面を読む)。 */
function cgroupOf(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, "utf8")
    .split("\n")
    .find((l) => l.startsWith("0::"));
  if (line === undefined) throw new Error("this host has no cgroup v2 unified hierarchy");
  return join("/sys/fs/cgroup", line.slice(3).trim());
}

/** 盤面(runner)の cgroup。前提検査(`beforeAll`)が runner をその直下の葉へ移した後に読む。 */
const boardCgroup = (): string => dirname(cgroupOf(process.pid));

/** 盤面の cgroup の下の cgroup ディレクトリ全部。容器がどこに作られるかは機構の内側なので、差分で見つける。 */
const cgroupsOfBoard = (): string[] =>
  readdirSync(boardCgroup(), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name));

/** `/proc/<pid>/stat` の session id(6番目のフィールド)。`comm` は括弧の中に
 *  空白を含みうるので、最後の `)` から後ろだけを割る。 */
function sessionOf(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3] ?? "";
}

/** その PID の process がまだ居るか。signal 0 で読む — ESRCH だけが「居ない」で、
 *  EPERM(居るが撃てない)は居る側に数える。zombie も居る側に数える(linux の
 *  `/proc/<pid>` の存在と同じ意味で、両 platform でこれ1本)。 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** macOS の `ps` の STAT 列。該当 PID が居なければ `ps` は 1 で終わるので、
 *  空文字が「もう居ない」の答えである。 */
function psStat(pid: number): string {
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

const probes: Record<string, CanaryProbe> = {
  /** Linux: cgroup v2(`src/cgroup-container.ts`、#464 で Pi 実測済み)。 */
  cgroup: {
    platform: "linux",
    runtime: containerRuntimeFor("linux", "canary"),
    escapedSession: (pid) => sessionOf(pid) !== sessionOf(process.pid),
    daemonScript: `setsid /bin/sh -c 'echo $$ >> "$CANARY_PIDS"; exec sleep 300' </dev/null >/dev/null 2>&1 &`,
    residue: cgroupsOfBoard,
  },
  /** macOS: process group の候補(issue #465、採用されていない)。 */
  "process-group": {
    platform: "darwin",
    runtime: processGroupContainerRuntime,
    // macOS の `ps` には session id の列が無い(`sess` は tty 以外では 0)。代わりに
    // STAT の flag を読む: 先頭1文字が状態、以降が flag で、`s` は session leader。
    // session leader は sid = 自分の PID なので、後から生まれた孫が leader である
    // ことは runner とは別 session であることの証明になる。
    escapedSession: (pid) => psStat(pid).slice(1).includes("s"),
    // macOS に `setsid(1)` は無いので、同じ syscall を perl から呼ぶ。孫は
    // 自分の PID を記録してから `sleep 300` へ exec する(linux 側と同じ形)。
    daemonScript: `/usr/bin/perl -MPOSIX -e 'POSIX::setsid() or die "setsid: $!"; open(my $f, ">>", $ENV{CANARY_PIDS}) or die "open: $!"; print $f "$$\\n"; close $f; exec "sleep", "300"' </dev/null >/dev/null 2>&1 &`,
    // 機構は file system に何も残さないので、残骸は「まだ member が居る group」だけ。
    residue: () => liveGroups().map(String),
  },
};

const probeName = process.env.TIDEPOOL_CANARY_RUNTIME ?? "cgroup";
const probe = probes[probeName];
if (probe === undefined) {
  throw new Error(
    `unknown TIDEPOOL_CANARY_RUNTIME "${probeName}" — known mechanisms: ${Object.keys(probes).join(", ")}`,
  );
}

/** 区画が尽きる行は自分の supervisor を持つ。ほかの行は区画を使わないので、尽きない偽物を渡す。 */
const containers = new ProcessContainers(probe.runtime, new FakeWorkerArea(join(tmpdir(), "tidepool-canary-area")));

let residueAtStart: string[] = [];

beforeAll(() => {
  // 前提が無いホストでは skip ではなく fail させる: 黙って緑になれば、この suite は
  // 「敵対的子孫を実カーネルで測った」という主張を空手形で出すことになる。
  if (process.platform !== probe.platform) {
    throw new Error(
      `the "${probeName}" container mechanism is measured on ${probe.platform} only ` +
        `(this host is "${process.platform}")`,
    );
  }
  const capability = containers.preflight();
  if (!capability.available) {
    throw new Error(
      `this host cannot hold containers, so nothing here would be measured: ${capability.reason}`,
    );
  }
  residueAtStart = probe.residue();
});

/** 敵対的 process の作業ディレクトリと PID の書き出し先。 */
let work: string;
let pidsFile: string;

/** afterEach で必ず force する — canary が途中で落ちても、稼働し続ける敵対的
 *  process をホストに残さない。 */
const opened: string[] = [];

beforeEach(async () => {
  work = await tempDir("tidepool-container-canary-");
  pidsFile = join(work, "pids");
  writeFileSync(pidsFile, "");
});

afterEach(async () => {
  const ids = opened.splice(0);
  for (const id of ids) containers.forceReclaim(id);
  await Promise.all(ids.map((id) => containers.reclaimed(id)));
});

function open(sessionId: string, unit: ContainerUnit = "worker_session"): ProcessContainer {
  opened.push(sessionId);
  return containers.open(sessionId, unit);
}

/** 敵対的 process を容器の中へ1つ起こす。script は `$CANARY_PIDS` に自分の PID を
 *  追記する(`>>` は O_APPEND なので、孫が同時に書いても行は混ざらない)。 */
function hostile(container: ProcessContainer, script: string): ContainedProcess {
  return container.spawn("/bin/sh", ["-c", script], {
    cwd: work,
    env: { ...process.env, CANARY_PIDS: pidsFile },
  });
}

const recordedPids = (): number[] =>
  readFileSync(pidsFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(Number);


/** 回収済み観測が**今この瞬間に**立っているか。force の送達より先に空が
 *  観測されないこと(= 送達を回収と数えていないこと)を測るために要る。 */
function emptyObserved(container: ProcessContainer): () => boolean {
  let observed = false;
  void container.reclaimed.then(() => {
    observed = true;
  });
  return () => observed;
}

it("畳み込み停止を無視する子は、強制回収でだけ容器から居なくなる", async () => {
  const container = open("graceful-deaf");
  const child = hostile(
    container,
    `trap '' TERM INT
echo $$ >> "$CANARY_PIDS"
while :; do sleep 1; done`,
  );
  const empty = emptyObserved(container);
  await vi.waitFor(() => expect(recordedPids()).toHaveLength(1), { timeout: 15_000 });

  // 畳み込み停止の合図は adapter が撃つもので、届いても従われる保証は無い
  child.kill("SIGTERM");
  await delay(500);
  expect(recordedPids().filter(alive)).toEqual(recordedPids());
  expect(empty()).toBe(false);

  containers.forceReclaim("graceful-deaf");
  await containers.reclaimed("graceful-deaf");

  await vi.waitFor(() => expect(recordedPids().filter(alive)).toEqual([]), { timeout: 15_000 });
});

it("kill の最中も fork し続ける子は、その最中に生まれた子孫ごと回収される", async () => {
  const container = open("fork-storm");
  hostile(
    container,
    `echo $$ >> "$CANARY_PIDS"
while :; do
  /bin/sh -c 'echo $$ >> "$CANARY_PIDS"; exec sleep 300' &
  sleep 0.05
done`,
  );
  const empty = emptyObserved(container);
  await vi.waitFor(() => expect(recordedPids().length).toBeGreaterThanOrEqual(5), { timeout: 15_000 });
  expect(empty()).toBe(false); // fork し続けている間、容器は空ではない

  const recordedBeforeForce = recordedPids().length;
  containers.forceReclaim("fork-storm");
  await containers.reclaimed("fork-storm");

  // 証明しているのは「記録された全 PID(force 前に生まれたものと、force と競合して
  // 書き込みまで辿り着いたもの)が1つも生きていない」こと。`cgroup.kill` はほぼ
  // 原子的なので、kill の最中に生まれた PID が実際に存在したかまでは区別しない
  expect(recordedPids().length).toBeGreaterThanOrEqual(recordedBeforeForce);
  await vi.waitFor(() => expect(recordedPids().filter(alive)).toEqual([]), { timeout: 15_000 });
});

it("session を分けて daemon 化した孫は、直の子が終わっても容器を空にしない", async () => {
  const container = open("setsid-daemon");
  const child = hostile(
    container,
    `echo $$ >> "$CANARY_PIDS"
${probe.daemonScript}
exit 0`,
  );
  const empty = emptyObserved(container);
  await new Promise<void>((resolve) => child.on("exit", () => resolve()));
  await vi.waitFor(() => expect(recordedPids()).toHaveLength(2), { timeout: 15_000 });

  const [parent, daemon] = recordedPids();
  if (parent === undefined || daemon === undefined) throw new Error("unreachable");
  expect(probe.escapedSession(daemon)).toBe(true); // setsid は本当に効いている
  expect(alive(parent)).toBe(false); // 直の子はもう居ない
  await delay(500);
  expect(empty()).toBe(false); // それでも容器は空ではない

  containers.forceReclaim("setsid-daemon");
  await containers.reclaimed("setsid-daemon");

  await vi.waitFor(() => expect(alive(daemon)).toBe(false), { timeout: 15_000 });
});

/** canary 自身の pty launcher: 実物の node-pty(src の launcher は import しない)。
 *  node-pty の型は env に `Record<string, string>` を要るので、src と同じく手で言う。 */
const nodePtyLaunch: PtyFn = (command, args, opts) =>
  (
    createRequire(import.meta.url)("node-pty") as {
      spawn(file: string, args: string[], options: typeof opts & { name: string }): ReturnType<PtyFn>;
    }
  ).spawn(command, args, { ...opts, name: "xterm-256color" });

// pty の入り方(#769 / ADR 0136 決定9)は採用済みの cgroup 機構でだけ測る
it.skipIf(probeName !== "cgroup")("pty で起こした process も容器に入り、強制回収で空になる", async () => {
  const before = new Set(cgroupsOfBoard());
  const container = open("pty-enters");
  const dirs = cgroupsOfBoard().filter((path) => !before.has(path));
  if (dirs.length === 0) throw new Error("opening a container created no cgroup directory");

  container.spawnPty(
    nodePtyLaunch,
    "/bin/sh",
    ["-c", `echo $$ >> "$CANARY_PIDS"; exec sleep 300`],
    { cwd: work, env: { ...process.env, CANARY_PIDS: pidsFile }, cols: 80, rows: 24 },
  );
  const empty = emptyObserved(container);
  await vi.waitFor(() => expect(recordedPids()).toHaveLength(1), { timeout: 15_000 });

  const [pid] = recordedPids();
  if (pid === undefined) throw new Error("unreachable");
  expect(dirs).toContain(cgroupOf(pid)); // runner の cgroup ではなく容器の中
  expect(empty()).toBe(false);

  containers.forceReclaim("pty-enters");
  await containers.reclaimed("pty-enters");

  await vi.waitFor(() => expect(recordedPids().filter(alive)).toEqual([]), { timeout: 15_000 });
});

/** 容器の中に居る process から読む、上限に当たった回数(`memory.events` の `oom`、`pids.events` の `max`)。上限は容器に付き、process はその中の葉に
 *  居る。古い kernel は process の数の当たりを葉の側で数えるので、両方を足す。 */
function limitHits(pid: number, file: "memory.events" | "pids.events", key: string): number {
  const leaf = cgroupOf(pid);
  const count = (dir: string) =>
    Number(
      readFileSync(join(dir, file), "utf8")
        .split("\n")
        .find((l) => l.startsWith(`${key} `))
        ?.split(" ")[1] ?? 0,
    );
  return count(leaf) + count(dirname(leaf));
}

/** supervisor を通さずに開く Board call の容器 —— supervisor は当たった容器をその場で回収するので、回収の前の kernel の数はここでしか読めない。 */
function openUnsupervised(id: string): ProcessContainer {
  const container = probe!.runtime.create(id, "board_call");
  onTestFinished(() => {
    container.forceReclaim();
    return container.reclaimed;
  });
  return container;
}

// 上限の2行は、値が小さく必ずホストに収まる Board call の容器で測る —— 縛る機構は worker session の容器と同じ(ADR 0477 決定2)
it.skipIf(probeName !== "cgroup")("メモリを使い続ける子孫は、ホストを使い切る前に容器の memory.max で殺される", async () => {
  const container = openUnsupervised("memory-hog");
  const exitFile = join(work, "hog-exit");
  hostile(
    container,
    `echo $$ >> "$CANARY_PIDS"
'${process.execPath}' -e 'const held = []; for (;;) held.push(Buffer.alloc(16 * 1024 * 1024, 1));'
echo $? > '${exitFile}'
exec sleep 300`,
  );
  await vi.waitFor(() => expect(readFileSync(exitFile, "utf8").trim()).toBe("137"), { timeout: 60_000 }); // SIGKILL

  const [root] = recordedPids();
  if (root === undefined) throw new Error("unreachable");
  expect(limitHits(root, "memory.events", "oom")).toBeGreaterThan(0); // ホスト全体の OOM ではなく、この容器の上限

  container.forceReclaim();
  await container.reclaimed;
  await vi.waitFor(() => expect(recordedPids().filter(alive)).toEqual([]), { timeout: 15_000 });
}, 90_000);

it.skipIf(probeName !== "cgroup")("fork し続ける子孫は容器の pids.max で止まり、盤面の側は fork できる", async () => {
  const container = openUnsupervised("fork-bomb");
  const attempts = 500;
  hostile(
    container,
    `echo $$ >> "$CANARY_PIDS"
( i=0
while [ $i -lt ${attempts} ]; do
  /bin/sh -c 'echo $$ >> "$CANARY_PIDS"; exec sleep 300' &
  i=$((i+1))
done )
exec sleep 300`,
  );
  await vi.waitFor(() => expect(recordedPids().length).toBeGreaterThan(0), { timeout: 15_000 });
  const [root] = recordedPids();
  if (root === undefined) throw new Error("unreachable");
  await vi.waitFor(() => expect(limitHits(root, "pids.events", "max")).toBeGreaterThan(0), { timeout: 15_000 });

  expect(recordedPids().length).toBeLessThan(attempts);
  execFileSync("/bin/true"); // 容器が満杯の間も、runner の側の fork は通る

  container.forceReclaim();
  await container.reclaimed;
  await vi.waitFor(() => expect(recordedPids().filter(alive)).toEqual([]), { timeout: 15_000 });
}, 60_000);

// 当たりの観測(ADR 0477 決定6)。force を撃つのは当たりを観測した supervisor だけなので、空になったことが「signal が届いた」ことを言う
it.skipIf(probeName !== "cgroup").each([
  ["memory", `'${process.execPath}' -e 'const held = []; for (;;) held.push(Buffer.alloc(16 * 1024 * 1024, 1));'`],
  ["pids", "i=0; while [ $i -lt 500 ]; do sleep 300 & i=$((i+1)); done"],
] as const)("取り分(%s)に当たった容器は、当たったことが残り、誰も force を撃たなくても回収される", async (resource, script) => {
  const container = open(`hit-${resource}`, "board_call");
  hostile(container, `echo $$ >> "$CANARY_PIDS"\n${script}\nexec sleep 300`);

  await containers.reclaimed(`hit-${resource}`);

  expect(containers.observeAllotmentHit(`hit-${resource}`)).toEqual({ unit: "board_call", resource, amount: containers.allotment("board_call")[resource] });
  await vi.waitFor(() => expect(recordedPids().filter(alive)).toEqual([]), { timeout: 15_000 });
}, 90_000);

it.skipIf(probeName !== "cgroup")("容器の親のメモリが先に尽きて process が殺されても、その容器は自分の取り分に当たっていない", async () => {
  const container = open("parent-oom", "board_call");
  const exitFile = join(work, "parent-oom-exit");
  hostile(
    container,
    `echo $$ >> "$CANARY_PIDS"
while [ ! -e '${join(work, "go")}' ]; do sleep 0.1; done
'${process.execPath}' -e 'const held = []; for (;;) held.push(Buffer.alloc(16 * 1024 * 1024, 1));'
echo $? > '${exitFile}'
exec sleep 300`,
  );
  await vi.waitFor(() => expect(recordedPids()).toHaveLength(1), { timeout: 15_000 });
  const [root] = recordedPids();
  if (root === undefined) throw new Error("unreachable");
  // 容器の取り分(512 MiB)より小さい上限を、容器の親(worker の取り分)に一時的に書く
  const parentLimit = join(dirname(dirname(cgroupOf(root))), "memory.max");
  const original = readFileSync(parentLimit, "utf8");
  onTestFinished(() => writeFileSync(parentLimit, original));
  writeFileSync(parentLimit, String(300 * 1024 ** 2));
  writeFileSync(join(work, "go"), "");

  await vi.waitFor(() => expect(readFileSync(exitFile, "utf8").trim()).toBe("137"), { timeout: 60_000 }); // SIGKILL

  expect(limitHits(root, "memory.events", "oom_kill")).toBeGreaterThan(0);
  expect(limitHits(root, "memory.events", "oom")).toBe(0);
  expect(containers.observeAllotmentHit("parent-oom")).toBeUndefined();
  expect(alive(root)).toBe(true);
}, 90_000);

it.skipIf(probeName !== "cgroup")("取り分より大きい file を書いて page cache が回収されるだけなら、上限に届いても当たっていない", async () => {
  // tmpfs(`/tmp` の既定)は回収できないメモリなので、ディスクの上に書く
  const onDisk = mkdtempSync("/var/tmp/tidepool-canary-");
  onTestFinished(() => rmSync(onDisk, { recursive: true, force: true }));
  const container = open("page-cache", "board_call");
  const exitFile = join(work, "dd-exit");
  hostile(
    container,
    `echo $$ >> "$CANARY_PIDS"
dd if=/dev/zero of='${onDisk}/big' bs=1M count=1500
echo $? > '${exitFile}'
exec sleep 300`,
  );
  await vi.waitFor(() => expect(readFileSync(exitFile, "utf8").trim()).toBe("0"), { timeout: 90_000 });

  const [root] = recordedPids();
  if (root === undefined) throw new Error("unreachable");
  expect(limitHits(root, "memory.events", "max")).toBeGreaterThan(0); // 上限には本当に届いている
  expect(containers.observeAllotmentHit("page-cache")).toBeUndefined();
  expect(alive(root)).toBe(true);
}, 120_000);

// 区画が尽きる行(ADR 0477 決定4・6)。盤面の区画には触らず、小さな ext4 を loop で mount して区画にする —— password の要らない sudo が要る
// (Lima VM にはある)
it.skipIf(probeName !== "cgroup").each([
  ["disk", 1024 * 1024],
  ["inodes", 0],
] as const)("worker の区画(%s)を埋めた子孫は ENOSPC で止まり、尽きたことが観測されて容器が回収される", async (resource, fileSize) => {
  const onDisk = mkdtempSync("/var/tmp/tidepool-canary-area-");
  onTestFinished(() => rmSync(onDisk, { recursive: true, force: true }));
  const [image, at, code] = [join(onDisk, "area.img"), join(onDisk, "area"), join(work, "code")];
  mkdirSync(at);
  execFileSync("truncate", ["-s", "64M", image]);
  execFileSync("/usr/sbin/mkfs.ext4", ["-q", "-m", "0", image]);
  execFileSync("sudo", ["-n", "mount", "-o", "loop", image, at]);
  onTestFinished(() => void execFileSync("sudo", ["-n", "umount", at]));
  execFileSync("sudo", ["-n", "chown", `${process.getuid!()}`, at]);
  const area = workerArea([], { path: at });
  expect(area.preflight()).toEqual({ available: true }); // ホストの一時置き場とは本当に別の device
  expect(area.exhausted()).toBeUndefined();
  const supervisor = new ProcessContainers(probe!.runtime, area);
  const container = supervisor.open(`area-${resource}`, "worker_session");
  onTestFinished(() => {
    supervisor.forceReclaim(`area-${resource}`);
    return supervisor.reclaimed(`area-${resource}`);
  });

  hostile(
    container,
    `echo $$ >> "$CANARY_PIDS"
'${process.execPath}' -e '
const fs = require("fs"), bytes = Buffer.alloc(${fileSize}, 1);
try { for (let i = 0; ; i++) fs.writeFileSync("${at}/f" + i, bytes); }
catch (err) { fs.writeFileSync("${code}", err.code); }'
exec sleep 300`,
  );
  await vi.waitFor(() => expect(readFileSync(code, "utf8")).toBe("ENOSPC"), { timeout: 60_000 });

  expect(area.exhausted()).toBe(resource);
  supervisor.checkArea();
  await supervisor.reclaimed(`area-${resource}`);
  expect(supervisor.observeAllotmentHit(`area-${resource}`)).toEqual({ unit: "worker_session", resource, amount: area.size()[resource] });
  await vi.waitFor(() => expect(recordedPids().filter(alive)).toEqual([]), { timeout: 15_000 });
}, 90_000);

it("回収を終えた容器は残骸を残さない — 次の boot の前提検査が成立したままである", () => {
  // 残骸の有無を先に見る: `preflight` は空の残骸を rmdir して available を返すので、
  // 順序を逆にすると「空になった容器の rmdir が通らなかった」ことを隠してしまう。
  expect(probe.residue()).toEqual(residueAtStart);
  expect(containers.preflight()).toEqual({ available: true });
});
