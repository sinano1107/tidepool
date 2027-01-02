import { basename } from "node:path";
import { type ResolvedAgent, resolveAgentOrQuarantine, resolveExecutionAgent } from "./agent.js";
import { boardProse, taskPrompt } from "./board-prose.js";
import { type BoardSandboxes, type BoardSandboxVerb, type BoardSandboxVerbsHidden, boardSandboxVerbsOf, isBrowserVerb, isProgramVerb } from "./board-sandbox.js";
import type { BoardSandboxAvailability } from "./board-sandbox-check.js";
import { type BoardStatePath, boardStateOverlap } from "./board-state.js";
import { readLines, readStderrTail, sendWorkerPrompt, settleOnOutputClose } from "./child-stream.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { appendEvent, type EventPayload, type ResourceStop, type RowRefusal, type WorkerStreamExitFields } from "./events.js";
import type { ExecutionSetting } from "./execution-setting.js";
import { githubVerbSurface } from "./github-verbs.js";
import { buildMemoryInjection, buildMetaReviewMaterial, type InjectionQuery, recordMemoryInjection, recordMetaReviewMaterial, registryDeclarations } from "./memory.js";
import { markProjectionPending, projectWhenTranscriptCloses } from "./precedent.js";
import { isSpawnFailure, type ProcessContainers } from "./process-container.js";
import { type ProxiedEndpoint, type ProxiedGrant, proxiedMcpSurface, type UpstreamToolList, upstreamToolLists } from "./proxied-mcp.js";
import { registerQuarantine, registerResourceStop, stopInvalidDeclaration, stopMissingSkillPickup } from "./quarantine.js";
import { canonicalHarness, type Harness, type Registry, type RegistrySource } from "./registry.js";
import { loadRegistryOrStop, RegistryUnreadableError } from "./registry-unreadable.js";
import { roleOfTask } from "./role.js";
import { closeSessionActions, removeSessionDir } from "./session-close.js";
import type { MissingSkills } from "./skill-injection.js";
import { type BoardVerbs, boardVerbsOf } from "./task-verbs.js";
import { carriesReadOnly, type PickupStopped, probeAccepted, resolveTaskAgent, type Task } from "./tasks.js";
import { liveSession, type TeardownAction } from "./teardown.js";
import { promptInput, type RecordContainerError, recordSession, type Transcript, type TranscriptStore, workerPromptRecord } from "./transcript-store.js";
import { settleFailure } from "./unattended-failure.js";
import { RECLAIM_TIMEOUT } from "./watchdog.js";
import { type WebTools, webToolsOf } from "./web-tools.js";
import type { SpawnFailure, WorkerAdapter, WorkerExit, WorkerExitClassification, WorkerExitFacts } from "./worker.js";
import {
  placeSandboxStubs,
  protectedBranch,
  quarantineWorkspace,
  resolveExecutionWorkspace,
  resolveOrQuarantine,
  type spawnSkillInjection,
  stopContainmentPair,
  taskRunPlace,
  type WorkspaceConfig,
} from "./workspace.js";

/** 起動の形: 容器の中で走らせるコマンドと、stdin で渡す文と、Harness の hook が書く台帳の置き場(Transcript と同じ上限で見張る)。 */
interface LaunchForm {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  prompt: string;
  ledgers: Parameters<typeof recordSession>[2];
}

/** 出力の1行で見つけた、session をその場で止める停止。`toExit` は exit の停止にも載せるか —— 載せない停止は、ターンが走った後のもので、
 *  報告なき exit の failure question を残す(ADR 0331 帰結 #2703 / ADR 0473 決定2)。 */
type LineStop =
  | { stop: ResourceStop; toExit: true }
  | { stop: { quarantine: "harnessContainment"; value: Harness; reason: string }; toExit: false };

/** exit の時点で決まっている事実。 */
interface SessionExit {
  fields: WorkerStreamExitFields;
  /** 行の拒否(ADR 0184 決定3)。登録するのは exit を受けた盤面の決定で、module は渡すだけ。 */
  refusal?: Omit<RowRefusal, "worker_spawned_event_id">;
  /** exit で見つけた資源の停止。 */
  stop?: ResourceStop;
  /** 上限到達。後から決まるなら、同じ読みが見つけた停止と読み直しの結果も一緒に解決する(ADR 0309 / ADR 0348 決定4)。reject しない。 */
  cap: { capInterrupted: boolean } | Promise<LateExit>;
}

interface LateExit {
  capInterrupted: boolean;
  stop?: ResourceStop;
  usage_recheck: NonNullable<WorkerExit["usage_recheck"]>;
}

type WorkerSpawned = Extract<EventPayload, { kind: "worker_spawned" }>;

/** 検査を通った session について Harness の adapter が値で答えること(ADR 0544 決定2)。 */
export interface HarnessSession {
  /** `worker_spawned` に載せる Harness ごとの事実。空の列は、欄ごと載せない。 */
  facts: Pick<WorkerSpawned, "harness" | "cli_version" | "skills"> &
    Required<Pick<WorkerSpawned, "unlock_missing" | "unlock_dropped_keys" | "write_target_instructions">>;
  /** この spawn が届ける skill(ADR 0448 決定7)。写しの置き場は Harness ごとに違う。 */
  injection: ReturnType<typeof spawnSkillInjection>;
  /** この Harness の機構の名前で書いた Board doctrine(ADR 0157 決定2)。 */
  doctrine: string;
  /** この session が走る Review command allowlist の前置(`boardProse`)。その床を持たない session には無い。 */
  reviewAllowedCommands?: readonly string[];
  /** 盤面の文と task の文の間に置く、workspace の指示の節(ADR 0448 決定6)。自分で読む Harness には無い。 */
  workspaceInstructions?: string;
  /** 起動の形と、それに要る file の用意。Transcript を開いた後に1度だけ聞く —— 台帳の置き場と上限は `worker_spawned` の id と Transcript の
   *  上限で決まり、記録の器への最初の書き込みは Transcript を開くことである(ADR 0266 決定4)。`prompt` は記録したとおりの文。 */
  launchForm(opened: { spawnedEventId: number; limit: number; prompt: ReturnType<typeof promptInput> }): LaunchForm;
  readLine(line: string): LineStop | undefined;
  /** 出力を読み切った(か、待つのをやめた)後に1度だけ聞く。 */
  exit(root: Pick<WorkerExit, "exit_code" | "stderr_tail">): SessionExit;
  /** 畳み込みの合図。`delivered` は、合図が root に届くたびに知らせる。 */
  foldUp: { signal: NodeJS.Signals; delivered?(): void };
}

