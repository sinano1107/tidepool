import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { boardContainerRuntimeFor, containerRuntimeFor } from "../src/cgroup-container.js";
import { type ContainerRuntime, type ContainerRuntimeCapability, type ContainerUnit, type ProcessContainer, ProcessContainers } from "../src/process-container.js";
import { type FakeCgroupfs, fakeCgroupfs } from "./fake-cgroupfs.js";
import { FakeWorkerArea } from "./fakes.js";

// kernel だけが返す EBUSY を演じ、temp dir では落ちる rmdir が撃たれたかを見るため。既定は本物のまま
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync), rmdirSync: vi.fn(fs.rmdirSync) };
});

const HOME = "5c1d3f0e-8a52-4a63-9d0b-2f7f1f0a6b11";
const OTHER_HOME = "e07b9a44-13c6-4f0e-8c2d-90d5b7a1c3f2";

const linux = (paths: FakeCgroupfs, home = HOME) => containerRuntimeFor("linux", home, paths);
/** 容器の dir の名(ADR 0436 決定6: 家の識別子で分ける)。 */
const nameOf = (id: string) => `container-${HOME}-${id}`;

/** 前提検査を通した機構 —— 容器を作れるのはその後だけである。 */
function ready(paths: FakeCgroupfs): ContainerRuntime {
  const runtime = linux(paths);
  expect(runtime.preflight()).toEqual({ available: true });
  return runtime;
}

/** 不成立の理由。成立していたら空文字なので、どの `toContain` も落ちる —
 *  「不成立であること」と「理由が何を名指しするか」を1行で測る。 */
const reason = (capability: ContainerRuntimeCapability): string =>
  capability.available ? "" : capability.reason;

it("容器機構を実測していない platform は fail-closed — 黙って弱い回収へ落ちない", () => {
  const capability = containerRuntimeFor("darwin", HOME).preflight();

  expect(reason(capability)).toContain("darwin");
  expect(reason(capability)).toContain("passes the container contract");
  // Mac の盤面は Linux VM の中で動く(ADR 0100)。理由文がその道を名指ししなければ、
  // 止まった盤面の前で人間は「Tidepool が壊れている」と読む
  expect(reason(capability)).toContain("docs/mac-first-boot.md");
});

it("cgroup v2 が mount され自分の cgroup 配下に mkdir できれば前提は成立する", async () => {
  const paths = await fakeCgroupfs();

  expect(linux(paths).preflight()).toEqual({ available: true });
});

it("cgroup v2 の mount が無ければ不成立 — 理由は何が足りないかを名指しする", async () => {
  const paths = await fakeCgroupfs();
  rmSync(join(paths.mount, "cgroup.controllers"));

  const capability = linux(paths).preflight();

  expect(reason(capability)).toContain("cgroup v2");
  expect(reason(capability)).toContain(paths.mount);
});

it("自分がどの cgroup に居るか読めなければ不成立", async () => {
  const paths = await fakeCgroupfs();
  writeFileSync(paths.selfCgroup, "1:name=systemd:/board.slice\n"); // v1 だけの hybrid

  const capability = linux(paths).preflight();

  expect(reason(capability)).toContain(paths.selfCgroup);
});

it("自分の cgroup 配下に容器を作れなければ不成立 — 理由は Delegate=yes を名指しする", async () => {
  const paths = await fakeCgroupfs();
  writeFileSync(paths.selfCgroup, "0::/not-delegated.slice\n");

  const capability = linux(paths).preflight();

  expect(reason(capability)).toContain("Delegate=yes");
});

const SCOPE = "/user.slice/user-501.slice/user@501.service/app.slice/tidepool-board.scope";

it("盤面が scope の中で起こされたら不成立 — 盤面が死んだとき容器を殺す supervisor が居ない(ADR 0318 決定1)", async () => {
  const paths = await fakeCgroupfs(SCOPE);

  const capability = boardContainerRuntimeFor("linux", HOME, paths).preflight();

  expect(reason(capability)).toContain("tidepool-board.scope");
  expect(reason(capability)).toContain("systemd service");
  expect(reason(capability)).toContain("scripts/vm-board.sh");
  // 同じ process の中では直らない —— 確認 question は立て直した盤面から答える
  expect(reason(capability)).toContain("restarted board");
});

it("login session の中で起こされた盤面も不成立 — session も盤面の死で容器を殺さない", async () => {
  const paths = await fakeCgroupfs("/user.slice/user-501.slice/session-4.scope");

  expect(reason(boardContainerRuntimeFor("linux", HOME, paths).preflight())).toContain("session-4.scope");
});

it("service の中で起こされた盤面は成立 — Mac の transient service も Pi の恒久の service も", async () => {
  for (const unit of ["/user.slice/user-501.slice/user@501.service/app.slice/tidepool-board.service", "/system.slice/tidepool.service"]) {
    const paths = await fakeCgroupfs(unit);

    expect(boardContainerRuntimeFor("linux", HOME, paths).preflight()).toEqual({ available: true });
  }
});

