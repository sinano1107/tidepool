import { spawn as nodeSpawn } from "node:child_process";
import type { Amounts, Ingest, SessionAllotment } from "./allotments.js";
import { ranOutOfSpaceUnder, saysOutOfSpace } from "./git.js";
import type { SandboxCapability } from "./sandbox.js";
import type { AreaAmounts, WorkerArea } from "./worker-area.js";

/** 容器の中で走る1つの process の口。`ContainerSpawn` が返すもので、呼び手が
 *  stream と exit を読むために要る全部である(それ以外は容器の側の話)。 */
export interface ContainedProcess {
  stdout: NodeJS.ReadableStream;
  /** issue #125: the CLI's own failure channel (spawn-time errors, auth
   *  errors, forced terminations print here, not to stream-json) — captured so
   *  a failure always leaves evidence, alongside the stdout transcript. */
  stderr: NodeJS.ReadableStream;
  /** `stdin: "pipe"` opens input for a complete prompt + EOF, or an App Server exchange (#706 / ADR 0326). */
  stdin?: NodeJS.WritableStream | null;
  /** `fd3: "pipe"` opens a pipe the process writes to at descriptor 3, for what must not share stdout with the process's own children. */
  fd3?: NodeJS.ReadableStream;
  /** 畳み込み停止の合図の送達先。合図の選択は adapter の実装詳細であり
   *  (ADR 0099 決定1)、容器はどの signal かを知らない。返り値は合図が届いたか(exit の後は false)。 */
  kill(signal: NodeJS.Signals): boolean;
  /** issue #32: the caller's own exit observation point at the process
   *  boundary, not buried in a fake. ADR 0201: exit fires the force; the
   *  usage/cost record settles at "close" below. */
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  /** ADR 0201: root の出力の読み切り —— stdout / stderr が閉じ切った瞬間で、exit より後に来る。
   *  記録の確定点はここであって exit ではない。spawn の失敗でも "error" のあとに撃たれる。 */
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  /** issue #127: the caller's own spawn-failure observation point — a spawn()
   *  that never produces a process (ENOENT/EACCES/PATH misconfig) fires this
   *  instead of "exit". Node's ChildProcess satisfies this structurally. */
  on(event: "error", listener: (err: Error) => void): void;
}

/** The process boundary the adapter is tested at: everything vendor-specific
 *  (the claude CLI, its flags) flows through this one call. */
export type ContainerSpawn = (
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; stdin?: "pipe"; fd3?: "pipe" },
) => ContainedProcess;

/** The interactive-TUI process boundary checkUsage scrapes at (issue #81 /
 *  ADR 0028): a PTY, so `claude`'s /usage panel renders as it would under a
 *  real terminal. Everything vendor-specific (node-pty, the interactive CLI
 *  flags) flows through this one call — faked in tests so the scrape
 *  orchestration runs without a real PTY (ADR 0027). */
export type PtyProcess = {
  onData(listener: (data: string) => void): void;
  /** Bytes to the CLI's stdin: a submitted line ends in ENTER; shutdown is
   *  CTRL_C sent twice. */
  write(data: string): void;
  kill(signal?: string): void;
  onExit(listener: () => void): void;
};

export type PtyFn = (
  command: string,
  args: string[],
  opts: { cwd: string; cols: number; rows: number; env: NodeJS.ProcessEnv },
) => PtyProcess;

/** 機構前提検査の答え。封じ込めの fs 半分と同じ形を使う(containment.ts が
 *  `ContainmentCapability` でそうしているのと同じ理由 — 「何が足りないか」は
 *  reason の文面が担うのであって、型ではない)。 */
export type ContainerRuntimeCapability = SandboxCapability;

/** 容器の中の process 1つ(ADR 0452 決定2)。`env` は Codex の子 agent の起点を読む2つの鍵だけ —— 無い鍵は欠ける。 */
export interface ContainerProcess {
  pid: number;
  ppid: number;
  argv: string[];
  env: { CODEX_THREAD_ID?: string; CODEX_SESSION_ID?: string };
}

/** 容器の単位の種類。容器に書く session の取り分はこれで決まる(ADR 0477 決定2)。 */
export type ContainerUnit = "worker_session" | "board_call";

