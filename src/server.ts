import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { AgentAdmin } from "./agent-create.js";
import type { AllocationClient } from "./allocation-review.js";
import { allotmentOf } from "./allotments.js";
import { createApiRouter } from "./api.js";
import { createHumanSurfaceAuth, type HumanCredential } from "./auth.js";
import { type BoardCall, createBoardCalls } from "./board-call.js";
import { BoardSandboxes, type MakeBoardSandbox } from "./board-sandbox.js";
import { type BoardSandboxAvailability, type BoardSandboxCheckInput, checkBoardSandbox } from "./board-sandbox-check.js";
import type { BoardState, BoardStatePath } from "./board-state.js";
import type { NestedDiscoveryProbeResult } from "./claude-nested-discovery-probe.js";
import {
  CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS,
  type CliAuthCheck,
  type ModelProbe,
  warnClaudeLoginExpiry,
  warnCliAuthExpiry,
} from "./cli-auth.js";
import type { Clock } from "./clock.js";
import { type CodexAppServerProbe, codexProbeStop, whyRowUnlisted } from "./codex-app-server.js";
import {
  type ContainmentCapability,
  checkHumanSurfaceRefusesAnonymous,
  composeCommonContainment,
  HUMAN_SURFACE_PROBE_PATH,
  quarantineContainment,
} from "./containment.js";
import { type ConversationTextClient, createConversationTexts } from "./conversation-texts.js";
import type { Db } from "./db.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { DomainError } from "./domain-error.js";
import type { DraftClient } from "./draft.js";
import { latestEventId } from "./events.js";
import { quarantineRowsOffClaudeEffortRules } from "./execution-setting.js";
import { withGhVersionQuarantine } from "./gh-version-signal.js";
import type { GitHubClient } from "./github.js";
import type { GitHubAuth } from "./github-auth.js";
import {
  type CodexWorkspaceCheck,
  type HarnessContainmentCheck,
  harnessContainmentPickupBlocked,
  startContainmentRechecks,
} from "./harness-containment.js";
import type { HumanSurfaceDeps } from "./human-surface-deps.js";
import { quarantineChecks } from "./human-verbs.js";
import { requeueApprovedInstructionStops } from "./instruction-stop.js";
import { createIssueStateLabelSync } from "./issue-state-labels.js";
import { IssueContentCache } from "./issue-view.js";
import { createLanding } from "./landing.js";
import { createRemoteFailures } from "./lasting-failures.js";
import { createManagementMcpRouter } from "./management-mcp.js";
import { createMcpRouter, createProxiedMcpRouter, type McpDeps, surfacedGitHubOperations } from "./mcp.js";
import { ensureMemoryIndex } from "./memory.js";
import { type HandOverDeps, handOverOverdue } from "./objection-hand-over.js";
import { type ContainerRuntime, ProcessContainers } from "./process-container.js";
import type { ProfileAdmin } from "./profile-create.js";
import { createProtectedBranchCiWatch } from "./protected-branch-ci.js";
import { PROVIDER_VALUES, type Provider } from "./provider.js";
import { type ProxiedServerReads, proxiedServerFault } from "./proxied-mcp.js";
import { createNotificationTick, type PushClient } from "./push.js";
import { holdsLongLivedClaudeToken, openAllotmentStop, openQuarantineValues, type QuarantineResolvers, registerAllotmentStop, registerQuarantine } from "./quarantine.js";
import { 
  type AuthorityProfile,canonicalHarness, type Harness, 
  type RegistryAvailabilityCheck,
  type RegistryCandidates,
  type RosterAgent,} from "./registry.js";
import { RegistryUnreadableError } from "./registry-unreadable.js";
import type { RegistryRemote } from "./registry-wait.js";
import type { AttributionClient, BehaviorDraftClient, RetrospectiveCallDeps } from "./retrospective.js";
import { type Scheduler, startScheduler, type TaskExecutionCandidates } from "./scheduler.js";
import { closeSessionFromRecord, closeUnclosedSessions } from "./session-close.js";
import { Slot } from "./slot.js";
import { getTask, type PickupStopped, type TaskType } from "./tasks.js";
import { acceptRegistryWait, acceptTeardownQuarantine, acceptUnclosedSession, resumeUnfinishedTeardown, runTeardownSteps, sessionCloseSteps, sessionHaltOpen, sessionInTeardown, type TeardownDeps } from "./teardown.js";
import type { RecordContainerError, TranscriptStore } from "./transcript-store.js";
import type { TranslationClient } from "./translate.js";
import { closeStaleTriage } from "./triage.js";
import { loggedAs, settleFailure } from "./unattended-failure.js";
import {
  instructionStopHandler,
  type PendingReclaim,
  queueReturnHandler,
  RECLAIM_TIMEOUT,
  recordContainerHaltHandler,
  registerFailureAndMarkTeardown,
  spawnFailureHandler,
  startWatchdog,
  transcriptFailureHandler,
  type Watchdog,
  type WatchdogConfig,
} from "./watchdog.js";
import type { SpawnFailure, WorkerAdapter, WorkerExit, WorkerExitClassification } from "./worker.js";
import { homeWorkerArea, type WorkerArea } from "./worker-area.js";
import { probeWorkerMcpReachability, type WorkerMcpReachabilityProbe } from "./worker-mcp-reachability.js";
import { buildWorkspaceResolver, sweepBoardStateOverlap, type WorkspaceConfig } from "./workspace.js";
import type { WorkspaceAdmin } from "./workspace-create.js";

/** The real worker needs the board's own db and clock, which are created in
 *  here — so the worker arrives as a factory fed with them. `containers` は
 *  盤面が1つだけ持つ worker 容器の supervisor(ADR 0099 決定2): `WorkerSessions` は
 *  その中へ spawn し、watchdog は同じ帳簿へ force / reclaimed を撃つ。 */
export type WorkerFactory = (deps: {
  db: Db;
  clock: Clock;
  /** ADR 0201 決定2: root の exit から出力の読み切りを待つ上限 —— watchdog の回収 timeout と同じ値。 */
  reclaimTimeout: number;
  containers: ProcessContainers;
  /** Board call の口(ADR 0136)。skill 列挙はここを通る —— 容器と Clock は
   *  `startServer` にしか無いので、口もここで組んで Harness の adapter へ配る。 */
  boardCall: BoardCall;
  /** 盤面に GitHub 身元があるか —— MCP と同じ、GitHub の client の有無(ADR 0093 / ADR 0450 決定2)。 */
  githubIdentity: boolean;
  /** この許可リストとこの型の盤面の sandbox を実際に作って、閉じているかを確かめる(ADR 0556 決定3)。投げない。 */
  checkBoardSandbox: (allowedDomains: readonly string[], taskType: TaskType) => Promise<BoardSandboxAvailability>;
  /** `BoardSandboxes.takeRefusals`。 */
  takeBoardSandboxRefusals: BoardSandboxes["takeRefusals"];
  /** ADR 0261 決定1: Codex adapter が `turn.failed` の exit の直後に使用量を読み直す口 —— pickup の観測と同じ probe。
   *  任意の口にしない: 渡し忘れは型で落ちる(合成側に probe が無い盤面だけが undefined を渡す)。 */
  openaiUsage: CodexAppServerProbe | undefined;
  /** ADR 0118: Node の `spawn()` が失敗した pickup を受ける盤面側の一撃(`spawnFailureHandler` 製)。 */
  onSpawnFailed: (taskId: string, sessionId: number, failure: SpawnFailure, record?: () => void) => void;
  /** ADR 0266 決定4: transcript の open が記録の器に書けなかった pickup を受ける盤面側の一撃(`recordContainerHaltHandler` 製)。 */
  onRecordContainerFailed: (taskId: string, sessionId: number, err: RecordContainerError) => void;
  /** ADR 0274: 資源の Quarantine が spawn の前に止めた pickup を受ける盤面側の一撃(`queueReturnHandler` 製)。 */
  onPickupStopped: (taskId: string, sessionId: number, payload: PickupStopped) => void;
  /** ADR 0145: root process の exit を受ける盤面側の一撃(watchdog の `onWorkerExited`)。行の拒否と0ターンの資源の停止も
   *  この束に乗る(ADR 0338 決定1)。 */
  onWorkerExited: (taskId: string, exit: WorkerExit, facts: WorkerExitClassification) => void;
  /** ADR 0344 決定1: transcript の close から投影の同期の手を session の runner で撃つ。 */
  onSessionCloseStep: (taskId: string, spawnId: number, step: () => void) => unknown;
  /** ADR 0149: session ごとの transcript を開く盤面側の器。失敗の一撃は盤面が差し込み済み。 */
  transcripts: TranscriptStore;
}) => WorkerAdapter;