it("容器機構の前提が先に落ちたら、その文だけが出る — supervisor の不成立を重ねない", async () => {
  const paths = await fakeCgroupfs(SCOPE);
  rmSync(join(paths.mount, "cgroup.controllers"));

  const capability = boardContainerRuntimeFor("linux", HOME, paths).preflight();

  expect(capability).toEqual(containerRuntimeFor("linux", HOME, paths).preflight());
  expect(reason(capability)).toContain("cgroup v2 is not mounted");
});

it("容器機構そのものの前提検査は scope でも成立 — 盤面を起こさない conformance と canary は `--scope` のまま動く", async () => {
  const paths = await fakeCgroupfs(SCOPE);

  expect(containerRuntimeFor("linux", HOME, paths).preflight()).toEqual({ available: true });
});

it("盤面の容器機構は稼働中の容器を残骸と読まず、容器は自分の cgroup 配下に作る", async () => {
  const paths = await fakeCgroupfs("/system.slice/tidepool.service");
  const runtime = boardContainerRuntimeFor("linux", HOME, paths);
  expect(runtime.preflight()).toEqual({ available: true });
  runtime.create("task-42", "worker_session");
  events(paths, "task-42", 1);

  expect(runtime.preflight(new Set(["task-42"]))).toEqual({ available: true });
  expect(reason(runtime.preflight())).toContain(join(paths.containers, nameOf("task-42")));
});

/** kernel の代わりに `cgroup.events` を書く(容器は create 済みであること)。 */
function events(paths: FakeCgroupfs, sessionId: string, populated: 0 | 1): string {
  const file = join(paths.containers, nameOf(sessionId), "cgroup.events");
  writeFileSync(file, `populated ${populated}\nfrozen 0\n`);
  return file;
}

/** 前回の run が残した容器。 */
function leftover(paths: FakeCgroupfs, sessionId: string, populated: 0 | 1): string {
  const dir = join(paths.containers, nameOf(sessionId));
  mkdirSync(dir, { recursive: true });
  events(paths, sessionId, populated);
  return dir;
}

it("再起動をまたいで populated な容器が残っていたら不成立 — 回収済み観測の不成立は再起動で消えない", async () => {
  const paths = await fakeCgroupfs();
  const dir = leftover(paths, "task-42", 1);

  const capability = linux(paths).preflight();

  expect(reason(capability)).toContain(dir);
  expect(reason(capability)).toContain("populated");
  expect(existsSync(dir)).toBe(true); // 掃除はしない — 中で process が生きている
});

// 掃除(rmdir)そのものは temp dir では観測できない: cgroupfs の rmdir は control
// ファイルを抱えたディレクトリを消せる(kernfs のファイルは unlink できないので
// それが唯一の消し方)が、temp dir の rmdir は ENOTEMPTY で落ちる。ここで測るのは
// 「空の残骸は pickup を止めない」— 掃除は best-effort で、消し損ねても次の boot が
// もう一度掃く。
it("空になっていた残骸は pickup を止めない", async () => {
  const paths = await fakeCgroupfs();
  leftover(paths, "task-42", 0);

  expect(linux(paths).preflight()).toEqual({ available: true });
});

it("別の家の盤面の容器は populated でも空でも残骸と読まず、消しもしない(ADR 0436 決定6)", async () => {
  const paths = await fakeCgroupfs();
  const other = linux(paths, OTHER_HOME);
  expect(other.preflight()).toEqual({ available: true });
  const theirs = ["1", "2"].map((id, populated) => {
    const before = readdirSync(paths.containers);
    other.create(id, "worker_session");
    const dir = join(paths.containers, readdirSync(paths.containers).find((name) => !before.includes(name))!);
    writeFileSync(join(dir, "cgroup.events"), `populated ${populated}\nfrozen 0\n`);
    return dir;
  });
  const ours = leftover(paths, "3", 0);

  expect(linux(paths).preflight()).toEqual({ available: true });
  const removed = vi.mocked(rmdirSync).mock.calls.map(([dir]) => dir);
  expect(removed).toContain(ours);
  for (const dir of theirs) expect(removed).not.toContain(dir);
});

it("稼働中の session の容器は残骸ではない — pickup と回答時の読み直しが健全な盤面を止めない", async () => {
  const paths = await fakeCgroupfs();
  leftover(paths, "task-42", 1); // 今まさに走っている session

  expect(linux(paths).preflight(new Set(["task-42"]))).toEqual({ available: true });
});

const RUN_UNDER_DELEGATION = "run the board under a systemd unit with Delegate=yes so that the cgroup subtree belongs to it";

