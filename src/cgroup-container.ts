import {
  appendFileSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Allotments, type Amounts, allotmentsFrom, type HostPaths, readHostSize } from "./allotments.js";
import {
  type AllotmentHit,
  type BoardSandboxLimitHit,
  type ContainedProcess,
  type ContainerProcess,
  type ContainerRuntime,
  type ContainerRuntimeCapability,
  type ContainerSpawn,
  type ContainerUnit,
  defaultSpawn,
  isSpawnFailure,
  type ProcessContainer,
} from "./process-container.js";
import { QUIETLY, settleFailure, tryRead } from "./unattended-failure.js";

/** cgroupfs と procfs の読み書き先。既定は実カーネルの2つのパスで、テストは temp dir を
 *  渡して外部挙動だけを観測する(実カーネルの証明は #464 の contract suite が担う —
 *  開発機は macOS なので、ここを実物に固定すると機構が一行も測れない)。 */
const DEFAULT_PATHS: HostPaths = { mount: "/sys/fs/cgroup", proc: "/proc" };

/** このホストの process をどの容器機構で封じるか(ADR 0099 決定2/5)。platform の
 *  判定は `checkSandboxCapability` と同じ層に立つ — 実測した機構を持たない
 *  platform は黙って弱い回収へ落ちず、preflight が不成立を返して pickup を止める。 */
export function containerRuntimeFor(
  platform: NodeJS.Platform,
  homeId: string,
  paths: HostPaths = DEFAULT_PATHS,
): ContainerRuntime {
  if (platform === "linux") return cgroupContainerRuntime(homeId, paths);
  return unmeasuredContainerRuntime(platform);
}

/** 盤面の合成 root が使う容器機構(ADR 0318 決定1)。Linux では容器機構の前提に
 *  **platform supervisor** の存在を足す: 盤面自身の unit が service であること —— service は
 *  main process の死で止まり、既定の `KillMode=control-group` が配下の容器ごと殺す。scope や
 *  login session にはその主が居ない。conformance script と canary は盤面を起こさず
 *  `containerRuntimeFor` を `--scope` で使うので、この検査はここでだけ掛ける。 */
export function boardContainerRuntimeFor(
  platform: NodeJS.Platform,
  homeId: string,
  paths: HostPaths = DEFAULT_PATHS,
): ContainerRuntime {
  const runtime = containerRuntimeFor(platform, homeId, paths);
  if (platform !== "linux") return runtime;
  return {
    ...runtime,
    preflight(live) {
      const capability = runtime.preflight(live);
      if (!capability.available) return capability; // 最初に落ちた前提の文だけを出す
      // 前提が成立していれば `0::` 行は読める
      const systemdUnit = basename(readBoardCgroup(paths) ?? "");
      if (systemdUnit.endsWith(".service")) return capability;
      return unavailable(
        `the board runs in ${systemdUnit}, not in a systemd service — a scope or a login session has no supervisor ` +
          "that kills the board's containers when the board dies, so its workers would outlive it. " +
          "Restart the board as a systemd service (on a Mac: scripts/vm-board.sh). " +
          "This check cannot pass within the same board process, so answer this question from the restarted board",
      );
    },
  };
}

const unavailable = (reason: string): ContainerRuntimeCapability => ({ available: false, reason });

/** contract suite を通る容器機構が無い platform の fail-closed な機構。darwin は
 *  #465 で process group を測って不合格(setsid で離脱した孫が見えない)、他の
 *  platform は未実測 — どちらも「弱い回収へ黙って落ちない」の同じ答えになる。
 *  darwin にだけ道の続き(ADR 0100: Mac の盤面は Linux VM の中で動く)があるので、
 *  そこだけ理由文が手順書を名指す。
 *  preflight が pickup を止めるので `create` は呼ばれない — 呼ばれたなら配線が
 *  壊れている。 */