/** 面に出る盤面の sandbox の verb と、伏せたならその記録。 */
interface BoardSandboxSurface {
  verbs: readonly BoardSandboxVerb[];
  hidden: readonly BoardSandboxVerbsHidden[];
}

/** 起動前の検査に渡す、どの Harness でも同じ材料。 */
export interface SessionPickup {
  task: Task;
  /** scheduler が pickup で書いた event の id(ADR 0353 決定3)。 */
  sessionId: number;
  /** 層・許可ドメイン・記憶の実環境。走る場所は `place`。 */
  workspace: WorkspaceConfig;
  /** 走る場所(ADR 0356 決定1): task の checkout —— interview の root と受験者は面接室から開いたもの。検査・cwd・封じ込めの組はこちら。 */
  place: ReturnType<typeof taskRunPlace>;
  agent: ResolvedAgent;
  setting: ExecutionSetting;
  /** 検査と spawn が同じ設定を使うので、verb の面は検査より先に決まっている(ADR 0259 決定3)。 */
  verbs: BoardVerbs;
  /** interview の root の出題が監査に受理されたか —— doctrine だけが読む。 */
  probeAccepted: boolean;
  github: ReturnType<typeof githubVerbSurface>;
  /** 盤面の sandbox の verb のうち、面に出るものと伏せたもの(ADR 0556 決定3・6)。この pickup の検査が答えるまで解決せず、reject しない。 */
  boardSandboxSurface: Promise<BoardSandboxSurface>;
  /** この session が使える web の道具(ADR 0559)。 */
  web: WebTools;
  proxied: readonly ProxiedGrant[];
  /** 名前を今の registry で引き直す(ADR 0378 決定7)。registry が読めなければ、止まりを立てて投げる。 */
  resolveCurrent(name: string): WorkspaceConfig;
  /** 検査の await の後に読む門(#1973): session が終わっていれば、続きの仕事をせずに投げてよい —— 答えも失敗も捨てられる。 */
  live(): boolean;
  /** worker の区画の、session の dir を作る場所(ADR 0477 決定4)。 */
  areaPath: string;
  /** adapter が作った session の一時 dir。作った直後に載せる —— 検査がどこで投げても module が消す(ADR 0544 決定3)。 */
  sessionDirs: string[];
}

/** 起動前の検査が見つけた、壊れている資源。workspace・組・足りない skill の理由は、登録の手が仕上げる。 */
type BrokenResource =
  | (ResourceStop & { quarantine: "containment" | "workerMcpReachability" | "providerAuth" })
  | { workspace: string; error: unknown }
  /** (Harness, workspace) の組(ADR 0259 決定1)。 */
  | { pair: WorkspaceConfig; reason: string }
  /** checkout に無い、agent が要る skill(ADR 0448 決定7)。 */
  | { missingSkills: MissingSkills };

/** `cause` は、区画が尽きたことによるかもしれない失敗: module が区画を観測し、尽きていれば答えでなく取り分の停止にする(ADR 0477 決定6)。
 *  観測は回収も撃つので adapter は行わない(ADR 0544 決定2)。 */
type StopAnswer = { stop: BrokenResource; cause?: unknown };
export type CheckAnswer = { run: HarnessSession } | StopAnswer | { cannotRun: SpawnFailure; cause?: unknown };

/** Harness の adapter の口(ADR 0544 決定2): 値で答え、盤面に書かず、容器を操作しない。答えの残り4つは `HarnessSession`。 */
export interface HarnessAdapter {
  /** 起動前の検査。**同期の部分の失敗は同期で投げる**(async の関数にしない)—— やり直しても通らない task の失敗の種類(ADR 0360 決定3 など)を
   *  見分けるのは scheduler の catch だけで、Promise に入れると種類が落ちる。待ってから分かる種類は `cannotRun` で答える。 */
  check(pickup: SessionPickup): StopAnswer | Promise<CheckAnswer>;
}

/** 使用量の確認は、Harness ごとの選び分け(#670)まで Claude のものを使う。 */
type HarnessAdapters = Record<Harness, HarnessAdapter> & { "claude-code": Pick<WorkerAdapter, "checkUsage"> };

/** 解決した pickup と、adapter には渡さない材料。 */
interface ResolvedPickup extends SessionPickup {
  registry: Registry;
  query: InjectionQuery | undefined;
  endpoints: Record<string, ProxiedEndpoint>;
}