it.each<[string, (paths: FakeCgroupfs) => void, (paths: FakeCgroupfs) => string]>([
  [
    "自分がどの cgroup に居るかを答えるファイルが読めない",
    (paths) => rmSync(paths.selfCgroup),
    ({ selfCgroup }) => `the board's own cgroup could not be read from ${selfCgroup} (no "0::" line) — the board must run under a cgroup v2 hierarchy, not a v1 or hybrid one`,
  ],
  [
    "容器の親を作れない",
    (paths) => writeFileSync(paths.containers, ""),
    ({ own, containers }) => {
      const probe = join(containers, nameOf("preflight"));
      return `the board cannot create containers under its own cgroup ${own} (ENOTDIR: not a directory, mkdir '${probe}') — ${RUN_UNDER_DELEGATION}`;
    },
  ],
  [
    "委譲された controller の一覧が読めない",
    (paths) => rmSync(join(paths.own, "cgroup.controllers")),
    ({ own }) => `the board cannot derive its workers' share of this host: ENOENT: no such file or directory, open '${join(own, "cgroup.controllers")}'`,
  ],
  [
    "取り分を書けない",
    (paths) => mkdirSync(join(paths.containers, "memory.max"), { recursive: true }),
    ({ own, containers }) =>
      `the board cannot limit memory and processes under its own cgroup ${own} (EISDIR: illegal operation on a directory, open '${join(containers, "memory.max")}') — ` +
      "restart the board under a systemd unit with Delegate=yes, so that it may move its own processes and write memory.max and pids.max there",
  ],
])("前提検査の読みや書きが投げたら、投げずに不成立を答え、理由は落ちた手と失敗の文を運ぶ: %s", async (_, broken, text) => {
  const paths = await fakeCgroupfs();
  broken(paths);

  expect(linux(paths).preflight()).toEqual({ available: false, reason: text(paths) });
});

it("空かどうかを読めない残骸は、空と数えずに不成立になる(ADR 0099 決定3)", async () => {
  const paths = await fakeCgroupfs();
  rmSync(join(leftover(paths, "task-42", 0), "cgroup.events"));

  expect(reason(linux(paths).preflight())).toContain("still populated");
});

/** 単位の process が入る、容器の中の葉の `cgroup.procs`。 */
const procsOf = (paths: FakeCgroupfs, id: string) => join(paths.containers, nameOf(id), "unit-processes", "cgroup.procs");

const collect = (stream: NodeJS.ReadableStream): Promise<string> =>
  new Promise((resolve) => {
    let out = "";
    stream.on("data", (c) => {
      out += c;
    });
    stream.on("end", () => resolve(out));
  });

it("容器の中への spawn は exec の前に自分自身を容器へ入れる — spawn 後に PID を移すのでは fork と競合する", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-7", "worker_session");

  const child = container.spawn("/bin/echo", ["hi"], { cwd: paths.mount, env: process.env });

  expect((await collect(child.stdout)).trim()).toBe("hi");
  expect(readFileSync(procsOf(paths, "task-7"), "utf8").trim()).toMatch(/^\d+$/);
});

it("容器へ入れなければ CLI は走らない — 入場の失敗が spawn の成功に見えない", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-12", "worker_session");
  const procs = procsOf(paths, "task-12");
  writeFileSync(procs, "");
  chmodSync(procs, 0o444); // kernel が入場を拒む形(EBUSY / EACCES)の代わり

  const child = container.spawn("/bin/echo", ["hi"], { cwd: paths.mount, env: process.env });
  const out = collect(child.stdout);
  const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));

  expect(code).not.toBe(0);
  expect((await out).trim()).toBe("");
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

it("回収済み観測は cgroup.events の populated 0 — 子の exit だけでは容器が空とは言えない", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-8", "worker_session");
  const file = events(paths, "task-8", 1); // 子孫がまだ居る
  let observed = false;
  void container.reclaimed.then(() => {
    observed = true;
  });

  const child = container.spawn("/bin/echo", ["hi"], { cwd: paths.mount, env: process.env });
  await new Promise((resolve) => child.on("exit", resolve));
  await settle();
  expect(observed).toBe(false); // CLI root は死んだが容器は空ではない

  writeFileSync(file, "populated 0\nfrozen 0\n"); // kernel の signal
  await container.reclaimed;
});

it("張る前に空になっていた容器も観測できる — signal の取りこぼしを一回限りの scan で埋めない", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-9", "worker_session");
  events(paths, "task-9", 0);

  container.spawn("/bin/echo", ["hi"], { cwd: paths.mount, env: process.env });

  await container.reclaimed;
});

it("強制回収は cgroup.kill への 1 の書き込み — 容器ごと落とす", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-10", "worker_session");
  events(paths, "task-10", 1);

  container.forceReclaim();

  expect(readFileSync(join(paths.containers, nameOf("task-10"), "cgroup.kill"), "utf8")).toBe("1");
});