/** 単位が session の取り分に当たった事実(GLOSSARY.md「取り分の停止」)。`amount` は当たったときの取り分。容器が観測するのは `Amounts` の
 *  資源だけで、区画(`AreaAmounts`)と取り込みの量(`Ingest`)は盤面が容器の外で観測する(ADR 0477 決定3)。 */
export interface AllotmentHit {
  unit: ContainerUnit;
  resource: keyof SessionAllotment | Ingest;
  amount: number;
}

/** 盤面の sandbox が自分の上限に当たった事実(ADR 0556 決定2)。session の取り分の当たりではないので、取り分の停止にはならない。 */
export interface BoardSandboxLimitHit {
  resource: keyof Amounts;
  amount: number;
}

/** 盤面の sandbox だけが入る、worker session の容器の中の容器(ADR 0556 決定1)。 */
export interface InnerContainer extends Pick<ProcessContainer, "spawn" | "forceReclaim" | "reclaimed"> {
  /** 自分の上限に当たったことの観測。知らせるのは1度だけ。process の数の上限は、当たっても何も殺さない —— 消すのは聞いた側。 */
  onLimitHit(listener: (hit: BoardSandboxLimitHit) => void): void;
  /** 当たったかを今読み、当たっていれば listener へ知らせる —— signal がまだ届いていない当たりを、終わりの理由が落とさないため。 */
  checkLimit(): void;
}

/** 1つの単位(worker session、または Board call 1回)ぶんの容器(GLOSSARY.md「容器」)。 */
export interface ProcessContainer {
  /** 中の process の一覧。成果を記録する verb の門の材料にだけ使う(ADR 0452 決定2)。一回限りの scan なので
   *  回収済み観測には数えない(GLOSSARY.md「容器」)。読む間に消えた process は居ないものとする。 */
  processes(): ContainerProcess[];
  /** 容器の中への spawn。その単位に属する process は全部この中で生きる。 */
  spawn: ContainerSpawn;
  /** 容器の中への pty spawn(usage TUI、ADR 0136 決定8)。pty を起こすのは渡された
   *  `launch` で、容器はその command に入り方を被せるだけである。 */
  spawnPty(
    launch: PtyFn,
    command: string,
    args: string[],
    opts: { cwd: string; cols: number; rows: number; env: NodeJS.ProcessEnv },
  ): PtyProcess;
  /** 強制回収(force reclaim): 容器ごと全 process を終了させる操作。**送達で
   *  あって回収の完了ではない** — 完了は `reclaimed` だけが言う。 */
  forceReclaim(): void;
  /** 回収済み観測(reclaimed): 容器が**空になった signal**。一回限りの process
   *  scan は観測に数えない(TOCTOU)ので、点の検査ではなくこの Promise が唯一の
   *  観測口である。容器は空になったら二度と populated に戻らない(盤面は回収済み
   *  の容器へ spawn しない)ので、単調な signal で表せる。 */
  readonly reclaimed: Promise<void>;
  /** 取り分に当たったことの観測(ADR 0477 決定6)。知らせるのは1度だけで、`reclaimed` より後には知らせない。 */
  onAllotmentHit(listener: (hit: AllotmentHit) => void): void;
  /** 当たったかを今読み、当たっていれば listener へ知らせる —— signal がまだ届いていない当たりを、exit の決定が落とさないため。 */
  checkAllotment(): void;
  /** 中の容器を、session の取り分より小さい上限を付けて作る(ADR 0556 決定1・2)。これだけを回収でき、この容器の強制回収はこれも回収し、空は
   *  これも空になってから観測される。上限を書けなければ投げる。中の process は `processes` に出ない —— 門が数えるのは worker の
   *  仕事だけである。作り直すのは前のものの `reclaimed` の後。 */
  openInner(): InnerContainer;
}

/** 容器機構(container runtime)— ADR 0099 決定2 が立てる唯一の新しい seam。
 *  platform ごとに実装が違ってよい(cgroup v2 / process group)が、force と
 *  reclaimed の意味はここで1度だけ書かれる。 */