export interface WorkerSessionOptions {
  db: Db;
  clock: Clock;
  /** どの registry clone を spawn が読むか、そのクローンが remote 正本を持つか
   *  (ADR 0052 決定1)の組 — 必ず一緒に運ばれるので1つの型にした(issue #210
   *  レビュー — AgentAdminDeps / ProfileAdminDeps / WorkspaceAdminDeps と共有
   *  する Data Clumps だった)。**spawn がここを読む** — 盤面側の resolver だけ
   *  をリモートへ移しても、worker が local main を読む限り「人間の merge を
   *  通った内容が spawn に効く」は成立しない。ADR 0052 決定2 の「観測点と
   *  refresh 点は同じでなければならない」は、pickup 直前の fetch とこの読み取り
   *  が同じ ref を指して初めて満たされる。 */
  registry: RegistrySource;
  /** Agent name in the registry (`agents/<name>.md`). */
  agent: string;
  /** The board's Auditor pointer (GLOSSARY.md / issue #15 layer 2), same shape
   *  as `agent` above — the fallback a `review` task's unset `assignee`
   *  resolves to at spawn (issue #42), instead of `agent`. Absent →
   *  `DEFAULT_AUDITOR_NAME` (the pointer always resolves — GLOSSARY.md's
   *  Auditor). */
  auditorName?: string;
  /** The board's Interviewer pointer (ADR 0269 決定2): what an Interview
   *  root's unset `assignee` resolves to at spawn, instead of `auditorName`.
   *  Absent → `DEFAULT_INTERVIEWER_NAME`. */
  interviewerName?: string;
  /** Workspace name in the registry's workspaces.yaml — where tasks run. */
  workspace: string;
  /** 解決済みの基点(ADR 0018)。既定で補わない —— 別の dir で引くと、meta-review の材料が宣言を引けず session を落とす。 */
  workspacesDir: string;
  /** 盤面に GitHub 身元があるか(ADR 0093)—— 無ければ GitHub の verb を伏せる(ADR 0450 決定2)。不在は無い。 */
  githubIdentity?: boolean;
  /** この許可リストとこの型の盤面の sandbox が閉じているか(ADR 0556 決定3)。`containers` と同じく**省略できない** —— 配線を忘れた盤面が、確かめずに開く。 */
  checkBoardSandbox(allowedDomains: readonly string[], taskType: Task["type"]): Promise<BoardSandboxAvailability>;
  /** session の盤面の sandbox で拒まれた通信先(ADR 0490 決定3)。渡すのは1度だけ。**省略できない** —— 配線を忘れた盤面が、拒否を黙って落とす。 */
  takeBoardSandboxRefusals: BoardSandboxes["takeRefusals"];
  /** この盤面の代理 MCP の上流(ADR 0327 決定4)。spawn は名前の有無で面を決め、面に出るサーバには URL と資格情報で
   *  繋いで、上流の `tools/list` を spawn の記録に読む(決定5)。不在はどのサーバも未設定。 */
  proxiedEndpoints?: () => Record<string, ProxiedEndpoint>;
  /** issue #149 / ADR 0040: the board's own state paths, fixed for the whole
   *  process (`boardStatePaths`, built at the composition root). A task whose
   *  workspace intersects one of them is refused here — the write radius of a
   *  `work` session is its workspace (ADR 0033), so the board's own state
   *  would be inside it. Absent → the board has no state paths to protect
   *  (a worker constructed outside main.ts, e.g. in tests). */
  boardState?: BoardStatePath[];
  /** 盤面側 supervisor(ADR 0099 決定2): worker session の spawn はここが作る
   *  容器の中で起き、force / reclaimed もここを通る。**省略できない** — module が
   *  自前の既定容器を持つと、そこだけ回収の弱い経路が生える(ADR 0027 の fake
   *  注入は容器機構の側でやる)。 */
  containers: ProcessContainers;
  /** ADR 0149: session ごとの transcript を開く盤面側の器。`containers` と同じく**省略できない**。 */
  transcripts: TranscriptStore;
  /** ADR 0201 決定2: root の exit から出力の読み切りを待つ上限。watchdog の回収 timeout と同じ値を
   *  盤面が渡す(新しい設定値ではない)。不在は watchdog と同じ既定。 */
  reclaimTimeout?: number;
  /** worker が1度も走らなかった pickup(ADR 0118)の盤面側の一撃 —— `spawnFailureHandler` 製。
   *  `record` は観測点の spawn_failed の書き込みで、一撃が失敗の記録と同じ tx で撃つ(ADR 0342 決定6)。 */
  onSpawnFailed(taskId: string, sessionId: number, failure: SpawnFailure, record: () => void): void;
  /** transcript の open が記録の器に書けなかった pickup(ADR 0266 決定4)の盤面側の一撃 —— `recordContainerHaltHandler` 製。
   *  渡すのは `start` が返った後の失敗だけで、同期の経路は scheduler が受ける。 */
  onRecordContainerFailed(taskId: string, sessionId: number, err: RecordContainerError): void;
  /** 資源の Quarantine が spawn の前に pickup を止めた(ADR 0274)盤面側の一撃 —— `queueReturnHandler` 製。 */
  onPickupStopped(taskId: string, sessionId: number, payload: PickupStopped): void;
  /** root process の exit を受ける盤面側の一撃(ADR 0145)—— watchdog の `onWorkerExited`。
   *  帰結に要る事実の束も同じ通知で渡す(ADR 0309 / ADR 0338 決定1)。報告なき exit かどうかの判定は盤面側が持つ。 */
  onWorkerExited(taskId: string, exit: WorkerExit, facts: WorkerExitClassification): void;
  /** ADR 0344 決定1: transcript の close から投影の同期の手を session の runner で撃つ。 */
  onSessionCloseStep(taskId: string, spawnId: number, step: () => void): unknown;
}

/** 盤面の worker の口の実物(ADR 0544 決定1): worker session の、資源の解決から片付けまでの手順の並びを1つだけ持ち、Harness ごとに
 *  違うところだけ adapter に聞く。Harness は選ばれた実行設定の Provider の正準経路で決まる(ADR 0098)。 */
export class WorkerSessions implements WorkerAdapter {
  readonly id: string;
  /** 走っている root を task id で引く —— 畳み込み停止の送達先(#9)。強制回収は容器の側なので root 1本でよい。 */
  private readonly running = new Map<string, { foldUp(): void }>();