it("force の送達は空の観測ではない — 生きている子が居る間は populated 0 を読みにいかない", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-11", "worker_session");
  // wrapper が容器へ入る前の姿。ここを読んで「空」と答えるのが、送達を回収と
  // 数える TOCTOU そのものである(ADR 0099 決定3)。
  events(paths, "task-11", 0);
  const child = container.spawn("/bin/sleep", ["5"], { cwd: paths.mount, env: process.env });
  let observed = false;
  void container.reclaimed.then(() => {
    observed = true;
  });

  container.forceReclaim();
  await settle();

  expect(observed).toBe(false);
  child.kill("SIGKILL");
});

/** 回収済み観測が届いたか。 */
function observing(container: ProcessContainer): () => boolean {
  let observed = false;
  void container.reclaimed.then(() => {
    observed = true;
  });
  return () => observed;
}

it("空の監視を張れない容器への強制回収は投げず、空とも数えない(ADR 0099 決定3)", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-13", "worker_session"); // cgroup.events が無い
  const observed = observing(container);

  container.forceReclaim();
  await settle();

  expect(observed()).toBe(false);
});

it("cgroup.kill へ書けなくても強制回収は投げず、空の観測へ進む", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-14", "worker_session");
  events(paths, "task-14", 0);
  mkdirSync(join(paths.containers, nameOf("task-14"), "cgroup.kill"));

  container.forceReclaim();

  await container.reclaimed;
});

it("生まれなかった process は容器に居ないと数える — 強制回収を待たずに空が観測できる", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-15", "worker_session");
  events(paths, "task-15", 0);

  container.spawn("/bin/echo", ["hi"], { cwd: join(paths.mount, "gone"), env: process.env });

  await container.reclaimed;
});

it("生まれた process の error は終わりと数えない — その process はまだ容器に居る", async () => {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create("task-16", "worker_session");
  events(paths, "task-16", 0);
  const child = container.spawn("/bin/sleep", ["5"], { cwd: paths.mount, env: process.env }) as ChildProcess;
  const observed = observing(container);

  child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
  await settle();

  expect(observed()).toBe(false);
  child.kill("SIGKILL");
});

/** 盤面の cgroup の直下の、容器の親でないただ1つのディレクトリ。 */
function leafOf(paths: FakeCgroupfs): string {
  const dirs = readdirSync(paths.own, { withFileTypes: true }).filter((e) => e.isDirectory() && join(paths.own, e.name) !== paths.containers);
  expect(dirs).toHaveLength(1);
  return dirs[0]!.name;
}

const read = (...path: string[]) => readFileSync(join(...path), "utf8");
const GIB = 1024 ** 3;

// cgroup v2 の "no internal processes" 規則: 盤面の process が盤面の cgroup の直下に居るままでは controller を有効にできない
it("前提検査が盤面の process を全部、容器の兄弟の葉へ移し、容器の親の下で memory と pids を有効にする", async () => {
  const paths = await fakeCgroupfs();

  ready(paths);

  const leaf = leafOf(paths);
  expect(read(paths.own, leaf, "cgroup.procs").trim().split("\n")).toEqual(["101", "102"]);
  // 盤面の取り分は予約で、葉には上限を書かない
  expect(readdirSync(join(paths.own, leaf))).toEqual(["cgroup.procs"]);
  for (const dir of [paths.own, paths.containers]) expect(read(dir, "cgroup.subtree_control")).toBe("+memory +pids");
});

it("容器の親には worker の取り分、各容器にはその単位の session の取り分が書かれ、Board call の同時実行の上限も同じ規則から答える(ADR 0477 決定2)", async () => {
  const paths = await fakeCgroupfs(); // 8 GiB / 13689
  const runtime = ready(paths);
  const limits = (dir: string) => [Number(read(dir, "memory.max")), Number(read(dir, "pids.max"))];
  const made = (id: string, unit: ContainerUnit) => {
    runtime.create(id, unit);
    return limits(join(paths.containers, nameOf(id)));
  };

  expect(limits(paths.containers)).toEqual([7 * GIB, 13433]);
  expect(made("42", "worker_session")).toEqual([6012954215, 10747]);
  expect(made("board-call-1", "board_call")).toEqual([GIB / 2, 256]);
  expect(runtime.boardCallLimit()).toBe(2);
});

it("葉へ移った後に作り直した機構も同じ cgroup を見る — 入れ子の葉を作らず、service の検査も unit の名で答える", async () => {
  const paths = await fakeCgroupfs("/system.slice/tidepool.service");
  ready(paths);
  writeFileSync(paths.selfCgroup, `0::/system.slice/tidepool.service/${leafOf(paths)}\n`); // 移った後の kernel の答え
  const before = readdirSync(paths.own);

  const runtime = boardContainerRuntimeFor("linux", HOME, paths);

  expect(runtime.preflight()).toEqual({ available: true });
  expect(readdirSync(paths.own)).toEqual(before);
  runtime.create("42", "worker_session");
  expect(existsSync(join(paths.containers, nameOf("42"), "memory.max"))).toBe(true);
});

