import type { AgentAdmin } from "./agent-create.js";
import type { BoardState } from "./board-state.js";
import type { Clock } from "./clock.js";
import type { CompletionDeclarationDeps } from "./completion-declaration.js";
import type { Db } from "./db.js";
import type { DraftClient } from "./draft.js";
import type { GitHubClient } from "./github.js";
import type { GitHubAuth } from "./github-auth.js";
import type { RegisterThroughHumanDoorDeps, SubmitAnswerDeps } from "./human-verbs.js";
import type { IssueContentCache } from "./issue-view.js";
import type { Landing } from "./landing.js";
import type { ProfileAdmin } from "./profile-create.js";
import type { ProxiedServerReads } from "./proxied-mcp.js";
import type { QuarantineChecks, QuarantineResolvers } from "./quarantine.js";
import type { RegistryCandidates } from "./registry.js";
import type { TaskExecutionCandidates } from "./scheduler.js";
import type { TaskStop } from "./tasks.js";
import type { PendingReclaim, StopSession } from "./watchdog.js";
import type { RegistryRemoteWait, WaitedRemote, WireContract } from "./wire-contract.js";
import type { WorkspaceConfig } from "./workspace.js";
import type { WorkspaceAdmin } from "./workspace-create.js";

/** 人間面の2つの口(HTTP と管理MCP)が共有する依存(ADR 0525 決定7)。合成 root が1回だけ組み、口はこれを人間の扉へ丸ごと渡す。
 *  片方の口だけの依存はここに置かない。 */
