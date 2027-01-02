import { mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { sendInput } from "./child-stream.js";
import type { Clock } from "./clock.js";
import type { ContainmentCapability } from "./containment.js";
import type { AllotmentHit, ContainedProcess, ProcessContainer, ProcessContainers, PtyFn, PtyProcess } from "./process-container.js";
import type { Harness } from "./registry.js";
import { removeTree } from "./remove-tree.js";
import { type Failure, loggedAs, settleFailure, tryReadAsync } from "./unattended-failure.js";
import { retriedOnce } from "./unobserved.js";

/** Claude の Board call の姿勢(ADR 0341 決定1): CLI が設定のどの層を読み、何を起動するか。値ごとのフラグは
 *  Claude の adapter(`claudeBoardCallSpec`)だけが導く(ADR 0341 決定2)。 */
export type ClaudeBoardCallPosture = "answer" | "worker-shaped" | "ambient";

declare const claudeBoardCallBrand: unique symbol;
/** `claudeBoardCallSpec` だけが付ける印: 姿勢を書いた literal では Claude の注文にならない —— 姿勢のフラグを導く
 *  入口を迂回させない(ADR 0341 決定2)。型だけの印で、実行時の値は無い。 */
export type ClaudeBoardCallBrand = { readonly [claudeBoardCallBrand]: true };

/** 1回の Board call の注文(ADR 0136 決定4)。「何を・どの cwd で・どの env で
 *  起こすか」と「時間上限」「結果をいつ返すか」だけを言い、容器・force・観測の
 *  順序は口の中にある。Claude の注文は姿勢を必須で名指す —— 口はそれを読まない(ADR 0341 決定1・2)。 */
export type BoardCallSpec = BoardCallOrder &
  ((ClaudeBoardCallBrand & { harness: "claude-code"; posture: ClaudeBoardCallPosture }) | { harness: Exclude<Harness, "claude-code"> });

interface BoardCallOrder {
  /** 呼び出しの種類。回収済み観測が不成立になったときの確認 question から
   *  「原因が worker なのか、どの probe なのか」が読める唯一の手掛かりなので、
   *  人間がその文面で読んで分かる綴りにする(例: "skill enumeration")。 */
  kind: string;
  /** どの Harness の CLI を起こすか。口は起動の前にこの Harness の CLI の版を読んで
   *  固定の版と比べる(ADR 0186 決定3)。 */
  harness: Harness;
  /** 版の門を外す印。立てるのは封じ込めの probe(ツール面の probe)だけ —— 版が戻ったことを
   *  確かめる手段がそれだからである(ADR 0186 決定3)。 */
  bypassVersionGate?: true;
  command: string;
  args: string[];
  cwd: string;
  /** Board call の env(ADR 0044 決定3)。差分ではなく完全形 —— 口が足すのは、worker の区画の下を指さない注文の `TMPDIR` だけ。 */
  env: NodeJS.ProcessEnv;
  /** 時間上限。**省略できない**(ADR 0136 決定4): 上限の無い呼び出しは force を
   *  撃つ契機を持たず、容器に入れても populated のまま残りうる。役は詰まりの検知で
   *  あって通常の遅延を縛ることではない —— 切りすぎた上限は呼び出しを失敗側へ倒す
   *  ので、値は冷えた CLI の起動込みの遅い側に広く取る。 */
  limitMs: number;
  /** 結果を回収済み観測のあとに返すか。既定は root の出力の読み切りで返す(ADR 0201)—— 答えの
   *  正しさは残存の有無で変わらない。true にするのは workspace を cwd にする
   *  呼び出しだけで、その workspace で次に起きる worker と残存を同居させない
   *  ために門を1つ手前に置く(ADR 0136 決定5)。姿勢が workspace の MCP server を閉じても門は残す ——
   *  閉じたのは宣言で、床は容器である(ADR 0341 決定5)。 */
  awaitReclaimed?: boolean;
  /** stdin を開けたまま渡すか。既定は閉じる。応答が揃うまで EOF を送れない
   *  呼び出し(App Server、#706)だけが opt-in する。 */
  stdin?: "pipe";
  /** One complete prompt, followed by EOF (ADR 0326). */
  input?: string;
}

/** pty で起こす呼び出し(usage TUI、ADR 0136 決定8)。pty を起こすのは `launch` で、
 *  容器はその command に入り方を被せる。`read` は `PtyProcess` を受け取る。 */
export type PtyBoardCallSpec = BoardCallSpec & {
  pty: { launch: PtyFn; cols: number; rows: number };
};

/** 呼び出し1回。`read` は spawn 直後に呼ばれ、「今までに観測した答え」を返す
 *  関数を渡す —— 口はそれを root の出力の読み切り(stream の close。pty は exit)のあとに
 *  1度だけ、その exit code を添えて呼ぶ。答えの形(stream か1つの文字列か)は呼び出し側の話なので口は知らない。
 *
 *  `read` の2つ目の引数 `done` は「呼び手はもう終わった —— 今 force を撃て」で、
 *  root の exit と同じく読み手の答えで決着する(exit code は null —— pty の exit も同じ)。root が合図に
 *  応じないときの teardown の底である(ADR 0136 決定8)。
 *
 *  null は fail-closed の結果である: 機構前提の不成立・上限到達・spawn 失敗・
 *  回収済み観測を待つ呼び出しでの回収 timeout のどれでも、呼び出し側は今日と
 *  同じ「観測できなかった / 失敗」を受け取る(ADR 0136 決定7)。 */
export interface BoardCall {
  // pty を先に置く: overload は上から選ばれ、PtyBoardCallSpec は BoardCallSpec にも当てはまる
  <T>(
    spec: PtyBoardCallSpec,
    read: (proc: PtyProcess, done: () => void) => (exitCode: number | null) => T | null,
  ): Promise<T | null>;
  <T>(
    spec: BoardCallSpec,
    read: (proc: ContainedProcess, done: () => void) => (exitCode: number | null) => T | null,
  ): Promise<T | null>;
  inArea: InArea;
}

/** Board call の使い捨ての置き場(neutral cwd、CLI の config dir、Codex の空の HOME など)を worker の区画に作り、実体の綴りで `use` に
 *  渡す(ADR 0477 決定4)。消すのは `use` が決着した後 —— CLI はそれまでその中で走っている。前提検査が不成立か区画が尽きていれば
 *  null で、呼び手は Board call が答えを返さなかったときと同じく扱う(ADR 0136 決定7)。 */
export type InArea = <T>(prefix: string, use: (dir: string) => Promise<T>) => Promise<T | null>;

/** `inArea` の null を理由の文にする呼び手の共有の句。 */
export const NO_PLACE_IN_AREA = "the board has nowhere to run it — the container or worker area check failed, or the worker area is full";

/** 1回の呼び出しの出力。stdout / stderr を1つの文字列として読み切る呼び出し
 *  (答えを取りに行く呼び出しと、答えの JSON を読む probe)が共有する読み手の形。 */
export interface CallOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** `read` の実装の1つ: stdout / stderr を全部ためて、exit code と一緒に返す。
 *  utf8 で decode するのは chunk 境界で多バイト文字が割れないため(翻訳の答えは日本語)。 */
export function readOutput(proc: ContainedProcess): (exitCode: number | null) => CallOutput {
  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  proc.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  return (exitCode) => ({ exitCode, stdout, stderr });
}

/** 口そのもの。`pendingReclaim` は Containment quarantine の回答受理側
 *  (human-verbs)・pickup の門・読み口(ADR 0347 決定3)が読み、watchdog のものと
 *  並べて合成される —— 未回収の容器は worker session のものだけとは限らない。
 *  受理側の `acceptReclaimed` は持たない: 解放するものを持つのは slot を握る
 *  worker session だけである。 */
/** worker session の容器で撃つ注文: Board call の注文から、版の門のための欄を外したもの。 */
export type WorkerSessionOrder = Omit<BoardCallOrder, "harness" | "bypassVersionGate">;

export interface BoardCalls {
  call: BoardCall;
  /** ADR 0519 決定5: 注文を worker session の容器(worker の取り分)で1回撃つ。盤面は使わない —— 版上げの適合試験のテスト一式の行が、worker が
   *  テストを走らせるのと同じ取り分で撃つための口。版の門と Board call の場所は取らず、
   *  容器・上限・force・回収の観測は Board call と同じ loop を通る。 */
  inWorkerSession: <T>(spec: WorkerSessionOrder, read: (proc: ContainedProcess, done: () => void) => (exitCode: number | null) => T | null) => Promise<T | null>;
  /** 強制回収を撃った容器 `id` が回収 timeout まで空にならなければ、Board call のものと同じく、帳簿に載せて Containment quarantine へ落とす(ADR 0136
   *  決定6)。Board call でない使い捨ての容器が使う。`what` は容器を名乗る句。 */
  watchReclaim: (id: string, what: string) => void;
  /** まだ空を観測できていない、Board call か `watchReclaim` の容器を名乗る一句、無ければ undefined。 */
  pendingReclaim: () => string | undefined;
}

/** 容器 id の頭。**task id と衝突させない**: `ProcessContainers.open` は既知の
 *  id に既存の容器を返すので、task id で開けば probe が worker の容器の中に入る
 *  —— ADR 0136 決定3 が置かないと決めた例外そのものになる。 */
const BOARD_CALL_PREFIX = "board-call-";

export function createBoardCalls(deps: {
  containers: ProcessContainers;
  clock: Clock;
  /** 強制回収から回収済み観測までの上限。watchdog と同じ既定を使う(ADR 0136)。 */
  reclaimTimeout: number;
  /** 帳簿に載った容器が空になったときの pickup の契機(ADR 0347 決定3)。 */
  pollNow: () => void;
  /** 回収済み観測の不成立を盤面へ返す口。配線先は Containment quarantine で、
   *  worker session の回収失敗と同じ経路である(新しい quarantine 族は立てない
   *  —— ADR 0136 決定6)。 */
  onReclaimTimeout: (reason: string) => void;
  /** Harness の CLI の版の検査(ADR 0186 決定3)。口は呼び出しのたびにこれを呼ぶ ——
   *  封じ込めの検査が最後に観測した版を使い回すと、pickup の無い間の人間の手による更新を
   *  見逃す。版の読みは口の中で spawn せず、合成側が注入する。 */
  checkCliVersion: (harness: Harness) => Promise<ContainmentCapability>;
  /** 版が一致しないか読めずに断ったことを盤面へ返す口。`unobservable` は版の読みが2回とも答えを出さなかったこと(ADR 0537 決定8)。配線先は
   *  その Harness の封じ込めの隔離である。 */
  onCliVersionRefused: (harness: Harness, reason: string, unobservable: boolean) => void;
  /** 取り分に当たった呼び出しを盤面へ返す口(ADR 0477 決定6)。1回の呼び出しにつき1度だけで、結果が呼び手に届くより先に撃つ。`who` は呼び出しを名乗る句。 */
  onAllotmentHit: (hit: AllotmentHit, who: string) => void;
}): BoardCalls {
  let counter = 0;
  /** 回収 timeout まで空を観測できなかった容器 id → 容器を名乗る句。 */
  const unreclaimed = new Map<string, string>();

  /** 場所を占めている呼び出しの数と、空きを待つ呼び出し(ADR 0477 決定2)。翻訳の client が30秒で諦める(ADR 0063 決定2)のと
   *  違って待ちに時間切れは無い —— 待たされた呼び出しは遅れるだけで失敗しない。 */
  let running = 0;
  const waiting: Array<() => void> = [];
  /** 空いた場所を先頭から渡す。上限は毎回読む —— 待っている間に前提検査が導き直すことがある。 */
  const admit = (): void => {
    while (waiting.length > 0 && running < deps.containers.boardCallLimit()) {
      running++;
      waiting.shift()!();
    }
  };
  const leave = (): void => {
    running--;
    admit();
  };
  /** 場所を1つ取る。答えは待たされたか。 */
  const enter = (): Promise<boolean> =>
    new Promise((resolve) => {
      let waited = false;
      waiting.push(() => resolve(waited));
      admit();
      waited = true;
    });

  const subject = (kind: string): string => `the container for the ${kind} Board call`;

  /** 強制回収を撃ったあと、空の観測を回収 timeout まで待つ。true = 空を観測した。
   *  **副作用を持たない**: 報告は下の `report` が別に撃つ —— 報告が投げたときに
   *  口の契約(null = fail-closed)まで一緒に壊れないためである。 */
  async function awaitEmpty(id: string): Promise<boolean> {
    let cancel!: () => void;
    const observed = await Promise.race([
      deps.containers.reclaimed(id).then(() => true),
      new Promise<boolean>((resolve) => {
        cancel = deps.clock.setTimeout(() => {
          resolve(false);
        }, deps.reclaimTimeout);
      }),
    ]);
    cancel();
    return observed;
  }

  /** 空を観測できなかったことの報告。帳簿を置き契機を張ってから撃つので、報告が投げても
   *  その2つは残る(ADR 0347 決定2・3)。結果の promise とは別に撃つので、
   *  `onReclaimTimeout` が投げたときの上がり方は結果の待ち方(既定 / 回収済み観測)に
   *  依らず同じ —— watchdog の tick(`watchdog.ts` の `onReclaimTimeout`)と同じく
   *  盤面へ上がる。ここで握り潰すと Containment quarantine の失敗が黙って消える。 */
  function report(id: string, what: string): void {
    // ADR 0347 決定2: 帳簿は盤面の観測で、報告の書き込みより前 —— 投げた報告を撃ち直す runner が無く、ここが唯一の写しになる
    unreclaimed.set(id, what);
    // ADR 0347 決定3: 帳簿は pickup を待たせるので、容器が空になる瞬間に解ける契機を対で張る
    void deps.containers.reclaimed(id).then(() => deps.pollNow());
    // 回収を観測できない呼び出しが残りうることは ADR 0136
    deps.onReclaimTimeout(
      `${what} was force-reclaimed but never observed empty, so processes from ` +
        "it may still be running against this host and its workspaces",
    );
  }

  /** 報告が投げても口の契約(null = fail-closed)は壊さない —— 失敗は `report` と同じく結果とは別に盤面へ上げる。 */
  const reportHit = (hit: AllotmentHit, who: string): void => {
    try {
      deps.onAllotmentHit(hit, who);
    } catch (error) {
      void Promise.reject(error);
    }
  };

  /** The execution of the `boardCallPlace` stage: only a worker area that ran out answers null here (ADR 0477 決定6). */
  const placeHands = {
    nullIfAreaFull: ({ error }: Failure): null => {
      const hit = deps.containers.hitByPlaceFailure(error);
      if (!hit) throw error;
      if (hit.boardCall) reportHit(hit.boardCall, "A Board call");
      return null;
    },
  };

  /** 同時実行の場所は取らない —— `use` の中から呼ぶ Board call が取るので、取れば入れ子の呼び出しが自分を待って止まる。 */
  const inArea: InArea = async (prefix, use) => {
    if (!deps.containers.preflight().available) return null;
    let dir: string | undefined;
    try {
      dir = realpathSync(mkdtempSync(join(deps.containers.areaPath, prefix)));
      return await use(dir);
    } catch (error) {
      return settleFailure("boardCallPlace", error, placeHands);
    } finally {
      try {
        if (dir !== undefined) removeTree(dir);
      } catch (error) {
        settleFailure("loggedHand", error, loggedAs(`[board-call] could not remove ${dir}`));
      }
    }
  };

  type AnySpec = BoardCallSpec & { pty?: PtyBoardCallSpec["pty"] };
  /** 容器の loop が読む欄だけ —— Board call と worker session の口の注文の両方。 */
  type AnyOrder = WorkerSessionOrder & { pty?: PtyBoardCallSpec["pty"] };
  type AnyRead<T> = (proc: ContainedProcess & PtyProcess, done: () => void) => (exitCode: number | null) => T | null;

  const call = async <T>(spec: AnySpec, read: AnyRead<T>): Promise<T | null> => {
    // ADR 0136 決定7: 機構前提が不成立の platform では Board call を起こさない。
    // 容器なしで起こすのは ADR 0099 決定5 が禁じた「黙って弱い回収へ落ちる」形である。
    if (!deps.containers.preflight().available) return null;
    const waited = await enter();
    let opened = false;
    const open = (id: string): ProcessContainer => {
      const container = deps.containers.open(id, "board_call");
      opened = true;
      // 答えが返っても、残った process は容器が空になるまで取り分を使っている
      void container.reclaimed.then(leave);
      return container;
    };
    try {
      // 待つ前の答えは古い。版も待った後に読む(ADR 0186 決定3)
      if (waited && !deps.containers.preflight().available) return null;
      if (!spec.bypassVersionGate) {
        // 観測不能か不成立かは照合が答える(ADR 0537 追記 #5522)。照合自身が投げたら、一致とは読まず不成立にする(fail-closed、ADR 0186)
        const readVersion = async (): Promise<ContainmentCapability> => {
          const checked = await tryReadAsync("harnessCliVersion", () => deps.checkCliVersion(spec.harness));
          if (checked.ok) return checked.value;
          return {
            available: false,
            reason: `the board could not read this host's ${spec.harness} CLI version: ${String(checked.reason)}`,
          };
        };
        // ADR 0537 決定8: 版が観測不能なら1回撃ち直す
        const version = await retriedOnce(`the ${spec.harness} CLI version before a Board call`, readVersion);
        if (!version.available) {
          // 報告が投げても口の契約(null = fail-closed)は壊さない —— 失敗は `report` と同じく結果とは別に盤面へ上げる
          try {
            deps.onCliVersionRefused(spec.harness, version.reason, version.unobservable === true);
          } catch (error) {
            void Promise.reject(error);
          }
          return null;
        }
      }
      return await inAreaTemp(spec, read, open);
    } finally {
      if (!opened) leave();
    }
  };

  // ADR 0477 決定4: どの呼び出しの `TMPDIR` も区画の下を指す。自分の置き場を渡さない注文には、ここで使い捨ての dir を作る —— 渡さなければ
  // CLI は OS の既定(ホストの一時置き場)に書く。作るのは走れると決まった後 —— 待つ呼び出しと断られた呼び出しは区画に何も置かない
  const inAreaTemp = <T>(spec: AnyOrder, read: AnyRead<T>, open: (id: string) => ProcessContainer): Promise<T | null> =>
    spec.env.TMPDIR?.startsWith(`${deps.containers.areaPath}/`)
      ? run(spec, read, open)
      : inArea("tidepool-call-", (TMPDIR) => run({ ...spec, env: { ...spec.env, TMPDIR } }, read, open));

  const inWorkerSession = async <T>(spec: WorkerSessionOrder, read: (proc: ContainedProcess, done: () => void) => (exitCode: number | null) => T | null) =>
    deps.containers.preflight().available ? inAreaTemp(spec, read as AnyRead<T>, (id) => deps.containers.open(id, "worker_session")) : null;

  const run = async <T>(spec: AnyOrder, read: AnyRead<T>, open: (id: string) => ProcessContainer): Promise<T | null> => {
    const id = BOARD_CALL_PREFIX + ++counter;
    const container = open(id);
    let forcedAtExit = false;

    const finish = await new Promise<() => T | null>((resolve) => {
      let settled = false;
      let cancelLimit: () => void = () => {};
      const settle = (value: () => T | null): void => {
        if (settled) return;
        settled = true;
        cancelLimit();
        resolve(value);
      };
      // 時間上限。注入された時計で数えることが要点 —— 実時間で数えると FakeClock の
      // 前進で上限が発火しない。spawn より先に張る —— あとで張ると、先に settle した
      // 呼び出しが止められない timer を残す。
      cancelLimit = deps.clock.setTimeout(() => settle(() => null), spec.limitMs);
      let observed!: (exitCode: number | null) => T | null;
      const done = (): void => settle(() => observed(null));
      /** The execution of the `boardCallProcess` stage, shared by the ways a process fails to start or to take its input. */
      const processHands = { noAnswer: () => settle(() => null) };
      // spawn の throw だけを「何も生まれていない」と読む —— 読み手の throw まで null に畳まない
      // process が1つも生まれていない(ENOENT / PATH の誤り / pty が立たない)= 容器は空
      if (spec.pty) {
        const { launch, cols, rows } = spec.pty;
        let proc: PtyProcess;
        try {
          proc = container.spawnPty(launch, spec.command, spec.args, { cwd: spec.cwd, env: spec.env, cols, rows });
        } catch (error) {
          settleFailure("boardCallProcess", error, processHands);
          return;
        }
        observed = read(proc as ContainedProcess & PtyProcess, done);
        // pty の root の exit も stream と同じく force の契機(ADR 0109 決定4)
        proc.onExit(done);
        return;
      }
      let proc: ContainedProcess;
      try {
        proc = container.spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdin: spec.input === undefined ? spec.stdin : "pipe" });
      } catch (error) {
        settleFailure("boardCallProcess", error, processHands);
        return;
      }
      observed = read(proc as ContainedProcess & PtyProcess, done);
      if (spec.input !== undefined) sendInput(proc, spec.input, (error) => settleFailure("boardCallProcess", error, processHands));
      // ADR 0109 決定4 の形: root の exit は容器が空になった証拠ではないが、
      // 残っているものが孤児である証拠ではある。行儀のよい exit は待たない。
      // 結果は exit でなく root の出力の読み切り(close)で決着させる —— exit の時点では
      // 最後の出力がまだ届いていないことがある。読み切りの上限は時間上限(ADR 0201)で、
      // worker session の settleOnOutputClose を使わないのはこの上限がすでに張ってあるから。
      proc.on("exit", () => {
        forcedAtExit = true;
        deps.containers.forceReclaim(id);
      });
      proc.on("close", (code) => settle(() => observed(code)));
      proc.on("error", (error) => settleFailure("boardCallProcess", error, processHands));
    }).catch((error: unknown) => () => {
      // 読み手の throw は呼び手へ投げ直すが、回収は通常の経路を通す —— 容器が残ると場所が戻らない
      throw error;
    });

    let raised = false;
    const raiseHit = (): void => {
      if (raised) return;
      const hit = deps.containers.observeAllotmentHit(id);
      if (!hit) return;
      raised = true;
      reportHit(hit, `The ${spec.kind} Board call`);
    };
    // 結果を返す前に知らせる —— 呼び手は null を probe や spawn の失敗と読むので、停止が先に開いていないと question が2枚立つ(ADR 0477 決定6)
    raiseHit();
    // root の exit 以外の force の契機(上限到達・done・spawn の失敗)はここ1箇所を通る。
    // exit で撃ち済みなら撃ち直さない —— 送達は容器1つにつき1度と数える
    // (board-call-containment.test.ts)。逆順(上限到達のあとに root が exit)は2度撃つが、
    // forceReclaim は冪等なので害は無い。
    if (!forcedAtExit) deps.containers.forceReclaim(id);
    const empty = awaitEmpty(id);
    void empty.then((observed) => {
      if (!observed) report(id, subject(spec.kind));
    });
    void empty.then(raiseHit); // 決着の後、容器が空になるまでの間の当たり
    if (!spec.awaitReclaimed) return finish();
    return (await empty) ? finish() : null;
  };

  return {
    // 実装は2つの overload の和で1本 —— process の型の出し分けは spec.pty の有無だけ
    call: Object.assign(call, { inArea }) as BoardCall,
    inWorkerSession,
    watchReclaim: (id, what) =>
      void awaitEmpty(id).then((observed) => {
        if (!observed) report(id, what);
      }),
    // 容器の側を毎回読み直す(watchdog と同じ posture): 遅れて空になった容器は
    // もう保留ではないので、その場で帳簿から落とす。
    pendingReclaim: () => {
      for (const [id, what] of unreclaimed) {
        if (deps.containers.pendingReclaim(id)) return what;
        unreclaimed.delete(id);
      }
      return undefined;
    },
  };
}