it("盤面の process が populated でも、その葉を前回の run の容器と読まない — 読み直しても成立したまま", async () => {
  const paths = await fakeCgroupfs();
  const runtime = ready(paths);
  writeFileSync(join(paths.own, leafOf(paths), "cgroup.events"), "populated 1\nfrozen 0\n");

  expect(runtime.preflight()).toEqual({ available: true });
});

it.each(["memory", "pids"])("%s の controller が委譲されていなければ不成立 — 理由は無いものと直し方を名指す", async (missing) => {
  const paths = await fakeCgroupfs();
  writeFileSync(join(paths.own, "cgroup.controllers"), ["cpu", "memory", "pids"].filter((c) => c !== missing).join(" "));

  const text = reason(linux(paths).preflight());

  expect(text).toContain(`the ${missing} cgroup controller`);
  expect(text).toContain("Delegate=yes");
  expect(text.includes("cgroup_enable=memory")).toBe(missing === "memory"); // Raspberry Pi OS の既定
});

it("取り分を書けなければ不成立 — 容器の親に上限が無いまま pickup へ進まない(ADR 0477 決定7)", async () => {
  const paths = await fakeCgroupfs();
  mkdirSync(join(paths.containers, "memory.max"), { recursive: true }); // kernel が書き込みを拒む形の代わり

  const text = reason(linux(paths).preflight());

  expect(text).toContain("memory.max");
  expect(text).toContain("Delegate=yes");
});

it("取り分を導けないホストは不成立 — 規則の理由がそのまま載る", async () => {
  const paths = await fakeCgroupfs();
  writeFileSync(join(paths.own, "memory.max"), String(3 * GIB)); // worker session には残るが、Board call が1つも入らない

  expect(reason(linux(paths).preflight())).toContain("no room for one Board call");
});

/** `cgroup.subtree_control` への書き込みを、kernel の EBUSY で `times` 回拒む。待ちは飛ばす。 */
function busy(paths: FakeCgroupfs, times: number, onRefusal = () => {}) {
  const real = vi.mocked(writeFileSync).getMockImplementation()!;
  let left = times;
  vi.mocked(writeFileSync).mockImplementation((...args) => {
    if (args[0] !== join(paths.own, "cgroup.subtree_control") || left-- <= 0) return real(...args);
    onRefusal();
    throw Object.assign(new Error("EBUSY: resource busy or locked, write"), { code: "EBUSY" });
  });
  const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
  onTestFinished(() => {
    vi.mocked(writeFileSync).mockImplementation(real);
    wait.mockRestore();
  });
}

it("移す間に fork された process のせいで controller を有効にできなくても、移し直して成立する(#4474)", async () => {
  const paths = await fakeCgroupfs();
  busy(paths, 2, () => writeFileSync(join(paths.own, "cgroup.procs"), "103\n"));

  ready(paths);

  expect(read(paths.own, leafOf(paths), "cgroup.procs").split("\n")).toContain("103");
});

it("controller を有効にできないままなら、撃ち直しを諦めて不成立になる", async () => {
  const paths = await fakeCgroupfs();
  busy(paths, Number.POSITIVE_INFINITY);

  expect(reason(linux(paths).preflight())).toContain("EBUSY");
});

it("swap のあるホストでは容器の親で swap を 0 に縛る — swap の会計が無い kernel では書かない", async () => {
  const paths = await fakeCgroupfs();
  const runtime = ready(paths);
  const swap = join(paths.containers, "memory.swap.max");
  expect(existsSync(swap)).toBe(false);

  writeFileSync(swap, "max\n");
  expect(runtime.preflight()).toEqual({ available: true });

  expect(read(swap)).toBe("0");
});

it("前提検査を通していない機構は容器を作らない — 上限の無い容器へ黙って落ちない", async () => {
  const paths = await fakeCgroupfs();

  expect(() => linux(paths).create("42", "worker_session")).toThrow("preflight");
  expect(existsSync(paths.containers)).toBe(false);
});

it("上限を書けなかった容器は渡されない — 上限の無いまま中へ spawn できる窓が無い", async () => {
  const paths = await fakeCgroupfs();
  const runtime = ready(paths);
  mkdirSync(join(paths.containers, nameOf("42"), "pids.max"), { recursive: true });

  expect(() => runtime.create("42", "worker_session")).toThrow("pids.max");
});