  private readonly harnesses: HarnessAdapters;

  /** `harnesses` は既定を確かめた後に呼ぶ —— 起動を断る盤面の家に、adapter は何も用意しない。 */
  constructor(private readonly board: WorkerSessionOptions, harnesses: () => HarnessAdapters) {
    this.id = board.agent;
    // fail at boot, not at first pickup: misconfigured defaults must refuse
    // to start the board rather than wedge the first task
    let registry: Registry | undefined;
    try {
      registry = loadRegistryOrStop(board.db, board.registry, board.clock);
    } catch (err) {
      // ADR 0052 決定4: 読めない registry は騒ぐだけで起動を拒まない —— 止まりは読み込みの1点が立て済み(ADR 0403 決定5)
      if (!(err instanceof RegistryUnreadableError)) throw err;
      console.error(`[registry] the worker's defaults could not be checked at startup; the board is starting anyway: ${err.reason}`);
    }
    if (registry) this.validateDefaults(registry);
    this.harnesses = harnesses();
  }

  /** Boot-time validation only: the configured default workspace/agent/
   *  authority must all resolve against the registry, or the
   *  misconfiguration is thrown by name — a board must refuse to start
   *  rather than wedge the first task. Per-task resolution (task.workspace,
   *  task.assignee) happens fresh in `start()` below (issue #26 / ADR 0009,
   *  ADR 0012 / issue #36) — drift there quarantines instead of throwing. */
  private validateDefaults(registry: Registry): void {
    resolveExecutionWorkspace(registry, this.board.workspace, null, this.board.workspacesDir);
    // 既定 agent は work を走らせる —— 組み込みに解決されるなら起動しない(ADR 0228 決定1)
    resolveExecutionAgent(registry, this.board.agent, null, "work");
  }

  /** 返る Promise は、起動(か、起動の失敗の記録)まで済むと解決する。盤面は待たない。
   *
   *  **返る前に投げた失敗は、検査の同期の部分も含めて呼び手の scheduler の catch が受ける** —— task の失敗の種類(ADR 0360 決定3 など)を
   *  見分けるのはそこだけで、ここで飲むと、やり直しても通らない失敗に retry を勧める(ADR 0544 決定3)。返った後の失敗は `launchChecked` が受ける。 */
  start(task: Task, sessionId: number, setting: ExecutionSetting, query?: InjectionQuery): Promise<void> | undefined {
    const pickup = this.resolve(task, sessionId, setting, query);
    if (!pickup) return;
    try {
      const answer = this.harnesses[canonicalHarness(setting.provider)].check(pickup);
      if (answer instanceof Promise) return this.launchChecked(pickup, answer);
      this.stopPickup(pickup, answer);
    } catch (error) {
      this.removeDirs(pickup);
      throw error;
    }
  }

  /** 資源を解決し、verb の面を決める。壊れている資源は止めて undefined。 */
  private resolve(task: Task, sessionId: number, setting: ExecutionSetting, query: InjectionQuery | undefined): ResolvedPickup | undefined {
    const { db, clock, containers, workspacesDir } = this.board;
    const stopped = (stop: ResourceStop) => this.returnStopped(task.id, sessionId, stop);
    // loaded per pickup so a registry update takes effect on the next task —
    // remote-backed 盤面では、直前の pickup ゲートが撃った fetch で更新された
    // `origin/main` を読む(ADR 0052 決定2: 観測点と refresh 点は同じ ref)。
    // pickup の解決のやり直しだが、pickup の準備の間に入った登録の変更をこの spawn から効かせる(#2261、ADR 0544 決定4)
    const registry = loadRegistryOrStop(db, this.board.registry, clock);
    // task.workspace (issue #26 / ADR 0009) and task.assignee (ADR 0012 /
    // issue #36) both take precedence over this worker's configured
    // defaults. Pickup has already written the defaults' names onto empty
    // columns (ADR 0233) — except a review's empty assignee, which stays the
    // reference to the Auditor pointer; the names are resolved fresh against
    // the registry here, never pinned to a path. An unknown name in either is registry drift, not a config
    // mistake: resolveOrQuarantine/resolveAgentOrQuarantine fail it closed
    // into quarantine rather than throwing out of start() — defense in depth
    // alongside the scheduler's own pre-pickup gate, which is what
    // ordinarily catches this before start() is ever called.
    const workspace = resolveOrQuarantine(
      db,
      (name) => resolveExecutionWorkspace(registry, this.board.workspace, name, workspacesDir),
      task.workspace,
      clock.now(),
      stopped,
    );
    if (!workspace) return;
    const place = taskRunPlace(db, task, workspace);
    // issue #149 / ADR 0040: 盤面自身の状態(DB・worker-logs・token ファイル・
    // 実行 checkout)が workspace と交差していたら、この workspace で走る worker は
    // 人間面に到達せずに盤面の状態を書き換えられる(ADR 0034/0036 の不変条件の
    // 迂回)。危険なのはその workspace で走る worker だけなので、封じ込め能力の
    // ような盤面全体停止ではなく workspace quarantine。Harness に依らず盤面を
    // 損なうので、Harness の検査が立てる (Harness, workspace) の組の停止には狭めない(ADR 0259)。
    //
    // **Harness の検査より先に見る**: この罠が現実に当たるのは「盤面自身の
    // checkout を workspace 登録した」瞬間である。後ろに置くと、記録の読めなさや
    // 隠せない `.claude` の組の停止、隠しの guard の quarantine といった真だが的外れな
    // 診断が先に立ち、人間は settings を直して回ることになる。
    const overlap = this.board.boardState && boardStateOverlap(place.path, this.board.boardState);
    if (overlap) {
      stopped(quarantineWorkspace(db, place.name, new Error(overlap.reason), clock.now()));
      return;
    }
    // a review task's unset assignee resolves to the Auditor pointer, not
    // this worker's configured default agent (issue #42 / GLOSSARY.md's
    // Auditor: independent review's value is its distance from the original
    // judgment, so it must never fall back to the same agent that did the
    // work) — work keeps resolving to the default agent; questions have no
    // execution agent and must never reach this worker path. Resolved before the
    // Harness's own checks (ADR 0544 決定3).
    const assignee = resolveTaskAgent(
      task,
      this.board.agent,
      this.board.auditorName ?? DEFAULT_AUDITOR_NAME,
      this.board.interviewerName ?? DEFAULT_INTERVIEWER_NAME,
    );
    const agent = resolveAgentOrQuarantine(
      db,
      (name) => resolveExecutionAgent(registry, this.board.agent, name, task.type),
      assignee,
      clock.now(),
      stopped,
    );
    if (!agent) return;
    const invalidDeclaration = stopInvalidDeclaration(db, agent.name, workspace, clock.now());
    if (invalidDeclaration) {
      stopped(invalidDeclaration);
      return;
    }
    const endpoints = this.board.proxiedEndpoints?.() ?? {};
    return {
      task,
      sessionId,
      workspace,
      place,
      agent,
      setting,
      verbs: boardVerbsOf(db, task.id),
      probeAccepted: probeAccepted(db, task.id),
      // ADR 0450 決定2: MCP の面と同じ材料で引き、伏せた事実は spawn の記録に残す
      github: githubVerbSurface(db, task, { requested: agent.definition.githubOperations, profile: agent.profile, workspace, identity: this.board.githubIdentity === true }),
      boardSandboxSurface: this.checkBoardSandbox(boardSandboxVerbsOf(db, task, agent.definition.boardSandbox), workspace, task),
      web: webToolsOf(agent.definition.webTools, roleOfTask(db, task), setting.provider, workspace),
      proxied: proxiedMcpSurface(db, task, { requested: agent.definition.mcp, profile: agent.profile, servers: registry.proxiedServers, endpoints, workspace }),
      resolveCurrent: (name) => resolveExecutionWorkspace(loadRegistryOrStop(db, this.board.registry, clock), this.board.workspace, name, workspacesDir),
      live: liveSession(db, task.id),
      areaPath: containers.areaPath,
      sessionDirs: [],
      registry,
      query,
      endpoints,
    };
  }