export interface ContainerRuntime {
  /** 機構前提検査(ADR 0099 決定5)。boot 時だけでなく pickup と quarantine 回答時
   *  にも読み直される(GLOSSARY.md「Containment capability」)。毎回の live kill
   *  canary は行わない — 前提の存在を見るほか、容器に取り分を書けるように機構の側を整える
   *  (Linux では盤面自身の process を葉へ移し、容器の親に上限を書く —— ADR 0477 決定2・7)。
   *  `create` はこれが一度通った後でだけ呼べる。`live` は supervisor
   *  が今持っている単位の id — 稼働中の容器を前回の run の残骸と読み違えないため。 */
  preflight(live?: ReadonlySet<string>): ContainerRuntimeCapability;
  /** 単位1つぶん(worker session 1つ、または Board call 1回)の容器を作る。 */
  create(id: string, unit: ContainerUnit): ProcessContainer;
  /** 最後に成立した前提検査が導いた、その単位の session の取り分。 */
  allotment(unit: ContainerUnit): Amounts;
  /** 最後に成立した前提検査が導いた、Board call の同時実行の上限(ADR 0477 決定2)。 */
  boardCallLimit(): number;
}

/** 盤面側 supervisor(ADR 0099 決定2)。seam ではなく共通 module であり、
 *  「どの単位の容器か」の帳簿と、force / reclaimed の唯一の呼び口を持つ。単位は
 *  worker session と Board call 1回の2つで(ADR 0136 決定10)、帳簿はどちらも同じ
 *  id 空間に並べる —— 機構前提検査へ渡る「今生きている容器」が片方だけになると、
 *  もう片方の稼働中の容器が前回の run の残骸に読み違えられる。
 *  watchdog も tool-surface drift の kill もここを通るので、Harness が増えても
 *  回収は再実装されない。 */
export class ProcessContainers {
  private readonly live = new Map<string, { container: ProcessContainer; unit: ContainerUnit; forced: boolean; checkIngest?: () => void }>();

  /** 取り分に当たった単位。exit の決定は容器が空になって `live` から消えた後にも読むので、別に持つ。 */
  private readonly hits = new Map<string, AllotmentHit>();

  /** 区画を埋めた worker session。容器が空になって `live` から消えても checkout は後始末まで残るので、区画に空きが戻るまで持つ。 */
  private filledBy: string | undefined;

  constructor(
    private readonly runtime: ContainerRuntime,
    /** 容器の中の process が書く置き場(ADR 0477 決定4)。省略できない —— 既定を持つと、配線を忘れた盤面が別の場所へ書く。 */
    private readonly area: WorkerArea,
  ) {}

  /** worker の形の process の session の置き場を作る dir。 */
  get areaPath(): string {
    return this.area.path;
  }

  /** 容器機構と worker の区画の前提検査(ADR 0477 決定7)。どちらが落ちても pickup と Board call が止まる。 */
  preflight(): ContainerRuntimeCapability {
    const runtime = this.runtime.preflight(new Set(this.live.keys()));
    return runtime.available ? this.area.preflight() : runtime;
  }

  /** session の取り分。容器の分は最後に成立した前提検査が導いた値なので、導き直すには先に `preflight` を撃つ。 */
  allotment(unit: ContainerUnit): SessionAllotment {
    return { ...this.runtime.allotment(unit), ...this.area.size() };
  }

  /** 最後に成立した前提検査が導いた、Board call の同時実行の上限。 */
  boardCallLimit(): number {
    return this.runtime.boardCallLimit();
  }

  /** 盤面が単位ごとに**先に**作る —— worker session なら pickup 時、Board call
   *  なら呼び出しの口が1回ごとに。`WorkerSessions` も口もここで作られた容器の中へ spawn
   *  するだけである。2度目の open は同じ容器を返す — scheduler を通らずに直接
   *  worker を動かす経路でも器が1つに保たれる。**id は単位をまたいで衝突させない**:
   *  衝突すれば Board call が worker session の容器の中に入る(ADR 0136 決定3 が
   *  置かないと決めた例外そのもの)。`unit` は省略できない —— 書き忘れた Board call が
   *  worker session の取り分で走るのを型で止める(ADR 0477 決定2)。 */
  open(id: string, unit: ContainerUnit): ProcessContainer {
    // spawn の前に当たった session は走らせない
    const hit = this.hits.get(id);
    if (hit) throw new Error(`${id} reached its ${hit.resource} limit, so nothing more can start in it`);
    const existing = this.live.get(id);
    if (existing) return existing.container;
    const container = this.runtime.create(id, unit);
    this.live.set(id, { container, unit, forced: false });
    container.onAllotmentHit((reached) => this.reportAllotmentHit(id, reached));
    // 空になった容器は帳簿から消える。通常終了の単位もここを通るので、
    // 残るのは「まだ空になっていない容器」だけになる。
    void container.reclaimed.then(() => {
      const entry = this.live.get(id);
      this.live.delete(id);
      // 容器の当たりと同じく、消す前に読む —— 最後の観測の後に届いた台帳の当たりを、exit の決定が落とさないため
      entry?.checkIngest?.();
    });
    return container;
  }