type Counts = Partial<Record<"oomKill" | "oom" | "max" | "anon" | "shmem" | "pidsMax", number>>;
/** kernel の代わりに、cgroup 1つの数のファイルを書く。`*.local` はその cgroup の上限に当たった数で、`.local` の無いほうは中の cgroup の分
 *  (`inside`)も数える。process は中の葉に居るので、`oom_kill` は容器の `.local` には出ない(#5842 の実測1)。`oldKernel`: `pids.events.local` が無く、
 *  `pids.events` は fork に失敗した process の居る cgroup(`forksIn`)で数える(Raspberry Pi の 6.6 など。kernel の文書の読みで、測っていない)。 */
function kernelCounts(dir: string, { forksIn = dir, oldKernel = false } = {}) {
  return ({ oomKill = 0, oom = oomKill, max = 0, anon = 0, shmem = 0, pidsMax = 0 }: Counts, inside: Counts = {}) => {
    const events = (name: string, add: Counts, kills: number) =>
      writeFileSync(join(dir, name), `low 0\nhigh 0\nmax ${max + (add.max ?? 0)}\noom ${oom + (add.oom ?? 0)}\noom_kill ${kills}\noom_group_kill 0\n`);
    writeFileSync(join(dir, "memory.stat"), `anon ${anon}\nfile ${512 * MIB}\nshmem ${shmem}\n`);
    events("memory.events.local", {}, forksIn === dir ? oomKill : 0);
    if (oldKernel) writeFileSync(join(dir, "pids.events"), "max 0\n");
    else writeFileSync(join(dir, "pids.events.local"), `max ${pidsMax}\n`);
    writeFileSync(join(oldKernel ? forksIn : dir, "pids.events"), `max ${pidsMax + (oldKernel ? 0 : (inside.pidsMax ?? 0))}\n`);
    events("memory.events", inside, oomKill + (inside.oomKill ?? 0));
  };
}

/** 取り分を書いた Board call の容器1つ(上限は 512 MiB と 256)と、kernel の代わりに書く数のファイル。 */
async function limitedContainer({ oldKernel = false } = {}) {
  const paths = await fakeCgroupfs();
  const containers = new ProcessContainers(ready(paths), new FakeWorkerArea());
  const container = containers.open("call-1", "board_call");
  const dir = join(paths.containers, nameOf("call-1"));
  const counts = kernelCounts(dir, { forksIn: join(dir, "unit-processes"), oldKernel });
  const kernel = ({ populated = 1, ...own }: Counts & { populated?: 0 | 1 }, inside?: Counts) => {
    counts(own, inside);
    events(paths, "call-1", populated);
  };
  kernel({});
  const killed = () => existsSync(join(dir, "cgroup.kill"));
  return { containers, container, kernel, killed, cwd: paths.mount, dir };
}

const MIB = 1024 ** 2;

// 実測の表は #4475 のコメント 7884997013
it.each([
  ["容器自身の上限で process が殺された", { oomKill: 1 }, "memory"],
  ["process は殺されたが、尽きたのは容器の上限ではなく親かホストのメモリ", { oom: 0, oomKill: 1 }, undefined],
  ["上限に届き、回収できないメモリが上限の9割ある", { max: 5, anon: 400 * MIB, shmem: 61 * MIB }, "memory"],
  ["上限に届いたが、占めているのは回収できる page cache", { max: 861, anon: 40 * MIB }, undefined],
  ["上限に届いたが、回収できないメモリは9割に届かない", { max: 861, anon: 400 * MIB, shmem: 60 * MIB }, undefined],
  ["process の数の上限に届いた", { pidsMax: 1 }, "pids"],
  ["どの上限にも届いていない", { anon: 500 * MIB }, undefined],
  ["中の盤面の sandbox が、自分の上限で殺された", {}, undefined, { max: 107, oom: 1, oomKill: 24 }],
  ["中の盤面の sandbox が、自分の process の数の上限に届いた", {}, undefined, { pidsMax: 593 }],
] as Array<[string, Counts, "memory" | "pids" | undefined, Counts?]>)("取り分に当たったかは kernel の数から読む: %s(ADR 0477 決定6)", async (_, state, resource, inside) => {
  const { containers, kernel, killed } = await limitedContainer();

  kernel(state, inside);

  expect(containers.observeAllotmentHit("call-1")).toEqual(
    resource && { unit: "board_call", resource, amount: { memory: 512 * MIB, pids: 256 }[resource] },
  );
  expect(killed()).toBe(resource !== undefined); // 当たった単位はその場で回収される
});

it("`pids.events.local` の無い kernel でも、process の数の上限の当たりは、中の葉の数から signal で届く", async () => {
  const { container, kernel, killed, cwd } = await limitedContainer({ oldKernel: true });
  const child = container.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  onTestFinished(() => void child.kill("SIGKILL"));
  await settle(); // macOS の監視は張った直後の書き込みを落とす(inotify は同期)

  kernel({ pidsMax: 1 });

  await vi.waitFor(() => expect(killed()).toBe(true));
});