export interface ServerOptions {
  /** 盤面の唯一の SQLite 接続。合成 root が開いて渡す —— server-options の
   *  resolver たちが合成の時点で盤面の行(実行設定の表、ADR 0110)を読む必要が
   *  あり、`startServer` の中で開いていては間に合わない。閉じるのは下の
   *  `stop()`(開いた側ではなく、盤面の寿命を持つ側が閉じる)。 */
  db: Db;
  port: number;
  /** `/mcp`'s own port, always bound to 127.0.0.1 (issue #37): kept off
   *  `port` so `tailscale serve` can publish web/`/api`/static files without
   *  also exposing MCP tool calls to the rest of the tailnet. */
  mcpPort: number;
  /** ADR 0036 / issue #153: 人間面(静的資産・`/api`・そこに mount される
   *  管理MCP)を守る単一の盤面秘密のハッシュ源。**省略可にはしない** — 「口が
   *  空いていれば無認証」は本番が事故で裸になる形であり、この不変条件を
   *  ホストごとの設定に委ねないのが ADR 0036 のスコープ判断そのもの。
   *  Worker MCP(`mcpPort` 側)には掛からない。 */
  credential: HumanCredential;
  clock: Clock;
  worker: WorkerFactory;
  /** The board's workspace: a git checkout the branch discipline and the
   *  slot-release tree rule act on. Absent → a workspaceless board (e.g. a
   *  human-driven one): no branch rule runs. */
  workspace?: WorkspaceConfig;
  /** Resolves a task's execution workspace against the registry (issue #26 /
   *  ADR 0009), read fresh every call. Absent → every task runs against the
   *  board's single fixed `workspace` (pre-#26 behavior). */
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** A workspace's entry in a registry commit the board recorded (ADR 0453 決定4). Absent → no registry configured. */
  workspaceEntryAt?: HumanSurfaceDeps["workspaceEntryAt"];
  /** ADR 0442 決定1: what the agents' verbs read the registry through, in place of the options of the same names: an unreadable registry is
   *  thrown without raising its stop. The teardown a verb starts keeps the board's own `resolveWorkspace`. Absent → the verbs share the board's. */
  verbRegistryReads?: Pick<
    McpDeps,
    "resolveWorkspace" | "resolveAuthority" | "agentRegistered" | "resolvesToBuiltIn" | "isProtectedWorkspace" | "listAgents" | "agentAdmin" | "taskExecutionCandidates" | "proxiedServers"
  >;
  /** ADR 0018 の規約の基点。盤面が面接室を作る場所(ADR 0273 決定1)。Absent の解決は scheduler が持つ。 */
  workspacesDir?: string;
  /** Per-task-type absolute time limits (#9). Absent → no timed watchdog ticks; exit classification and teardown still run. */
  watchdog?: WatchdogConfig;
  /** The GitHub-facing seam (issue #19): a work task's completion is promoted
   *  to a PR through here. Absent → no PR is ever opened. */
  github?: GitHubClient;
  /** This board's one configured worker's authority profile (issue #11) — the
   *  n=1 board runs a single worker at a time (ADR-adjacent design principle
   *  #8), so this is one fixed profile rather than a per-task registry
   *  lookup. Absent → assignable_to is unrestricted. Superseded by
   *  `resolveAuthority` below when both are given. MCP only — landing reads
   *  `resolveAuthority` alone (ADR 0217 決定3). */
  authority?: AuthorityProfile;
  /** Resolves the executing task's own agent's authority profile (ADR 0012 /
   *  issue #36), read fresh every call from `task.assignee` (null → the
   *  board's default agent) — the delegation-aware successor to the single
   *  fixed `authority` above, which every task shared regardless of who it
   *  was actually assigned to. Absent → MCP falls back to `authority` and
   *  landing reads no dial. Throws UnknownAgentError /
   *  InvalidAgentDefinitionError for an assignee the registry no longer
   *  resolves. */
  resolveAuthority?: (assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined;
  /** Assignee/workspace candidates for the registration screen (issue #12) —
   *  a provider called per request so settings-surface creations surface
   *  without a restart. Absent → no registry configured, no suggestions. */
  registryCandidates?: () => RegistryCandidates | undefined;
  /** The LLM draft seam (issue #12). Absent → the draft endpoint reports the
   *  LLM as unreachable, and the WebUI falls back to the plain form. */
  draftClient?: DraftClient;
  /** Whether an agent name is currently registered (ADR 0012 / issue #36),
   *  read fresh against the registry by the caller — one half of an agent
   *  quarantine Confirmation question's clearance check (api.ts). Absent →
   *  only "no more unsettled tasks depend on it" can ever clear it. */
  agentRegistered?: (name: string) => boolean;
  /** Whether a name resolves to the built-in agent right now (no registry entry
   *  shadows it), read fresh against the registry — the assignee gates refuse it
   *  for work and question, and agent quarantine clearance does not count it as
   *  back (ADR 0228 / ADR 0275 決定1). Absent → no registry configured. */
  resolvesToBuiltIn?: (name: string) => boolean;
  /** Why a registered name fails pickup's resolution, or undefined when it
   *  resolves — agent quarantine clearance counts only a resolving name as back
   *  (issue #1745). Absent → no registry configured. */
  agentDefinitionFailure?: (name: string) => string | undefined;
  /** The Web Push-facing seam (issue #14): a question task's registration is
   *  promoted to an immediate push through here, outside quiet hours. Absent
   *  → no push is ever sent, questions simply accumulate unnotified. */
  push?: PushClient;
  /** The public half of the board's VAPID keypair (issue #14), exposed to the
   *  WebUI via /api/push/vapid-public-key. Absent → the WebUI can't subscribe. */
  vapidPublicKey?: string;
  /** The board's Auditor pointer (GLOSSARY.md / issue #15 layer 2) — same
   *  shape as the default agent (`worker.id` below): the fallback a `review`
   *  task's unset `assignee` resolves to, at pickup (scheduler), spawn
   *  (worker-session.ts via `resolveExecutionAgent`), and MCP attribution
   *  (mcp.ts) alike, in place of the default agent (issue #42). Absent →
   *  `DEFAULT_AUDITOR_NAME` — GLOSSARY.md's Auditor never reads as unset,
   *  resolved once here rather than by each consumer separately. */
  auditorName?: string;
  /** Interview の root の空の assignee が解決する先(ADR 0269 決定2)。Absent → `DEFAULT_INTERVIEWER_NAME`。 */
  interviewerName?: string;
  /** Whether the workspace requires human merge and is named as protected in its placement
   *  approval question (ADR 0013 / ADR 0384 決定3). */
  isProtectedWorkspace?: (name: string) => boolean;
  /** ADR 0137 決定6: 資源単位の quarantine の値 → agent 名(provider / Harness は
   *  registry を読む)。直接 cancel の門へ渡す(pickup と queue の skipped は entry を
   *  外すので読まない、ADR 0110 決定3)。resolver の無い kind
   *  (registry を持たない盤面では値が undefined)の行は何も止めない。 */
  quarantineResolvers?: QuarantineResolvers;
  openaiUsage?: CodexAppServerProbe;
  /** ADR 0116 決定4: Provider → 資格情報の不在の理由。scheduler へそのまま渡す。 */
  credentialAbsence?: Partial<Record<Provider, () => string | undefined>>;
  /** ADR 0110 決定1/3 / issue #544: この task が走りうる実行設定(Provider 順位順、
   *  除外は未適用)。pickup のゲート・queue の skipped 表示・Pickable head の判定が
   *  同じ1つの式を共有するための口。registry なしの盤面も合成の定義1つでこれを持つ
   *  (ADR 0140 決定3)。 */
  taskExecutionCandidates: TaskExecutionCandidates;
  /** Adapter-owned sandbox/tool-surface check. Its presence also arms the
   *  shared container and live human-surface check. Their common result is
   *  prepended to each Harness result, and the four questions are re-run at
   *  boot, pickup, and its Confirmation answer time. */
  harnessContainment?: HarnessContainmentCheck;
  /** ADR 0259 決定5: (codex, workspace) の組の question への回答時に撃ち直す検査。Absent → その回答は拒まれる。 */
  codexWorkspaceContainment?: CodexWorkspaceCheck;
  /** ADR 0331 決定8: Worker MCP 到達性の解放の probe(Harness ごと)。盤面は `probeWorkerMcpReachability` で包んで撃つ。
   *  起動時と pickup ごとには撃たない。Absent → 解放の検証ができない。 */
  workerMcpReachability?: WorkerMcpReachabilityProbe;
  /** ADR 0473 決定3: Claude の Harness の封じ込めの回答の受理時にだけ撃つ入れ子の探索の probe。起動時と pickup ごとには撃たない。
   *  Absent → claude-code の封じ込めの回答は拒まれる。 */
  nestedDiscoveryProbe?: () => Promise<NestedDiscoveryProbeResult>;
  /** ADR 0452 決定3: Harness ごとの、session の台帳から走っている subagent を読む口。Absent → 台帳を持つ Harness の session の成果を
   *  記録する verb は、確かめられないので回収される。 */
  subagentLedgers?: McpDeps["subagentLedgers"];
  /** ADR 0331 決定8: 開いている Worker MCP の probe の id。Worker MCP の router が `?probe=` をここで引く。
   *  合成 root が空の集合を渡し、テストは id を直に足し引きするために自分のものを渡す。Absent → probe の扉は閉じている。 */
  probeIds?: Set<string>;
  /** この盤面の代理 MCP の上流(ADR 0327 決定4)。Absent → どの代理サーバも未設定。 */
  proxiedEndpoints?: McpDeps["proxiedEndpoints"];
  /** registry の代理サーバの定義(ADR 0327 決定4)。pickup と人間面が読む —— agent の verb の読みは `verbRegistryReads`。Absent → registry の無い盤面。 */
  proxiedServers?: McpDeps["proxiedServers"];
  /** ADR 0186 決定3: Board call の口が呼び出しのたびに読む Harness の CLI の版の検査。
   *  **省略できない** —— 渡し忘れで版の門が開かないように。 */
  checkHarnessCliVersion: HarnessContainmentCheck;
  /** ADR 0097 決定2 / issue #446: per-provider authentication probes — the
   *  re-verification a provider-auth Confirmation question's answer fires.
   *  The board's own provider (anthropic) is folded in from `cliAuth` below —
   *  every provider is resource-scoped (ADR 0098 決定6). Absent a provider's
   *  entry → its answer cannot be verified and is refused. */
  providerCliAuth?: Partial<Record<Provider, CliAuthCheck>>;
  /** ADR 0184 決定5: 行の Quarantine への回答を受理する前に、その model id で最小の1ターンを
   *  走らせる Provider ごとの probe。口の無い Provider の行への回答は拒まれる。 */
  modelProbes?: Partial<Record<Provider, ModelProbe>>;
  /** ADR 0052: remote-backed registry availability check for boot and pickup. */
  registryAvailability?: RegistryAvailabilityCheck;
  /** ADR 0553 決定4: the registry's remote, asked again while it gives no answer. Absent → the registry has no remote. */
  registryRemote?: RegistryRemote;
  /** ADR 0402 決定3: このホストの `gh --version` の読み。「gh の版」の Quarantine の回答の受理が読み直す。Absent → その回答は拒まれる。 */
  readGhVersion?: () => Promise<string>;
  /** ADR 0070: live Claude authentication probe. */
  cliAuth?: CliAuthCheck;
  /** ADR 0075: optional configured expiry used only for advance warning. */
  cliAuthExpiresAt?: Date;
  /** ADR 0542 決定2: when the host CLI's `/login` expires. Not asked while the board's env holds a long-lived token. */
  claudeLoginExpiry?: () => Promise<Date | undefined>;
  /** ADR 0024 / issues #211 and #236: the board's GitHub identity, for
   *  pickup- and completion-time fetches of a remote-backed workspace. Absent
   *  → the board declares no GitHub identity and those fetches run bare, the
   *  same posture as the optional `github` client above. */
  githubAuth?: GitHubAuth;
  /** ADR 0093 決定5: the user token file's path, for the settings surface's
   *  "logged in to GitHub" reading. The path, not the resolved identity above:
   *  `npm run github-login` writes the file while the board runs, and the
   *  screen has to show that without a restart. */
  githubTokenFile?: string;
  /** The pull half of the roster (issue #43 / ADR 0014), read fresh against
   *  the registry by the caller — same pattern as `agentRegistered`. Absent
   *  → no registry configured, so `list_agents` reports only `human`. */
  listAgents?: () => RosterAgent[];
  /** The settings surface's workspace verbs (issue #57), bound to the
   *  registry clone / base dir / GitHub client by main.ts. Absent → no
   *  registry configured; the /api/workspaces routes report 503. */
  workspaceAdmin?: Partial<WorkspaceAdmin>;
  /** The settings surface's agent verbs (issue #71), workspaceAdmin's twin —
   *  bound to the registry clone by main.ts. Absent → no registry configured;
   *  the /api/agents routes report 503. */
  agentAdmin?: Partial<AgentAdmin>;
  /** The settings surface's profile verbs (issue #77), agentAdmin's twin —
   *  bound to the registry clone by main.ts. Absent → no registry configured;
   *  the /api/profiles routes report 503. */
  profileAdmin?: Partial<ProfileAdmin>;
  /** The skills picker's candidate source (issue #106 / ADR 0025 点4), bound by
   *  server-options.ts to the adapter's neutral-cwd /usage ping. Absent → GET /api/skills
   *  degrades to an empty candidate set (never 503). */
  hostSkills?: (call: BoardCall) => Promise<string[] | null>;
  /** 本番の Board call を撃つ口たち(ADR 0136 決定2)。どれも Board call の口から組まれ、
   *  口は容器と時計が揃う `startServer` の中にしか無いので、口を受け取って組む形で渡す
   *  (`hostSkills` と同じ形)。返った口は同名のフィールドに重なる —— テストはその
   *  フィールドへ fake を直に渡す。 */
  boardCallers?: (call: BoardCall) => BoardCallers;
  /** The display-time translation seam (issue #47 / ADR 0015). Absent →
   *  POST /api/translate reports the LLM as unreachable. */
  translationClient?: TranslationClient;
  /** The seam that words a session's records for a conversation (ADR 0552 決定4). Absent → conversations show the records as written. */
  conversationTextClient?: ConversationTextClient;
  /** The allocation review's Board call seam (ADR 0111 決定4 / ADR 0172): only
   *  the poll's sweep fires it. Absent → no allocation annotation is written. */
  allocationClient?: AllocationClient;
  /** The attribution's Board call seam (ADR 0115 / issue #574). Absent → a
   *  hand-over to repair leaves every objection unattributed (RCA stands as before). */
  attributionClient?: AttributionClient;
  /** The Behavior candidate drafting Board call seam (ADR 0120 / issue #617).
   *  Absent → no candidate is drafted from an attributed objection. */
  behaviorDraftClient?: BehaviorDraftClient;
  /** ADR 0040 / issue #149: 盤面の固定点(状態パスの5点と ADR 0377 決定3 の registry clone)と、boot
   *  時に一斉検査する登録済み workspace の列挙。Absent → 守る状態パスを持たない
   *  盤面(実プロセスの env を持たないテスト盤面の既定形)。main.ts は常に渡す。
   *
   *  ここが持つのは**早く騒ぐ側**だけで、床は pickup にある —— 名前の場所は pickup の述語(ADR 0377 決定4)、
   *  task の checkout は spawn の検査(ADR 0356)が見る。workspace は WebUI から実行時に登録できるので、boot 一点では
   *  取りこぼす。`paths` は pickup の述語と quarantine 解除の検証にも同じものが渡る。 */
  boardState?: {
    paths: BoardStatePath[];
    /** 登録済み workspace を registry から fresh に解決したもの。列挙が投げても
     *  起動は続く(sweepBoardStateOverlap が握る)。 */
    listWorkspaces: () => WorkspaceConfig[];
  };
  /** 盤面の家の識別子(ADR 0436 決定3)—— 名前の場所の所属の印に照らし、worker の区画の中の家の領域と人間面の cookie の名を分ける(決定6)。main.ts と
   *  `bootTidepool` は家を開いた口から渡す。Absent → 印を照合せず、区画も cookie の名も分けない(家を通らずに `startServer` を直に呼ぶテスト盤面)。 */
  boardHomeId?: string;
  /** ADR 0512 決定2: Codex の spawn ごとの `HOME` の置き場(`BoardHomePlaces.codexHomesDir`)—— 起動時の復旧が task の接頭辞で消す。**省略できない** ——
   *  既定を持つと、配線を1本忘れた盤面の復旧が黙ってこの置き場を見なくなる。家を通らないテスト盤面は在らない dir を渡してよい(無い置き場は読み飛ばす)。 */
  codexHomesDir: string;
  /** 容器機構(ADR 0099 決定2 の唯一の新 seam)。**省略できない** — 既定を持つと、
   *  配線を1本忘れた盤面が黙って弱い回収へ落ちる(ADR 0099 決定5 が禁じている
   *  状態そのもの)。本番の選択は合成 root の `boardContainerRuntimeFor`。 */
  containerRuntime: ContainerRuntime;
  /** worker の区画(ADR 0477 決定4)。`containerRuntime` と同じく**省略できない** —— 既定を持つと、配線を忘れた盤面が worker の置き場を
   *  盤面の置き場と同じ filesystem に作る。 */
  workerArea: WorkerArea;
  /** 盤面の sandbox を作る口(ADR 0556)。`containerRuntime` と同じく**省略できない** —— テストの盤面が黙って本物を動かさない。 */
  boardSandbox: MakeBoardSandbox;
  /** 盤面と Harness の資格情報の file。盤面の sandbox の中から読めないことを確かめる(ADR 0556 決定3)。`boardSandbox` と同じく**省略できない** ——
   *  配線を忘れた盤面が、確かめないまま閉じていると答えない。 */
  credentialFiles: BoardSandboxCheckInput["credentialFiles"];
  /** transcript の器(ADR 0149 決定5)。`containerRuntime` と同じく**省略できない** ——
   *  既定を持つと、失敗の一撃が配線されない器で黙って走る。 */
  transcripts: TranscriptStore;
}

/** ADR 0477 決定6: 区画の空きを読む間隔 —— 走っている間に観測するため。道具は ENOSPC の後に書きかけを自分で消すので、短く取る。読むのは statfs 1回。 */
const AREA_WATCH_INTERVAL_MS = 10 * 1000;

/** `boardCallers` が組む口の一覧。 */
export type BoardCallers = Pick<
  ServerOptions,
  | "draftClient"
  | "translationClient"
  | "conversationTextClient"
  | "allocationClient"
  | "attributionClient"
  | "behaviorDraftClient"
  | "openaiUsage"
  | "harnessContainment"
  | "codexWorkspaceContainment"
  | "workerMcpReachability"
  | "nestedDiscoveryProbe"
  | "cliAuth"
  | "claudeLoginExpiry"
  | "providerCliAuth"
  | "modelProbes"
>;

export interface TidepoolServer {
  port: number;
  mcpPort: number;
  stop: () => Promise<void>;
}

/** 各面の port を分ける env。 */
const PORT_ENV = { "human surface": "PORT", "Worker MCP": "MCP_PORT" } as const;
type Surface = keyof typeof PORT_ENV;

/** ADR 0436 決定6: listen する port が使用中 —— どちらの port かと、分ける env を言って起動を拒む。 */
export class PortInUseError extends Error {
  constructor(surface: Surface, port: number) {
    super(`the ${surface} port ${port} is already in use — stop the process using it, or start this board on a different port (${PORT_ENV[surface]})`);
    this.name = "PortInUseError";
  }
}

/** 127.0.0.1 で listen する。使用中の port は PortInUseError で、それ以外の失敗はそのまま投げる。 */
function listenOnLoopback(app: express.Express, port: number, surface: Surface): Promise<import("node:http").Server> {
  return new Promise((resolve, reject) => {
    // Express 5 は listen の失敗も同じ callback に渡す
    const l = app.listen(port, "127.0.0.1", (err) => {
      if (!err) resolve(l);
      else reject((err as NodeJS.ErrnoException).code === "EADDRINUSE" ? new PortInUseError(surface, port) : err);
    });
  });
}

export async function startServer(given: ServerOptions): Promise<TidepoolServer> {
  const { db } = given;
  const slot = new Slot();
  const containers = new ProcessContainers(
    given.containerRuntime,
    given.boardHomeId === undefined ? given.workerArea : homeWorkerArea(given.workerArea, given.boardHomeId),
  );
  // ADR 0136: Board call は呼び出しごとの容器の中で起きる。口は容器の supervisor と
  // 時計しか要らないが、その2つが揃うのがここだけなので組み立てもここに置く。
  // 回収済み観測の不成立は worker session の回収失敗と同じ Containment quarantine へ
  // 落とす(新しい quarantine 族は立てない — 決定6)。回収 timeout は watchdog と
  // 同じ既定を共有する —— `options.watchdog` は任意なので定数のほうから取る。worker session の
  // 読み切りの上限も同じ値(ADR 0201 決定2)。
  const reclaimTimeout = given.watchdog?.reclaimTimeout ?? RECLAIM_TIMEOUT;
  // 封じ込めの検査をしない Harness: 通る agent が居ないか、通る Provider がどれも資格情報の不在を報告する(scheduler が
  // その経路を選ばないのと同じ不在、ADR 0116 決定4)。組み込みは Codex にも乗る(ADR 0337 決定1)ので、codex を入れていない
  // 盤面は agent の有無だけでは解けない question を起動時に立てる(#683)
  const harnessUnused = (harness: Harness) =>
    given.quarantineResolvers?.harnessContainment?.([harness]).length === 0 ||
    PROVIDER_VALUES.filter((provider) => canonicalHarness(provider) === harness).every((provider) => given.credentialAbsence?.[provider]?.() !== undefined);
  // ADR 0119 決定3・4: pickup の契機は scheduler より先に組まれる deps(中断の一撃・起動時の
  // 復旧)にも要るので、scheduler を後から解決する。解決するのは起動完了の時点(この関数の
  // 末尾)である —— listen の前に poll が走れば、封じ込め検査がまだ bind していない人間面を
  // 撃って fail-closed の quarantine に落ちる。それより前に届いた契機(復旧の後始末の完走を
  // 含む)は捨ててよい: 起動完了の poll が同じ盤面を読む。
  let startedScheduler: Scheduler | undefined;
  const pollNow = () => startedScheduler?.pollNow();
  const boardCalls = createBoardCalls({
    containers,
    clock: given.clock,
    reclaimTimeout,
    pollNow,
    onReclaimTimeout: (reason) => quarantineContainment(db, reason, given.clock.now()),
    checkCliVersion: given.checkHarnessCliVersion,
    // ADR 0186 決定3: 版の不一致で断ったら、pickup の検査と同じ鍵の封じ込めの隔離へ(1資源につき1枚)。版が観測不能なら、観測不能の停止へ
    // (ADR 0537 決定8)。
    // 封じ込めの検査を持たない盤面(registry 無し)と、検査しない Harness(`harnessUnused`)では立てない ——
    // 起動時の検査(下)と同じ線。立てても回答の再検査が無く解けない question になり、codex を入れていない
    // 盤面では App Server の互換性検査が起動時に立ててしまう
    onCliVersionRefused: (harness, reason, unobservable) => {
      if (!containmentRechecks) return;
      if (harnessUnused(harness)) return;
      registerQuarantine(db, unobservable ? "harnessContainmentUnobservable" : "harnessContainment", harness, reason, given.clock.now());
      if (unobservable) containmentRechecks.arm(harness);
    },
    onAllotmentHit: (hit, who) => {
      // 停止が開いている間の当たりは登録口が何も足さず、Board call には記録を持つ task も無い —— log にだけ残す
      if (openAllotmentStop(db)) console.error(`[board-call] ${who} reached its limit of ${allotmentOf(hit)} while an allotment stop was already open`);
      else registerAllotmentStop(db, hit, who, given.clock.now());
    },
  });
  // ADR 0402 決定3: 盤面が撃つ gh の版の門の拒否と通過を、「gh の版」の question の信号にする
  const options: ServerOptions = { ...given, ...given.boardCallers?.(boardCalls.call), github: given.github && withGhVersionQuarantine(given.github, db, given.clock) };
  // ADR 0099 決定5: boot 時の機構前提検査。不成立の platform を黙って弱い回収へ
  // 落とさない — 毎 boot の live kill canary は行わず、前提の存在だけを見る。
  // 同じ検査は封じ込め能力の合成(下)にも入り、pickup と quarantine 回答時に
  // 読み直される — ここは containment ゲートを持たない盤面のための boot 時の1回。
  // shortcut: 停止範囲は盤面全体(既存の Containment quarantine)。今日の盤面に
  // platform-scoped の停止は無く、この盤面が走るホストは1つである。
  // spec #586 B: 索引の版(tokenizer id + 前処理の版)が今の版と違えば events から作り直す
  ensureMemoryIndex(db, options.clock.now());
  const runtimePreflight = containers.preflight();
  if (!runtimePreflight.available && !options.harnessContainment) {
    quarantineContainment(db, runtimePreflight.reason, options.clock.now());
  }
  const { workspaceAdmin, agentAdmin, profileAdmin, registryAvailability } = options;
  // ADR 0052 決定2 の起動時 refresh は**ここには無い**。合成 root
  // (`buildServerOptions`)が registry を読む前に撃つ —— そこより後ろに置くと、
  // remote-tracking ref が欠けた盤面では合成側の読みが先に落ち、fail-open が
  // 働く前に起動が終わってしまう。`registryAvailability` はこの下の pickup
  // ゲートと、回答時の検証つき解除のために運ばれる。
  // a restart interrupts any running task (ADR 0001): it drops into the same
  // failure-escalation path as a watchdog kill, so the slot never wedges past
  // a restart (#9) — no graceful-drain machinery exists or is needed.
  // 失敗の記録の瞬間に後始末へ入る(ADR 0254 決定1)。tree rule はここでは撃たない —— 前提検査が
  // 通った起動ではこの下の起動時の復旧が、通らなかった起動では pickup の門が走らせる(ADR 0109 決定5 / ADR 0254 決定2)
  // ADR 0315 決定1・3: 前の盤面が閉じ切らなかった session を閉じる復旧。対象の線(watermark)はこの起動の時点の最大 event id ——
  // 起動の後に走るとき、この盤面が後から spawn した session に偽の exit を書かない。もう1つの仕事は一時領域の削除の門(ADR 0344 決定5)——
  // この線より後の spawn がある task の領域は消さない
  const watermark = latestEventId(db);
  const recordCloseOptions = () => ({
    logDir: options.transcripts.dir,
    sessionDirParents: [containers.areaPath, options.codexHomesDir],
    watermark,
    now: options.clock.now(),
  });
  const closeLeftOpenSessions = () => closeUnclosedSessions(db, recordCloseOptions());
  const interrupted = db
    .prepare("SELECT id FROM tasks WHERE status = 'in_progress' AND teardown_started_at IS NULL")
    .get() as { id: string } | undefined;
  if (interrupted) {
    const task = getTask(db, interrupted.id)!;
    // ADR 0342 決定2: 盤面は書きの拒否でも終わり、起動は終わった原因を読めないので、文面は原因を言わない
    registerFailureAndMarkTeardown(
      db,
      task,
      `board process ended during task: ${task.title}`,
      "the board process ended while this task was in progress; there is no self-report.",
      options.clock.now(),
    );
  }
  // 前提検査が通った起動だけ、後始末の復旧より前に同期で(通らなかった起動では、後始末の再開 `resumeAfterRestart` がその手前で走らせる)
  if (runtimePreflight.available) closeLeftOpenSessions();
  // ADR 0040 / issue #149: 登録済み全 workspace への一斉検査。**scheduler より
  // 前**に撃つ — 重なっている workspace のタスクが最初の poll で slot に入る前に
  // needs-human を立てておきたい。起動は拒まない(床は pickup 側)。
  if (options.boardState) {
    sweepBoardStateOverlap(
      db,
      options.boardState.paths,
      options.boardState.listWorkspaces,
      options.clock.now(),
    );
  }
  // pickup の述語・登録・解除の検証が名前の場所に撃つ、盤面の側の材料(固定点と家の識別子)
  const placeBoardState: BoardState = { fixedPoints: options.boardState?.paths, homeId: options.boardHomeId };
  // ADR 0218 決定6: 書いた effort で走らない行は、最初の poll より前に pickup と Board call から外す
  quarantineRowsOffClaudeEffortRules(db, options.clock.now());
  const app = express();
  // ADR 0036 / issue #153: 人間面の credential。**app への登録より前**に置くのが
  // 射程の担保 — 以降 `app` に何が生えても(将来の管理MCP mount を含む)、この
  // 1本を通らずに到達できるルートは存在しない。bootstrap だけが手前に立つ。
  // **`mcpApp` には絶対に掛けない**: 掛けると全 worker が死ぬ。
  const auth = createHumanSurfaceAuth(options.credential, options.boardHomeId);
  app.use(auth.bootstrap);
  app.use(auth.require);
  // credential の**後**に置く: 無認証リクエストは 415 ではなく 401 で落ちる
  app.use(auth.requireJsonContentType);
  const conversationTexts = options.conversationTextClient &&
    createConversationTexts({ db, clock: options.clock, workspace: options.workspace, resolveWorkspace: options.resolveWorkspace, client: options.conversationTextClient });
  // exit の観測・分類は時限の設定によらず watchdog が受ける(ADR 0309)。
  let watchdog: Watchdog | undefined;
  const sessionTeardown: TeardownDeps = {
    db,
    clock: options.clock,
    slot,
    resolve: buildWorkspaceResolver(options.resolveWorkspace, options.workspace),
    heldForContainment: (taskId) => watchdog?.heldForContainment(taskId) ?? false,
    pollNow,
  };
  // ADR 0118: worker が1度も走らなかった pickup の一撃。scheduler の観測点と、`WorkerSessions` の手を通るほかの観測点が呼ぶ
  const onSpawnFailed = spawnFailureHandler(sessionTeardown, containers);
  // ADR 0448 決定1・4: spawn の線が起動の前に止めた pickup の一撃
  const onInstructionStop = instructionStopHandler(sessionTeardown, containers);
  // ADR 0266 決定3・4: 記録の器が書けない pickup の一撃。盤面全体の停止と `todo` への復帰を同じ transaction に置く。
  const onRecordContainerFailed = recordContainerHaltHandler(sessionTeardown, containers);
  // ADR 0149: 走ってから transcript が書けなくなった session の一撃
  options.transcripts.onFailed = transcriptFailureHandler(sessionTeardown, containers);
  // ADR 0556 決定3: 盤面の面へ届かないことは、bind した実 port で確かめる。port は listen の後に決まる
  let boardSurfaces: BoardSandboxCheckInput["surfaces"];
  const boardSandboxAvailability = (allowedDomains: readonly string[], taskType: TaskType) =>
    checkBoardSandbox({ make: options.boardSandbox, containers, clock: options.clock, watchReclaim: boardCalls.watchReclaim, credentialFiles: options.credentialFiles, surfaces: boardSurfaces, allowedDomains, taskType });
  const boardSandboxes = new BoardSandboxes(options.boardSandbox, containers, options.clock);
  const worker = options.worker({
    db,
    clock: options.clock,
    reclaimTimeout,
    containers,
    boardCall: boardCalls.call,
    githubIdentity: options.github !== undefined,
    checkBoardSandbox: boardSandboxAvailability,
    takeBoardSandboxRefusals: (sessionId) => boardSandboxes.takeRefusals(sessionId),
    openaiUsage: options.openaiUsage,
    onSpawnFailed,
    onRecordContainerFailed,
    onPickupStopped: (taskId, sessionId, payload) => onPickupStopped(taskId, sessionId, payload),
    // ADR 0145: watchdog は worker の後に組まれるので、遅延で引く。exit は pickup の後でしか来ず pickup は組み上がった後に始まる —— 無ければ束の書く step を黙って落とさず投げる
    onWorkerExited: (taskId, exit, facts) =>
      watchdog!.onWorkerExited(taskId, exit, {
        ...facts,
        // ADR 0552 決定4: session の記録が exit まで書き終わってから始め、待たない
        writes: [...facts.writes, () => conversationTexts?.sessionEnded(facts.workerSpawnedEventId, taskId)],
      }),
    onSessionCloseStep: (taskId, spawnId, step) => runTeardownSteps(sessionTeardown, taskId, ...sessionCloseSteps(spawnId, [step])),
    transcripts: options.transcripts,
  });
  const providerCliAuth: Partial<Record<Provider, CliAuthCheck>> = {
    ...(options.cliAuth && { anthropic: options.cliAuth }),
    ...options.providerCliAuth,
    ...(options.openaiUsage && {
      openai: async () => {
        const result = await options.openaiUsage!();
        if (result.status === "observed") return { status: "authenticated" as const };
        return {
          status: codexProbeStop(result) ? ("unauthorized" as const) : ("unknown" as const),
          reason: result.reason,
        };
      },
    }),
  };
  // ADR 0184 決定5: openai の行の回答は model 一覧の読み直しで検査する —— 使用量と同じ App Server の往復
  const openaiUsage = options.openaiUsage;
  const modelProbes: Partial<Record<Provider, ModelProbe>> | undefined = openaiUsage
    ? {
        openai: async (model, effort) => {
          const result = await openaiUsage();
          if (result.status !== "observed") {
            return { status: codexProbeStop(result) ? "unauthorized" : "unknown", reason: result.reason };
          }
          const unlisted = whyRowUnlisted(result, model, effort);
          return unlisted ? { status: "refused", reason: unlisted.reason } : { status: "runs" };
        },
        ...options.modelProbes,
      }
    : options.modelProbes;
  // resolved here for this board's actual wiring, same as `worker.id` below
  // — GLOSSARY.md's Auditor never reads as unset (issue #42). Consumers built
  // directly rather than through startServer (e.g. a unit test constructing
  // McpDeps by hand) still carry their own `?? DEFAULT_AUDITOR_NAME` fallback
  // (mcp.ts's attributedActorId, worker-session.ts's start()) — defense in
  // depth.
  const auditorName = options.auditorName ?? DEFAULT_AUDITOR_NAME;
  const interviewerName = options.interviewerName ?? DEFAULT_INTERVIEWER_NAME;
  // ADR 0368 決定1: scheduler と `WorkerSessions` から戻す pickup は、停止の門と同じ既定で確かめる。
  const onPickupStopped = queueReturnHandler(sessionTeardown, containers, {
    defaultWorkspaceName: options.workspace?.name,
    defaultAgentName: worker.id,
    auditorName,
    interviewerName,
  });
  // 着地と pickup が同じ1つに数える(ADR 0553 決定8・9)。確かめ直しの持ち主は後で組まれる
  const remoteFailures = createRemoteFailures({ db, clock: options.clock, github: options.github, rechecks: () => [landing.recheckPrReads, scheduler.recheckIssueReads, scheduler.workspaceFetches.recheck, ...(scheduler.registryWait ? [scheduler.registryWait.recheck] : [])] });
  const landing = createLanding({
    db,
    remoteFailures,
    clock: options.clock,
    assigneeDeps: { agentRegistered: options.agentRegistered, resolvesToBuiltIn: options.resolvesToBuiltIn },
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    github: options.github ?? null,
    resolveAuthority: options.resolveAuthority,
    defaultAgentName: worker.id,
    registryCandidates: options.registryCandidates,
    isProtectedWorkspace: options.isProtectedWorkspace,
    githubAuth: options.githubAuth,
    workspacesDir: options.workspacesDir,
    boardState: placeBoardState,
    // scheduler は後で組まれ、起動完了で解決される(pollNow と同じ遅延束縛)
    pickupIdle: () => startedScheduler?.idle() ?? Promise.resolve(),
    pollNow,
    // ADR 0482 決定4: 外の変化を観測した走っている解き手を止める —— watchdog は後で組まれる(人間の停止と同じ口、梯子を持つ盤面だけ)
    stopSession: (taskId, recordStop) => (options.watchdog && watchdog ? watchdog.stopSession(taskId, recordStop) : "nothing running"),
  });
  const landingWorkspaces = buildWorkspaceResolver(options.resolveWorkspace, options.workspace);
  const protectedBranchCi = landingWorkspaces && options.github
    ? createProtectedBranchCiWatch({ db, clock: options.clock, github: options.github, resolveWorkspace: landingWorkspaces, landing })
    : undefined;
  // ADR 0109 決定5: 後始末の未了は再起動をまたぐ事実である。in-memory の callback は
  // 盤面の crash を越えないので、行に残った未了をここで拾い、**容器機構の前提検査が
  // 「前の盤面のプロセスは残っていない」を証明してから**残りを完走させる —— 証明の前に
  // 進めば、生き残った process の居る workspace を盤面が書く(#382 が sparse-checkout の
  // 復元で踏んだのと同じ形で、置き場所も同じ)。検査が通らない間は pickup の門
  // (`resumeOwedTeardown`)が行に残った未了を見て pickup を止めており、検査が通った poll が
  // 残りを走らせる(ADR 0254 決定2)。
  // 撃たない条件(ADR 0112 決定4)は `resumeUnfinishedTeardown` が持つ。
  //
  // 起動時復旧と、落ちた後始末の受理の門(ADR 0112 決定3)が通る後始末は同じものである。
  const teardownDeps: TeardownDeps = {
    db,
    clock: options.clock,
    slot,
    resolve: buildWorkspaceResolver(options.resolveWorkspace, options.workspace),
    githubAuth: options.githubAuth,
    boardHomeId: options.boardHomeId,
    pollNow,
  };
  requeueApprovedInstructionStops(db, options.clock.now());
  const teardownRecovery = runtimePreflight.available ? resumeUnfinishedTeardown(teardownDeps) : undefined;
  // `harnessContainment` is the one production option. startServer prepends
  // the shared container/human-surface result to each adapter's sandbox/tool
  // result, so a common failure becomes one quarantine per Harness rather than
  // a separate board-wide stop. Only this layer knows the bound human port.
  let probeHumanSurface: (() => Promise<ContainmentCapability>) | undefined;
  const adapterContainment = options.harnessContainment;
  const containment = adapterContainment
    ? composeCommonContainment(() => containers.preflight(), () => probeHumanSurface?.())
    : undefined;
  const harnessContainment = adapterContainment && containment
    ? async (harness: Harness) => {
        const common = await containment();
        return common.available ? adapterContainment(harness) : common;
      }
    : undefined;
  const containmentRechecks = harnessContainment && startContainmentRechecks({ db, clock: options.clock, check: harnessContainment, unused: harnessUnused, pollNow });
  // ADR 0331 決定8: 解放の probe は bind した Worker MCP の扉を、router と同じ id の集合で叩く。URL は listen の後に決まる
  // (テスト盤面は mcpPort: 0)ので、`probeHumanSurface` と同じく後から組む
  const probeIds = options.probeIds ?? new Set<string>();
  let workerMcpUrl = "";
  const reachabilityProbe = options.workerMcpReachability;
  const workerMcpReachability = reachabilityProbe && ((harness: Harness) => probeWorkerMcpReachability(probeIds, workerMcpUrl, harness, reachabilityProbe));
  // 人間 verb には後始末の deps 一式ではなく、束ねた callback ひとつを渡す
  // (`containment` / `registryAvailability` と同じ配線)。
  const teardownQuarantine = (taskId: string) => {
    // ADR 0112 決定3 Status 追記: 残りの撃ち直しも再起動を跨いだ後始末も、前の盤面の process が残っていないという前提の後に走る
    const preflight = containers.preflight();
    if (!preflight.available) throw new DomainError(preflight.reason);
    return acceptTeardownQuarantine(teardownDeps, taskId);
  };
  const closeUnclosedSession = async (spawnId: number) => {
    // ADR 0315 決定1: 起動時の復旧と同じ門 —— 前の盤面の process が残っていないと証明できない間は、記録から閉じず後始末も再開しない
    const preflight = containers.preflight();
    if (!preflight.available) throw new DomainError(preflight.reason);
    return acceptUnclosedSession(teardownDeps, spawnId, () => closeSessionFromRecord(db, spawnId, recordCloseOptions()));
  };
  // 振り返り Board call の束: scheduler(poll の sweep)と 異議を修理へ渡す口へ同じ1つを渡す
  const retrospectiveCalls: RetrospectiveCallDeps = {
    allocationClient: options.allocationClient,
    attributionClient: options.attributionClient,
    behaviorDraftClient: options.behaviorDraftClient,
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    containers,
    agentRegistered: options.agentRegistered,
    recordDir: options.transcripts.dir,
  };
  // ADR 0099 決定3 / ADR 0136: 回収済み観測を待って止まっている容器の門。単位は
  // 2つ(worker session と、盤面の sandbox の検査を含む Board call の帳簿)なので、回答受理側・pickup の門・読み口(ADR 0347 決定3)が
  // 読む口もその2つの合成である —— 片方だけを読むと、もう片方の未回収を抱えたまま quarantine が解ける。
  const reclaim: PendingReclaim = {
    pendingReclaim: () => watchdog?.pendingReclaim() ?? boardCalls.pendingReclaim(),
    // 受理が動かすのは slot だけなので watchdog にしか用は無い —— Board call の
    // 未回収は `pendingReclaim` が容器を読み直した時点で解ける。
    acceptReclaimed: () => watchdog?.acceptReclaimed(),
  };
  const workerMcpScope = {
    db,
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    workspaceEntryAt: options.workspaceEntryAt,
    github: options.github,
    authority: options.authority,
    resolveAuthority: options.resolveAuthority,
    defaultAgentName: worker.id,
    auditorName,
    interviewerName,
    agentAdmin,
  };
  const issueContent = new IssueContentCache(db);
  const proxied: ProxiedServerReads = { agentAdmin, proxiedServers: options.proxiedServers, proxiedEndpoints: options.proxiedEndpoints };
  const scheduler = startScheduler({
    db,
    remoteFailures,
    clock: options.clock,
    slot,
    worker,
    containers,
    onSpawnFailed,
    onRecordContainerFailed,
    onPickupStopped,
    onInstructionStop,
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    workspacesDir: options.workspacesDir,
    auditorName,
    interviewerName,
    github: options.github,
    issueReadRecorded: issueContent.invalidate,
    issueViewVisible: (task, issueRepo) => surfacedGitHubOperations(workerMcpScope, task, issueRepo).includes("issue_view"),
    openaiUsage: options.openaiUsage,
    credentialAbsence: options.credentialAbsence,
    taskExecutionCandidates: options.taskExecutionCandidates,
    harnessContainment,
    onContainmentUnobservable: containmentRechecks?.arm,
    pendingReclaim: reclaim.pendingReclaim,
    resumeOwedTeardown: () => {
      const owed = sessionInTeardown(db);
      if (!owed) return undefined;
      const preflight = containers.preflight();
      if (preflight.available) {
        // 開いている落ちた後始末・閉じ切らなかった session の question は、受理が撃ち直す(ADR 0112 決定4 / ADR 0344 決定4)
        if (!sessionHaltOpen(db, owed.taskId)) watchdog?.resumeTeardown();
      } else if (openQuarantineValues(db, "harnessContainment").length === 0) {
        // Harness Containment の回答は同じ前提検査を読み直すので、開いていれば重ねない(ADR 0254 決定2)
        quarantineContainment(db, preflight.reason, options.clock.now());
      }
      return `task ${owed.taskId} still has a teardown to finish from before the restart`;
    },
    registryAvailability,
    registryRemote: options.registryRemote,
    cliAuth: options.cliAuth,
    githubAuth: options.githubAuth,
    boardState: placeBoardState,
    listAgents: agentAdmin?.list,
    proxied,
    retrospectiveCalls,
    translationClient: options.translationClient,
    converge: () => landing.converge(),
    cancelResolverBeforePickup: (resolver) => landing.cancelResolverBeforePickup(resolver),
  });
  // ADR 0477 決定6: 区画が尽きたことは session が走っている間に観測する —— kernel は知らせないので空きを読む
  const stopAreaWatch = options.clock.setInterval(() => containers.checkArea(), AREA_WATCH_INTERVAL_MS);
  const handOver: HandOverDeps = {
    db,
    calls: retrospectiveCalls,
    now: () => options.clock.now(),
    assigneeDeps: { agentRegistered: options.agentRegistered, resolvesToBuiltIn: options.resolvesToBuiltIn },
    pollNow,
  };
  // an abandoned triage session may not pause pickup forever: the watchdog
  // closes it past the timeout, and reopening pickup is a "run now" trigger.
  // The same tick hands over the objections nobody did (ADR 0552 決定13)
  const stopTriageWatchdog = options.clock.setInterval(() => {
    if (closeStaleTriage(db, options.clock.now())) pollNow();
    void handOverOverdue(handOver);
  }, 60 * 1000);
  watchdog = startWatchdog({
    db,
    clock: options.clock,
    slot,
    worker,
    containers,
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    githubAuth: options.githubAuth,
    boardHomeId: options.boardHomeId,
    pollNow,
    config: options.watchdog,
    closeLeftOpenSessions,
  });
  // Human stop needs the timed ladder; the exit receiver also serves boards without it.
  const stopSession = options.watchdog ? watchdog.stopSession : undefined;
  // ADR 0137 決定5: 解除の門の map は WebUI と管理 MCP が共有する1つだけ
  const checks = quarantineChecks({
    db,
    defaultAgentName: worker.id,
    auditorName,
    interviewerName,
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    github: options.github,
    githubAuth: options.githubAuth,
    landing,
    agentRegistered: options.agentRegistered,
    resolvesToBuiltIn: options.resolvesToBuiltIn,
    agentDefinitionFailure: options.agentDefinitionFailure,
    listAgents: agentAdmin?.list,
    containment,
    reclaim,
    registryAvailability,
    // ADR 0444 決定2: 再起動を越えた後始末の再開は起動時の復旧と同じ前提検査の後に(ADR 0109 決定5)
    teardownAwaitingRegistry: () => acceptRegistryWait(teardownDeps, () => containers.preflight().available, closeLeftOpenSessions),
    teardownQuarantine,
    closeUnclosedSession,
    rerunPoll: () => scheduler.rerunPoll(),
    recheckRemote: async (repo) => {
      await remoteFailures.recheck(repo);
      scheduler.registryWait?.answered(repo);
      scheduler.workspaceFetches.humanAnswered(repo);
    },
    readGhVersion: options.readGhVersion,
    recheckProtectedBranchCi: protectedBranchCi?.recheck,
    providerCliAuth,
    modelProbes,
    clock: options.clock,
    harnessContainment,
    nestedDiscoveryProbe: options.nestedDiscoveryProbe,
    workerMcpReachability,
    proxiedServerFault: (server) => proxiedServerFault(proxied, server),
    codexWorkspaceContainment: options.codexWorkspaceContainment,
    recordDir: options.transcripts.dir,
    containers,
    workspacesDir: options.workspacesDir,
    // ADR 0040: quarantine 解除の検証が撃ち直す先。boot の一斉検査と pickup の
    // 述語と同じ1つの配列(3箇所で別々に組み立てない)
    boardState: placeBoardState,
    quarantineResolvers: options.quarantineResolvers,
  });
  // the auto_if_ci_green poll (issue #11): independent of the scheduler's
  // pickup poll, since it watches external CI state rather than the queue.
  // A no-op tick while pending_auto_merges is empty, same shape as the
  // triage watchdog above.
  const landingPollingEnabled = Boolean(landingWorkspaces && options.github);
  const stopAutoMergePoll =
    landingPollingEnabled
      ? options.clock.setInterval(() => {
          void landing.tick("auto_merge");
        }, 60 * 1000)
      : undefined;
  // the outside-merge scan (ADR 0079 決定3): its own, slower interval — the
  // freshness a human's pending judgement needs is human-scale, and folding
  // this into the 60s poll above would widen that poll's firing condition
  // from "the auto-merge queue is non-empty" to "a merge question is open".
  // For settling a PR with an open merge question, the scan buys comfort only
  // (correctness is the answer-time backstop's job). Other PRs have no open
  // question, so while tasks under their root are unsettled the board depends on
  // the scan to record their merge or close: a PR answered hold, a queued one
  // behind a closed landing gate, and one recorded as closed that is reopened and
  // merged (ADR 0265 決定6 の Status 追記). It is also the only reader that finds a conflict with the
  // protected branch on an escalate or external PR (ADR 0482 決定9); 10 minutes
  // suits that too, since that PR waits on a human answer or on GitHub's own
  // merge either way. And it is the only thing that returns a PR whose question
  // asked about unreported CI to the auto-merge queue (ADR 0227 の Status 追記,
  // #5523): without a human answer nothing else moves that PR, and the up to 10
  // minutes it waits after its checks report is accepted. So the 10 minutes is
  // not a thing to "fix" down to 60 seconds.
  // The protected branch's CI is read right after it (ADR 0535 決定2), so that the PRs the scan settled, restarted or gave a rerun
  // are no longer counted as waiting. The board may have closed its DB meanwhile.
  const stopOutsideMergeScan =
    landingPollingEnabled
      ? options.clock.setInterval(() => {
          void landing.tick("outside_merge").finally(() => (db.open ? protectedBranchCi?.tick() : undefined));
        }, 10 * 60 * 1000)
      : undefined;
  // ADR 0553 決定4: the remotes that landings got no answer from, asked again without holding the board
  const stopRemoteRecheck = landingPollingEnabled ? options.clock.setInterval(() => void landing.recheckRemote(), 60 * 1000) : undefined;
  // ADR 0546 決定5: its own interval, not the landing's 60s poll, so that a slow or failing label write never holds a landing back.
  const issueStateLabels = landingWorkspaces && options.github
    ? createIssueStateLabelSync({ db, clock: options.clock, github: options.github, resolveWorkspace: landingWorkspaces, registryCandidates: options.registryCandidates })
    : undefined;
  const stopIssueStateLabels = issueStateLabels && options.clock.setInterval(() => void issueStateLabels.tick(), 60 * 1000);
  // question push notifications (issue #14): a poll rather than a hook at
  // every registerTask call site, same shape as the two polls above. Tracks
  // the quiet-hours boundary itself so crossing it folds everything
  // accumulated overnight into one morning digest instead of a push per
  // question (createNotificationTick).
  const notificationTick = createNotificationTick(db, options.push, () => options.clock.now());
  const stopNotificationPoll = options.clock.setInterval(() => {
    void notificationTick.run();
  }, 60 * 1000);
  // ADR 0294 決定1: 最後の poll の失敗は queue の2つの読み口(`GET /api/queue`・`list_queue`)へ同じ1つを配る。
  // 落ちている issue の読みと workspace の fetch も同じ口で —— 載っている間は、GitHub を読む行と、その場所を開く行がそれを待つと見える(ADR 0328 決定7 / ADR 0553 決定3)
  const queueFailuresJson = () => {
    const lastPollFailure = scheduler.lastPollFailure();
    return { ...(lastPollFailure && { lastPollFailure }), issueReads: remoteFailures.issueReadWaits(), workspaceFetches: scheduler.workspaceFetches.stops(), registryWait: scheduler.registryWait?.waiting() };
  };
  const humanSurface: HumanSurfaceDeps = {
    db,
    issueContent,
    issueReadRecorded: issueContent.invalidate,
    clock: options.clock,
    pollNow,
    queueFailuresJson,
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    workspaceEntryAt: options.workspaceEntryAt,
    github: options.github,
    githubAuth: options.githubAuth,
    landing,
    registryCandidates: options.registryCandidates,
    draftClient: options.draftClient,
    defaultAgentName: worker.id,
    auditorName,
    interviewerName,
    agentRegistered: options.agentRegistered,
    resolvesToBuiltIn: options.resolvesToBuiltIn,
    // ADR 0099 決定3: 受理された確認回答が tree rule を走らせて slot を解放する
    reclaim,
    stopSession,
    quarantineChecks: checks,
    quarantineResolvers: options.quarantineResolvers,
    taskExecutionCandidates: options.taskExecutionCandidates,
    workspacesDir: options.workspacesDir,
    boardState: placeBoardState,
    workspaceAdmin,
    agentAdmin,
    proxiedServers: options.proxiedServers,
    proxiedEndpoints: options.proxiedEndpoints,
    resolveAuthority: options.resolveAuthority,
    profileAdmin,
  };
  app.use(
    "/api",
    createApiRouter(humanSurface, {
      vapidPublicKey: options.vapidPublicKey,
      hostSkills: options.hostSkills && (() => options.hostSkills!(boardCalls.call)),
      githubTokenFile: options.githubTokenFile,
      translationClient: options.translationClient,
      conversationTexts,
      handOver,
    }),
  );
  app.use("/admin-mcp", createManagementMcpRouter(humanSurface));
  // its own app/port (issue #37): `/mcp` never shares `port`, so publishing
  // `port` via `tailscale serve` can never also expose MCP tool calls
  const mcpApp = express();
  const mcpDeps: McpDeps = {
    ...workerMcpScope,
    slot,
    clock: options.clock,
    workspacesDir: options.workspacesDir,
    // ADR 0109 決定1: 最終 verb の後の解放は、この supervisor の回収済み観測の
    // 後ろでしか走らない
    containers,
    boardSandboxes,
    subagentLedgers: options.subagentLedgers,
    // ADR 0099 決定3: 梯子の底へ落ちた session の解放の門は確認 question ただ1つ ——
    // 遅れて届いた回収済み観測が跨がないよう、watchdog の保留を後始末が読む
    heldForContainment: watchdog?.heldForContainment,
    githubAuth: options.githubAuth,
    boardHomeId: options.boardHomeId,
    agentRegistered: options.agentRegistered,
    resolvesToBuiltIn: options.resolvesToBuiltIn,
    isProtectedWorkspace: options.isProtectedWorkspace,
    listAgents: options.listAgents,
    taskExecutionCandidates: options.taskExecutionCandidates,
    probeIds,
    pollNow,
    stopSession,
    ...options.verbRegistryReads,
    teardownResolveWorkspace: options.resolveWorkspace,
    proxiedEndpoints: options.proxiedEndpoints,
  };
  mcpApp.use("/mcp", createMcpRouter(mcpDeps), createProxiedMcpRouter(mcpDeps));
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  app.use(express.static(join(root, "public")));
  app.use("/tokens", express.static(join(root, "design-system", "tokens")));
  // sendFile with the `root` option (not a pre-joined absolute path): Express's
  // `send` then dotfile-checks only the URL's relative segment, so a board booted
  // from a checkout under a dot-directory (a git worktree in `.claude/…`) still
  // serves these. A pre-joined absolute path gets the whole path dotfile-checked
  // and `dotfiles: 'ignore'` 404s it (issue #108) — same `root`-option path
  // express.static above already relies on.
  app.get("/styles.css", (_req, res) => res.sendFile("design-system/styles.css", { root }));
  app.get("/_ds_bundle.js", (_req, res) => res.sendFile("_ds_bundle.js", { root }));

  const listener = await listenOnLoopback(app, options.port, "human surface");
  const mcpListener = await listenOnLoopback(mcpApp, options.mcpPort, "Worker MCP").catch((err: unknown) => {
    listener.close();
    throw err;
  });

  const human = listener.address() as AddressInfo;
  const mcp = mcpListener.address() as AddressInfo;
  boardSurfaces = { "human surface": human, "Worker MCP": mcp } satisfies Record<Surface, AddressInfo>;
  const humanPort = human.port;
  const mcpPort = mcp.port;
  workerMcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;
  // 自己検査を arm するのは**ここ**(listen の後)。ADR 0036 が測れと言っている
  // のは「token ファイルが読めたか」ではなく「組み上がった実物が無認証を断るか」
  // なので、撃つ相手はこの実ポートでなければならない。`options.port` ではなく
  // 実際に bind された番号を使う — テスト盤面は port: 0 で起こす。
  probeHumanSurface = () =>
    checkHumanSurfaceRefusesAnonymous(`http://127.0.0.1:${humanPort}${HUMAN_SURFACE_PROBE_PATH}`);
  // Harness resources some registry agent routes through (ADR 0110 決定1, via the
  // same resolver the quarantine stops use) and some Provider on it has credentials
  // for (`harnessUnused`) are inspected before boot returns.
  // Without a resolver both are. Pickup and Confirmation answers run the same
  // four-question check again.
  if (harnessContainment && containmentRechecks) {
    for (const harness of ["claude-code", "codex"] as const) {
      // ADR 0537 決定4: 開いている観測不能の question は、下の飛ばしより前に測り直す —— 飛ばされると、再起動の後に誰も測り直さない
      if (await containmentRechecks.atStartup(harness)) continue;
      try {
        if (harnessUnused(harness)) continue;
      } catch (err) {
        // 読めない registry で起動を拒まない(ADR 0052 決定4)—— 止まりは読み込みの1点が立て(ADR 0403 決定5)、pickup の検査がこの検査を撃ち直す
        if (!(err instanceof RegistryUnreadableError)) throw err;
        console.error(`[registry] the startup containment check of ${harness} was skipped because the registry cannot be read: ${err.reason}`);
        continue;
      }
      await harnessContainmentPickupBlocked(db, harness, harnessContainment, () => options.clock.now(), containmentRechecks.arm);
    }
  }
  // ADR 0556 決定3: 使えない host では、起動の時に理由が log に出る。伏せるのは pickup ごとの検査なので、起動は待たずに進める。試すのは work の形で、
  // review の checkout にだけ書ける host は、ここでは分からない(決定6)
  const startupCheck = boardSandboxAvailability([], "work").then((checked) => {
    if (!checked.available) console.error(`[board-sandbox] the startup check failed, and while it fails no session gets the board sandbox's verbs: ${checked.reason}`);
    else if (!checked.browser.available) console.error(`[board-sandbox] the startup check failed for the browser, and while it fails no session gets the browser verbs: ${checked.browser.reason}`);
  });
  const cliAuthExpiresAt = options.cliAuthExpiresAt;
  const { claudeLoginExpiry } = options;
  // ADR 0542 決定2: `/login` の期限は CLI に尋ねる。答えを待たずに起動を進め、読めなくても知らせないだけにする
  const warnLoginExpiry = async () => {
    if (!claudeLoginExpiry || holdsLongLivedClaudeToken()) return;
    try {
      const expiresAt = await claudeLoginExpiry();
      // 答えが来る前に盤面が止まっていれば DB は閉じている
      if (db.open) warnClaudeLoginExpiry(db, expiresAt, options.clock.now());
    } catch (error) {
      settleFailure("loggedHand", error, loggedAs("[cli-auth] could not check when the Claude login expires"));
    }
  };
  warnCliAuthExpiry(db, cliAuthExpiresAt, options.clock.now());
  void warnLoginExpiry();
  const stopCliAuthExpiryWarning = cliAuthExpiresAt || claudeLoginExpiry
    ? options.clock.setInterval(() => {
        warnCliAuthExpiry(db, cliAuthExpiresAt, options.clock.now());
        void warnLoginExpiry();
      }, CLI_AUTH_EXPIRY_WARNING_INTERVAL_MS)
    : undefined;
  // ADR 0119 決定4: 起動完了は pickup の契機である(毎時のティックは setInterval なので
  // 起動直後には走らない)。scheduler の生成直後ではなくここで撃つのは、pickup の封じ込め
  // 検査が上で bind した人間面の実ポートを撃ち、上の Harness の起動時検査と並走しないため。
  //
  // ADR 0240 決定3 / ADR 0241 決定5: 起動完了の契機は後始末の復旧の後に撃つ —— その収束が復旧した後始末の根を着地させ、
  // 最初の pickup はその回が終わってから判定する。
  await teardownRecovery;
  startedScheduler = scheduler;
  // ADR 0553 決定10: 前の盤面が残した remote の側の失敗の question。GitHub の答えを待たずに起動を進める
  void remoteFailures.resume();
  pollNow();
  void issueStateLabels?.tick();

  return {
    port: humanPort,
    mcpPort,
    stop: async () => {
      stopTriageWatchdog();
      stopAreaWatch();
      stopAutoMergePoll?.();
      stopOutsideMergeScan?.();
      stopRemoteRecheck?.();
      stopIssueStateLabels?.();
      stopNotificationPoll();
      stopCliAuthExpiryWarning?.();
      containmentRechecks?.stop();
      watchdog?.stop();
      scheduler.stop();
      // 走っている収束の回と列に入った回を終えてから DB を閉じる(issue #1851)
      await landing.stop();
      await issueStateLabels?.stop();
      // 容器と置き場を片付けてから止まる。上限つきなので、必ず終わる
      await startupCheck;
      return new Promise((resolve, reject) => {
        // `stop()` は peer の都合を待たない(issue #773)。`close()` の callback は
        // 残った接続が消えるまで発火せず、内部の `closeIdleConnections()` は
        // ServerResponse が付いたままの socket を飛ばす。
        listener.close((err) => {
          if (err) return reject(err);
          mcpListener.close((err2) => (err2 ? reject(err2) : resolve()));
          mcpListener.closeAllConnections();
        });
        listener.closeAllConnections();
        db.close();
      });
    },
  };
}