function unmeasuredContainerRuntime(platform: NodeJS.Platform): ContainerRuntime {
  const capability = unavailable(
    `no container mechanism on platform "${platform}" passes the container contract — ` +
      "worker pickup and Board calls stay stopped here" +
      (platform === "darwin"
        ? ". On a Mac the board runs inside a Linux VM instead — see docs/mac-first-boot.md"
        : ""),
  );
  return {
    preflight: () => capability,
    create: () => {
      throw new Error(`no container mechanism on platform "${platform}"`);
    },
    allotment: () => {
      throw new Error(`no container mechanism on platform "${platform}"`);
    },
    boardCallLimit: () => {
      throw new Error(`no container mechanism on platform "${platform}"`);
    },
  };
}

/** 容器の cgroup ディレクトリ名の頭。前提検査の残骸掃除がこの頭で自分の家の
 *  ものだけを見分けるので、別の家の盤面と cgroup を共有していても掃除は自分の分に
 *  留まる(ADR 0436 決定6)。 */
const containerPrefix = (homeId: string): string => `container-${homeId}-`;

/** 盤面自身の process が居る葉と、全容器の親。どちらも盤面の cgroup の直下にある
 *  兄弟で、容器の親に worker の取り分を書く(ADR 0477 決定2)。 */
const BOARD_LEAF = "board-processes";
const CONTAINERS = "containers";

const selfCgroup = (paths: HostPaths): string => join(paths.proc, "self/cgroup");

/** 盤面の cgroup(盤面を起こした systemd unit のもの)のディレクトリ。cgroup v2 の統一階層は
 *  `/proc/self/cgroup` の `0::` 行1本で表される(v1 / hybrid にはこの行が無い)。
 *  前提検査が盤面を葉へ移した後はこの行が葉を指すので、その親に読み替える。 */
function readBoardCgroup(paths: HostPaths): string | undefined {
  const raw = tryRead("boardCgroup", () => readFileSync(selfCgroup(paths), "utf8"));
  if (!raw.ok) return undefined;
  const line = raw.value.split("\n").find((l) => l.startsWith("0::"));
  if (line === undefined) return undefined;
  const cgroup = join(paths.mount, line.slice(3).trim());
  return basename(cgroup) === BOARD_LEAF ? dirname(cgroup) : cgroup;
}

/** 容器が**空である**ことの観測。読めなければ「空ではない」— 観測できなかった
 *  ことを空と数えない(ADR 0099 決定3)。 */
function isEmpty(dir: string): boolean {
  const events = tryRead("containerEmpty", () => readFileSync(join(dir, "cgroup.events"), "utf8"));
  return events.ok && /^populated 0$/m.test(events.value);
}

const enableControllers = (dir: string): void => writeFileSync(join(dir, "cgroup.subtree_control"), "+memory +pids");

/** 有効化の撃ち直しの間隔と回数。合わせて約2秒で諦める。 */
const ENABLE_RETRY_MS = 5;
const ENABLE_ATTEMPTS = 400;

/** 盤面の cgroup に居る process を全部葉へ移し、controller を有効にする。EBUSY の間だけ、移すところからやり直す:
 *  途中で fork された process が残ることも、終わりかけの process が一覧から消えた後もしばらく cgroup を塞ぐことも
 *  あり(どちらも盤面の起動中に実測した、#4474)、移し終えたことを一覧からは読めない。 */