it("page cache で上限に届いた後にメモリが増えただけなら当たっていない — 上限に届いた回数がまた増えた時点の量で読む", async () => {
  const { containers, kernel } = await limitedContainer();
  kernel({ max: 861 });
  expect(containers.observeAllotmentHit("call-1")).toBeUndefined();

  kernel({ max: 861, anon: 470 * MIB });
  expect(containers.observeAllotmentHit("call-1")).toBeUndefined();

  kernel({ max: 862, anon: 470 * MIB });
  expect(containers.observeAllotmentHit("call-1")).toMatchObject({ resource: "memory" });
});

it("走っている間に当たったら、誰も読まなくても kernel の signal で回収が撃たれる", async () => {
  const { container, kernel, killed, cwd } = await limitedContainer();
  const child = container.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  onTestFinished(() => void child.kill("SIGKILL"));
  await settle(); // macOS の監視は張った直後の書き込みを落とす(inotify は同期)

  kernel({ pidsMax: 1 });

  await vi.waitFor(() => expect(killed()).toBe(true));
});

it("当たったのと同時に空になった容器でも、当たった事実は残る — root ごと OOM で殺された session の exit が後から読む", async () => {
  const { containers, container, kernel, cwd } = await limitedContainer();
  const child = container.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  kernel({ oomKill: 1, populated: 0 });
  child.kill("SIGKILL");

  await container.reclaimed;

  expect(containers.observeAllotmentHit("call-1")).toMatchObject({ resource: "memory" });
});

it("数を読めない容器は、当たったと言わず、投げもしない", async () => {
  const { containers, killed, dir } = await limitedContainer();
  rmSync(join(dir, "memory.events"));

  expect(containers.observeAllotmentHit("call-1")).toBeUndefined();
  expect(killed()).toBe(false);
});

it("監視を1つ張れなくても spawn は投げず、先に張れた監視は当たりを拾い続ける", async () => {
  const { container, kernel, killed, cwd, dir } = await limitedContainer();
  rmSync(join(dir, "pids.events.local"));
  const child = container.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  onTestFinished(() => void child.kill("SIGKILL"));
  await settle(); // macOS の監視は張った直後の書き込みを落とす(inotify は同期)

  kernel({ oomKill: 1 });

  await vi.waitFor(() => expect(killed()).toBe(true));
});

// 盤面の sandbox だけが入る中の容器(ADR 0556 決定1)
async function withInner(id: string) {
  const paths = await fakeCgroupfs();
  const container = ready(paths).create(id, "worker_session");
  const inner = container.openInner();
  const dir = join(paths.containers, nameOf(id));
  const innerDir = join(dir, "board-sandbox");
  events(paths, id, 1);
  const innerPopulated = (populated: 0 | 1) => writeFileSync(join(innerDir, "cgroup.events"), `populated ${populated}\nfrozen 0\n`);
  innerPopulated(1);
  return { paths, container, inner, dir, innerDir, innerPopulated, cwd: paths.mount };
}

// 容器に直接居る process があると、kernel は中の cgroup で controller を有効にさせない(EBUSY、#5842 の実測1)
it("単位の process は容器の直下でなく中の葉に入り、容器の下で memory と pids が有効になる", async () => {
  const { container, dir, cwd } = await withInner("task-19");

  const child = container.spawn("/bin/echo", ["hi"], { cwd, env: process.env });
  await collect(child.stdout);

  expect(existsSync(join(dir, "cgroup.procs"))).toBe(false);
  expect(read(dir, "cgroup.subtree_control")).toBe("+memory +pids");
});

it("空になった容器は、中の cgroup を先に消してから消す —— 中に1つでも残れば kernel は容器の dir を消さない", async () => {
  const { paths, container, dir, innerDir } = await withInner("task-23");
  vi.mocked(rmdirSync).mockClear();
  vi.mocked(rmdirSync).mockImplementation(() => {}); // temp dir の rmdir は中のファイルのために落ちる
  onTestFinished(() => void vi.mocked(rmdirSync).mockReset());
  events(paths, "task-23", 0);

  container.forceReclaim();
  await container.reclaimed;

  const removed = vi.mocked(rmdirSync).mock.calls.map(([path]) => path);
  expect(removed.slice(0, -1).sort()).toEqual([innerDir, join(dir, "unit-processes")]);
  expect(removed.at(-1)).toBe(dir);
});