  /** ADR 0556 決定3: 開いた verb が在るときだけ、盤面の sandbox を確かめる。閉じていると言えなければ全部を、プログラムかブラウザだけが使えなければ
   *  その verb だけを伏せ、pickup は続ける。 */
  private async checkBoardSandbox(opened: readonly BoardSandboxVerb[], workspace: WorkspaceConfig, task: Task): Promise<BoardSandboxSurface> {
    if (opened.length === 0) return { verbs: [], hidden: [] };
    const checked = await this.board.checkBoardSandbox(workspace.allowed_domains ?? [], task.type);
    if (!checked.available) return { verbs: [], hidden: [{ verbs: opened, reason: checked.reason }] };
    const groups = [
      { verbs: opened.filter(isProgramVerb), usable: checked.programs },
      { verbs: opened.filter(isBrowserVerb), usable: checked.browser },
    ];
    return {
      verbs: groups.flatMap(({ verbs, usable }) => (usable.available ? verbs : [])),
      hidden: groups.flatMap(({ verbs, usable }) => (usable.available ? [] : [{ verbs, reason: usable.reason }])),
    };
  }

  /** 検査の答えを待って、止めるか、起動する。scheduler の catch の外なので、どこで投げてもここが受ける(ADR 0544 決定3)。 */
  private async launchChecked(pickup: ResolvedPickup, checked: Promise<CheckAnswer>): Promise<void> {
    const { task, sessionId } = pickup;
    const spawnFailed = this.spawnFailureRecorder(pickup);
    // 区画が尽きていれば、盤面の一撃が失敗でなく停止にする
    const observeAllotment = (cause: unknown) => this.board.containers.observeAllotmentHit(String(sessionId), cause);
    // 検査と並べて読む。待つのは起動するときだけ —— 答えない上流に、止める答えを遅らせない。どの失敗も値に畳む読みなので、待たずに終わっても
    // unhandled の reject は残らない
    const listed = upstreamToolLists(pickup.proxied, pickup.endpoints);
    try {
      let answer: CheckAnswer;
      let proxiedTools: Record<string, UpstreamToolList> | null = null;
      let boardSandboxSurface: BoardSandboxSurface = { verbs: [], hidden: [] };
      try {
        answer = await checked;
        if ("run" in answer && pickup.live()) [proxiedTools, boardSandboxSurface] = await Promise.all([listed, pickup.boardSandboxSurface]);
      } catch (error) {
        if (!pickup.live()) return this.removeDirs(pickup);
        throw error;
      }
      // 検査か上流か盤面の sandbox を待つ間に session が終わったら(停止・解放・再 pickup)、継続は何も書かずに終わる —— 記録は停止の側が持つ(#1973)
      if (!pickup.live()) return this.removeDirs(pickup);
      if ("stop" in answer) return this.stopPickup(pickup, answer);
      if ("cannotRun" in answer) {
        if (answer.cause !== undefined) observeAllotment(answer.cause);
        return spawnFailed(answer.cannotRun);
      }
      this.launch(pickup, answer.run, { proxiedTools, boardSandboxSurface }, spawnFailed);
    } catch (error) {
      // 来るのは `live()` を通った後の失敗だけで、走行中の印はこの session のものである
      this.running.delete(task.id);
      settleFailure("workerNeverRan", error, {
        recordContainerHalt: ({ cause }) => {
          this.removeDirs(pickup);
          this.board.onRecordContainerFailed(task.id, sessionId, cause as RecordContainerError);
        },
        // ADR 0444 決定3: 止まりは読み込みの1点が立て済み —— spawn の失敗にせず `todo` へ戻す
        raisedStop: ({ cause }) => {
          this.removeDirs(pickup);
          this.returnStopped(task.id, sessionId, (cause as RegistryUnreadableError).stop);
        },
        spawnFailed: () => {
          observeAllotment(error);
          spawnFailed({
            error_code: (error as NodeJS.ErrnoException).code ?? null,
            message: error instanceof Error ? error.message : String(error),
          });
        },
      });
    }
  }