  /** 単位が取り分に当たった(ADR 0477 決定6)。当たりを記録する唯一の口で、容器・区画・取り込みの量(決定3)の観測が全部ここを通る ——
   *  最初の当たりだけをその単位の事実とし、その場で回収する。重なった当たりの停止も1つで、残りは次に走ったときにまた当たる。 */
  reportAllotmentHit(id: string, hit: AllotmentHit): void {
    if (this.hits.has(id)) return;
    this.hits.set(id, hit);
    this.forceReclaim(id);
  }

  /** worker session の取り込みの量の観測を始める(ADR 0477 決定3)。`start` は上限に届いた資源を `onLimit` で知らせ、検査を返す ——
   *  検査は `observeAllotmentHit` のたびに撃たれる。`amount` は資源1つずつの上限。 */
  watchIngest(id: string, amount: number, start: (onLimit: (resource: Ingest) => void) => () => void): void {
    const check = start((resource) => this.reportAllotmentHit(id, { unit: "worker_session", resource, amount }));
    const entry = this.live.get(id);
    if (entry) entry.checkIngest = check;
  }

  /** その単位の、まだ空を観測していない容器がこの run の帳簿に在るか。強制回収を撃ったかは問わない(それは `pendingReclaim`)。 */
  has(id: string): boolean {
    return this.live.has(id);
  }

  /** まだ中へ spawn してよい、その単位の容器。容器を作らない —— 帳簿に無い id と、強制回収を送った id は undefined。 */
  running(id: string): ProcessContainer | undefined {
    const entry = this.live.get(id);
    return entry?.forced ? undefined : entry?.container;
  }

  /** その単位の容器の中の process の一覧(ADR 0452 決定2)。容器を作らない —— 帳簿に無い id は undefined。 */
  processes(id: string): ContainerProcess[] | undefined {
    return this.live.get(id)?.container.processes();
  }

  /** その単位が取り分に当たったかを今観測する。当たっていればその事実を返し、初めて見えた当たりならその場で回収も撃つ。`placeFailure` は
   *  その単位の置き場を作る手の失敗 —— 作り手は作りかけを消してから投げるので、区画の空きの読みだけでは見えない。 */
  observeAllotmentHit(id: string, placeFailure?: unknown): AllotmentHit | undefined {
    const entry = this.live.get(id);
    entry?.container.checkAllotment();
    entry?.checkIngest?.();
    this.hitByPlaceFailure(placeFailure);
    this.checkArea();
    return this.hits.get(id);
  }

  /** 区画が尽きていれば、走っている単位の当たりにして回収する(ADR 0477 決定6)。 */
  checkArea(): void {
    if (this.live.size === 0 && this.filledBy === undefined) return;
    const resource = this.area.exhausted();
    if (!resource) this.filledBy = undefined;
    const hit = resource && this.attribute(resource);
    const id = hit && [...this.live.keys()].find((id) => !this.hits.has(id));
    if (id !== undefined) this.reportAllotmentHit(id, hit!);
  }

  /** 置き場を作る手の失敗 `cause` が区画の尽きたことによるものなら、その当たり。worker session の当たりならもう記録してあり、`boardCall` は
   *  Board call の当たりのときだけ在る(容器を作る前の失敗なので、呼び手が知らせる)。ほかの場所の容量切れと、ほかの失敗は undefined。 */
  hitByPlaceFailure(cause: unknown): { boardCall?: AllotmentHit } | undefined {
    // fs の書き込みの ENOSPC は path を持たない —— そのときだけ今の空きで決める
    const resource = ranOutOfSpaceUnder(this.area.path, cause) ?? (saysOutOfSpace(cause) ? this.area.exhausted() : undefined);
    return resource && { boardCall: this.attribute(resource) };
  }