it("中の容器には session の取り分の半分が上限として書かれ、メモリが尽きたら丸ごと殺される。書けなければ渡されない", async () => {
  const { container, innerDir } = await withInner("task-24"); // worker session の取り分は 6012954215 / 10747

  expect(["memory.max", "pids.max", "memory.oom.group"].map((file) => read(innerDir, file))).toEqual(["3006477107", "5373", "1"]);

  rmSync(join(innerDir, "memory.oom.group"));
  mkdirSync(join(innerDir, "memory.oom.group")); // kernel が書き込みを拒む形の代わり
  expect(() => container.openInner()).toThrow("memory.oom.group");
});

it("中の容器へ起こした process は中の cgroup に入り、容器の process の一覧には出ない", async () => {
  const { paths, container, inner, innerDir, cwd } = await withInner("task-20");
  writeFileSync(procsOf(paths, "task-20"), "");

  const child = inner.spawn("/bin/echo", ["hi"], { cwd, env: process.env });

  expect((await collect(child.stdout)).trim()).toBe("hi");
  expect(readFileSync(join(innerDir, "cgroup.procs"), "utf8").trim()).toMatch(/^\d+$/);
  expect(container.processes()).toEqual([]);
});

it("中の容器の強制回収は外の容器を殺さず、中が空になったことだけを言う", async () => {
  const { container, inner, dir, innerDir, innerPopulated, cwd } = await withInner("task-21");
  const worker = container.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  onTestFinished(() => void worker.kill("SIGKILL"));
  const program = inner.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  const outerEmpty = observing(container);

  inner.forceReclaim();
  expect(readFileSync(join(innerDir, "cgroup.kill"), "utf8")).toBe("1");
  expect(existsSync(join(dir, "cgroup.kill"))).toBe(false);
  program.kill("SIGKILL");
  innerPopulated(0);

  await inner.reclaimed;
  expect(outerEmpty()).toBe(false);
});

it("中の容器に子が居る間は外の容器も空と読まず、外が空になれば中も空になったと言う", async () => {
  const { paths, container, inner, cwd } = await withInner("task-22");
  const worker = container.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  const program = inner.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  const outerEmpty = observing(container);
  // 中の子が入場する前の姿: 外の cgroup はもう空に見える
  events(paths, "task-22", 0);
  const exited = new Promise((resolve) => worker.on("exit", resolve));
  worker.kill("SIGKILL");
  await exited;
  await settle();
  expect(outerEmpty()).toBe(false);

  program.kill("SIGKILL");

  await container.reclaimed;
  await inner.reclaimed;
});

/** 中の容器と、その数のファイル。`hits` は知らされた当たり。 */
async function limitedInner(id: string, oldKernel = false) {
  const made = await withInner(id);
  const kernel = kernelCounts(made.innerDir, { oldKernel });
  kernel({});
  const hits: unknown[] = [];
  made.inner.onLimitHit((hit) => hits.push(hit));
  return { ...made, kernel, hits };
}

it.each<[string, Counts, string | undefined, boolean?]>([
  ["自分の上限で殺された", { max: 107, oom: 1, oomKill: 24 }, "memory"],
  ["殺されずに、回収できないメモリが上限の9割で止まりかけている", { max: 5, anon: 2800 * MIB }, "memory"],
  ["worker が session の取り分に当たり、kernel がこちらを先に殺した", { oom: 0, oomKill: 16 }, undefined],
  ["process の数の上限に届いた", { pidsMax: 1 }, "pids"],
  ["process の数の上限に届いた(`pids.events.local` の無い kernel)", { pidsMax: 1 }, "pids", true],
])("中の容器が自分の上限に当たったかを、その上限とともに1度だけ言う: %s", async (_, state, resource, oldKernel) => {
  const { inner, kernel, hits } = await limitedInner("task-25", oldKernel);

  kernel(state);
  inner.checkLimit();
  inner.checkLimit();

  expect(hits).toEqual(resource ? [{ resource, amount: { memory: 3006477107, pids: 5373 }[resource] }] : []);
});

it("中の容器が走っている間に当たったら、誰も読まなくても kernel の signal で届く", async () => {
  const { inner, kernel, hits, cwd } = await limitedInner("task-26");
  const program = inner.spawn("/bin/sleep", ["5"], { cwd, env: process.env });
  onTestFinished(() => void program.kill("SIGKILL"));
  await settle(); // macOS の監視は張った直後の書き込みを落とす(inotify は同期)

  kernel({ pidsMax: 1 });

  await vi.waitFor(() => expect(hits).toHaveLength(1));
});

// 数は cgroup と一緒に消え、消えるのは直の子の exit を聞いた側が数を読むより早い
it("上限で丸ごと殺された中の容器は、消える前に当たりを言う", async () => {
  const { inner, innerPopulated, kernel, hits, cwd } = await limitedInner("task-27");
  kernel({ oom: 1, oomKill: 24 });
  innerPopulated(0);

  inner.spawn("/bin/echo", ["hi"], { cwd, env: process.env });
  await inner.reclaimed;

  expect(hits).toMatchObject([{ resource: "memory" }]);
});