  /** 検査が見つけた壊れている資源を止め、pickup を戻す。 */
  private stopPickup(pickup: SessionPickup, { stop, cause }: StopAnswer): void {
    const { db, clock, containers, workspacesDir } = this.board;
    const { task, sessionId, agent, workspace, setting } = pickup;
    // ADR 0477 決定6: 区画が尽きたのは、その資源の性質ではない —— 投げた先の catch が取り分の停止にする
    if (cause !== undefined && containers.observeAllotmentHit(String(sessionId), cause)) throw cause;
    this.removeDirs(pickup);
    this.returnStopped(
      task.id,
      sessionId,
      "workspace" in stop
        ? quarantineWorkspace(db, stop.workspace, stop.error, clock.now())
        : "pair" in stop
          ? stopContainmentPair(db, canonicalHarness(setting.provider), stop.pair, stop.reason, workspacesDir, clock.now())
          : "missingSkills" in stop
            ? stopMissingSkillPickup(db, task, agent.name, workspace, stop.missingSkills, sessionId, clock.now())
            : registerResourceStop(db, stop.quarantine, stop.value, stop.reason, clock.now()),
    );
  }

  /** ADR 0274: 資源の Quarantine で spawn まで届かなかった pickup は盤面が `todo` へ戻す。 */
  private returnStopped(taskId: string, sessionId: number, stop: ResourceStop): void {
    this.board.onPickupStopped(taskId, sessionId, { kind: "pickup_stopped", ...stop });
  }

  private removeDirs({ sessionDirs }: SessionPickup): void {
    for (const dir of sessionDirs) removeSessionDir(dir);
  }

  /** ADR 0118: worker が1度も走らなかった pickup を盤面の一撃へ渡す手。観測点(起動前の検査・`start` が返った後の throw・spawn の error)が
   *  1つの起動で共有し、記録は1度だけ(ADR 0544 決定3)。 */
  private spawnFailureRecorder(pickup: SessionPickup): (failure: SpawnFailure) => void {
    const { db, clock } = this.board;
    let recorded = false;
    return (failure) => {
      if (recorded) return;
      this.removeDirs(pickup);
      const { error_code, message } = failure;
      // ADR 0342 決定6: 書く行為は盤面の一撃に渡し、失敗の記録と同じ tx で書く。`kind` は event の型に無い
      this.board.onSpawnFailed(pickup.task.id, pickup.sessionId, failure, () =>
        appendEvent(db, { taskId: pickup.task.id, actorId: pickup.agent.name, origin: "board", payload: { kind: "spawn_failed", error_code, message }, at: clock.now() }));
      // ADR 0342 決定5: 印は一撃が返った後 —— 失敗した書き込みを記録済みと読まない
      recorded = true;
    };
  }