export interface HumanSurfaceDeps {
  db: Db;
  clock: Clock;
  pollNow: () => void;
  /** 最後の poll の失敗の欄(ADR 0294 決定1)と、GitHub を読む行が待つ、落ちている issue の読みと、その場所を開く行が待つ、落ちている workspace の fetch と、盤面全体が待つ registry の remote(ADR 0553 決定3)。 */
  queueFailuresJson: () => Pick<WireContract["GET /api/queue"], "lastPollFailure"> & { issueReads?: WaitedRemote[]; workspaceFetches?: TaskStop<WaitedRemote>[]; registryWait?: RegistryRemoteWait };
  /** The board's workspace path — where `gh` runs for the merge dial's live
   *  CI check (issue #11). Absent → a merge-decision "merge" answer can't
   *  check CI and is rejected. */
  workspace?: WorkspaceConfig;
  /** Resolves a task's execution workspace against the registry (issue #26 /
   *  ADR 0009), read fresh every call — used to verify a quarantine
   *  Confirmation question's workspace by name, whatever workspace it names.
   *  Absent → quarantine answers verify only against the board's single
   *  fixed `workspace` (pre-#26 behavior). */
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** 盤面が記録した registry の commit での workspace のエントリ(ADR 0453 決定4)。Absent → registry の無い盤面。 */
  workspaceEntryAt?: CompletionDeclarationDeps["workspaceEntryAt"];
  /** The GitHub-facing seam (issue #19), reused here for the merge dial's
   *  CI-check-then-merge (issue #11). Absent → same as no workspace. */
  github?: GitHubClient;
  /** 表示のために issue を読む cache —— HTTP の行の本文と、両方の口の待っている相手の一覧(ADR 0528 決定8)。 */
  issueContent: IssueContentCache;
  /** 登録の扉が issue を読んだことを知らせる口。`issueContent` の `invalidate` —— 省けば WebUI が古い本文を出し続けるので必須。 */
  issueReadRecorded: NonNullable<RegisterThroughHumanDoorDeps["issueReadRecorded"]>;
  githubAuth?: GitHubAuth;
  landing: Landing;
  /** Assignee/workspace name candidates for the registration screen (issue
   *  #12), resolved from the agent registry by the caller (main.ts) — neither
   *  mouth touches the filesystem/git registry loader itself.
   *  A provider, not a snapshot: it is called per request so an agent or
   *  workspace created through the settings surface (issue #72/#57) shows up
   *  on the register screen without a server restart. Absent → no registry
   *  configured, so no candidates to suggest. 宛先の question の候補(ADR 0459 決定5)もここから読む。 */
  registryCandidates?: () => RegistryCandidates | undefined;
  /** The LLM draft seam (issue #12), also the registration door's issue
   *  inspection (issue #49). Absent → HTTP's /tasks/draft reports the LLM as
   *  unreachable, and an issue is registered from either mouth uninspected. */
  draftClient?: DraftClient;
  /** The board's default agent name (ADR 0012 / issue #36), mirroring
   *  `workspace?.name` above — gates `/api/queue`'s and `list_queue`'s `skipped` display on
   *  agent-name quarantine the same way `workspace` gates it on workspace
   *  quarantine. Absent → no agent tracking exists, so the gate is skipped
   *  entirely (nextSlotTask's own shape). */
  defaultAgentName?: string;
  /** Whether an agent name is currently registered (read fresh against the
   *  registry by the caller, main.ts) — the registration doors' assignee /
   *  reviewer check. Absent → no registry configured at all. */
  agentRegistered?: (name: string) => boolean;
  /** その名前がいま組み込み agent に解決されるか(ADR 0228)。Absent → registry の無い盤面。 */
  resolvesToBuiltIn?: (name: string) => boolean;
  /** ADR 0099 決定3: 受理された Containment quarantine の確認回答が slot を解放する門。
   *  `pendingReclaim` は `GET /api/queue`・`GET /api/pause`・`list_queue` の欄も読む(ADR 0347 決定3)。 */
  reclaim?: PendingReclaim;
  stopSession?: StopSession;
  /** ADR 0137 決定5: 解除の門の map。合成 root が組む。 */
  quarantineChecks?: QuarantineChecks;
  /** ADR 0137 決定6: 資源単位の quarantine の値 → agent 名。直接 cancel の門が読む。
   *  resolver の無い kind(registry を持たない盤面では値が undefined)の行は何も止めない。 */
  quarantineResolvers?: QuarantineResolvers;
  /** ADR 0110 決定1/3 / issue #544: この task が走りうる実行設定(Provider 順位
   *  で並び、除外は当たっていない)。queue の skipped 表示と Pickable head の判定が
   *  scheduler のゲートと同じ式を共有するための口。 */
  taskExecutionCandidates: TaskExecutionCandidates;
  /** 作業台の基点。 */
  workspacesDir?: string;
  /** 盤面の固定点(ADR 0040 / ADR 0377 決定3)と家の識別子(ADR 0436 決定3): 人間担当の work の扉の準備が pickup と同じ門で交差と
   *  所属の印を見て、回答の口(`submitAnswer`)の merge の回答の最初の撮りも同じ項で見る(ADR 0399 決定7)。 */
  boardState?: BoardState;
  /** The board's Auditor pointer (GLOSSARY.md / issue #15 layer 2), threaded to
   *  `/api/queue`'s and `list_queue`'s `skipped` display: a `review` task's unset assignee gates
   *  on this pointer's quarantine instead of `defaultAgentName` (issue #42,
   *  `listQueue`'s own `typeAwareDefaultAgentSql`). Same shape as
   *  `defaultAgentName` above — absent, this gate is skipped for the review
   *  rows that would have fallen back to it. */
  auditorName?: string;
  /** Interview の root の空の assignee が解決する先(ADR 0269 決定2)。Absent → `DEFAULT_INTERVIEWER_NAME`。 */
  interviewerName?: string;
  /** The workspace settings verbs (issue #57), threaded in by
   *  main.ts with the registry clone / base dir / GitHub deps already bound —
   *  neither mouth touches the registry clone itself. Absent (or a verb
   *  absent — tests fake them singly) → not configured, the route reports
   *  503 and the tool an error. */
  workspaceAdmin?: Partial<WorkspaceAdmin>;
  /** The agent settings verbs (issue #71), workspaceAdmin's twin —
   *  threaded in by main.ts with the registry clone already bound. Absent (or
   *  a verb absent — tests fake them singly) → not configured, the route
   *  reports 503 and the tool an error. */
  agentAdmin?: Partial<AgentAdmin>;
  /** 代理サーバの定義と上流。待っている相手の一覧が pickup と同じ式(`proxiedServerStops`)で読む。Absent → 代理サーバの無い盤面。 */
  proxiedServers?: ProxiedServerReads["proxiedServers"];
  proxiedEndpoints?: ProxiedServerReads["proxiedEndpoints"];
  /** 回答の口が読む task の agent の決裁権(ADR 0448 決定4 ③の割り当て直せる保守役)。Absent → 制限しない。 */
  resolveAuthority?: SubmitAnswerDeps["resolveAuthority"];
  /** The profile settings verbs (issue #77), agentAdmin's twin —
   *  threaded in by main.ts with the registry clone already bound. The danger
   *  gate lives inside these verbs (ADR 0061 決定1); each mouth only maps their
   *  `ProfileConfirmationRequiredError` — HTTP to a 409, MCP to a tool error
   *  that points at the WebUI (ADR 0088). Absent (or a verb absent — tests
   *  fake them singly) → not configured, the route reports 503 and the tool
   *  an error. */
  profileAdmin?: Partial<ProfileAdmin>;
}