  /** ADR 0477 決定6: 区画の尽きたことを1つの単位に当てる。走っている worker session、居なければ区画を埋めた前の worker session で、どちらも
   *  居ないときだけ Board call(当たりを返し、記録は呼び手)—— checkout と task temp を溜めるのは worker session で、Board call は使い捨ての
   *  小さな置き場しか持たない。
   *  shortcut: worker session が2つ以上走る形は見ていない。並列化(#4469)で、区画をどう切るか(#4471)と一緒に決める */
  private attribute(resource: keyof AreaAmounts): AllotmentHit | undefined {
    const amount = this.area.size()[resource];
    const id = [...this.live].find(([, { unit }]) => unit === "worker_session")?.[0];
    if (id !== undefined) {
      this.filledBy = id;
      this.reportAllotmentHit(id, { unit: "worker_session", resource, amount });
    }
    return this.filledBy === undefined ? { unit: "board_call", resource, amount } : undefined;
  }

  /** 強制回収の唯一の呼び口。知らない id への force は no-op(既に空)。 */
  forceReclaim(id: string): void {
    const entry = this.live.get(id);
    if (!entry) return;
    // root の exit もここを通る —— 置き場が消える前に尽きたことを読む最後の時点
    if (!this.hits.has(id)) this.checkArea();
    entry.forced = true;
    entry.container.forceReclaim();
  }

  /** その単位の容器が空になった signal。知らない id は既に空である —
   *  帳簿は in-memory なので、再起動をまたいだ「空」は platform supervisor の
   *  保証(ADR 0099 決定6、Pi では systemd の control-group kill)である。保証が
   *  破れて容器が populated のまま残っていた場合は、boot 時の機構前提検査が
   *  それを見つけて pickup を止める(#463 — 帳簿ではなく容器機構が答える)。 */
  reclaimed(id: string): Promise<void> {
    return this.live.get(id)?.container.reclaimed ?? Promise.resolve();
  }

  /** 強制回収を送ったのに、まだ空を観測できていない容器か。ADR 0109 決定4 で force は
   *  **root process の exit ごとに常態化した**ので、これ単独では回収済み観測の不成立を
   *  意味しない —— 正常に終わった単位も、exit から容器が空になるまでの一瞬ここを
   *  通る。不成立と言えるのは、梯子の底(回収 timeout)まで落ちた id だけをここへ渡す
   *  読み —— worker session なら watchdog の `pending`、Board call なら口の
   *  `unreclaimed` —— であり、Containment quarantine の解除はその両方を読み直す。 */
  pendingReclaim(id: string): boolean {
    return this.live.get(id)?.forced ?? false;
  }
}

/** spawn そのものが失敗した(process が生まれていない)error か。Node は
 *  この場合 "exit" を撃たず "error" だけを撃つので、容器の側はこれを空と数える。 */
export function isSpawnFailure(err: NodeJS.ErrnoException): boolean {
  return err.syscall?.startsWith("spawn") ?? false;
}

/** 実 process を1つ起こす口。容器機構はどれもこれを包むだけなので(cgroup なら
 *  容器へ入る wrapper を被せる)、stdio の形と stderr の tee はここ1箇所にある。 */
export const defaultSpawn: ContainerSpawn = (command, args, opts) => {
  const child = nodeSpawn(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: [opts.stdin ?? "ignore", "pipe", "pipe", ...(opts.fd3 ? [opts.fd3] : [])],
  });
  // stderr は捕捉のため pipe に変えた(issue #125)が、従来 "inherit" で
  // 運用者がリアルタイムに見ていた可視性はこの tee で維持する(pipe は
  // process.stderr を close しない — Node の readable.pipe の仕様)
  // stdout / stderr は pipe なので null にならない(stdin の有無で overload が割れるので型は手で言う)
  child.stderr!.pipe(process.stderr);
  return Object.assign(child as ContainedProcess, opts.fd3 && { fd3: child.stdio[3] as NodeJS.ReadableStream });
};