  /** 検査を通った session を記録し、文面を組み、Transcript を開いて走らせる。同期で投げた失敗は `launchChecked` の catch が受ける
   *  —— 開けない Transcript の `RecordContainerError` も(process は1つも起きない、ADR 0266 決定4)。 */
  private launch(
    pickup: ResolvedPickup,
    harness: HarnessSession,
    { proxiedTools, boardSandboxSurface }: { proxiedTools: Record<string, UpstreamToolList> | null; boardSandboxSurface: BoardSandboxSurface },
    spawnFailed: (failure: SpawnFailure) => void,
  ): void {
    const { db, clock, transcripts, workspacesDir } = this.board;
    const { task, registry, workspace, place, agent, setting, verbs, github, web, proxied } = pickup;
    const { definition, profile } = agent;
    const { injection } = harness;
    const { unlock_missing, unlock_dropped_keys, write_target_instructions, ...facts } = harness.facts;
    // ADR 0544 決定3: 検査の後に読む —— 検査の間に人間が無効にした記憶を届けない
    const memory = buildMemoryInjection(db, task, workspace, agent.name, pickup.query);
    // ADR 0180 決定2・追記 #1239 / ADR 0279 決定2: meta-review は INDEX の代わりに指針の節を受け、主題の材料の節がその後ろに続く
    const material = buildMetaReviewMaterial(db, task.id, registryDeclarations(registry, workspacesDir), Object.values(registry.agents));
    // ADR 0149 決定2: `worker_spawned` → transcript の同期 open → spawn。transcript の file 名はこの event の id で session ごとに一意になる
    // (issue #379)。書くのは起動の**試み**で、process が起きなくてもどの欄も真である —— 続く spawn_failed が対を閉じる(issue #127)。
    // ADR 0405 決定2: 注入の記録は `worker_spawned` の id を指すので同じ transaction で書く。id は transaction の戻り値から取る ——
    // callback の中で外の変数に入れると、巻き戻った後に存在しない id が残る
    const spawnedEventId = db.transaction(() => {
      const id = appendEvent(db, {
        taskId: task.id,
        // 実際に走る agent の名義(ADR 0012 / issue #36)—— 盤面の既定 agent ではない
        actorId: agent.name,
        origin: "board",
        payload: {
          kind: "worker_spawned",
          registry_commit: registry.commit,
          definition_version: definition.version,
          // ADR 0110 決定3: 選んだ実行設定とその出所
          provider: setting.provider,
          model: setting.model,
          effort: setting.effort,
          tier_id: setting.tier_id,
          source: setting.source,
          ...facts,
          ...(unlock_missing.length > 0 && { unlock_missing }),
          ...(unlock_dropped_keys.length > 0 && { unlock_dropped_keys }),
          ...(github.hidden && { github_operations_hidden: github.hidden }),
          ...(boardSandboxSurface.verbs.length > 0 && { board_sandbox_verbs: boardSandboxSurface.verbs }),
          ...(boardSandboxSurface.hidden.length > 0 && { board_sandbox_verbs_hidden: boardSandboxSurface.hidden }),
          ...(web.hidden && { web_tools_hidden: web.hidden }),
          ...(write_target_instructions.length > 0 && { write_target_instructions }),
          proxied_tools: proxiedTools,
        },
        at: clock.now(),
      });
      recordMemoryInjection(db, task.id, agent.name, id, memory, clock.now());
      if (material) recordMetaReviewMaterial(db, task.id, agent.name, id, material, clock.now());
      return id;
    })();
    // ADR 0157 決定1・3: 盤面が書いた文面はどの Harness でも同じ正本から、この spawn の id で組む(ADR 0295 決定4)。
    // 組むのは open の前 —— 渡す部分の列そのものが transcript の3本目(ADR 0313 決定1)
    const parts = boardProse({
      db,
      recordDir: transcripts.dir,
      registry,
      task,
      spawnedEventId,
      definition,
      workspaceSkillNames: injection.carried,
      skillCallNames: injection.skillCallNames,
      injectedSkills: { workspace: place.name, skills: injection.injected },
      prBodyForm: injection.prBodyForm && { workspace: place.name, ...injection.prBodyForm },
      profile,
      doctrine: harness.doctrine,
      verbs,
      githubVerbs: github.verbs,
      proxied,
      web,
      allowedDomains: workspace.allowed_domains,
      protectedBranch: protectedBranch(workspace),
      instructionPaths: workspace.instruction_paths,
      reviewAllowedCommands: harness.reviewAllowedCommands,
      memory,
      material,
    });
    const record = workerPromptRecord(facts.harness, parts, taskPrompt(task), harness.workspaceInstructions);
    // shortcut: open からここより下が同期で投げると(起動の形の file の書き込み・spawn)、開いた Transcript の2本の fd は閉じず、投影待ちの印も
    // 残る(ADR 0118 の question が1枚ずつ立つ稀な経路、#4557)。積み上がりが観測されたら destroy する。
    const transcript = transcripts.open(task.id, pickup.sessionId, spawnedEventId, record);
    // issue #2570: 停止の帰責の門はこの session の Episode の投影が決着するまで開かない
    markProjectionPending(db, spawnedEventId);
    // 書けない checkout には要らない: 盤面の sandbox はそこに stub を作らず、書き込みの拒否も stub に依らない
    if (boardSandboxSurface.verbs.some(isProgramVerb) && !carriesReadOnly(task.type)) placeSandboxStubs(place.path);
    const form = harness.launchForm({ spawnedEventId, limit: transcript.limit, prompt: promptInput(record) });
    this.run(pickup, { spawnedEventId, transcript, spawnFailed }, form, harness);
  }