function moveBoardToLeaf(own: string): void {
  for (let attempt = 1; ; attempt++) {
    for (const pid of readFileSync(join(own, "cgroup.procs"), "utf8").split("\n").filter(Boolean)) {
      try {
        appendFileSync(join(own, BOARD_LEAF, "cgroup.procs"), `${pid}\n`); // kernel は1回の書き込みで1つだけ受ける
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; // 読んだ後に終わった process
      }
    }
    try {
      enableControllers(own);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EBUSY" || attempt === ENABLE_ATTEMPTS) throw err;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ENABLE_RETRY_MS); // 前提検査は同期
  }
}

/** 取り分か、盤面の sandbox の上限を、cgroup の上限として書く。書けなければ投げる —— 弱い縛りへ黙って落ちない(ADR 0477 決定7)。 */
function writeLimits(dir: string, { memory, pids }: Amounts): void {
  writeFileSync(join(dir, "memory.max"), String(memory));
  writeFileSync(join(dir, "pids.max"), String(pids));
}

/** Linux の容器機構: 単位1つごとの cgroup v2。取り分を縛るので memory と pids の controller を有効にする
 *  (ADR 0477 決定3)。cgroup v2 の "no internal processes" 規則は process の居る cgroup での有効化を拒むので、
 *  前提検査が盤面自身の process を先に葉へ移す。 */
function cgroupContainerRuntime(homeId: string, paths: HostPaths): ContainerRuntime {
  const prefix = containerPrefix(homeId);
  // 盤面の cgroup は process の生存中に変わらないので、読めた答えは持ち回す
  let own: string | undefined;
  const boardCgroup = (): string | undefined => (own ??= readBoardCgroup(paths));
  /** 最後に書けた取り分。前提検査が一度も通っていない間は無く、容器も作れない。 */
  let allotments: Allotments | undefined;
  const derived = (): Allotments => {
    // preflight が成立していれば起こらない(不成立なら pickup が止まっている)
    if (allotments === undefined) throw new Error("the container preflight has not passed in this process, so no container can be limited");
    return allotments;
  };
  return {
    preflight(live = new Set<string>()): ContainerRuntimeCapability {
      if (!existsSync(join(paths.mount, "cgroup.controllers"))) {
        return unavailable(
          `cgroup v2 is not mounted at ${paths.mount} (no cgroup.controllers there) — ` +
            "the container mechanism needs the unified cgroup v2 hierarchy",
        );
      }
      const own = boardCgroup();
      if (own === undefined) {
        return unavailable(
          `the board's own cgroup could not be read from ${selfCgroup(paths)} (no "0::" line) — ` +
            "the board must run under a cgroup v2 hierarchy, not a v1 or hybrid one",
        );
      }
      // 再起動境界(#463): 帳簿は in-memory なので、前回の run の容器が populated の
      // まま残っていたら「回収済み観測の不成立」が再起動をまたいで残っている。空の
      // 残骸は掃除して進み、populated な残骸は pickup を止める(fail-closed)。稼働中に
      // 読み直されるときは、帳簿にある id の容器は残骸ではない。
      const parent = join(own, CONTAINERS);
      for (const dir of leftoverContainers(parent, prefix, live)) {
        if (!isEmpty(dir)) {
          return unavailable(
            `a container from a previous run of the board is still populated: ${dir} — ` +
              "its processes were never reclaimed and would share this host with the next worker session or Board call. " +
              `Kill what is left in it (echo 1 > ${dir}/cgroup.kill), then start the board again`,
          );
        }
        removeEmptyCgroup(dir); // 空の容器が消せないのは掃除の失敗であって封じ込めの失敗ではない
      }
      const probe = join(parent, `${prefix}preflight`);
      const created = tryRead("containerCreation", () => {
        for (const dir of [join(own, BOARD_LEAF), parent]) if (!existsSync(dir)) mkdirSync(dir);
        mkdirSync(probe);
        rmdirSync(probe);
      });
      if (!created.ok) {
        return unavailable(
          `the board cannot create containers under its own cgroup ${own} ` +
            `(${(created.reason as Error).message}) — run the board under a systemd unit with ` +
            "Delegate=yes so that the cgroup subtree belongs to it",
        );
      }
      const share = tryRead("workerShare", (): Allotments | ContainerRuntimeCapability => {
        const delegated = readFileSync(join(own, "cgroup.controllers"), "utf8").trim().split(/\s+/);
        const missing = ["memory", "pids"].filter((controller) => !delegated.includes(controller));
        if (missing.length > 0) {
          return unavailable(
            `the ${missing.join(" and ")} cgroup controller is not delegated to the board's own cgroup ${own}, ` +
              "so the board cannot limit what its workers use — run the board under a systemd unit with Delegate=yes" +
              (missing.includes("memory")
                ? ". Raspberry Pi OS boots with the memory controller off: add cgroup_enable=memory to the kernel command line and reboot"
                : ""),
          );
        }
        return allotmentsFrom(readHostSize(paths, own));
      });
      if (!share.ok) return unavailable(`the board cannot derive its workers' share of this host: ${(share.reason as Error).message}`);
      const next = share.value;
      if ("available" in next) return next;
      // 読み直しのたびに通る。同じ値の書き直しは稼働中の容器に何も起こさない
      const limited = tryRead("workerShare", () => {
        moveBoardToLeaf(own);
        writeLimits(parent, next.worker);
        // memory.max は swap を縛らないので、swap のあるホストでは取り分の外へあふれる。親の 0 は全容器に効く。
        // swap の会計が無い kernel にはこのファイルも無い
        const swap = join(parent, "memory.swap.max");
        if (existsSync(swap)) writeFileSync(swap, "0");
        enableControllers(parent);
      });
      if (!limited.ok) {
        return unavailable(
          `the board cannot limit memory and processes under its own cgroup ${own} ` +
            `(${(limited.reason as Error).message}) — restart the board under a systemd unit with Delegate=yes, ` +
            "so that it may move its own processes and write memory.max and pids.max there",
        );
      }
      allotments = next;
      return { available: true };
    },
    create: (id, unit) => {
      const { [unit]: limits, board_sandbox } = derived();
      const dir = join(boardCgroup()!, CONTAINERS, prefix + id);
      mkdirSync(join(dir, UNIT_LEAF), { recursive: true });
      // 中へ spawn する口を渡す前に書く。書けずに投げた後の空の容器は、次の前提検査が残骸として掃く
      writeLimits(dir, limits);
      enableControllers(dir);
      return containerAt(dir, unit, limits, board_sandbox);
    },
    allotment: (unit) => derived()[unit],
    boardCallLimit: () => derived().board_call_limit,
  };
}

/** 容器へ入ってから exec する wrapper。`$0` が容器の `cgroup.procs`、`$@` が
 *  本来の command と引数である(`sh -c script name args...` の POSIX の形)。
 *
 *  **順序が要点**: spawn したあとに親が子の PID を移すのでは、子が移される前に
 *  fork した孫が容器の外に残る。自分自身を入れてから exec すれば、その process が
 *  作る子孫は最初から全部容器の中に生まれる。引数配列で渡すので shell を経由した
 *  文字列結合は無く、command も引数も引用の必要が無い。 */
const ENTER_AND_EXEC = 'echo $$ > "$0" && exec "$@"';

/** 容器の中の2つの cgroup: 単位の process が居る葉と、盤面の sandbox だけが入るもの(ADR 0556 決定1)。単位の process が容器に直接居ると、kernel は
 *  中に上限を付けさせない(EBUSY、#5842 の実測1)。どちらが使った量も容器の取り分に数えられる。 */
const UNIT_LEAF = "unit-processes";
const INNER = "board-sandbox";

/** 空の cgroup を、中の cgroup ごと消す。 */
function removeEmptyCgroup(dir: string): void {
  try {
    for (const child of [join(dir, UNIT_LEAF), join(dir, INNER)]) if (existsSync(child)) rmdirSync(child);
    rmdirSync(dir);
  } catch (err) {
    settleFailure("quietHand", err, QUIETLY);
  }
}

/** cgroup 1つの、入り方・直の子の数え・強制回収・空の観測。容器と、その中の盤面の sandbox の cgroup が同じこれで動く。process は `home`(`dir` か、
 *  その中の葉)に入る。`beforeEmpty` は空を観測してから cgroup を消すまでの間に走る。 */
function reclaimable(dir: string, home: string, beforeEmpty: () => void) {
  let markEmpty!: () => void;
  const reclaimed = new Promise<void>((resolve) => {
    markEmpty = () => {
      beforeEmpty();
      resolve();
      // 空の容器は残さない(populated 0 なら rmdir できる)。消せなくても封じ込めは終わっている。次の boot の前提検査が掃き直す
      removeEmptyCgroup(dir);
    };
  });

  /** 空の観測を張る。`cgroup.events` の変更 signal(cgroupfs は populated が
   *  変わると inotify を撃つ)+ 張った直後の1回読みで、**一回限りの process scan を
   *  使わない**(ADR 0099 決定3)。監視を張れなければ空は観測できないまま —
   *  reclaimed は未解決で回収 timeout へ落ち、Containment quarantine が門になる。 */
  let armed = false;
  const armEmptyWatch = (): void => {
    if (armed) return;
    armed = true;
    // 監視が張れない = 空を観測できない(fail-closed の側)
    tryRead("containerEmpty", () => {
      const watcher = watch(join(dir, "cgroup.events"), () => {
        if (!isEmpty(dir)) return;
        watcher.close();
        markEmpty();
      });
      // 監視を張ってから読む — 張る前に空になっていた場合をこの初回読みが拾う
      if (isEmpty(dir)) {
        watcher.close();
        markEmpty();
      }
    });
  };

  // 容器へ入ってから exec する command と argv。stream も pty も、入り方はここ1箇所で被せる。
  const entering = (command: string, args: string[]): [string, string[]] => [
    "/bin/sh",
    ["-c", ENTER_AND_EXEC, join(home, "cgroup.procs"), command, ...args],
  ];

  let live = 0;
  /** 直の子1つを数え、その終わりを数える関数を返す。直の子が終わるまで待ってから
   *  空を観測しにいく: wrapper は容器へ入ってから exec するので、子の exit の時点で
   *  容器に残っているのは子孫だけであり、そこで読んだ populated 0 は本当の空である
   *  (空の cgroup は自分を再び埋められない)。生まれたての容器を spawn 前に読むと、
   *  まだ誰も入っていないことを「回収済み」と読み違える。pty の子も数える —— 数えない
   *  と force が wrapper の入場前の populated 0 を空と読む。 */
  const track = (): (() => void) => {
    live++;
    let counted = false;
    return () => {
      if (counted) return;
      counted = true;
      if (--live === 0) armEmptyWatch();
    };
  };

  const spawn: ContainerSpawn = (command, args, opts) => {
    const child = defaultSpawn(...entering(command, args), opts);
    finishWith(child, track());
    return child;
  };

  return {
    entering,
    track,
    spawn,
    forceReclaim: () => {
      try {
        writeFileSync(join(dir, "cgroup.kill"), "1");
      } catch (err) {
        settleFailure("quietHand", err, QUIETLY); // 既に消えた容器への force は no-op(空の観測が先に届いている)
      }
      // 空の容器(spawn 前 / 既に全員 exit 済み)への force は、その場が空である。
      // 生きている子が居るなら読みにいかない — wrapper が容器へ入る前の
      // populated 0 を空と読むのは、送達を回収と数えることそのものだからである。
      //
      // shortcut: その window に force が届いた process は kill をすり抜けるが、
      // すり抜けた側は exit しないので空も観測されず、回収 timeout → Containment
      // quarantine に落ちる(fail-closed)。塞ぐには入場の完了を待つ同期が要り、
      // force は pickup から数十分後なのでこの窓は実質空である。盤面の sandbox は session の途中で起きるので、`BoardSandboxes` が
      // 起き終えた時に撃ち直す。
      if (live === 0) armEmptyWatch();
    },
    reclaimed,
  };
}

/** 直の子の終わりを `finish` で数える。 */
function finishWith(child: ContainedProcess, finish: () => void): void {
  child.on("exit", finish);
  // spawn そのものが失敗した process は生まれていない = 容器は空
  child.on("error", (err: NodeJS.ErrnoException) =>
    settleFailure("containedProcessError", err, {
      countNeverSpawned: () => {
        if (isSpawnFailure(err)) finish();
      },
    }));
}

/** 空になった cgroup の最後の読み。数は cgroup と一緒に消えるので、消す前に読む —— 丸ごと OOM で殺されたものの当たりはここでしか見えない。 */
const lastRead = (limit: ReturnType<typeof watchLimits>) => () => {
  limit.check();
  limit.close();
};

function containerAt(dir: string, unit: ContainerUnit, limits: Amounts, innerLimits: Amounts): ProcessContainer {
  const home = join(dir, UNIT_LEAF);
  let onHit: (hit: AllotmentHit) => void = () => {};
  const allotment = watchLimits(dir, home, limits, (resource) => onHit({ unit, resource, amount: limits[resource] }));
  const { entering, track, spawn, forceReclaim, reclaimed } = reclaimable(dir, home, lastRead(allotment));

  return {
    spawn: (command, args, opts) => {
      allotment.arm();
      return spawn(command, args, opts);
    },
    spawnPty: (launch, command, args, opts) => {
      allotment.arm();
      // launch が投げたら(node-pty の spawn-helper に実行ビットが無い等)数えない —— 何も生まれていない
      const proc = launch(...entering(command, args), opts);
      proc.onExit(track());
      return proc;
    },
    forceReclaim,
    processes: () => listProcesses(join(home, "cgroup.procs")),
    reclaimed,
    onAllotmentHit: (listener) => {
      onHit = listener;
    },
    checkAllotment: allotment.check,
    openInner: () => {
      const innerDir = join(dir, INNER);
      mkdirSync(innerDir, { recursive: true });
      writeLimits(innerDir, innerLimits);
      // メモリが尽きたら丸ごと消える —— 一部だけ殺されると、残りが壊れたまま続く(#5842 の実測1)
      writeFileSync(join(innerDir, "memory.oom.group"), "1");
      let onLimit: (hit: BoardSandboxLimitHit) => void = () => {};
      const limit = watchLimits(innerDir, innerDir, innerLimits, (resource) => onLimit({ resource, amount: innerLimits[resource] }));
      const inner = reclaimable(innerDir, innerDir, lastRead(limit));
      void reclaimed.then(limit.close);
      return {
        spawn: (command, args, opts) => {
          limit.arm();
          const child = inner.spawn(command, args, opts);
          finishWith(child, track()); // 中へ入る前の子が居る間、外の容器も空と読まない
          return child;
        },
        forceReclaim: inner.forceReclaim,
        // 外が先に空を観測すると、中の cgroup は外と一緒に消え、中の監視は答えない
        reclaimed: Promise.race([inner.reclaimed, reclaimed]),
        onLimitHit: (listener) => {
          onLimit = listener;
        },
        checkLimit: limit.check,
      };
    },
  };
}

/** 回収できないメモリ(anon + shmem)がこの割合に届いた容器で上限に届けば、取り分に当たったと読む。 */
const UNRECLAIMABLE_PERCENT = 90;

/** cgroup が自分の上限に当たったことの観測(ADR 0477 決定6)。`.local` の無いファイルは中の cgroup の当たりも数えるので、`*.local` で読む ——
 *  盤面の sandbox の当たりは session の取り分の当たりではない(ADR 0556 決定2)。`oom_kill` は親の cgroup やホストのメモリ不足でも増えるので、
 *  この cgroup の上限で起きた `oom` と合わせて読む。殺された process は中の葉に居るので、`oom_kill` だけは中の分も数えるほうで読む。
 *  `max` は page cache が回収されるだけでも増え、`oom_kill` は殺されずに止まりかけたまま続く session では増えないので、`max` は増えた時点の
 *  回収できないメモリと合わせて読む(実測の表は #4475 のコメント 7884997013)。当たりは1度だけ知らせる。
 *  `pids.events.local` の無い kernel(Raspberry Pi の 6.6 など)の `pids.events` は、fork に失敗した process の居る cgroup で数えるので、`home` の
 *  ほうを読む(kernel の文書の読みで、実機では測っていない)。そこでは、盤面の sandbox の中の fork が session の取り分に断られても、盤面の sandbox 自身の
 *  上限の当たりと読む。 */
function watchLimits(dir: string, home: string, limits: Amounts, onHit: (resource: keyof Amounts) => void) {
  const watchers: FSWatcher[] = [];
  let hit = false;
  let maxSeen = 0;
  const memoryEvents = join(dir, "memory.events");
  const pidsEvents = (): string => {
    const local = join(dir, "pids.events.local");
    return existsSync(local) ? local : join(home, "pids.events");
  };
  const counts = (file: string) => {
    const text = readFileSync(file, "utf8");
    return (key: string) => Number(new RegExp(`^${key} (\\d+)$`, "m").exec(text)?.[1] ?? 0);
  };
  const read = (): keyof Amounts | undefined => {
    const memory = counts(join(dir, "memory.events.local"));
    if (memory("oom") > 0 && counts(memoryEvents)("oom_kill") > 0) return "memory";
    if (memory("max") > maxSeen) {
      maxSeen = memory("max");
      const stat = counts(join(dir, "memory.stat"));
      if ((stat("anon") + stat("shmem")) * 100 >= limits.memory * UNRECLAIMABLE_PERCENT) return "memory";
    }
    return counts(pidsEvents())("max") > 0 ? "pids" : undefined;
  };
  const close = (): void => {
    for (const watcher of watchers.splice(0)) watcher.close();
  };
  const check = (): void => {
    if (hit) return;
    const reached = tryRead("allotmentCounts", read);
    // 読めないのは、もう消えた cgroup。読めないことを当たったとは言わない —— 人間には session の exit の failure question が、盤面の sandbox なら
    // worker に process の終わり方が届く
    if (!reached.ok || reached.value === undefined) return;
    hit = true;
    close();
    onHit(reached.value);
  };
  /** 最初の spawn の前に張る。張れなければ signal は届かず、exit の決定と容器を消す直前の読みだけが当たりを拾う。 */
  const arm = (): void => {
    if (hit || watchers.length > 0) return;
    try {
      for (const file of [memoryEvents, pidsEvents()]) watchers.push(watch(file, check));
    } catch (err) {
      settleFailure("quietHand", err, QUIETLY);
    }
  };
  return { arm, check, close };
}

/** 容器の中の process の一覧(ADR 0452 決定2)。`cgroup.procs` と `/proc/<pid>` から読む一回限りの scan。読む間に消えた
 *  process(ENOENT / ESRCH)と、cmdline が空の process(zombie・exit の途中)は居ないものとする。ほかの読みの失敗は投げる。
 *  environ だけは読めなくても(dumpable でない process の EACCES)起点が分からないだけなので、鍵を欠いて続ける。 */
function listProcesses(procsFile: string): ContainerProcess[] {
  const gone = (err: unknown) => ["ENOENT", "ESRCH"].includes((err as NodeJS.ErrnoException).code ?? "");
  return readFileSync(procsFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((pid): ContainerProcess[] => {
      let status: string;
      let argv: string[];
      try {
        status = readFileSync(`/proc/${pid}/status`, "utf8");
        argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      } catch (err) {
        if (gone(err)) return [];
        throw err;
      }
      if (argv.length === 0) return [];
      const env: ContainerProcess["env"] = {};
      try {
        const vars = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        for (const key of ["CODEX_THREAD_ID", "CODEX_SESSION_ID"] as const) {
          const found = vars.find((v) => v.startsWith(`${key}=`));
          if (found !== undefined) env[key] = found.slice(key.length + 1);
        }
      } catch (err) {
        if (gone(err)) return [];
      }
      const ppid = /^PPid:\s+(\d+)/m.exec(status)?.[1];
      // 親の分からない行は sandbox の下かを判じられない —— 読みの失敗として投げる
      if (ppid === undefined) throw new Error(`/proc/${pid}/status has no PPid line`);
      return [{ pid: Number(pid), ppid: Number(ppid), argv, env }];
    });
}

function leftoverContainers(parent: string, prefix: string, live: ReadonlySet<string>): string[] {
  const left = tryRead("leftoverContainers", () =>
    readdirSync(parent, { withFileTypes: true })
      .filter(
        (e) =>
          e.isDirectory() &&
          e.name.startsWith(prefix) &&
          !live.has(e.name.slice(prefix.length)),
      )
      .map((e) => join(parent, e.name)));
  return left.ok ? left.value : []; // 容器の親がまだ無いか読めない —— 読めないことは、下の mkdir も落ちるときだけ不成立になる(#5128)
}