  /** 開いた Transcript の下で session を走らせる。 */
  private run(
    pickup: SessionPickup,
    { spawnedEventId, transcript, spawnFailed }: { spawnedEventId: number; transcript: Transcript; spawnFailed(failure: SpawnFailure): void },
    form: LaunchForm,
    harness: HarnessSession,
  ): void {
    const { db, clock, containers } = this.board;
    const { sessionId } = pickup;
    const taskId = pickup.task.id;
    const container = String(sessionId);
    const command = basename(form.command);
    const forceReclaim = () => containers.forceReclaim(container);
    const register = ({ quarantine, value, reason }: LineStop["stop"]) => registerQuarantine(db, quarantine, value, reason, clock.now());

    // ADR 0099 決定2: 盤面が先に作った容器の中へ spawn するだけ。scheduler を通らずに直接動かされた worker でも `open` が器を作るので、
    // force / reclaimed の相手が居ない session は生まれない。
    const child = containers.open(container, "worker_session").spawn(form.command, form.args, { cwd: form.cwd, env: form.env, stdin: "pipe" });
    // ADR 0477 決定3: どの記録も session の上限までで、届けば回収する
    containers.watchIngest(container, transcript.limit, (onLimit) => recordSession(child, transcript, form.ledgers, onLimit));
    const finishStderrTail = readStderrTail(child.stderr);
    // 走っている途中の停止は session に1回だけ(登録も強制回収も)
    let stoppedMidRun = false;
    let stopToExit: ResourceStop | undefined;
    const flushStdout = readLines(child.stdout, (line) => {
      const found = harness.readLine(line);
      if (!found || stoppedMidRun) return;
      stoppedMidRun = true;
      console.error(`[worker] stopping the session of task ${taskId}: ${found.stop.reason}`);
      // ADR 0544 決定3: 回収が先 —— 登録が投げても worker は止まる
      forceReclaim();
      register(found.stop);
      if (found.toExit) stopToExit = found.stop;
    });
    const root = {
      foldUp: () => {
        if (child.kill(harness.foldUp.signal)) harness.foldUp.delivered?.();
      },
    };
    this.running.set(taskId, root);
    // issue #127: spawn() の失敗は "error" を撃ち、"exit" は来ない —— worker_exited が書かれないので、ここがこの失敗の観測点である
    child.on("error", (error) =>
      settleFailure("workerSpawnError", error, {
        spawnFailed: () => {
          // "error" は spawn 専用ではない(kill の失敗も撃つ)—— 走っている session を落とさず、worker が1度も走らなかった事実も書かない
          if (!isSpawnFailure(error)) {
            console.error(`[worker] error on task ${taskId}:`, error);
            return;
          }
          this.running.delete(taskId);
          console.error(`[worker] failed to spawn ${command} for task ${taskId}:`, error);
          spawnFailed({ error_code: (error as NodeJS.ErrnoException).code ?? null, message: error.message });
        },
      }));

    const settle = (code: number | null, signal: NodeJS.Signals | null, outputClosed: boolean) => {
      if (this.running.get(taskId) === root) this.running.delete(taskId);
      // 最後の chunk は改行で終わるとは限らない —— 残りの行を読んでから exit の事実を聞く
      flushStdout();
      const process = { exit_code: code, signal, stderr_tail: finishStderrTail() };
      if (code !== 0) console.error(`[worker] ${command} exited with ${signal ?? code}`);
      const { fields, refusal, stop, cap } = harness.exit(process);
      const { reported_error, last_message, model_swaps, refusals } = fields;
      const exit: WorkerExit = {
        ...process,
        reported_error,
        last_message,
        ...(model_swaps.length > 0 && { model_swaps }),
        ...(refusals.length > 0 && { refusals }),
      };
      const registered = (stop: ResourceStop) =>
        ({ registered: { kind: "session_stopped_by_resource", ...stop, worker_spawned_event_id: spawnedEventId } }) as const;
      // 上限到達と停止の値が決まった時に決まる残り。時刻もここで1度だけ読む —— 所要時間はこれから導くので、受理の撃ち直しが受理の時刻を
      // 書かない(ADR 0315 決定2)。盤面の sandbox の拒否も同じ —— 1度しか渡らず、撃ち直しに残す。`!` で読めるのは、runner が分類を待ってから `writes` を撃つから(ADR 0342 決定6)
      let decided!: { at: Date; stop?: ResourceStop; boardSandboxRefusals: ReturnType<BoardSandboxes["takeRefusals"]> };
      const decide = (late: { capInterrupted: boolean } & Partial<LateExit>): WorkerExitFacts => {
        // ADR 0338 決定1: 停止は1 session に1つ。
        // shortcut: exit で見つけた停止と後から決まる停止が重なる形は未実測で、先のものを残す。観測されたら束に2つ載せる(ADR 0348 決定4)
        const lateStop = stop ? undefined : late.stop;
        decided = { at: clock.now(), stop: lateStop, boardSandboxRefusals: this.board.takeBoardSandboxRefusals(sessionId) };
        if (late.usage_recheck) exit.usage_recheck = late.usage_recheck;
        return { capInterrupted: late.capInterrupted, ...(lateStop && { stop: registered(lateStop) }) };
      };
      // 決まっている値を Promise にしない —— 盤面が決める時点がずれる
      const classification = cap instanceof Promise ? cap.then(decide) : decide(cap);
      // ADR 0342 決定6: step を組んで並べるのはここで、撃つのは盤面の runner —— 投げたら受理がその step から撃ち直す。
      // ADR 0544 決定3: 資源の停止は worker_exited より先 —— 間で盤面が落ちても停止は残り、exit は起動時の復旧が書く
      const writes: TeardownAction[] = [
        ...(stop || cap instanceof Promise
          ? [() => {
              const found = stop ?? decided.stop;
              if (found) register(found);
            }]
          : []),
        ...closeSessionActions(
          db,
          () => ({
            taskId,
            actorId: pickup.agent.name,
            payload: {
              kind: "worker_exited",
              ...exit,
              worker_spawned_event_id: spawnedEventId,
              output_closed: outputClosed,
              ...fields,
              allowlist_refusals: { ...fields.allowlist_refusals, ...decided.boardSandboxRefusals },
            },
            at: decided.at,
          }),
          () => this.removeDirs(pickup),
          () => projectWhenTranscriptCloses(db, transcript.stream, { workerSpawnedEventId: spawnedEventId, transcriptPath: transcript.streamPath, taskId },
            (step) => this.board.onSessionCloseStep(taskId, spawnedEventId, step)),
        ),
      ];
      // shortcut: 行の拒否が資源の停止と同じ session に重なる形は未実測で、重なれば未登録の行の拒否を残す側を取る。観測されたら束に2つ載せる
      const known = stop ?? stopToExit;
      const handed = refusal ? { refusal: { ...refusal, worker_spawned_event_id: spawnedEventId } } : known && registered(known);
      // ADR 0309: exit は分類を待たずに渡す。帰結は exit を受けた盤面が決める(ADR 0338 決定2)
      this.board.onWorkerExited(taskId, exit, {
        sessionId,
        workerSpawnedEventId: spawnedEventId,
        turnRan: fields.turn_ran,
        ...(handed && { stop: handed }),
        classification,
        writes,
      });
    };
    // ADR 0109 決定4: root process の exit は、容器に残るものが**孤児である証拠**である —— 行儀よく exit するのを待たずに強制回収を撃つ。
    // 読み切りより先に撃っても root が書き終えた出力は失われず、孤児が出力の口を握っていても読み切りが来る(ADR 0201 決定1)。これは
    // **送達であって回収の完了ではない**: 門は回収済み観測ただ1つで、後始末はその後ろでしか走らない(ADR 0099 決定1)。
    settleOnOutputClose(child, clock, this.board.reclaimTimeout ?? RECLAIM_TIMEOUT, forceReclaim, settle);
    sendWorkerPrompt(child, form.prompt, `[worker] could not send prompt for task ${taskId}:`, forceReclaim);
  }

  /** 畳み込み停止の合図を送る(ADR 0099 決定1)。知らない / 既に終わった task へは no-op。 */
  gracefulStop(taskId: string): void {
    this.running.get(taskId)?.foldUp();
  }

  /** Provider-specific usage selection belongs to #670. Until that slice, the board observes Claude's usage. */
  checkUsage(): Promise<string | null> {
    return this.harnesses["claude-code"].checkUsage();
  }
}
