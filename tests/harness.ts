import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, expect, onTestFinished, vi } from "vitest";
import {
  BOARD_ACTOR_ID,
  HUMAN_ACTOR_ID,
} from "../src/actor-id.js";
import type { AgentAdmin, AgentView } from "../src/agent-create.js";
import type { AllocationClient } from "../src/allocation-review.js";
import { createApiRouter } from "../src/api.js";
import type { AssigneeDeps } from "../src/assignee.js";
import {
  bootstrapUrl as authBootstrapUrl,
  generateToken,
  type HumanCredential,
  hashToken,
} from "../src/auth.js";
import type { BoardCall } from "../src/board-call.js";
import { createBoardHome, openBoardHome, resolveBoardPlaces, startBoardOnHome } from "../src/board-home.js";
import type { BoardStatePath } from "../src/board-state.js";
import type { Cause } from "../src/cause.js";
import { ClaudeCodeWorker, type ClaudeWorkerOptions, moonshotKeyAbsence } from "../src/claude-worker.js";
import type { CliAuthCheck, ModelProbe } from "../src/cli-auth.js";
import type { Clock } from "../src/clock.js";
import { type CodexAppServerProbe, codexLoginAbsence } from "../src/codex-app-server.js";
import { CodexWorker, type CodexWorkerOptions } from "../src/codex-worker.js";
import { AGENT_EMAIL_DOMAIN } from "../src/commit-references.js";
import { gateWorkerCompletion } from "../src/completion-gate.js";
import type { CompletionInput, TreeContextField } from "../src/completion-records.js";
import { conversationRoots } from "../src/conversation-roots.js";
import type { ConversationTextClient } from "../src/conversation-texts.js";
import { readConversation } from "../src/conversations.js";
import { type Db, openDb } from "../src/db.js";
import type { Declarations } from "../src/declarations.js";
import { DomainError } from "../src/domain-error.js";
import type { DraftClient } from "../src/draft.js";
import { appendEvent, type EventKind, type EventOrigin, type EventPayload, type EventRow, getEvent, type Judgment, latestEventOfTask, listEvents, type ReadCheckout, type TaskScopedPayload } from "../src/events.js";
import { applyExecutionSettingsChange, type ExecutionSetting, matchesRowKey, readExecutionSettings } from "../src/execution-setting.js";
import { GH_CLI_VERSION } from "../src/gh-cli-version.js";
import type { GitHubClient } from "../src/github.js";
import { type GitHubAuth, HEAD_REPO_REMOTE, headRepoRecordRef } from "../src/github-auth.js";
import type { HarnessContainmentCheck } from "../src/harness-containment.js";
import { IssueContentCache } from "../src/issue-view.js";
import { registerPrPromotionFailureQuestion } from "../src/landing.js";
import { recordShadow, type TrackRecord } from "../src/learner.js";
import { approveMemoryProposal, buildMetaReviewMaterial, completeMemoryReview, currentDeclarations, listMemoryEntries, moveMemoryByMetaReview, recordKnowledge, recordMetaReviewMaterial, routingPrecedents } from "../src/memory.js";
import { type MetaReviewSubject, registerMetaReview } from "../src/meta-review.js";
import { EXTRACTOR_VERSION, type FollowedSkill, projectAndPersist } from "../src/precedent.js";
import type { ContainerRuntime, ProcessContainers } from "../src/process-container.js";
import type { ProfileAdmin } from "../src/profile-create.js";
import type { Provider } from "../src/provider.js";
import type { ProxiedEndpoint } from "../src/proxied-mcp.js";
import { openQuarantineQuestion, type QuarantineKind, type QuarantineResolvers, quarantineAgent } from "../src/quarantine.js";
import {
  type AuthorityProfile,
  loadRegistry,
  type RegistryAvailabilityCheck,
  type RegistryCandidates,
  type RegistryMode,
  type RegistrySource,
  type RosterAgent,
} from "../src/registry.js";
import { removeTree } from "../src/remove-tree.js";
import { type AttributionClient, type BehaviorDraftClient, completeRca, type InitialJudgment } from "../src/retrospective.js";
import { completeRoutingReview, judgmentKey, type RegistryAgent, type RoutingObject } from "../src/routing-review.js";
import { HOURLY, type TaskExecutionCandidates } from "../src/scheduler.js";
import { type BoardCallers, type ServerOptions, startServer, type WorkerFactory } from "../src/server.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import type { Slot } from "../src/slot.js";
import { claudeSubagents, codexSubagents } from "../src/subagent-ledger.js";
import { ITEMS_TO_ANSWER, type ItemToAnswer } from "../src/task-log.js";
import {
  answerQuestion,
  assertCompletable,
  cancelTaskDirectly,
  completeAudit,
  completeTask,
  decomposeTask,
  fillEmptyWorkspace,
  finishTask,
  getTask,
  givenItems,
  humanDecomposeTask,
  interviewRoomPath,
  interviewRootIdOf,
  isIntegrationReview,
  isRca,
  issueRepoOf,
  itemsToAnswerOf,
  listBoard,
  listChildren,
  listExaminees,
  logDecision,
  metaReviewSubjectOf,
  openedPlaceNames,
  poseProbe,
  presentTask,
  type RegisterTaskInput,
  recordPrOpened,
  registerFailureQuestion,
  registerTask,
  type Task,
  type TaskType,
  taskCheckoutPath,
  writesTaskLog,
} from "../src/tasks.js";
import { tierIdOf } from "../src/tier.js";
import { TranscriptStore } from "../src/transcript-store.js";
import type { TranslationClient } from "../src/translate.js";
import { handOverObjections, objectedEntries, raiseObjection, unhandedObjections } from "../src/triage.js";
import { startWatchdog, type WatchdogConfig } from "../src/watchdog.js";
import type { WorkerAdapter, WorkerExit, WorkerExitClassification } from "../src/worker.js";
import { homeWorkerArea } from "../src/worker-area.js";
import type { WorkerMcpReachabilityProbe } from "../src/worker-mcp-reachability.js";
import { type WorkerSessionOptions, WorkerSessions } from "../src/worker-session.js";
import {
  acceptWorkerTip,
  announceHeadRepo,
  assertRememberedHeadRepo,
  boardRefWriter,
  commitRoomCopy,
  deliverMergeBacks,
  holdsBaseline,
  openInterviewRoom,
  prepareWorkspaceAtPickup,
  type RefWriteCause,
  type RunPlace,
  recordedInterviewRoom,
  releaseWorkspace,
  resolveExecutionWorkspace,
  resolveWorkspacesBaseDir,
  stampTaskRecord,
  taskRunPlace,
  UnknownWorkspaceError,
  type WorkspaceConfig,
} from "../src/workspace.js";
import type { WorkspaceAdmin } from "../src/workspace-create.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import {
  FakeAttributionClient,
  FakeBehaviorDraftClient,
  FakeClock,
  FakeContainerRuntime,
  FakeGitHubClient,
  FakePushClient,
  FakeWorkerArea,
  fakeHead,
  healthyOpenai,
  noRetrospectiveCalls,
  noSkillPings,
  pinnedCliVersions,
  recordingSpawn,
  ScriptedHarness,
  ScriptedWorker,
  SettlingTranscripts,
  unusedLanding,
  withHealthyUsage,
} from "./fakes.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

export { HOURLY as HOUR } from "../src/scheduler.js";

/** 実行設定の候補。テストが言いたい欄だけを上書きする。 */
export function executionSetting(provider: Provider, model: string, overrides: Partial<ExecutionSetting> = {}): ExecutionSetting {
  return {
    provider,
    model,
    effort: "high",
    tier_id: 1,
    source: { tier: "board", provider: "only" },
    ...overrides,
  };
}

/** テスト盤面の credential(issue #153 / ADR 0036)。`bootTidepool` は必ず
 *  これを持つ盤面を起こし、`api()` が bearer で提示する — 既存テストの本文は
 *  認証の存在を知らないままでよい。無認証の振る舞いを主張したいテストだけが
 *  素の `fetch` を使う。
 *
 *  **リテラルではなくその場で生成する(issue #154)。** 盤面もハーネスも同じ
 *  プロセスの中にいるので、平文はこの変数として存在すれば足り、ディスクに置く
 *  理由が1つも無い — 置けば「テスト用だから」で始まった文字列が、実盤面に
 *  貼り付けられる既定値として一人歩きする余地が残る(ADR 0036 が盤面側で
 *  ハッシュしか持たないと決めたのと同じ理由を、道具側にも通す)。
 *  プロセスごとに違う値になるが、盤面を起こすのも提示するのもこのモジュールなので
 *  テストからは見えない。 */
export const TEST_TOKEN = generateToken();

/** `startServer` を直に呼ぶテスト(harness を通さないもの)が渡す credential。
 *  ハッシュの組み立てを各所で書き直さない。 */
export const TEST_CREDENTIAL = { tokenHash: () => hashToken(TEST_TOKEN) };

/** Codex の `permissionConfig` の filesystem の行が write を与える path。 */
export const codexWritableRoots = (filesystem: string): string[] => [...filesystem.matchAll(/"(\/[^"]*)"="write"/g)].map(([, path]) => path!);

/** `path` が `ancestor` 自身かその中にある。 */
export const within = (ancestor: string, path: string) => !relative(ancestor, path).startsWith("..") && !isAbsolute(relative(ancestor, path));

/** 既定値を外した登録者・経路(#1361)を、今までの既定どおり human / webui で渡す。 */
export const HUMAN_WEBUI = [HUMAN_ACTOR_ID, "webui"] as const;

/** 固定の版を答える `gh --version` の読み —— `GhCliClient` の版の門(ADR 0402 決定2)を測らないテストの setup。 */
export const MATCHING_GH = { readGhVersion: async () => `gh version ${GH_CLI_VERSION} (2026-11-18)\n` } as const;

/** conflict しない local 着地(`mergeTaskToProtected` を直に呼ぶ試験)の取り込みの束。作業台の基点は作れない path なので、試験の間で
 *  共有される dir も、実 HOME の既定の基点も読まない。 */
export const CLEAN_LANDING_INTAKE = { workbenchBase: "/dev/null/workbenches", answerer: { actorId: HUMAN_ACTOR_ID, origin: "webui" }, now: () => new Date(0) } as const;

/** domain 層の出題が記録する root の分岐元の仮の sha。checkout で引く受験者の pickup が要るテストは実の sha を渡す。 */
export const POSED_HEAD = "0000000000000000000000000000000000000000";

// 位置引数の `undefined` の列を呼び手から隠す(#1505 / #1519)。domain の signature は渡し忘れを型で止めるために
// `T | undefined` の位置引数のまま残し(ADR 0194 決定2)、テストの呼び出しだけがここを通る。origin を確かめるテストは
// domain を直接呼ぶ。

/** 人間が webui から答える。`stageUnblock` は渡さない(triage session の前挿しを持たない)。 */
export function answerQuestionViaWebui(
  db: Db,
  question: Task,
  answers: string[],
  now: Date,
  { comment, amendment, runnable, registry }: { comment?: string; amendment?: Parameters<typeof answerQuestion>[6]; runnable?: Parameters<typeof answerQuestion>[8]; registry?: Parameters<typeof answerQuestion>[9] } = {},
): Task {
  return answerQuestion(db, question, answers, now, undefined, comment, amendment, "webui", runnable, registry);
}

/** worker として分解する。保護 workspace は無い。worker は走っている task だけを分解するので(ADR 0459 決定3)、一度も走っていない
 *  親の setup では、分解する worker がその親を pickup した形にしてから分解する。 */
export function decomposeTaskViaWorker(
  db: Db,
  parent: Task,
  input: Parameters<typeof decomposeTask>[2],
  actorId: string,
  now: Date,
  { authority }: { authority?: Parameters<typeof decomposeTask>[5] } = {},
): Task[] {
  const ran = (["task_picked_up", "completion_reported", "task_work_started"] as const).some((kind) => latestEventOfTask(db, parent.id, kind));
  if (!ran) markPickedUp(db, parent.id, now, actorId);
  return decomposeTask(db, parent, input, actorId, now, authority, undefined, "worker", {});
}

/** 人間が webui から分解する。保護 workspace は無い。 */
export function humanDecomposeTaskViaWebui(
  db: Db,
  parent: Task,
  input: Parameters<typeof humanDecomposeTask>[2],
  now: Date,
): Task[] {
  return humanDecomposeTask(db, parent, input, now, "webui", {});
}

export interface Tidepool {
  baseUrl: string;
  /** `/mcp`'s own base URL (issue #37) — separate from `baseUrl` now that
   *  `/mcp` lives on its own port, off the one `tailscale serve` would
   *  publish. */
  mcpBaseUrl: string;
  clock: FakeClock;
  worker: ScriptedWorker;
  /** 容器機構の fake(ADR 0099 決定2)。強制回収の記録と、空の観測の駆動口。 */
  containers: FakeContainerRuntime;
  /** worker の区画の fake(ADR 0477 決定4)。worker の形の process の置き場はこの下に作られる。 */
  area: FakeWorkerArea;
  /** 区画の中の、この盤面の家の領域(ADR 0436 決定6)。 */
  areaPath: string;
  /** The default fake, or the explicitly supplied FakeGitHubClient. */
  github: FakeGitHubClient;
  push: FakePushClient;
  /** Shared setup connection; assertions still go through public read surfaces. */
  db: Db;
  /** 盤面の今の宣言(ADR 0435 決定1)—— handler と同じ resolver から引く。盤面に記憶を置く setup はこれで記録を付ける。 */
  declarations: Declarations;
  dir: string;
  /** Shut down the process only, keeping the SQLite file — for restart tests. */
  stopServer: () => Promise<void>;
  stop: () => Promise<void>;
}

export interface BootOptions {
  /** Absent → the verbs read through the same fakes as everyone else (`resolveWorkspace` and the like). */
  verbRegistryReads?: Parameters<typeof startServer>[0]["verbRegistryReads"];
  /** 起動し直す既存の盤面の家 —— 再起動のテスト用。家がまだ無ければ家を作る口で作る。 */
  dir?: string;
  /** Override the scripted WorkerAdapter identity across board restarts. */
  workerId?: string;
  /** Use a scripted fake or exercise the real client against a test transport. `null`: a board with no GitHub identity, which
   *  has no client (ADR 0093). */
  github?: GitHubClient | null;
  /** 人間面と Worker MCP の port。省略 → 空いている port。 */
  port?: number;
  mcpPort?: number;
  workerAdapter?: Parameters<typeof startServer>[0]["worker"];
  /** The board's workspace: a real git checkout the tree rule acts on. */
  workspace?: WorkspaceConfig;
  /** ADR 0093 決定5: `TIDEPOOL_GITHUB_TOKEN_FILE` のパス。settings の
   *  「GitHub にログイン済みか」だけがこれを読む。 */
  githubTokenFile?: string;
  /** ADR 0093: 盤面の GitHub 身元。pickup / 完了時の fetch が仲介から
   *  installation token を取る経路を持つ盤面だけが渡す。 */
  githubAuth?: GitHubAuth;
  /** Resolves a task's execution workspace against the registry (issue #26 /
   *  ADR 0009). Absent → every task runs against the single `workspace`
   *  above. */
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** A workspace's entry in a recorded registry commit (ADR 0453 決定4). Absent → every task takes the default tree-context fields. */
  workspaceEntryAt?: Parameters<typeof startServer>[0]["workspaceEntryAt"];
  /** Per-task-type absolute time limits (#9). */
  watchdog?: WatchdogConfig;
  /** 容器機構(ADR 0099 決定2)。boot 前にスクリプトしたいテストだけが渡す
   *  (機構前提検査の不成立など)。Absent → 既定の fake。fake でない機構を渡した盤面では
   *  `t.containers` は配線されない fake になる(`workerAdapter` と `t.worker` と同じ)。 */
  containerRuntime?: ContainerRuntime;
  /** transcript の器(ADR 0149)。session の stream を取って落としたいテストだけが渡す。
   *  Absent → 盤面の家に開く既定の器。 */
  transcripts?: TranscriptStore;
  /** This board's one worker's authority profile (issue #11). */
  authority?: AuthorityProfile;
  /** Resolves the executing task's own agent's authority profile (ADR 0012 /
   *  issue #36), read fresh every call from `task.assignee` (null → the
   *  board's default agent). Takes precedence over the static `authority`
   *  above when both are given. Absent → falls back to `authority`. */
  resolveAuthority?: (assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined;
  /** Whether an agent name is currently registered (ADR 0012 / issue #36),
   *  read fresh against the registry — used both for registration-time
   *  validation and an agent quarantine Confirmation question's clearance
   *  check. Absent → no registry configured, so any name is accepted at
   *  registration and only "no more todo tasks depend on it" can clear a
   *  quarantine. */
  agentRegistered?: (name: string) => boolean;
  /** Whether an agent name currently resolves to the built-in agent (ADR 0228)
   *  — no registry entry shadows it. Absent → nothing resolves to the built-in. */
  resolvesToBuiltIn?: (name: string) => boolean;
  /** Why a registered agent name fails pickup's resolution, or undefined when
   *  it resolves (issue #1745). Absent → registration alone counts as back. */
  agentDefinitionFailure?: (name: string) => string | undefined;
  /** Assignee/workspace candidates for the registration screen (issue #12).
   *  A static snapshot (the common case) or a per-request provider — the
   *  latter lets a test prove the endpoint re-reads each call (issue #78). */
  registryCandidates?: RegistryCandidates | (() => RegistryCandidates | undefined);
  /** The LLM draft seam (issue #12). Absent (the default) — same as no LLM
   *  configured, matching the "LLM outage" fallback path. */
  draftClient?: DraftClient;
  /** 盤面の db と時計で組む Board call の口 —— 使用量の門を通る本物の client を載せるテスト用。 */
  boardCallers?: (board: { db: Db; clock: FakeClock }) => BoardCallers;
  /** The display-time translation seam (issue #47). Absent (the default) —
   *  same "unreachable" posture as no draftClient configured. */
  translationClient?: TranslationClient;
  /** The seam that words a conversation's records (ADR 0552 決定4). Absent → conversations show the records. */
  conversationTextClient?: ConversationTextClient;
  /** The allocation review's Board call seam (issue #547). Absent (the
   *  default) — integration reviews complete without an annotation. */
  allocationClient?: AllocationClient;
  /** The attribution's Board call seam (issue #574). Absent (the default) —
   *  every objection is handed over unattributed (ADR 0168). */
  attributionClient?: AttributionClient;
  /** The Behavior candidate drafting Board call seam (issue #617). Absent (the
   *  default) — no candidate is drafted from an attributed objection. */
  behaviorDraftClient?: BehaviorDraftClient;
  /** The board's Auditor pointer (issue #15 layer 2). Absent → falls back to
   *  `DEFAULT_AUDITOR_NAME` where an objection is handed over. */
  auditorName?: string;
  interviewerName?: string;
  /** Whether an explicitly named workspace is protected (issue #15 layer 2 /
   *  ADR 0013). Absent → no workspace is protected. */
  isProtectedWorkspace?: (name: string) => boolean;
  /** The pull half of the roster (issue #43 / ADR 0014). Absent → `list_agents`
   *  reports only the fixed `human` line. */
  listAgents?: () => RosterAgent[];
  /** The settings surface's workspace verbs (issue #57) — endpoint tests
   *  fake the one verb they exercise (hence Partial); the orchestration
   *  itself has its own real-git coverage (tests/create-workspace.test.ts,
   *  tests/update-workspace.test.ts). */
  workspaceAdmin?: Partial<WorkspaceAdmin>;
  /** The settings surface's agent verbs (issue #71), workspaceAdmin's twin —
   *  endpoint tests fake the one verb they exercise; the orchestration
   *  itself has its own coverage (tests/create-agent.test.ts,
   *  tests/update-agent.test.ts). */
  agentAdmin?: Partial<AgentAdmin>;
  /** The settings surface's profile verbs (issue #77), agentAdmin's twin —
   *  endpoint tests fake the one verb they exercise; the orchestration itself
   *  has its own coverage (tests/create-profile.test.ts). */
  profileAdmin?: Partial<ProfileAdmin>;
  /** The skills picker's candidate source (issue #106 / ADR 0025 点4) — faked
   *  here so GET /api/skills is exercised without a real `claude` CLI (ADR
   *  0027). Absent → the route degrades to an empty candidate set. */
  hostSkills?: (call: BoardCall) => Promise<string[] | null>;
  /** ADR 0137 決定6: 資源単位の quarantine の値 → agent 名(合成 root の map と同じ形)。
   *  直接 cancel の門が読む。Absent → agent 名の行のほかは何も止めない。 */
  quarantineResolvers?: QuarantineResolvers;
  openaiUsage?: CodexAppServerProbe;
  /** ADR 0116 決定4: moonshot の鍵ファイル / Codex の codexHome。渡した盤面だけが
   *  資格情報の不在を実ファイルの存否で観測する。Absent → 不在の観測なし。 */
  moonshotApiKeyFile?: string;
  codexHome?: string;
  /** ADR 0110 決定1/3 / issue #544: この task が走りうる実行設定を Provider 順位で
   *  並べたもの(除外は未適用)。Absent → registry なしの盤面と同じ暗黙の entry
   *  (合成 root の `implicitTaskExecutionCandidates`、ADR 0140 決定3)。 */
  taskExecutionCandidates?: TaskExecutionCandidates;
  /** worker の区画の fake。Absent → 盤面の家の下の、前提検査が成立して空きのある区画。起動時の前提検査を落とすテストが渡す。 */
  workerArea?: FakeWorkerArea;
  /** Adapter-owned sandbox/tool-surface capability seam. Passing it arms the
   *  shared container and human-surface checks too. */
  harnessContainment?: HarnessContainmentCheck;
  /** ADR 0186 決定3: Board call の口が呼び出しのたびに読む Harness の CLI の版の検査。
   *  Absent → 常に一致(版の門を駆動するテストだけが渡す)。 */
  checkHarnessCliVersion?: HarnessContainmentCheck;
  /** ADR 0331 決定8: 開いている Worker MCP の probe の id。テストが id を直に足し引きする。 */
  probeIds?: Set<string>;
  /** 代理 MCP の上流(ADR 0327)。 */
  proxiedEndpoints?: ServerOptions["proxiedEndpoints"];
  /** registry の代理サーバの定義のうち、pickup と人間面が読む側。 */
  proxiedServers?: ServerOptions["proxiedServers"];
  /** ADR 0331 決定8: Worker MCP 到達性の解放の probe。Absent → その確認への回答は拒まれる。 */
  workerMcpReachability?: WorkerMcpReachabilityProbe;
  /** ADR 0473 決定3: claude-code の封じ込めの回答時の入れ子の探索の probe。Absent → 使用量を報告しない成立(probe を駆動するテストだけが渡す)。 */
  nestedDiscoveryProbe?: ServerOptions["nestedDiscoveryProbe"];
  /** ADR 0097 決定2 / issue #446: per-provider auth probes for the
   *  answer-time re-verification of a provider-auth Confirmation question. */
  providerCliAuth?: Partial<Record<Provider, CliAuthCheck>>;
  /** ADR 0184 決定5: 行の Quarantine への回答時の probe。 */
  modelProbes?: Partial<Record<Provider, ModelProbe>>;
  /** ADR 0052: remote-backed registry availability seam. */
  registryAvailability?: RegistryAvailabilityCheck;
  /** ADR 0553 決定4: the registry's remote, asked again while it gives no answer. */
  registryRemote?: ServerOptions["registryRemote"];
  /** ADR 0070: Claude CLI authentication probe. */
  cliAuth?: CliAuthCheck;
  /** ADR 0075: optional token expiry used only for advance warning. */
  cliAuthExpiresAt?: Date;
  /** ADR 0542 決定2: when the CLI's `/login` expires. Absent → never asked. */
  claudeLoginExpiry?: ServerOptions["claudeLoginExpiry"];
  /** 盤面自身の状態パスと、boot 一斉検査の対象(ADR 0040 / issue #149)。
   *  Absent → 守る状態パスを持たない盤面(既定): テスト盤面は実プロセスの env を
   *  持たないので、重なりガードそのものを駆動するテストだけが渡す。 */
  boardState?: {
    paths: BoardStatePath[];
    listWorkspaces: () => WorkspaceConfig[];
  };
  /** 人間面の credential(issue #153 / ADR 0036)。Absent → 既定の
   *  `TEST_CREDENTIAL`。認証が成立しない盤面の振る舞い(fail-open と、それを
   *  検出する封じ込め能力ゲート — issue #154)を駆動するテストだけが渡す。 */
  credential?: HumanCredential;
}

/** The server wants a per-request candidates provider; a test may pass one
 *  directly (to prove re-reads) or a plain snapshot for convenience. */
function normalizeCandidates(
  candidates: BootOptions["registryCandidates"],
): (() => RegistryCandidates | undefined) | undefined {
  if (typeof candidates === "function") return candidates;
  if (candidates === undefined) return undefined;
  return () => candidates;
}

/** Boot the whole monolith in-process: temp SQLite, real HTTP on an ephemeral port.
 *  The worker and the GitHubClient are swapped for scripted fakes, at the
 *  WorkerAdapter and GitHubClient seams. */
export async function bootTidepool(options: BootOptions = {}): Promise<Tidepool> {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "tidepool-test-")));
  // ADR 0436 決定5: テストの盤面も家を作る口で家を用意し、本番と同じ家を開く口を通る
  createBoardHome(dir);
  const clock = new FakeClock();
  const area = options.workerArea ?? new FakeWorkerArea(join(dir, "area"));
  const worker = new ScriptedWorker(clock, options.workerId);
  const containers =
    options.containerRuntime instanceof FakeContainerRuntime ? options.containerRuntime : new FakeContainerRuntime();
  const github = options.github instanceof FakeGitHubClient ? options.github : new FakeGitHubClient();
  const push = new FakePushClient();
  // 盤面の接続は1本。テストが直接 SQL を撃つ `t.db` も、盤面が使うのも同じ handle で、
  // 閉じるのは `server.stop()`(ADR 0107 決定4 の「setup 用に db を公開する」の形)。
  const existingBoard = existsSync(resolveBoardPlaces({ TIDEPOOL_HOME: dir }).dbPath);
  const home = openBoardHome(dir, { terminate: () => {} });
  const { db } = home;
  if (!existingBoard) rememberFixtureHeadRepos(db);
  containers.taskIdForSession = (id) => /^\d+$/.test(id) ? getEvent(db, Number(id))?.task_id ?? undefined : undefined;
  const transcripts = options.transcripts ?? new SettlingTranscripts(dir);
  const server = await startBoardOnHome(home, () => startServer({
    db,
    port: options.port ?? 0,
    mcpPort: options.mcpPort ?? 0,
    clock,
    // issue #153: テスト盤面も本番と同じく必ず credential を持つ(「省略 =
    // 認証なし」の口は作らない)。既定で提示するのは TEST_TOKEN。
    credential: options.credential ?? TEST_CREDENTIAL,
    // 本番の adapter と同じく、盤面側 supervisor を factory から受け取る —— root の
    // exit で強制回収を撃つのは `WorkerSessions` の仕事である(ADR 0109 決定4)
    worker: options.workerAdapter ?? ((deps) => {
      worker.useContainers(deps.containers);
      worker.onSpawnFailed = deps.onSpawnFailed;
      worker.onWorkerExited = (taskId, exit) => {
        const spawned = latestEventOfTask(db, taskId, "worker_spawned");
        const pickup = latestEventOfTask(db, taskId, "task_picked_up");
        const workerSpawnedEventId = spawned && spawned.id > (pickup?.id ?? 0) ? spawned.id : appendEvent(db, { taskId, actorId: worker.id, origin: "board", payload: WORKER_SPAWNED, at: clock.now() });
        deps.onWorkerExited(taskId, exit, { sessionId: pickup!.id, workerSpawnedEventId, turnRan: true, writes: [], classification: { capInterrupted: false } });
      };
      return worker;
    }),
    containerRuntime: options.containerRuntime ?? containers,
    workerArea: area,
    transcripts,
    workspace: options.workspace,
    resolveWorkspace: options.resolveWorkspace,
    workspaceEntryAt: options.workspaceEntryAt,
    verbRegistryReads: options.verbRegistryReads,
    // 面接室(ADR 0273 決定1)は盤面の家の下に作る —— テストがホームの既定の基点に書かない
    workspacesDir: join(dir, "workspaces"),
    watchdog: options.watchdog,
    github: options.github === null ? undefined : (options.github ?? github),
    readGhVersion: github.readGhVersion,
    authority: options.authority,
    resolveAuthority: options.resolveAuthority,
    agentRegistered: options.agentRegistered,
    resolvesToBuiltIn: options.resolvesToBuiltIn,
    agentDefinitionFailure: options.agentDefinitionFailure,
    // the server takes a per-request provider now; a test may pass one
    // directly, otherwise wrap the static snapshot
    registryCandidates: normalizeCandidates(options.registryCandidates),
    draftClient: options.draftClient,
    boardCallers: options.boardCallers && (() => options.boardCallers!({ db, clock })),
    translationClient: options.translationClient,
    conversationTextClient: options.conversationTextClient,
    allocationClient: options.allocationClient,
    attributionClient: options.attributionClient,
    behaviorDraftClient: options.behaviorDraftClient,
    push,
    auditorName: options.auditorName,
    interviewerName: options.interviewerName,
    isProtectedWorkspace: options.isProtectedWorkspace,
    listAgents: options.listAgents,
    workspaceAdmin: options.workspaceAdmin,
    agentAdmin: options.agentAdmin,
    profileAdmin: options.profileAdmin,
    hostSkills: options.hostSkills,
    quarantineResolvers: options.quarantineResolvers,
    openaiUsage: options.openaiUsage,
    credentialAbsence: {
      ...(options.moonshotApiKeyFile && { moonshot: () => moonshotKeyAbsence(options.moonshotApiKeyFile) }),
      ...(options.codexHome && { openai: () => codexLoginAbsence(options.codexHome!) }),
    },
    taskExecutionCandidates: options.taskExecutionCandidates ?? implicitTaskExecutionCandidates(db),
    harnessContainment: options.harnessContainment,
    checkHarnessCliVersion: options.checkHarnessCliVersion ?? pinnedCliVersions,
    probeIds: options.probeIds,
    proxiedEndpoints: options.proxiedEndpoints,
    proxiedServers: options.proxiedServers,
    // ADR 0452 決定3: 読み口は本番と同じく盤面の Codex home と worker-logs(transcript と同じ dir)の下の台帳を読む。台帳を置くテストは
    // この path に書く。書き手は揃っていない —— `bootClaudeOn` の worker の logDir はこの dir と別なので、その worker が宣言する台帳は
    // ここでは読まれない
    subagentLedgers: { codex: codexSubagents(join(dir, "codex")), "claude-code": claudeSubagents(dir) },
    workerMcpReachability: options.workerMcpReachability,
    nestedDiscoveryProbe: options.nestedDiscoveryProbe ?? (async () => ({ available: true })),
    providerCliAuth: options.providerCliAuth,
    modelProbes: options.modelProbes,
    registryAvailability: options.registryAvailability,
    registryRemote: options.registryRemote,
    cliAuth: options.cliAuth,
    cliAuthExpiresAt: options.cliAuthExpiresAt,
    claudeLoginExpiry: options.claudeLoginExpiry,
    githubAuth: options.githubAuth,
    githubTokenFile: options.githubTokenFile,
    boardState: options.boardState,
    boardHomeId: home.identifier,
    codexHomesDir: home.places.codexHomesDir,
  }));
  // 起動完了の poll は起動の収束の後に走る(ADR 0241 決定5)。GitHub を待たない起動の収束と poll はここで終わる ——
  // テストが盤面に何かを足す前に、起動完了の poll が空の queue を読み終えている(待つ GitHub の fake を渡した盤面は別)
  await new Promise((resolve) => setImmediate(resolve));
  const mcpBaseUrl = `http://127.0.0.1:${server.mcpPort}`;
  boards.set(mcpBaseUrl, worker);
  // 走っている停止の Promise を覚える(issue #775) —— ブールでは、中断された1度目の
  // 途中に来た2度目が撃ち直しを起こし、2度目の `close()` が ERR_SERVER_NOT_RUNNING で
  // 落ちる。`stopping` は1度目の呼び手が立て、以降の呼び手は同じ Promise を待つだけになる。
  let stopping: Promise<void> | undefined;
  const stopServer = () => (stopping ??= (async () => {
    // ADR 0344 決定1: 出力を読み切った session の投影は transcript の close の後に走る —— 盤面が db を閉じる前に決着させる(#3414)
    try {
      if (transcripts instanceof SettlingTranscripts) await transcripts.untilSettled(db);
    } finally {
      await server.stop();
      boards.delete(mcpBaseUrl);
    }
  })());
  // 同じ理由で `rm(dir)` も1度だけ —— 2度目の呼び手が同じ dir を並行に消しにいかない。
  let removing: Promise<void> | undefined;
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    mcpBaseUrl,
    clock,
    worker,
    containers,
    area,
    areaPath: homeWorkerArea(area, home.identifier).path,
    github,
    push,
    db,
    // 読むたびに組む —— 名前ごとの解決は1回の操作の間だけ持つ(registry は後から変わりうる)
    get declarations() {
      return currentDeclarations(options);
    },
    dir,
    stopServer,
    stop: () => (removing ??= stopServer().then(() => rm(dir, { recursive: true, force: true }))),
  };
}

/** `/api` の全ルートを実装そのもの(createApiRouter)から列挙する —— 手書きのリストは将来のルート追加が黙って漏れる。盤面は起こさず、
 *  route は撃たない。 */
export function apiRoutes(db: Db): { method: string; path: string }[] {
  const { stack } = apiRouterForRoutes(db) as unknown as { stack: { route?: { path: string; methods: Record<string, boolean> } }[] };
  return stack.flatMap(({ route }) => (route ? Object.keys(route.methods).map((method) => ({ method: method.toUpperCase(), path: route.path })) : []));
}

function apiRouterForRoutes(db: Db): ReturnType<typeof createApiRouter> {
  const issueContent = new IssueContentCache(db);
  return createApiRouter(
    {
      db,
      issueContent,
      issueReadRecorded: issueContent.invalidate,
      clock: new FakeClock(),
      pollNow: () => {},
      queueFailuresJson: () => ({}),
      landing: unusedLanding,
      taskExecutionCandidates: () => [],
    },
    { handOver: { db, calls: noRetrospectiveCalls, now: () => new Date(0), assigneeDeps: {}, pollNow: () => {} } },
  );
}

/** module が盤面へ戻す5つの口(#5446)。 */
type BoardCallbacks = Pick<WorkerSessionOptions, "onSpawnFailed" | "onRecordContainerFailed" | "onPickupStopped" | "onWorkerExited" | "onSessionCloseStep">;
type WithoutBoard<Options> = Omit<Options, keyof BoardCallbacks> & Partial<BoardCallbacks>;
type BoardDeps = Parameters<WorkerFactory>[0];
type OnBoard<Options> = Omit<Options, keyof BoardDeps> & { boardCall?: BoardCall };
/** module と adapter 1つの option を1つに平らにしたもの。基点は渡さなければ既定。 */
type SessionOptions<Adapter> = Omit<WorkerSessionOptions, "workspacesDir"> & { workspacesDir?: string } & Adapter;
export type ClaudeSessionOptions = SessionOptions<ClaudeWorkerOptions>;
export type CodexSessionOptions = SessionOptions<CodexWorkerOptions>;

/** 盤面の無いテストが渡さなかった口の代わり: 記録の手と step はその場で撃ち、exit の `writes` は分類が Promise なら解決を待って撃つ。
 *  撃つものを渡されない2つ(記録の器の失敗・pickup の停止)は何もしない。明示の `undefined` も渡さなかったものに数える。 */
const boardCallbacks = (given: Partial<BoardCallbacks>): BoardCallbacks => ({
  onSpawnFailed: given.onSpawnFailed ?? ((_taskId, _sessionId, _failure, record) => record()),
  onRecordContainerFailed: given.onRecordContainerFailed ?? (() => {}),
  onPickupStopped: given.onPickupStopped ?? (() => {}),
  onWorkerExited: given.onWorkerExited ?? ((_taskId, _exit, facts) => fireWrites(facts)),
  onSessionCloseStep: given.onSessionCloseStep ?? ((_taskId, _spawnId, step) => step()),
});

/** worker session の module に `harnesses` を差す。テストが module を作る場所はここだけ(#5446)で、例外は合成の option を検査する
 *  `server-options.test.ts`。 */
export const workerSessions = (options: WithoutBoard<SessionOptions<unknown>>, harnesses: ConstructorParameters<typeof WorkerSessions>[1]) =>
  new WorkerSessions({ ...options, ...boardCallbacks(options), workspacesDir: resolveWorkspacesBaseDir(options.workspacesDir) }, harnesses);

/** 実物の adapter を1つだけ差した module。どの Provider の実行設定もその adapter に届く —— 正準でない Provider を断るのは adapter 自身である。
 *  盤面に載せないものは `claudeWorker` / `codexWorker`、盤面に載せるものは盤面の `deps` を丸ごと受ける `…OnBoard` で作る。 */
export const claudeWorker = (options: WithoutBoard<ClaudeSessionOptions>) => {
  const claude = new ClaudeCodeWorker(options);
  return workerSessions(options, () => ({ "claude-code": claude, codex: claude }));
};
export const codexWorker = (options: WithoutBoard<CodexSessionOptions>) => {
  const codex = new CodexWorker(options);
  return workerSessions(options, () => ({ "claude-code": Object.assign(codex, { checkUsage: async () => null }), codex }));
};
export const claudeWorkerOnBoard = (deps: BoardDeps, options: OnBoard<ClaudeSessionOptions>) => claudeWorker({ ...deps, ...options });
// 使用量の口は盤面と adapter で名前が違う —— `buildCodexWorkerOptions` と同じ対応で渡す
export const codexWorkerOnBoard = (deps: BoardDeps, options: OnBoard<CodexSessionOptions>) => codexWorker({ ...deps, usageProbe: deps.openaiUsage, ...options });

/** 実物の Claude adapter で `workspace` を追跡する盤面を起こす(spawn は `proc` が記録するだけ)。`beforeStart` は pickup の準備の後・
 *  adapter の start の前に撃つ。 */
export async function bootClaudeOn(
  workspace: WorkspaceConfig,
  options: Pick<BootOptions, "agentAdmin" | "registryAvailability" | "resolveWorkspace" | "taskExecutionCandidates" | "watchdog" | "workspaceAdmin" | "workspaceEntryAt"> & {
    beforeStart?: (db: Db, taskId: string) => void;
    registryFiles?: Record<string, string>;
    /** the skill enumeration and bundled-set pings; by default both answer nothing */
    skillPings?: typeof noSkillPings;
  } = {},
): Promise<{ t: Tidepool; proc: ReturnType<typeof recordingSpawn>; registryDir: string }> {
  const dir = await tempDir("tidepool-claude-board-");
  const registryDir = await makeRegistry({ "workspaces.yaml": `${workspace.name}:\n  path: ${JSON.stringify(workspace.path)}\n`, ...options.registryFiles });
  const logDir = await tempDir("tidepool-claude-board-logs-");
  const proc = recordingSpawn();
  onTestFinished(proc.removeClaudeTaskTempsAndConfigDirs);
  const t = await bootTidepool({
    dir,
    workspace,
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    watchdog: options.watchdog,
    taskExecutionCandidates: options.taskExecutionCandidates,
    agentAdmin: options.agentAdmin,
    registryAvailability: options.registryAvailability,
    resolveWorkspace: options.resolveWorkspace,
    workspaceAdmin: options.workspaceAdmin,
    workspaceEntryAt: options.workspaceEntryAt,
    workerAdapter: (deps) => {
      const worker = claudeWorkerOnBoard(deps, {
        registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
        agent: "deckhand",
        workspace: workspace.name,
        workspacesDir: join(dir, "workspaces"),
        mcpUrl: "http://127.0.0.1:1/mcp",
        logDir,
        ...(options.skillPings ?? noSkillPings),
      });
      const start = worker.start.bind(worker);
      worker.start = (task, ...rest) => {
        options.beforeStart?.(deps.db, task.id);
        start(task, ...rest);
      };
      return withHealthyUsage(worker, deps.clock);
    },
  });
  return { t, proc, registryDir };
}

/** 盤面に現れるまで待つ。並んで走るテストの負荷で git の手が延びても落ちないよう、既定の1秒より長く待つ。テストの上限より短いのは、来なかったときに
 *  「test timed out」でなく待っていた assert の差分で落ちるため。 */
export const until = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: GIT_FIXTURE_TEST_TIMEOUT / 3 });

/** テストの間だけ `console.error` を黙らせ、呼び出しを記録する。 */
export function silenceErrors() {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => said.mockRestore());
  return said;
}

/** `bootScriptedHarnesses` の盤面の時間制限。 */
export const SCRIPTED_WATCHDOG = { timeLimits: { work: 90 * 60 * 1000 }, grace: 30 * 60 * 1000, reclaimTimeout: 5 * 60 * 1000 };

/** 偽の Harness 2つ(ADR 0544)を差した worker session の module で、workspace `sandbox` を追跡する盤面を起こす。既定の agent は `deckhand`、時間制限は
 *  `SCRIPTED_WATCHDOG`。process は `proc` が記録するだけ。盤面はテストの終わりに止まる。 */
export async function bootScriptedHarnesses(
  options: Omit<BootOptions, "workerAdapter" | "proxiedEndpoints"> &
    Partial<Pick<WorkerSessionOptions, "githubIdentity">> & {
      registryFiles?: Record<string, string>;
      /** module が読む registry を、盤面の workspace を宣言する `workspaces.yaml` から作る。既定は `registryFiles` を持つ純ローカルの clone。 */
      registry?: (workspacesYaml: string) => Promise<RegistrySource>;
      /** module が adapter を作らせるたびに呼ばれる。 */
      onHarnessesBuilt?: () => void;
      defaultWorkspace?: string;
      /** `sandbox` のほかに登録しておく workspace。 */
      others?: WorkspaceConfig[];
      /** 代理 MCP の上流 `blender`。渡すと既定の agent がその道具 `render` を頼む。 */
      blender?: ProxiedEndpoint;
      /** 盤面自身の状態の在り処を、worker の区画の path から決める。既定は守る状態を持たない。 */
      statePath?: (areaPath: string) => string;
    } = {},
) {
  const { registryFiles, registry, onHarnessesBuilt, defaultWorkspace, others = [], blender, statePath, githubIdentity, ...board } = options;
  const workspace = options.workspace ?? (await makeWorkspace("sandbox"));
  const workspacesYaml = [workspace, ...others].map(({ name, path }) => `${name}:\n  path: ${JSON.stringify(path)}\n`).join("");
  const source: RegistrySource = (await registry?.(workspacesYaml)) ?? { dir: await makeRegistry({
    "workspaces.yaml": workspacesYaml,
    ...(blender && {
      "proxied-servers/blender.yaml": "operator: self\ntools:\n  render: read\n",
      "agents/deckhand.md": "---\nversion: 1\nauthority: standard\nprovider: anthropic\nskills: []\ndescription: d\nmcp:\n  blender:\n    - render\n---\np\n",
    }),
    ...registryFiles,
  }), mode: "purely-local", homeId: TEST_BOARD_HOME };
  const proc = recordingSpawn();
  const harnesses = {} as Record<"claude" | "codex", ScriptedHarness>;
  let sessions!: WorkerSessions;
  const t = await bootTidepool({
    watchdog: SCRIPTED_WATCHDOG,
    openaiUsage: healthyOpenai,
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    ...(others.length > 0 && { resolveWorkspace: defaultingTo(workspace, ...others) }),
    ...board,
    workspace,
    workerAdapter: (deps) => {
      sessions = workerSessions(
        {
          ...deps,
          registry: source,
          agent: "deckhand",
          workspace: defaultWorkspace ?? "sandbox",
          auditorName: board.auditorName,
          githubIdentity,
          boardState: statePath && [{ label: "state file", path: statePath(deps.containers.areaPath) }],
          workspacesDir: join(workspace.path, "..", "workspaces"),
          proxiedEndpoints: (): Record<string, ProxiedEndpoint> => (blender ? { blender } : {}),
        },
        () => {
          onHarnessesBuilt?.();
          harnesses.claude = new ScriptedHarness("claude-code", deps.clock);
          harnesses.codex = new ScriptedHarness("codex", deps.clock);
          return { "claude-code": harnesses.claude, codex: harnesses.codex };
        },
      );
      return sessions;
    },
  });
  onTestFinished(t.stop);
  const events = async (id: string): Promise<any[]> => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json;
  /** pickup から、枠が空くまで。 */
  const released = () => until(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined());
  return {
    t,
    proc,
    workspace,
    registryDir: source.dir,
    ...harnesses,
    /** 盤面に差した worker の口。畳み込み停止を、watchdog を待たずに撃つテストが使う。 */
    sessions,
    events,
    kinds: async (id: string) => (await events(id)).map((event) => event.kind),
    event: async (id: string, kind: string) => (await events(id)).filter((event) => event.kind === kind),
    status: async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.status,
    /** その task の今の session の id(容器の名前)。 */
    session: async (id: string) => String((await events(id)).filter((event) => event.kind === "task_picked_up").at(-1).id),
    released,
    /** 人間が止め、猶予の後の強制回収で枠が空くまで。 */
    stopByHuman: async (id: string) => {
      expect((await api(t.baseUrl, "POST", `/api/tasks/${id}/stop`, { reason: "wrong direction" })).status).toBe(200);
      await t.clock.advance(SCRIPTED_WATCHDOG.grace);
      await released();
    },
    /** 積んだ task(題名だけなら work を積む)を拾わせ、その process が立つまで待つ。 */
    running: async (queued: string | Task) => {
      const before = proc.calls.length;
      const task = typeof queued === "string" ? queueWork(t, queued) : queued;
      await t.clock.advance(HOURLY);
      await until(() => expect(proc.calls).toHaveLength(before + 1));
      return task;
    },
  };
}

/** `bootClaudeOn` の `proc` が記録した、その task の worker session の spawn(無ければ undefined)。 */
export const claudeSpawnOf = (proc: ReturnType<typeof recordingSpawn>, taskId: string) =>
  proc.calls.find((call) => call.args.some((arg) => arg.endsWith(`${taskId}.sandbox.json`)));

/** この harness が起こした盤面の worker、MCP の口の URL 引き。解放系 verb を撃った
 *  client に「session がそこで終わる」を演じさせるために要る(下記)。 */
const boards = new Map<string, ScriptedWorker>();

/** 最終 verb を着地させた session は、そこで終わる(GLOSSARY.md「後始末」)。行儀のよい
 *  worker の root process は締めのターンの直後に exit し、`WorkerSessions` が盤面 supervisor 経由で
 *  強制回収を撃つ(ADR 0109 決定4)—— 既定の容器はそれで空になり、後始末が走って枠が空く。
 *
 *  `ScriptedWorker` は process を持たないので、その exit をここで演じる: 締めのターンの
 *  長さはゼロである。**まだ生きている session**(空にならない容器)を測りたいテストは
 *  `t.containers.hold(taskId)` を先に呼ぶ —— `FakeContainerRuntime` が最初から持っている
 *  「回収に失敗するホストは明示的にスクリプトする」と同じ形である。 */
const RELEASING_VERBS = new Set([
  "complete_task",
  "decompose",
  "escalate",
  "hand_conflict_to_human",
  "declare_premise_breach",
  "continue_decomposition",
  "redecompose",
  "pose_probe",
  "complete_interview",
  "complete_memory_review",
  "complete_routing_review",
  "complete_rca",
]);

/** session を終えない呼び出しへの応答か(1回目と、メモの続き —— ADR 0551 決定3)。 */
const firstCallReply = (result: any): boolean => result.isError !== true && String(result.content?.[0]?.text).startsWith('{"session_ended":false');

/** `mcpClient` の、session の終わりも2回目の呼び出しも演じないもの。 */
export async function rawMcpClient(baseUrl: string, taskId?: string): Promise<Client> {
  const url = new URL(`${baseUrl}/mcp`);
  if (taskId !== undefined) url.searchParams.set("task", taskId);
  const client = new Client({ name: "tidepool-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

/** Real MCP client over streamable HTTP, attributed to a task via ?task=. */
export async function mcpClient(baseUrl: string, taskId?: string): Promise<Client> {
  const client = await rawMcpClient(baseUrl, taskId);
  const worker = boards.get(baseUrl);
  if (worker && taskId !== undefined) {
    const callTool = client.callTool.bind(client);
    client.callTool = (async (params: Parameters<Client["callTool"]>[0], ...rest: never[]) => {
      let result = await callTool(params, ...rest);
      // 引数を持たせた終える verb(完了は作業記録を持たせたもの)は、1回目(ADR 0551 決定3)なら同じ引数で2回目まで撃つ —— 1回目そのものを測るテストは
      // 引数無しか `rawMcpClient` で呼ぶ
      const args = params.arguments ?? {};
      const ends = params.name === "complete_task" ? args.completion !== undefined : Object.keys(args).length > 0;
      if (firstCallReply(result) && ends) result = await callTool(params, ...rest);
      if (RELEASING_VERBS.has(params.name) && result.isError !== true && !firstCallReply(result)) {
        worker.exit(taskId);
        // 後始末は回収済み観測の後ろ = microtask の先にある。テストが続きを読む前に
        // 走り切らせる(実物では締めのターンと exit にかかる時間がここに入る)
        await new Promise((resolve) => setImmediate(resolve));
      }
      return result;
    }) as Client["callTool"];
  }
  return client;
}

/** `taskId` の task として verb を1回呼んで client を閉じ、CallToolResult をそのまま返す(isError は見ない)。 */
export async function callAsTask(t: Tidepool, taskId: string, name: string, args: Record<string, unknown>): Promise<any> {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

/** 走っている後始末が終わるまで待つ。 */
export async function teardownFinished(t: Tidepool): Promise<void> {
  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
}

/** ADR 0424 決定2・3: `verb` の応答が session の終わりで、`verb` を名指し `fragment` を載せた failure question(retry / abandon)が立ち、
 *  `nothingRecorded` が verb の記録の無さを確かめ、`quarantined`(workspace の Quarantine の値)の資源の停止が無い。verb の前に
 *  `t.containers.hold(taskId)` して後始末を回収済み観測の後ろに止めておけば、ここまでの停止の無さは verb が登録しないことを言う。
 *  最後に容器を空けて後始末を待つ。 */
export async function expectReclaimed(
  t: Tidepool,
  { verb, taskId, session, res, fragment, quarantined, nothingRecorded }:
    { verb: string; taskId: string; session: string; res: any; fragment: string; quarantined: string; nothingRecorded: () => Promise<void> },
): Promise<void> {
  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("this session is over");
  expect(t.containers.forceReclaims).toEqual([session]);
  const failure = (await questions(t)).find((question) => question.parent_id === taskId && question.question_cancel_option === "abandon" && question.status === "todo");
  expect(failure.title).toContain(verb);
  expect(failure.purpose).toContain(fragment);
  expect(failure.question_items.map((item: any) => item.options)).toEqual([["retry", "abandon"]]);
  await nothingRecorded();
  expect(await servedQuarantineQuestion(t, "workspace", quarantined)).toBeUndefined();
  t.containers.fireEmpty(session);
  await teardownFinished(t);
}

/** complete_task の回収(`expectReclaimed`): task は done でない。 */
export const expectCompletionReclaimed = (t: Tidepool, taskId: string, session: string, res: any, fragment: string, workspace: string): Promise<void> =>
  expectReclaimed(t, {
    verb: "complete_task", taskId, session, res, fragment, quarantined: workspace,
    nothingRecorded: async () => expect((await api(t.baseUrl, "GET", `/api/tasks/${taskId}`)).json.status).not.toBe("done"),
  });

/** pose_probe の回収(`expectReclaimed`): 出題(decision log)も監査の review も無い。面接室の Quarantine の値は root の id。 */
export const expectPoseReclaimed = (t: Tidepool, rootId: string, session: string, res: any, fragment: string): Promise<void> =>
  expectReclaimed(t, {
    verb: "pose_probe", taskId: rootId, session, res, fragment, quarantined: rootId,
    nothingRecorded: async () => {
      expect((await api(t.baseUrl, "GET", `/api/tasks/${rootId}/events`)).json.filter((event: { kind: string }) => event.kind === "decision_logged")).toEqual([]);
      expect((await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.type === "review")).toEqual([]);
    },
  });

/** 応答予算(ADR 0195)。読み口の応答は、盤面が返す CallToolResult を丸ごとシリアライズした UTF-8 バイト数でこれ以下に収まる。 */
export const RESPONSE_BUDGET_BYTES = 40_000;

/** `name` を `args` で呼び、続き(next)が尽きるまで next だけを渡して追った応答(CallToolResult のバイト数と本文)の列。 */
export async function readFollowingNext(client: Client, name: string, args: Record<string, unknown> = {}) {
  const responses: Array<{ bytes: number; payload: any }> = [];
  let next: unknown;
  do {
    const result: any = await client.callTool({ name, arguments: next === undefined ? args : { next } });
    if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
    responses.push({ bytes: Buffer.byteLength(JSON.stringify(result)), payload: JSON.parse(result.content[0].text) });
    next = responses.at(-1)!.payload.next;
  } while (next !== undefined);
  return responses;
}

/** Real authenticated client for the human-facing Management MCP.  Keep this
 * distinct from `mcpClient`: the worker and human surfaces are separate trust
 * domains (ADR 0032 / ADR 0036). */
export async function managementMcpClient(baseUrl: string): Promise<Client> {
  const client = new Client({ name: "tidepool-management-test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/admin-mcp`), {
      requestInit: { headers: AUTH_HEADERS },
    }),
  );
  return client;
}

/** 管理 MCP の `list_queue` の封筒を1回読む。 */
export async function listQueueViaMcp(baseUrl: string): Promise<any> {
  const client = await managementMcpClient(baseUrl);
  try {
    const result: any = await client.callTool({ name: "list_queue", arguments: {} });
    return JSON.parse(result.content[0].text);
  } finally {
    await client.close();
  }
}

/** 道具側の credential(issue #153): 盤面が受ける2つの形のうち bearer のほう。
 *  ブラウザ導線(cookie)は e2e が bootstrap URL を踏んで得る。 */
export const AUTH_HEADERS = { authorization: `Bearer ${TEST_TOKEN}` } as const;

/** テスト盤面の bootstrap URL — 実ブラウザ(e2e)がここを1回踏んで cookie を得る。 */
export function bootstrapUrl(baseUrl: string): string {
  return authBootstrapUrl(baseUrl, TEST_TOKEN);
}

export async function api(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...AUTH_HEADERS },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

/** 記憶の一覧を settings タブの読み口(GET /api/settings/memory/entries)で読む。query は `?state=approved` など。 */
export async function memoryEntries(tp: Tidepool, query = ""): Promise<any[]> {
  return (await api(tp.baseUrl, "GET", `/api/settings/memory/entries${query}`)).json.entries;
}

/** Quarantines an agent name — for tests that drive the pickup/queue gate
 *  SQL (ADR 0012 / issue #36). The open Confirmation question is the state
 *  (ADR 0137 決定3), so this puts one on the board. */
export function quarantineTestAgent(db: Db, name: string): void {
  quarantineAgent(db, name, "test quarantine", new Date(0));
}

/** 後始末の印の書き込みだけを落とす(setup、issue #1935 / #2025)—— 記録と印が同じ
 *  transaction なら記録も巻き戻る。 */
export function failTeardownMark(db: Db): () => void {
  db.exec(
    "CREATE TRIGGER fail_teardown_mark BEFORE UPDATE OF teardown_started_at ON tasks " +
      "BEGIN SELECT RAISE(ABORT, 'teardown mark failed'); END",
  );
  return () => db.exec("DROP TRIGGER fail_teardown_mark");
}

/** 落ちた盤面の畳みはディスクに届かない形: 予告(2値の行)は書けて、基準を1値だけにする UPDATE は届かない。返り値で外す。既定はその
 *  UPDATE すべてで落ち、畳み(2値の行を1値へ)に限らない。予告の前に1値の UPDATE を書く経路(give-up の transaction が失われた行を今の値で
 *  基準へ入れる)を通すなら `foldOnly` で畳みだけを落とす —— 既定のままだとその UPDATE で先に落ちて偽の pass になる。 */
export function dropBoardBeforeFold(db: Db, { foldOnly = false }: { foldOnly?: boolean } = {}): () => void {
  db.exec(
    "CREATE TEMP TRIGGER board_drops_before_fold BEFORE UPDATE OF ref_snapshot ON workspace_state " +
      `WHEN ${foldOnly ? "OLD.ref_snapshot LIKE '%|%' AND " : ""}NEW.ref_snapshot NOT LIKE '%|%' BEGIN SELECT RAISE(ABORT, 'the board dropped'); END`,
  );
  return () => db.exec("DROP TRIGGER board_drops_before_fold");
}

/** 後始末が突く収束の書く先の pass(ADR 0492 決定4)を、根の pass を撃たずに通す —— 届いていない内容を帰り先へ運び、conflict すれば
 *  `workbenchBase`(既定は使い捨ての dir)の下に作業台を開いて受け手を立てる。Quarantine の開いた workspace には書かない。基準の比較は
 *  掛けない(収束が掛ける —— 解放の比較を通った後の名前の場所が前提)。 */
export function deliverMergeBacksNow(db: Db, workspace: WorkspaceConfig, now: Date, workbenchBase = tempDirSync("tidepool-workbenches-")): void {
  deliverMergeBacks(db, workspace, workspace.name, workbenchBase, () => now, () => true);
}

/** `kind` の event の INSERT を `RAISE(ABORT, '<kind> write failed')` で落とす。返り値は trigger を外す関数。 */
export function failEventInsert(db: Db, kind: string): () => void {
  db.exec(`CREATE TRIGGER fail_${kind} BEFORE INSERT ON events WHEN NEW.kind = '${kind}' BEGIN SELECT RAISE(ABORT, '${kind} write failed'); END`);
  return () => db.exec(`DROP TRIGGER fail_${kind}`);
}

/** quarantine の question の登録(`registerTask` の INSERT)を `RAISE(ABORT)` で落とす。`kind` を渡せばその Quarantine だけ。返り値は trigger を外す関数。 */
export function failQuarantineQuestion(db: Db, kind?: string): () => void {
  db.exec(
    `CREATE TRIGGER fail_quarantine_question BEFORE INSERT ON tasks WHEN NEW.type = 'question' ${kind === undefined ? "" : `AND NEW.question_quarantine_kind = '${kind}' `}` +
      "BEGIN SELECT RAISE(ABORT, 'quarantine write failed'); END",
  );
  return () => db.exec("DROP TRIGGER fail_quarantine_question");
}

/** 盤面が `ref` を書く前の基準の予告(`<old>|<new> <ref>` の行)を落とす —— ref を書く前の型の付かない失敗(盤面のバグ)の代わり。外すには返る関数を呼ぶ。 */
export function failRefWrite(db: Db, ref: string): () => void {
  db.exec(
    `CREATE TRIGGER fail_ref_write BEFORE UPDATE OF ref_snapshot ON workspace_state WHEN NEW.ref_snapshot LIKE '%|${"_".repeat(40)} ${ref}%' ` +
      "BEGIN SELECT RAISE(ABORT, 'board ref write failed'); END",
  );
  return () => db.exec("DROP TRIGGER fail_ref_write");
}

/** ADR 0358 決定5: host の env に置く囮 —— 秘密の形の名前、旧除去一覧の名前、盤面自身の秘密。どれも列挙に無い。 */
export const HOST_ENV_DECOYS = {
  TIDEPOOL_VAPID_PRIVATE_KEY: "decoy-vapid-private-key",
  GITHUB_PERSONAL_ACCESS_TOKEN: "decoy-github-pat",
  SSH_AUTH_SOCK: "/decoy/ssh-agent.sock",
  HTTPS_PROXY: "http://decoy-proxy:3128",
  CLAUDE_CODE_EFFORT_LEVEL: "low",
  CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
  CLAUDE_CODE_SANDBOXED: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  GH_TOKEN: "decoy-gh-token",
  OPENAI_API_KEY: "decoy-openai-api-key",
  ANTHROPIC_BASE_URL: "https://decoy.example/anthropic",
  ANTHROPIC_API_KEY: "decoy-anthropic-api-key",
} as const;

/** 囮と、`PATH` / `HOME` の既知の値を host の env に置く(test の終わりに戻す)。expected は literal で書ける。 */
export function stubHostEnvDecoys(): void {
  for (const [name, value] of Object.entries(HOST_ENV_DECOYS)) vi.stubEnv(name, value);
  vi.stubEnv("PATH", "/usr/bin:/bin");
  vi.stubEnv("HOME", "/home/board");
  onTestFinished(() => { vi.unstubAllEnvs(); });
}

/** A real git checkout for tree-rule/branch-discipline/quarantine tests —
 *  stderr captured, not inherited, same as src/git.ts's `git`. */
export function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  )
    .toString()
    .trim();
}

/** `git` の後に置くと、後の `-c` が勝つので agent(deckhand)の身元で commit する —— 完了の門は email の domain で agent の commit を見分ける(ADR 0462 決定3)。 */
export const AS_AGENT = ["-c", "user.name=deckhand", "-c", `user.email=deckhand@${AGENT_EMAIL_DOMAIN}`] as const;

/** `commit` の親(第1親から順に)。 */
export const parentsOf = (dir: string, commit: string): string[] => git(dir, "rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);

/** submodule の取得元: commit を1つ持つ使い捨て repo の path。 */
export async function submoduleSource(name: string): Promise<string> {
  const source = await makeWorkspace(name);
  commitWork(source.path, "lib.txt", "v1\n");
  return source.path;
}

/** `checkout` に `source` を submodule `path`(既定 `mod`)として足す(stage まで、commit はしない)。 */
export const addSubmodule = (checkout: string, source: string, path = "mod") =>
  git(checkout, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, path);

/** 取り込みが包む commit を作る瞬間(`git commit-tree`)に、人間の clone からの push を模して `workbench` の今の branch に空の commit
 *  `pushed` を足しながら `run` を走らせる —— 作業台を残す取り込みの CAS(spec #3273 text C6)の観測。 */
export async function withPushDuringWrap<T>(workbench: string, run: () => Promise<T>): Promise<T> {
  const shimDir = await tempDir("tidepool-git-shim-");
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(
    join(shimDir, "git"),
    `#!/bin/sh\ncase " $* " in *" commit-tree "*) "${real}" -C "${workbench}" -c user.name=h -c user.email=h@example.com commit -q --allow-empty -m pushed;; esac\nexec "${real}" "$@"\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${shimDir}:${process.env.PATH}`);
  try {
    return await run();
  } finally {
    vi.unstubAllEnvs();
  }
}

/** 「ワーカーが成果を書き、本文を付けてコミットした」の fixture(ADR 0084)。完了を
 *  測るテストはこれを使う —— 書きっぱなしのツリーは完了の門に弾かれる。逆に WIP 退避を
 *  測るテストは素の `writeFileSync` のままでよい(escalate / decompose / review)。 */
export function commitWork(path: string, file: string, body: string | Buffer): void {
  writeFileSync(join(path, file), body);
  // その1ファイルだけを stage する: `add -A` だと、テストがわざと untracked のまま
  // 残している sandbox shadow まで巻き込んで測りたい差を消す。-f: task の checkout の info/exclude が stub の path を外す(#4460)
  git(path, "add", "-f", "--", file);
  git(path, "commit", "-m", `add ${file}`);
}

/** Runs `then` before each of the board's reads of a task's latest `kind` event. */
export function beforeRead(db: Db, kind: EventKind, then: () => void): void {
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (!sql.startsWith("SELECT * FROM events WHERE task_id = ? AND kind = ?")) return statement;
    return { get: (...args: [string, string, number]) => {
      if (args[1] === kind) then();
      return statement.get(...args);
    } };
  }) as typeof db.prepare);
}

/** skill の置き場の file を、親の dir を作ってから `commitWork` で commit する。 */
export function commitSkill(repo: string, path: string, body = "---\ndescription: File an issue.\n---\nFile it.\n"): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  commitWork(repo, path, body);
}

/** 盤面の削除の手を差し替え、木 `at` の次の削除を mode の失敗で投げさせる —— ADR 0486 決定2 の手は木の中の mode では止まらない。
 *  `midway` なら投げる前に `.git` を消す(途中で止まった形、#3625)。ほかの木の削除と、`at` の2度目の削除は本物の手が消す。使う
 *  テストの file は `vi.mock("../src/remove-tree.js", …)` で手を `vi.fn` に包む(先例 tests/workbench-timeout.test.ts の worker-tree-git-timeout.js)。 */
export function failRemovalOf(at: string, { midway = false } = {}): void {
  const hand = vi.mocked(removeTree);
  const original = hand.getMockImplementation()!;
  hand.mockImplementation((path, options) => {
    if (path !== at) return original(path, options);
    hand.mockImplementation(original);
    if (midway) rmSync(join(at, ".git"), { recursive: true, force: true });
    throw Object.assign(new Error(`EACCES: permission denied, rmdir '${at}'`), { code: "EACCES" });
  });
  onTestFinished(() => {
    hand.mockImplementation(original);
  });
}

/** worker のテストの共有 fixture の形を `dir` の中に置く: 0555 の親の下に中身のあるディレクトリ(#4361)。消し残ったときに備え、権限は
 *  テストの終わりに戻す。 */
export function leaveReadOnlyFixture(dir: string): void {
  const parent = join(dir, "fixtures");
  mkdirSync(join(parent, "shared"), { recursive: true });
  writeFileSync(join(parent, "shared", "data.txt"), "fixture\n");
  chmodSync(parent, 0o555);
  onTestFinished(() => {
    if (existsSync(parent)) chmodSync(parent, 0o755);
  });
}

/** 作業台を消せなかったと言う文の、原因の前と後(原因の綴りは OS と Node で違う)。`settled` は済んだことを言う文。 */
export const notRemoved = (settled: string, at: string) => [`${settled} The board could not remove the workbench at ${at} (`, "); remove what is left of it by hand."] as const;

/** 名前の場所 `named` の README.md の blob の loose を外し(`corrupt` なら zlib でない byte に置く)、worker が同じ中身の `copy.txt` を
 *  `checkout` で commit する —— 新しい root tree が blob を直に指す。checkout(task の checkout も作業台も)は閉包を全部持つ複製なので、
 *  blob を複製で受け取った自前の store に持つ(ADR 0411 決定1・2)。blob の id を返す。 */
export function newTreePointsAtDamagedNamedBlob(named: string, checkout: string, damage: "missing" | "corrupt" = "missing"): { blob: string } {
  const blob = git(named, "rev-parse", "HEAD:README.md");
  const loose = (repo: string) => join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  rmSync(loose(named));
  commitWork(checkout, "copy.txt", "workspace\n");
  git(checkout, "cat-file", "-e", blob);
  if (damage === "corrupt") writeFileSync(loose(named), "not zlib");
  return { blob };
}

/** 名前の場所に `sub/kept.txt` を、mode を 0 で詰めた tree(読めるが `index-pack --strict` の fsck が落とす)で HEAD の上に1 commit 置く。
 *  `ref` が既定の main なら作業ツリーも揃える。blob の id を返す。 */
export function seedZeroPaddedTree(ws: WorkspaceConfig, ref = "refs/heads/main"): string {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: ws.path, input: "kept\n" }).toString().trim();
  const entry = Buffer.concat([Buffer.from("0100644 kept.txt\0"), Buffer.from(blob, "hex")]);
  const sub = execFileSync("git", ["hash-object", "-t", "tree", "--literally", "-w", "--stdin"], { cwd: ws.path, input: entry }).toString().trim();
  const root = execFileSync("git", ["mktree"], { cwd: ws.path, input: `${[git(ws.path, "ls-tree", "HEAD"), `040000 tree ${sub}\tsub`].filter(Boolean).join("\n")}\n` }).toString().trim();
  git(ws.path, "update-ref", ref, git(ws.path, "commit-tree", root, "-p", "HEAD", "-m", "zero-padded sub"));
  if (ref === "refs/heads/main") git(ws.path, "reset", "--hard", "--quiet");
  return blob;
}

/** 名前の場所の履歴にだけ `old.txt` を残す(足して消す)。 */
export function withHistoryOnlyBlob(named: WorkspaceConfig): void {
  commitWork(named.path, "old.txt", "only in the history\n");
  git(named.path, "rm", "--quiet", "old.txt");
  git(named.path, "commit", "--quiet", "-m", "drop old.txt");
}

/** 名前の場所に `sub/a.txt` を1 commit 置く —— 新しい commit の object は loose。 */
export function withLooseSub(named: WorkspaceConfig): void {
  mkdirSync(join(named.path, "sub"));
  commitWork(named.path, "sub/a.txt", "a\n");
}

/** 人間が `path` の `ref` に1 commit 積む(tree は動かさない)。積んだ sha を返す。 */
export function commitOnRefByHand(path: string, ref: string): string {
  const byHand = git(path, "commit-tree", `${ref}^{tree}`, "-p", ref, "-m", "by hand");
  git(path, "update-ref", ref, byHand);
  return byHand;
}

/** stage が落ちる worktree の形 —— 入れ子の repo は stage が外して呼び手に渡すので含まない(ADR 0494 決定1・3)。 */
export const STAGING_FAILURES = [
  { shape: "symlink over hidden settings", reason: "beyond a symbolic link", symlink: "missing" },
  { shape: "symlink loop", reason: "ELOOP", symlink: ".claude" },
] as const;

export const gitObjectFileCount = (repo: string) =>
  readdirSync(join(repo, ".git", "objects"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;

/** Leave a working tree Git cannot stage: the tracked `.claude/settings.json` turns into a `.claude` symlink. The returned repair restores the tracked path. */
export function breakCheckoutStaging(checkout: string, { symlink }: (typeof STAGING_FAILURES)[number]): () => void {
  const path = join(checkout, ".claude");
  mkdirSync(path, { recursive: true });
  commitWork(checkout, ".claude/settings.json", "tracked\n");
  rmSync(path, { recursive: true });
  symlinkSync(symlink, path);
  return () => {
    rmSync(path, { recursive: true });
    git(checkout, "restore", "--", ".claude");
  };
}

/** 「ワーカーがこのタスクの成果を出した」の fixture。ADR 0084 の完了の門が入って以降、
 *  成果はコミット済みでなければ完了できない —— 書きっぱなしにすると完了が拒否され、
 *  着地も PR も測れない。 */
export function addTaskChange(path: string, taskId: string): void {
  commitWork(path, `${taskId}.txt`, "finished\n");
}

export const FIXTURE_TASK = "6b4c0b23-289e-4f9f-ade1-995fb27f3c0e";
/** seedFixtureBoard が FIXTURE_TASK の隣に置くもう1つのタスク。 */
export const FIXTURE_OTHER_TASK = "609d9475-0191-4a7f-b5bf-5b939695315a";
export const FIXTURE_SPAWNED_EVENT_ID = 5;

// 2.1.237 の実セッションの記録。init 行の `memory_paths` は除いてある —
// auto-memory を閉じた今の spawn 形では出ない項目で、残すと再生のたびに封じ込めが
// 不成立になる(ADR 0156、#994)。init 行の `tools` の `TaskOutput` も同じ理由で除いた —
// 2.1.284 以降の CLI は面に出さず、盤面の宣言からも外した(#1269)。
const sessionFixture = (name: string) =>
  readFileSync(join(import.meta.dirname, "fixtures", `worker-session-2.1.237.${name}`), "utf8");

/** 2.1.237 の実セッションの init 行の `mcp_servers` を差し替え、`skills` を空にする —— 封じ込めの照合は通る面(Worker MCP 到達性、
 *  ADR 0331 決定6)。`noSkillPings` の盤面は何も許していないので、記録の16件のままでは skill の面の過剰になる(ADR 0501 決定2)。 */
export const initWithMcpServers = (mcpServers: unknown[]) => {
  const [init] = sessionFixture("stream.jsonl").split("\n");
  return `${JSON.stringify({ ...JSON.parse(init!), mcp_servers: mcpServers, skills: [] })}\n`;
};

/** #386 のフィクスチャをそのまま持つ盤面。events は id ごと写す(投影の結合は
 *  盤面が発行した event id の完全一致なので、採番が変わると意味が変わる)。
 *  workspace / assignee は events には無いので tasks 行から解決される。渡した `treeContext` は task の行と完了を出した記録に置く。 */
export function seedFixtureBoard(treeContext: TreeContextField[] | null = null): Db {
  const db = openDb(":memory:");
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, type, status, assignee, workspace, title, purpose, completion_criteria,
       risk_flag, review_flag, sort_key, created_at, tree_context)
     VALUES (?, 'work', 'done', ?, ?, 'fixture', 'fixture', 'fixture', 0, 0, 1, '2026-08-20T05:50:48.374Z', ?)`,
  );
  insertTask.run(FIXTURE_TASK, "tako", "sandbox", treeContext && JSON.stringify(treeContext));
  insertTask.run(FIXTURE_OTHER_TASK, "tidepool", "sandbox", null);
  const insertEvent = db.prepare(
    "INSERT INTO events (id, task_id, actor_id, origin, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const e of JSON.parse(sessionFixture("events.json")) as EventRow[]) {
    // 渡した木の文脈は task の行と、その session が完了を出した記録の両方に置く(ADR 0466 決定1: session の読み手は記録から読む)
    const payload = treeContext && e.payload.kind === "completion_reported" ? { ...e.payload, tree_context: treeContext } : e.payload;
    insertEvent.run(e.id, e.task_id, e.actor_id, e.origin, e.kind, JSON.stringify(payload), e.created_at);
  }
  return db;
}

/** フィクスチャの transcript を dir に name で書き、その path を返す。 */
export function writeFixtureTranscript(dir: string, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, sessionFixture("stream.jsonl"));
  return path;
}

/** 実 git の fixture を組むテストの上限。macOS CI の runner の速さのばらつき用
 *  (ADR 0155 追記 / issue #1127)。値は 11/8〜16 の macOS CI 80 job でケースごとの
 *  完走の最大 15120ms(timeout 分 17049ms)の約3倍(issue #3323)。伸びの原因は #3333。 */
export const GIT_FIXTURE_TEST_TIMEOUT = 45_000;

/** `git init` + one commit into an already-created dir. Shared by `makeWorkspace`
 *  (a self-cleaning `tempDir`), `buildRemoteTemplate` (a dir that must
 *  outlive a single test, so it creates its own non-self-cleaning dir) and the
 *  `workspace` fixture in `e2e/fixtures.ts` (Playwright, where `tempDir`'s
 *  `onTestFinished` cannot run — issue #1307). */
export async function initWorkspaceCheckout(path: string, name: string): Promise<WorkspaceConfig> {
  git(path, "init", "-b", "main");
  await writeFile(join(path, "README.md"), "workspace\n");
  git(path, "add", "-A");
  git(path, "commit", "-m", "initial");
  return { name, path };
}

/** fixture がタスクブランチを置いた名前の場所の在り処(盤面ごと、名前 → path)—— `seedTaskBranch` と `prepareAtPickup` が覚え、
 *  `completeOnTaskBranch` が記録の tip をそこから読む。 */
const namedPlaces = new WeakMap<Db, Map<string, string>>();
function rememberNamedPlace(db: Db, workspace: WorkspaceConfig): void {
  const places = namedPlaces.get(db) ?? new Map<string, string>();
  places.set(workspace.name, workspace.path);
  namedPlaces.set(db, places);
}

/** setup のみ: 完了の門を通らずに、work の完了の記録だけを作る。タスクブランチを持てば、門が通したのと同じく記録の tip を持たせる(ADR 0478 決定5)—— fixture が置いた
 *  名前の場所に `task/<id>` が在ればその今の値(名前の場所で直に commit した内容が門を通った内容として運ばれる)、無ければ作ったときの sha
 *  (git を持たない記録だけの fixture)。持たなければ普段の `completeTask`。 */
export function completeOnTaskBranch(db: Db, task: Task, actorId: string, now: Date, input: CompletionInput = completionFor(db, task), origin: EventOrigin = "worker"): Task {
  const current = getTask(db, task.id)!;
  const created = latestEventOfTask(db, task.id, "task_branch_created")?.payload;
  if (created === undefined) return completeTask(db, current, input, actorId, now, origin);
  const place = namedPlaces.get(db)?.get(created.workspace);
  let tip = created.sha;
  try {
    if (place !== undefined) tip = git(place, "rev-parse", "--verify", "--quiet", `task/${task.id}`);
  } catch {
    // 名前の場所にブランチが無い fixture は作ったときの sha のまま
  }
  return finishTask(db, current, { ...assertCompletable(db, current, input, ITEMS_TO_ANSWER), recorded_tip: tip }, actorId, now, origin);
}

/** setup のみ: 盤面がタスクブランチを作った姿(ADR 0372 決定2)—— `task/<id>` を `from`(既定は HEAD)から切り、空の列に workspace の名前を書き、
 *  `task_branch_created` を残す。系譜は event と列で祖先を数える(決定4)ので、手で `git branch` しただけの祖先は数えない。 */
export function seedTaskBranch(db: Db, workspace: WorkspaceConfig, taskId: string, from = "HEAD"): void {
  git(workspace.path, "branch", `task/${taskId}`, from);
  rememberNamedPlace(db, workspace);
  const sha = git(workspace.path, "rev-parse", `task/${taskId}`);
  fillEmptyWorkspace(db, taskId, workspace.name);
  recordTaskBranchCreated(db, taskId, sha, workspace.name);
  stampTaskRecord(db, taskId, workspace);
}

/** setup のみ: 名前の場所に、保護ブランチ `main` の上に1 commit(`other.txt`)を持つ task `taskId` のブランチを置き、その sha を返す —— 盤面が
 *  worker に渡さない、他の task の commit(ADR 0417)。名前の場所の HEAD は `main` に戻す。 */
export function seedOtherTaskBranch(db: Db, workspace: WorkspaceConfig, taskId: string): string {
  git(workspace.path, "switch", "--quiet", "-c", "other-work");
  commitWork(workspace.path, "other.txt", "the other task's work\n");
  git(workspace.path, "switch", "--quiet", "main");
  seedTaskBranch(db, workspace, taskId, "other-work");
  git(workspace.path, "branch", "-D", "other-work");
  return git(workspace.path, "rev-parse", `task/${taskId}`);
}

/** setup のみ: git を持たない盤面の task に `task_branch_created` だけを残す —— 「ブランチに成果を持つ」の読み(ADR 0374 決定17)の題材。 */
export function recordTaskBranchCreated(db: Db, taskId: string, sha = "0".repeat(40), workspace = "home"): void {
  appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_created", sha, workspace }, at: new Date(0) });
}

/** setup のみ: review が worker の分解で修理子を1つ立てる。 */
export function fileRepair(db: Db, review: Task, now: Date): Task {
  return decomposeTaskViaWorker(db, getTask(db, review.id)!, { reason: "file the findings", children: [{ title: "fix", purpose: "p", completion_criteria: "c" }] }, "fugu", now)[0]!;
}

/** setup のみ: 修理子の failure question に人間が abandon と答え、修理子が cancelled で決着する。 */
export function abandonRepair(db: Db, repair: Task, now: Date): void {
  registerFailureQuestion(db, repair, "worker failed", "the worker exceeded its time limit", now);
  answerQuestionViaWebui(db, listChildren(db, repair.id)[0]!, ["abandon"], now);
}

/** setup のみ: 人間が打ち切った根の記録(ADR 0555 決定5)。 */
export const DROPPED_ROOT: TaskScopedPayload = { kind: "landing_declined", question_id: "promotion-question", tip: null, outside: null, missing_branches: null, closed_question_ids: [], dropped: true };

/** setup のみ: PR #1 の昇格に失敗した done の根の下で、修理 `running` の session が slot で走っている場面。 */
export async function runningUnderFailedPromotion(t: Tidepool) {
  const now = t.clock.now();
  const root = completeTask(t.db, registerTask(t.db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI), WORK_COMPLETION, "deckhand", now, "worker");
  recordPrOpened(t.db, root, 1, "a".repeat(40), now, undefined, undefined);
  registerPrPromotionFailureQuestion(t.db, getTask(t.db, root.id)!, "push rejected", now);
  const question = listBoard(t.db).find((q) => q.question_pending_pr_promotion_task_id === root.id)!;
  const running = registerTask(t.db, { type: "work", title: "late repair", purpose: "p", completion_criteria: "c", parent_id: root.id }, now, ...HUMAN_WEBUI);
  await runNow(t, running.id);
  return { root, question, running };
}

/** setup のみ: 削除の扉が、到達の記録の無い `taskId` の着地を終えた —— その下の系譜は帰り先を失う(ADR 0421 決定3)。 */
export function endLandingByWorkspaceDeletion(db: Db, taskId: string, workspace: string, now: Date): void {
  recordTaskBranchCreated(db, taskId);
  appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", at: now, payload: { kind: "landing_ended_workspace_deleted", workspace } });
}

/** setup のみ: `seedTaskBranch` で置いたタスクブランチを checkout する。 */
export function checkoutTaskBranch(db: Db, workspace: WorkspaceConfig, taskId: string, from = "HEAD"): void {
  seedTaskBranch(db, workspace, taskId, from);
  git(workspace.path, "checkout", `task/${taskId}`);
}

/** `dir` の下の全 entry の path と中身(symlink は辿らず指し先)—— 盤面が 1 byte も触らなかったことを前後で比べる。 */
export function treeBytes(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return JSON.stringify([path, entry.isSymbolicLink() ? readlinkSync(path) : entry.isFile() ? readFileSync(path, "base64") : null]);
  }).sort();
}

/** setup のみ: `at` に、盤面の知らない古い repo を置く —— main でないブランチ・その object・未コミットの tracked な変更・未追跡ファイル。 */
export function leaveOldRepo(at: string): void {
  mkdirSync(at, { recursive: true });
  git(at, "init", "--quiet", "--initial-branch=old");
  commitWork(at, "old.txt", "the old repository\n");
  writeFileSync(join(at, "old.txt"), "edited, not committed\n");
  writeFileSync(join(at, "untracked.txt"), "untracked\n");
}

/** pickup の準備(ADR 0356 決定2): 名前の場所(Interview の root と受験者は面接室)を準備し、task の checkout を開いて走る場所を返す ——
 *  worker の書き込みは返った `path` に、解放は返った場所に当てる。この session の pickup の event が無ければ(未 pickup、または前の
 *  session の checkout が既に開いている再開)1つ刻む —— 番地の鍵は pickup の event id。基点は呼び手ごとの使い捨て dir。
 *  `real` は root が読む実環境(走る場所の `reads`)で、無ければ `workspace`。 */
export async function prepareAtPickup(
  db: Db,
  workspace: WorkspaceConfig,
  task: Task,
  board: Omit<Partial<Parameters<typeof prepareWorkspaceAtPickup>[3]>, "now"> & { now?: Date; real?: WorkspaceConfig } = {},
): Promise<RunPlace> {
  const now = board.now ?? new Date("2026-11-07T00:00:00.000Z");
  if (!latestEventOfTask(db, task.id, "task_picked_up") || taskCheckoutPath(db, task.id) !== undefined) {
    appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: { kind: "task_picked_up" }, at: now });
  }
  // pickup の埋め(ADR 0233 決定2)と同じく、空の列は走る場所の名前になる —— 系譜は書かれた列で祖先を数える(ADR 0372 決定4)
  fillEmptyWorkspace(db, task.id, workspace.name);
  rememberNamedPlace(db, workspace);
  const workspacesBaseDir = board.workspacesBaseDir ?? (await tempDir("tidepool-task-checkouts-"));
  // 既定は registry の無い盤面(最初の撮りの確認は掛からない、ADR 0373 決定13)
  await prepareWorkspaceAtPickup(db, workspace, task, { ...board, realEnvironment: board.real, workspacesBaseDir, area: board.area ?? workspacesBaseDir, now: () => now, resolveRegistered: board.resolveRegistered, defaultWorkspaceName: board.defaultWorkspaceName });
  return taskCheckoutPath(db, task.id) !== undefined ? taskRunPlace(db, task, board.real ?? workspace) : { ...workspace, reads: [] };
}

/** setup のみ: 完了の門を通さずに、worker の checkout の `task/<id>` の tip を名前の場所の同じブランチへ直接置き、その sha を返す —— 門が拒むか
 *  止める状態と、門の掛からない task の準備に使う(ADR 0539 決定1)。ref は盤面の書き手で書く —— 基準の比較が帯域外の書き込みと読まない。 */
export function placeUngatedTip(db: Db, place: RunPlace, taskId: string): string {
  const named = place.namedPlace;
  if (named === undefined) throw new Error(`task ${taskId} does not run in a task checkout (${place.path})`);
  const ref = `refs/heads/task/${taskId}`;
  const tip = git(place.path, "rev-parse", ref);
  git(named.path, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", place.path, ref);
  boardRefWriter(db, named, SETUP_REF_WRITE)(ref, tip, () => git(named.path, "update-ref", ref, tip));
  return tip;
}

/** 書く口が完了の tip と一緒に返す、未 commit の path(ADR 0412 決定4)。 */
export const completionTreePaths = (db: Db, place: RunPlace, taskId: string): string[] =>
  acceptWorkerTip(db, place, taskId, SETUP_REF_WRITE.at, "completion_gate").uncommitted;

/** 書く口がブランチ外の作業で完了を拒んだ文の、`- ` で始まる行すべて(ADR 0481 決定3)—— 項目の行と、linked worktree の中の入れ子の repo の
 *  path の行。受理すれば空。ほかの拒否と失敗はそのまま投げる。 */
export function beyondBranchRefusal(db: Db, place: RunPlace, taskId: string, now: Date): string[] {
  try {
    acceptWorkerTip(db, place, taskId, now, "completion_gate");
    return [];
  } catch (err) {
    if (!(err instanceof DomainError && err.message.startsWith("your work is not all on your task branch "))) throw err;
    return err.message.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  }
}

/** 完了の門の module を通して完了する。門が解き手を cancel するか、承認 question で止めれば落ちる。 */
export function completeThroughGate(db: Db, place: RunPlace, task: Task, now: Date): Task {
  if (place.namedPlace === undefined) throw new Error(`task ${task.id} does not run in a task checkout (${place.path})`);
  gateWorkerCompletion(db, place, task, "worker", () => now, () => new Set(), { items: ITEMS_TO_ANSWER })(WORK_COMPLETION, now);
  const done = getTask(db, task.id)!;
  if (done.status !== "done") throw new Error(`the completion gate left task ${task.id} ${done.status}`);
  return done;
}

/** setup のみ: `workspace` に盤面の基準の行を残す —— 基準の行を持つ workspace が引けないか違反している間、行の無い名前の最初の撮りは
 *  止まる(ADR 0373 決定13)。拾う task は scheduler が拾わないよう登録と同じ同期区間で取り消してから、準備と解放だけを通す。 */
export async function leaveBaseline(db: Db, workspace: WorkspaceConfig): Promise<void> {
  const now = new Date();
  const task = registerTask(db, { type: "work", title: "leaves a baseline", purpose: "p", completion_criteria: "c", workspace: workspace.name }, now, ...HUMAN_WEBUI);
  cancelTaskDirectly(db, task, null, now, {}, "webui");
  releaseWorkspace(db, await prepareAtPickup(db, workspace, task), task, now);
}

/** その task のこの session の task の checkout(ADR 0356 決定1)—— 盤面の pickup の後に worker が書く在り処。 */
export function checkoutOf(db: Db, taskId: string): string {
  const path = taskCheckoutPath(db, taskId);
  if (path === undefined) throw new Error(`task ${taskId} has no open task checkout`);
  return path;
}

/** adapter の unit 盤面: scheduler の準備が開く task の checkout(ADR 0356 決定2)の代わりに、task の workspace の在り処を
 *  そのまま開いた event に記録する —— adapter は cwd をこの event から引く。解決できない名前・読めない registry・Interview の
 *  場所には何もしない(adapter 自身の扱いを測るテストのため)。 */
export function recordCheckoutAtWorkspace(
  db: Db,
  task: Task,
  registry: { dir: string; mode: RegistryMode },
  defaultWorkspace: string,
  workspacesDir?: string,
): void {
  const rootId = interviewRootIdOf(db, task);
  if (rootId !== undefined) {
    // Interview の場所は面接室から開く(ADR 0356 決定1)—— 面接室を開いていない adapter の盤面では何もしない
    if (interviewRoomPath(db, rootId) !== undefined) openTestInterviewCheckout(db, task, defaultWorkspace);
    return;
  }
  let place: WorkspaceConfig;
  try {
    place = resolveExecutionWorkspace(loadRegistry(registry.dir, registry.mode), defaultWorkspace, task.workspace, resolveWorkspacesBaseDir(workspacesDir));
  } catch {
    return;
  }
  const { path } = place;
  if (existsSync(path)) standInTaskBranch(db, place, task.id);
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_checkout_opened", path, ...standInReadCheckouts(db, task) }, at: new Date(0) });
}

/** 準備が読む面接室ごとに作る読み専用の checkout(ADR 0361 決定1)の代わり —— task が開く場所の名前のうち、自分の走る面接室でない
 *  記録された面接室ごとに、空の dir を開いた event の `reads` に置く。 */
function standInReadCheckouts(db: Db, task: Task): { reads?: ReadCheckout[] } {
  const rooms = openedPlaceNames(db, task.id, undefined).filter((name) => name !== interviewRootIdOf(db, task) && interviewRoomPath(db, name) !== undefined);
  return rooms.length > 0 ? { reads: rooms.map(standInReadCheckout) } : {};
}

function standInReadCheckout(name: string): ReadCheckout {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "tidepool-read-checkout-")));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return { name, path };
}

/** 行の無い場所で準備が撮る最初の撮り(ADR 0351 決定2)の代わり —— 行があれば何もしない。行は基準と同じ綴り(HEAD は指し先、refname 順)で書く。 */
function standInFirstCapture(db: Db, place: WorkspaceConfig): void {
  // repo の無い場所は撮らない(準備の最初の撮りと同じ)
  if (holdsBaseline(db, place.name) || !existsSync(join(place.path, ".git"))) return;
  let head: string;
  try {
    head = `symref=${git(place.path, "symbolic-ref", "-q", "HEAD")}`;
  } catch (err) {
    // `symbolic-ref -q` の 1 は detached —— ほかは道具の失敗(盤面の headValue と同じ)
    if ((err as { status?: number } | null)?.status !== 1) throw err;
    head = git(place.path, "rev-parse", "HEAD");
  }
  const refs = git(place.path, "for-each-ref", "--format=%(if)%(symref)%(then)symref=%(symref)%(else)%(objectname)%(end) %(refname)");
  db.prepare("INSERT INTO workspace_state (name, ref_snapshot) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET ref_snapshot = excluded.ref_snapshot").run(place.name, `${head} HEAD${refs && `\n${refs}`}`);
}

/** 準備が名前の場所に立てる task branch(記録、ADR 0360 決定1)の代わり —— repo でなければ空の commit 1つの repo にしてから、HEAD に立てる。
 *  準備と同じく盤面の口を通して書く —— 基準の行があればそこに載る。 */
function standInTaskBranch(db: Db, place: WorkspaceConfig, taskId: string): void {
  const { path } = place;
  if (!existsSync(join(path, ".git"))) git(path, "init", "--quiet", "--initial-branch=main");
  try {
    git(path, "rev-parse", "--verify", "--quiet", "HEAD");
  } catch {
    git(path, "commit", "--quiet", "--allow-empty", "-m", "stand-in for the record");
  }
  const ref = `refs/heads/task/${taskId}`;
  const head = git(path, "rev-parse", "HEAD");
  boardRefWriter(db, place, SETUP_REF_WRITE)(ref, head, () => git(path, "update-ref", ref, head));
}

/** adapter の `start` を包み、まだ task の checkout が開いていない task には先に `recordCheckoutAtWorkspace` を撃つ —— workspace を
 *  追跡しない盤面・pickup を通さない unit 盤面の代わりの準備。実物の準備が開いた checkout はそのまま使われる。 */
export function opensCheckoutAtWorkspace<A extends WorkerAdapter>(
  adapter: A,
  db: Db,
  at: { dir: string; mode?: RegistryMode; workspace: string; workspacesDir?: string },
): A {
  const start = adapter.start.bind(adapter);
  adapter.start = (task, ...rest) => {
    if (taskCheckoutPath(db, task.id) === undefined) recordCheckoutAtWorkspace(db, task, { dir: at.dir, mode: at.mode ?? "purely-local" }, at.workspace, at.workspacesDir);
    return start(task, ...rest);
  };
  return adapter;
}

/** 使い捨ての dir の同期版 —— 同期の fixture(scheduler の組み立てなど)が task の checkout の基点に渡す。test の終わりに消える。 */
export function tempDirSync(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A fresh temp git checkout named `name`, one commit deep. The dir is a
 *  `tempDir`, so it is removed when the calling test finishes. */
export async function makeWorkspace(name: string): Promise<WorkspaceConfig> {
  const path = await tempDir(`tidepool-${name}-`);
  return initWorkspaceCheckout(path, name);
}

/** purely-local の shallow な名前の場所 `name` —— 2 commit の workspace を depth 1 で clone し、origin を外したもの(ADR 0411 決定5)。 */
export async function makeShallowWorkspace(name: string): Promise<WorkspaceConfig> {
  const source = await makeWorkspace(`${name}-source`);
  commitWork(source.path, "more.txt", "more\n");
  const path = join(await tempDir(`tidepool-${name}-`), "named");
  git(source.path, "clone", "--quiet", "--depth=1", `file://${source.path}`, path);
  git(path, "remote", "remove", "origin");
  return { ...source, name, path };
}

/** Calls `then` once, when the board prepares the SQL that holds `fragment`: the read under test starts there. */
export function whenPrepared(db: Db, fragment: string, then: () => void): void {
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes(fragment)) {
      spy.mockRestore();
      then();
    }
    return prepare(sql);
  }) as typeof db.prepare);
}

/** `shimGit` が記録した git の呼び出し1回ぶん。`alternates` は `--git-dir` の repo の `objects/info/alternates`。 */
export interface GitCall {
  args: string[];
  env: { GH_TOKEN: string; GIT_TERMINAL_PROMPT: string; GIT_OBJECT_DIRECTORY: string };
  alternates?: string;
}

/** PATH の本物の git の前に置く shim。呼び出しごとに argv と env を記録し、`route` の URL を書き換え(盤面の網に出る git は
 *  checkout の insteadOf を読まない、ADR 0339 決定5 —— 盤面が組んだ URL の往復を local の bare へ回す)、`fake` の verb は本物へ
 *  渡さず exit 0 で答える(`ls-remote` には `lsRemote` の行を返す)。`fails` の引数を持つ呼び出しは本物へ渡さず、その stderr を出して
 *  exit 128 で落ちる(相手の答えや網の失敗を作る)。3番目に cwd を渡すとその場所だけで落ちる。それ以外は本物へ渡す —— `env` は渡す前に
 *  export する(盤面の git の env が通さない値を足す)。テスト自身の git の呼び出しも通るので、URL を引数に渡すテストの git の**後に**入れる。テストの終わりに PATH を戻す。 */
export async function shimGit(
  options: { route?: [from: string, to: string]; fake?: string[]; lsRemote?: string; fails?: [argument: string, stderr: string, cwd?: string]; env?: Record<string, string> } = {},
): Promise<() => GitCall[]> {
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const dir = await tempDir("tidepool-git-shim-");
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const [from, to] = options.route ?? [];
  const failCwd = options.fails?.[2];
  // `$PWD` は symlink を解いた path で、macOS の tmpdir は symlink の下にある。渡された場所は後で作られることもあるので、呼び出しのたびに解く
  const inFailCwd = failCwd === undefined ? "true" : `[ "$PWD" = "$(cd '${failCwd.replaceAll("'", "'\"'\"'")}' 2>/dev/null && pwd -P)" ]`;
  const fake = (options.fake ?? []).map((verb) => `*" ${verb} "*`).join("|");
  writeFileSync(
    join(dir, "git"),
    "#!/bin/sh\n" +
      (from ? `case " $* " in *" remote add "*|*" remote set-url "*) ;; *) for a; do shift; [ "$a" = "${from}" ] && a="${to}"; set -- "$@" "$a"; done;; esac\n` : "") +
      `alt=\nfor a in "$@"; do case "$a" in --git-dir=*) alt="\${a#--git-dir=}/objects/info/alternates";; esac; done\n` +
      `{ echo ---; for a in "$@"; do echo "arg=$a"; done; [ -f "$alt" ] && echo "alternates=$(cat "$alt")"; ` +
      `echo "env.GH_TOKEN=\${GH_TOKEN-}"; echo "env.GIT_TERMINAL_PROMPT=\${GIT_TERMINAL_PROMPT-}"; ` +
      `echo "env.GIT_OBJECT_DIRECTORY=\${GIT_OBJECT_DIRECTORY-}"; } >> "${log}"\n` +
      // it reads its input first: git's caller gets EPIPE, not this stderr, from a child that exits before the input is written
      (options.fails ? `case " $* " in *" ${options.fails[0]} "*) if ${inFailCwd}; then [ -t 0 ] || cat >/dev/null; printf '%s\\n' '${options.fails[1]}' >&2; exit 128; fi;; esac\n` : "") +
      (fake ? `case " $* " in ${fake}) case " $* " in *" ls-remote "*) printf '%s' '${options.lsRemote ?? ""}';; esac; exit 0;; esac\n` : "") +
      Object.entries(options.env ?? {}).map(([key, value]) => `export ${key}='${value}'\n`).join("") +
      `exec "${real}" "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  onTestFinished(() => {
    process.env.PATH = path;
  });
  return () =>
    readFileSync(log, "utf8")
      .split("---\n")
      .filter(Boolean)
      .map((block) => {
        const lines = block.split("\n").filter(Boolean);
        const value = (key: string) => lines.find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
        return {
          args: lines.filter((l) => l.startsWith("arg=")).map((l) => l.slice("arg=".length)),
          env: {
            GH_TOKEN: value("env.GH_TOKEN"),
            GIT_TERMINAL_PROMPT: value("env.GIT_TERMINAL_PROMPT"),
            GIT_OBJECT_DIRECTORY: value("env.GIT_OBJECT_DIRECTORY"),
          },
          ...(lines.some((l) => l.startsWith("alternates=")) ? { alternates: value("alternates") } : {}),
        };
      });
}

/** author と committer の日付を固定する git の shim —— 盤面の git の env は日付を通さないので、同じ秒に書く commit を待たずに作る。 */
export async function fixGitDates(): Promise<void> {
  const date = "@1767225600 +0000";
  await shimGit({ env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
}

/** 次の秒まで待つ —— commit の日付は秒の粒度なので、この後の commit は前のものと別の日付を持つ。 */
export const nextSecond = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1050 - (Date.now() % 1000)));

/** issue を読む盤面の checkout(ADR 0430 決定2: issue は記録の repo を今も宣言する workspace でだけ読む)—— remote 正本つきの
 *  checkout と、そこで issue を読んだ登録の扉が書く記録(`issue_repo`)。 */
export async function makeIssueWorkspace(name: string, githubRepo?: string): Promise<{ workspace: WorkspaceConfig; issue_repo: string }> {
  const { workspace: local } = await makeRemoteBackedWorkspace(name);
  if (githubRepo !== undefined) {
    git(local.path, "remote", "set-url", "origin", githubRepo);
    await shimGit({ route: [githubRepo, local.repo!] });
  }
  const workspace = githubRepo === undefined ? local : { ...local, repo: githubRepo };
  return { workspace, issue_repo: issueRepoOf(workspace)! };
}

/** `makeWorkspace` の remote 正本つきの姿(ADR 0052 / issue #211): bare な origin を
 *  持つ checkout と、そこへ**人間の merge を模して**書き込む publisher を組む。
 *  返す `WorkspaceConfig` の `repo` が「この workspace はリモートの正本を持つ」の
 *  宣言そのもので、値としては bare な origin のパス(ADR 0378 決定1)。
 *
 *  `makeWorkspace` に remote を足さないのは意図的で、remote を持たない workspace は
 *  正当な構成(既存の全テストがその形)だから。remote が要るテストだけがこれを使う。 */
export async function makeRemoteBackedWorkspace(
  name: string,
): Promise<{
  workspace: WorkspaceConfig;
  /** origin の保護ブランチへ直接コミットして push する = リモートで merge が起きた
   *  状態を作る。clone 側の `refs/remotes/origin/main` は fetch するまで動かない ——
   *  そこが測りたい差である。 */
  publish: (file: string, body: string, message: string) => void;
}> {
  // 中身は全ケースで同一なので、組むのは1度だけ。各ケースはそのコピーを使う(issue #842)
  remoteTemplate ??= buildRemoteTemplate();
  const template = await remoteTemplate;
  const path = await tempDir(`tidepool-${name}-`);
  const origin = await tempDir(`tidepool-${name}-origin-`);
  const publisher = await tempDir(`tidepool-${name}-publisher-`);
  await cp(template.origin, origin, { recursive: true });
  for (const [from, to] of [
    [template.path, path],
    [template.publisher, publisher],
  ] as const) {
    await cp(from, to, { recursive: true });
    const config = join(to, ".git", "config");
    await writeFile(config, (await readFile(config, "utf8")).replaceAll(template.origin, origin));
  }
  return {
    workspace: { name, path, repo: origin },
    publish: (file, body, message) => {
      mkdirSync(dirname(join(publisher, file)), { recursive: true });
      writeFileSync(join(publisher, file), body);
      netGit(publisher, "add", file);
      netGit(publisher, "commit", "-m", message);
      netGit(publisher, "push", "origin", "main");
    },
  };
}

const landingWorkspaces = new Set<WorkspaceConfig>();

/** A workspace whose fork is already configured. Both remotes still use real Git. */
export async function makeLandingWorkspace(name: string) {
  const { workspace, publish } = await makeRemoteBackedWorkspace(name);
  const head_repo = await tempDir(`tidepool-${name}-fork-`);
  git(head_repo, "clone", "--bare", workspace.repo!, ".");
  git(workspace.path, "remote", "add", HEAD_REPO_REMOTE, head_repo);
  const configured = { ...workspace, head_repo };
  landingWorkspaces.add(configured);
  onTestFinished(() => { landingWorkspaces.delete(configured); });
  return { workspace: configured, publish };
}

/** Seed only workspaces opened with the fixture for an already configured fork. */
export function rememberFixtureHeadRepos(db: Db): void {
  for (const workspace of landingWorkspaces) {
    announceAndFoldHeadRepo(db, workspace, workspace.head_repo);
    assertRememberedHeadRepo(db, workspace, new Date(0));
  }
}

/** fixture の出元 repo の GitHub repo id(ADR 0422 決定4)—— 扉は GitHub から読むが、fixture の fork は手元の path なので名前から決める。
 *  本物の読みが受ける形(1 から始まる10進)にする。 */
export function fixtureHeadRepoId(headRepo: string): string {
  return String(Number.parseInt(createHash("sha1").update(headRepo).digest("hex").slice(0, 12), 16) + 1);
}

/** 盤面が `workspace` の宣言中の fixture の fork の `branch` へ最後に push した値の記録の ref。 */
export function headRepoRecord(workspace: Pick<WorkspaceConfig, "head_repo">, branch: string): string {
  return headRepoRecordRef(fixtureHeadRepoId(workspace.head_repo!), branch);
}

/** 出元 repo の扉の順で覚えた値を書く: id つきで予告してから、検査が畳む(ADR 0391 決定1・3、ADR 0422 決定5)。`workspace` は変更の前の宣言でよい。 */
export function announceAndFoldHeadRepo(db: Db, workspace: WorkspaceConfig, next: string | undefined): void {
  announceHeadRepo(db, workspace, next === undefined ? undefined : { repo: next, id: fixtureHeadRepoId(next) });
  assertRememberedHeadRepo(db, { ...workspace, head_repo: next }, new Date(0));
}

let remoteTemplate: ReturnType<typeof buildRemoteTemplate> | undefined;
// 自己完結する harness の `tempDir` には載せない —— どのケースの後始末でも消えてはならず、ファイルの afterAll で消す。
// module はテストファイルごとに読み直されるので、組むのもファイルごとに1度。
// afterAll はテスト実行中には登録できないので import 時に置く。e2e(Playwright)も api を
// ここから import するので vitest の下に限る
const remoteTemplateDirs: string[] = [];
if (process.env.VITEST) {
  afterAll(() => Promise.all(remoteTemplateDirs.map((dir) => rm(dir, { recursive: true, force: true }))));
}

// stderr は piped: clone / push の進捗は成否に関係なく stderr へ出るので、素通しすると
// テスト出力が git のノイズで埋まる(registry-fixture.ts と同じ規律)
const netGit = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });

async function buildRemoteTemplate() {
  const path = await mkdtemp(join(tmpdir(), "tidepool-remote-template-"));
  remoteTemplateDirs.push(path);
  await initWorkspaceCheckout(path, "remote-template");
  const origin = await mkdtemp(join(tmpdir(), "tidepool-remote-template-origin-"));
  const publisher = await mkdtemp(join(tmpdir(), "tidepool-remote-template-publisher-"));
  remoteTemplateDirs.push(origin, publisher);
  netGit(origin, "init", "--bare", "-b", "main");
  netGit(path, "remote", "add", "origin", origin);
  netGit(path, "push", "-u", "origin", "main");
  netGit(publisher, "clone", "--quiet", origin, ".");
  return { path, origin, publisher };
}

/** Land a task branch on a bare origin by content but not ancestry, mirroring
 *  an out-of-band squash merge. */
export async function squashTaskIntoOrigin(
  workspace: WorkspaceConfig,
  taskId: string,
): Promise<void> {
  const merger = await tempDir("tidepool-squash-");
  git(merger, "clone", workspace.repo!, ".");
  git(merger, "fetch", workspace.path, `task/${taskId}:landed`);
  git(merger, "merge", "--squash", "landed");
  git(merger, "commit", "-m", "squash task outside the board");
  git(merger, "push", "origin", "main");
}

/** done の根(内容はタスクブランチにだけある)の下に、異議由来の修理と RCA review(盤面名義の付帯子)が未決着で残る木。
 *  `closed` なら根の PR #1 が盤面の外で閉じられたと観測されている(ADR 0265 決定6)。`decomposed` なら根は分解子を1つ持ち
 *  (内容は根のブランチへ merge 済み)、異議はその分解子に出る。 */
export async function blockingRootTree(
  name: string,
  { decomposed = false, closed = true } = {},
): Promise<{ workspace: WorkspaceConfig; db: Db; root: Task; repairs: Task[] }> {
  const now = new Date("2026-10-16T00:00:00.000Z");
  const workspace = await makeWorkspace(name);
  const db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI);
  checkoutTaskBranch(db, workspace, root.id);
  let objected = root;
  if (decomposed) {
    [objected] = decomposeTaskViaWorker(db, root, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, "deckhand", now) as [Task];
    checkoutTaskBranch(db, workspace, objected.id, `task/${root.id}`);
    commitWork(workspace.path, "part.txt", "part\n");
    git(workspace.path, "checkout", `task/${root.id}`);
    git(workspace.path, "merge", "--no-edit", `task/${objected.id}`);
    completeOnTaskBranch(db, objected, "deckhand", now);
  } else {
    commitWork(workspace.path, "feature.txt", "ready\n");
  }
  git(workspace.path, "checkout", "main");
  const entry = logDecision(db, objected, "ship it", "deckhand", now, "worker");
  completeOnTaskBranch(db, getTask(db, root.id)!, "deckhand", now);
  settleReviews(db, now);
  raiseObjection(db, entry, "redo it", now);
  handOverAll(db, now);
  if (closed) {
    appendEvent(db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_close_observed", pr_number: 1 }, at: now });
  }
  const repairs = listChildren(db, objected.id).filter((child) => child.status === "todo");
  expect(repairs.map((child) => child.type).sort()).toEqual(["review", "review", "work"]);
  return { workspace, db, root, repairs };
}

export async function registerWork(
  t: Tidepool,
  title: string,
  workspace?: string,
  assignee?: string,
): Promise<any> {
  const res = await api(t.baseUrl, "POST", "/api/tasks", {
    type: "work",
    title,
    purpose: `purpose of ${title}`,
    completion_criteria: `criteria of ${title}`,
    ...(workspace !== undefined && { workspace }),
    ...(assignee !== undefined && { assignee }),
  });
  return res.json;
}

/** 次の poll を起こす: 第2回と起草を撃つのは poll の sweep だけで(ADR 0169)、RCA 子の決着の扉は親が拾えるときしか poll を
 *  促さない。人間の登録は常に促す(ADR 0119 決定2)—— 人間担当の行なので slot は取らない。 */
export const nextPoll = (t: Tidepool) => registerWork(t, "a pickup trigger", undefined, "human");

/** `registerWork` と同じ行を、人間の扉を通さずに置く。扉の登録は自身が pickup の契機なので
 *  (ADR 0119 決定2)、「todo のまま待っている行」を前提にするテストはこちらを使う。 */
export function queueWork(
  t: Tidepool,
  title: string,
  workspace?: string,
  assignee?: string,
): Task {
  return registerTask(
    t.db,
    {
      type: "work",
      title,
      purpose: `purpose of ${title}`,
      completion_criteria: `criteria of ${title}`,
      ...(workspace !== undefined && { workspace }),
      ...(assignee !== undefined && { assignee }),
    },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
}

/** setup のみ: task の worker の名義で判断ログに1行を置き、その event id を返す —— work の worker は log_decision を持たず、作業記録は session の終わりにだけ
 *  書く(ADR 0551 決定3・9)ので、走っている work の途中の行はここから置く。 */
export function logLine(t: Tidepool, taskId: string, line: string): number {
  const task = getTask(t.db, taskId)!;
  return logDecision(t.db, task, line, task.assignee ?? t.worker.id, t.clock.now(), "worker");
}

/** Put one decision line in the log for the slot task and return its entry. */
export const loggedEntry = async (t: Tidepool, taskId: string, line: string): Promise<any> => getEvent(t.db, logLine(t, taskId, line));

/** 会話の中の、異議を打てる1件。 */
export function conversationEntry(db: Db, entryId: number) {
  const entry = readConversation({ db }, getEvent(db, entryId)!.task_id!)!.entries.find(({ id }) => id === entryId);
  if (!entry || !("objections" in entry)) throw new Error(`no objectable entry ${entryId} in its conversation`);
  return entry;
}

/** 盤面全体の knowledge entry を1件置き、その id を返す(setup のみ)。taskId があればその task の書き込みとして記録する。 */
export function rememberedNote(t: Tidepool, title: string, taskId?: string): number {
  return recordKnowledge(
    t.db,
    fixtureMemoryWrites(t.declarations),
    { scope: null, path: "build", title, text: `${title}.`, source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } },
    "worker",
    t.clock.now(),
    taskId,
  ).entry_id;
}

/** setup のみ: 受験者の Interview の root の id。受験者は親を持たないので、詳細の読み口が名指す root を引く(ADR 0267 決定1・6)。 */
export function examineeRootId(db: Db, examineeId: string): string {
  return presentTask(db, { id: examineeId }).interview_root_id!;
}

/** setup のみ: root の面接室を使い捨ての基点の下に開く(ADR 0273 決定1)—— 盤面の pickup を通らずに root や受験者を adapter で
 *  走らせるテストが、pickup の代わりに置く。 */
export function openTestInterviewRoom(db: Db, root: Task): void {
  const base = mkdtempSync(join(tmpdir(), "tidepool-rooms-"));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  openInterviewRoom(db, root, base, new Date(0));
}

/** setup のみ: 面接室を開いた root を scheduler と同じ順で拾う —— 面接室を名前の場所として準備し、task の checkout を開く(ADR 0356 決定1)。
 *  基点は面接室と同じ規約の基点、`real` は root が読む実環境。 */
export async function pickUpInterviewRoot(db: Db, root: Task, real: WorkspaceConfig, board: Parameters<typeof prepareAtPickup>[3] = {}) {
  const room = recordedInterviewRoom(db, root.id)!;
  const base = dirname(room.path);
  const place = await prepareAtPickup(db, room, root, { real, workspacesBaseDir: base, ...board });
  return { room, base, place };
}

/** setup のみ: 面接室を開いて root を1度拾って解放した盤面(面接室の基準の行と sparse の pin がある)。`pose` なら出題した受験者も返す
 *  (受験者の checkout はまだ開かない)。 */
export async function restedInterviewRoom(name: string, pose: boolean) {
  const at = new Date("2026-11-03T00:00:00.000Z");
  const db = openDb(":memory:");
  const ws = await makeWorkspace(name);
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", workspace: ws.name, interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }] }, at, ...HUMAN_WEBUI);
  openInterviewRoom(db, root, await tempDir(`${name}-rooms-`), at);
  const { room, place } = await pickUpInterviewRoot(db, root, ws);
  const [examinee] = pose ? (poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", at, "worker", commitRoomCopy(db, place, root.id, at)) as [Task]) : [];
  releaseWorkspace(db, place, root, at);
  expect(quarantineQuestion(db, "workspace", root.id)).toBeUndefined();
  return { db, ws, root, room, base: dirname(room.path), examinee };
}

/** setup のみ: 実環境 `name` を読む Interview の root を登録し、面接室を開いて拾った姿。 */
export async function pickedInterviewRoot(db: Db, name: string, at: Date, targets: object[] = [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }]) {
  const workspace = await makeWorkspace(name);
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, interview_targets: targets as never }, at, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, root);
  return { workspace, root, ...(await pickUpInterviewRoot(db, root, workspace)) };
}

/** setup のみ: 完了した Interview の root とその task の checkout —— 門を持たずに運ぶ完了の解放の場(review は運ばなくなった、ADR 0463 決定1)。
 *  面接室(名前の場所)は `makeWorkspace` と同じ README.md を pickup の前に持つ。 */
export async function completedInterviewRoot(db: Db, name: string, at: Date) {
  const workspace = await makeWorkspace(name);
  const registered = registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", workspace: workspace.name, interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }] }, at, ...HUMAN_WEBUI);
  openTestInterviewRoom(db, registered);
  commitWork(recordedInterviewRoom(db, registered.id)!.path, "README.md", "workspace\n");
  const picked = await pickUpInterviewRoot(db, registered, workspace);
  const root = finishTask(db, registered, { completion_report: WORK_COMPLETION.completion.conclusion, tree_context: null }, "worker", at, "worker");
  return { workspace, root, ...picked };
}

/** setup のみ: Interview の root・受験者の pickup が面接室から開く task の checkout の代わりに、空コミットだけの repo を在り処として
 *  残す(ADR 0356 決定1・2)—— 盤面の pickup を通らずに root や受験者を adapter で走らせるテストが置く。面接室は先に開いておく。 */
export function openTestInterviewCheckout(db: Db, task: Task, defaultWorkspace?: string): string {
  // 盤面の番地と同じく自分の親の下に置く —— 解放が消すときに空になった親を消す(`removeBoardCheckout`)。tmpdir 直下だと親は tmpdir になり、Linux の /tmp は rmdir が EACCES で落ちる
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "tidepool-interview-checkout-")));
  onTestFinished(() => rm(parent, { recursive: true, force: true }));
  const path = join(parent, "checkout");
  mkdirSync(path);
  git(path, "init", "--quiet", "--initial-branch=main");
  git(path, "commit", "--quiet", "--allow-empty", "-m", "Initial commit");
  // Interview の名前の場所は面接室 —— 記録の task branch もそこに置く(ADR 0360 決定1)
  const rootId = interviewRootIdOf(db, task);
  const room = rootId === undefined ? undefined : recordedInterviewRoom(db, rootId);
  if (room !== undefined && existsSync(room.path)) {
    standInFirstCapture(db, room);
    standInTaskBranch(db, room, task.id);
  }
  const real = task.type === "interview" && (task.workspace ?? defaultWorkspace);
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: {
    kind: "task_checkout_opened", path, ...standInReadCheckouts(db, task), ...(real && { real_environment: standInReadCheckout(real) }),
  }, at: new Date(0) });
  return path;
}

/** ADR 0356 決定5: 署名設定は盤面に届かないので、git の commit 自体を失敗させる。 */
export function failGitCommits(): void {
  const dir = mkdtempSync(join(tmpdir(), "tidepool-git-commit-failure-"));
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(dir, "git"), `#!/bin/sh\nif [ "$1" = commit ]; then\n  echo 'fixture commit failed' >&2\n  exit 1\nfi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    return rm(dir, { recursive: true, force: true });
  });
}

/** `body` の間に撃たれた `unhandledRejection` の理由を集める。reject は後の macrotask で届くので、1つ流してから外す。 */
export async function unhandledRejectionsDuring(body: () => Promise<unknown>): Promise<unknown[]> {
  const rejections: unknown[] = [];
  const record = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", record);
  try {
    await body();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", record);
  }
  return rejections;
}

/** setup のみ: task を一度 pickup された形にする(列も status も動かさない)—— 人間名義の review 子が付ける(ADR 0292 決定2)。返り値は
 *  `task_picked_up` の id(shadow 行が乗る event、ADR 0319 決定1)。workspace の列があれば、pickup と同じく task の記録を書く(`declared` の宣言で)。 */
export function markPickedUp(db: Db, taskId: string, at: Date, actorId = "deckhand"): number {
  // pickup が書く記録(ADR 0399 決定1)—— テストの盤面の今の宣言は `declared`(ADR 0435 決定1)
  const workspace = getTask(db, taskId)?.workspace;
  if (workspace) stampTaskRecord(db, taskId, declared(workspace));
  return appendEvent(db, { taskId, actorId, origin: "board", at, payload: { kind: "task_picked_up" } });
}

/** setup のみ: AI の Knowledge / Definition の candidate を提案の承認の扉で承認する。replaces は承認が置き換えるエントリ(ADR 0449 決定7)。 */
export function approveCandidateForTest(db: Db, id: number, replaces: number[], at: Date): void {
  const pins = listMemoryEntries(db, {}).flatMap((e) => (replaces.includes(e.id) ? [{ id: e.id, version: e.version }] : []));
  approveMemoryProposal(db, declared, { kind: "memory", op: "approve", candidate_id: id, replaces: pins }, "question-approve", "webui", at);
}

/** setup のみ: 対象1つの Interview を登録して probe を出し、その受験者を返す。 */
export function interviewExaminee(db: Db, at: Date): Task {
  const interview = registerTask(
    db,
    { type: "interview", title: "interview", hypothesis: "the target writes the parser", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }] },
    at,
    ...HUMAN_WEBUI,
  );
  return poseAccepted(db, interview, { title: "add a parser", probe: "write a parser", completion_criteria: "the parser works", rubric: "tests pass" }, "auditor", at, "worker", POSED_HEAD)[0]!;
}

/** setup のみ: root が出題し、その監査 review が受理して立った受験者を返す(ADR 0273 決定3)。受理は出題した agent と別の名前の Auditor 名義。 */
export function poseAccepted(...args: Parameters<typeof poseProbe>): Task[] {
  const [db, root, , , now] = args;
  const audit = poseProbe(...args);
  completeAudit(db, audit, { verdict: "accepted", findings: "the probe asks for the measured tier's work" }, "fugu", now, "worker");
  return listExaminees(db, root.id);
}

/** `entryId` に異議を打って修理へ渡し、その異議群に `entries` を名指す memory の帰責を足す。
 *  setup のみ —— 門を通った帰責を直に置き、Board call は撃たない。 */
export async function memoryAttributedObjection(t: Tidepool, taskId: string, entryId: number, entries: number[], evidence = "followed the note"): Promise<void> {
  const objection = await object(t, entryId, "そのメモが間違っています");
  await handOver(t);
  appendEvent(t.db, {
    taskId,
    actorId: BOARD_ACTOR_ID,
    origin: "board",
    at: t.clock.now(),
    payload: { kind: "objection_attributed", entry_id: entryId, objection_event_ids: [objection], cause: "memory", evidence, wrong_memory_entries: entries, round: "after_rca" },
  });
}

/** 渡していない異議の全部を、記録ごとの対で。 */
export const unhandedPairs = (db: Db) => objectedEntries(db, unhandedObjections(db).map(({ id }) => id));

/** 渡していない異議の全部を、判事に訊かずに `judgments`(既定は未帰責)で修理へ渡す。 */
export function handOverAll(db: Db, at: Date, judgments: Map<number, InitialJudgment> = new Map(), assigneeDeps: AssigneeDeps = {}, origin: "webui" | "board" = "webui"): void {
  handOverObjections(db, unhandedPairs(db), judgments, at, origin, assigneeDeps);
}

/** 渡していない異議のある会話の全部で「修理へ渡す」を押す。 */
export async function handOver(t: Tidepool) {
  const roots = conversationRoots(t.db);
  const waiting = [...new Set(unhandedObjections(t.db).map(({ task_id }) => roots.get(task_id)!))];
  const pressed = await Promise.all(waiting.map((root) => api(t.baseUrl, "POST", `/api/conversations/${root}/hand-over`)));
  for (const { status, json } of pressed) if (status !== 200) throw new Error(`hand-over failed: ${JSON.stringify(json)}`);
}

/** setup のみ: `entryId` に修理へ渡した異議を1つ置き、その異議 event の id(異議群の名前)を返す(Board call も修理子・RCA 子も立たない)。
 *  呼ぶたびに別に渡すので、2回呼べば同じ entry の2つの異議群になる。帰責の fixture はこの id を `objection_event_ids` に名指す。 */
export function bundledObjection(db: Db, taskId: string, entryId: number, at: Date, comment = "redo it"): number {
  const by = { taskId, actorId: "human", origin: "webui" as const, at };
  const objection = appendEvent(db, { ...by, payload: { kind: "objection_raised", entry_id: entryId, comment } });
  appendEvent(db, { ...by, payload: { kind: "objections_handed_over", objection_event_ids: [objection] } });
  return objection;
}

/** setup のみ: bundledObjection の異議群に cause capability の初回の帰責を直に置き(Board call は撃たない)、異議 event の id を返す ——
 *  異議つき判断の行(list_precedents・材料の節)は帰責のある判断だけ(ADR 0312 決定5)。 */
export function attributedObjection(db: Db, taskId: string, entryId: number, at: Date, comment = "redo it"): number {
  const objection = bundledObjection(db, taskId, entryId, at, comment);
  appendEvent(db, {
    taskId,
    actorId: BOARD_ACTOR_ID,
    origin: "board",
    at,
    payload: { kind: "objection_attributed", entry_id: entryId, objection_event_ids: [objection], cause: "capability", evidence: "e", wrong_memory_entries: null, round: "initial" },
  });
  return objection;
}

/** setup のみ: 判断の行の event を 1 marker = 1 episode の直挿しで episode に載せる(#356 の投影は使わない)。episode の id と
 *  worker_spawned_event_id はその event id —— 呼び手ごとの採番が重ならない。 */
export function episodeOfDecision(db: Db, taskId: string, decision: number, agent = "deckhand"): void {
  db.prepare("INSERT INTO episodes (id, worker_spawned_event_id, extractor_version, task_id, agent, lines) VALUES (?, ?, ?, ?, ?, '{}')").run(decision, decision, EXTRACTOR_VERSION, taskId, agent);
  db.prepare("INSERT INTO episode_markers (episode_id, seq, kind, position, event_id) VALUES (?, 0, 'decision', 0, ?)").run(decision, decision);
}

/** setup のみ: meta-review の task に完了の verb が書く型つきの判断の行を置いて episode に載せ、その行に帰責つきの異議を立てる。
 *  返り値は判断の行の event id。 */
export function objectedJudgment(db: Db, taskId: string, judgment: Judgment, at: Date): number {
  const decision = appendEvent(db, { taskId, actorId: "auditor", origin: "worker", at, payload: { kind: "decision_logged", line: judgment.kind, judgment } });
  episodeOfDecision(db, taskId, decision, "auditor");
  attributedObjection(db, taskId, decision, at);
  return decision;
}

/** 直接適用の書き込みの記録が帰属する task(盤面ごとに1本)。書き込みの記録を読まない検査の setup が、書き手の task として渡す。 */
const writers = new WeakMap<Db, string>();
export function writerTask(db: Db): string {
  const known = writers.get(db);
  if (known) return known;
  const id = registerTask(db, { type: "work", title: "memory writer", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI).id;
  writers.set(db, id);
  return id;
}

/** `parentId` を主題とする失敗 question(retry / abandon、cancel option は abandon)を1本立てる。 */
export function failureQuestion(db: Db, parentId: string, at: Date): Task {
  return registerTask(
    db,
    {
      type: "question",
      title: "failure",
      purpose: "choose retry or abandon",
      completion_criteria: "answered",
      parent_id: parentId,
      question: [{ title: "next step", options: ["retry", "abandon"], recommendation: "retry" }],
      question_kind: { kind: "failure", cancel_option: "abandon" },
    },
    at,
    ...HUMAN_WEBUI,
  );
}

/** A child under `parentId` — which makes the parent `blocked` (unfinished
 *  child), so the parent sits at the raw head while never being pickable. */
/** 人間 decompose の子を1本、扉を通さずに置く(扉の登録は pickup の契機 —— ADR 0119 決定2 ——
 *  なので、子が todo のまま待つことを前提にするテストのための形。`queueWork` と同じ)。 */
export function queueChild(t: Tidepool, title: string, parentId: string): Task {
  const [child] = humanDecomposeTaskViaWebui(
    t.db,
    getTask(t.db, parentId)!,
    {
      reason: `split ${title} from its parent`,
      children: [{ title, purpose: `purpose of ${title}`, completion_criteria: `criteria of ${title}` }],
    },
    t.clock.now(),
  );
  return child!;
}

/** An unanswered question under `parentId`, which holds every sibling below it
 *  out of the slot — `todo` rows in the table that can never be picked. Returns
 *  the question so a test can answer it and watch the hold release. */
export function holdChildren(t: Tidepool, parentId: string): Task {
  return registerQuestion(t, {
    title: "unrelated decision",
    purpose: "a human wants steering input",
    completion_criteria: "answered",
    parent_id: parentId,
    question: [{ title: "unrelated decision", options: ["yes", "no"], recommendation: "yes" }],
  });
}

/** Fabricates a question task directly on the board's own handle,
 *  mirroring how tidepool's internal callers (watchdog/quarantine/merge/
 *  decompose) register one. The human-facing `/api/tasks` door refuses
 *  `type: "question"` outright (issue #38), so tests that need a question
 *  fixture go through this seam instead. */
export function registerQuestion(t: Tidepool, input: Omit<RegisterTaskInput, "type">): Task {
  return registerTask(t.db, { ...input, type: "question" }, t.clock.now(), BOARD_ACTOR_ID, "board");
}

/** 盤面の DB へ直に付帯子(親を持ち、based_on_decision を持たず、question でない子)を
 *  1つ足す — `bundleObjections` が異議修理を登録するのと同じ形。人間面の /api/tasks は
 *  parent_id つきの登録に decompose_reason を要求する(= 分解子になる)ので、付帯子の
 *  fixture はこの seam を通す(`registerQuestion` と同じ理由)。 */
export function attachChild(
  t: Tidepool,
  parentId: string,
  title: string,
  assignee?: string,
  type: "work" | "review" = "work",
): Task {
  return registerTask(
    t.db,
    {
      type,
      title,
      purpose: `purpose of ${title}`,
      completion_criteria: `criteria of ${title}`,
      parent_id: parentId,
      ...(assignee !== undefined && { assignee }),
    },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
}

/** 盤面が今立てている question の行すべて — 読み口(`GET /api/tasks`)から引く。 */
export async function questions(t: Tidepool): Promise<any[]> {
  return (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
    (candidate: any) => candidate.type === "question",
  );
}

/** その kind・value の、開いている quarantine question(GLOSSARY.md の Quarantine)—
 *  読み口(`GET /api/tasks`)から引く。board scope の kind の value は null。無ければ undefined。
 *  ドメイン層は `quarantineQuestion`。 */
export async function servedQuarantineQuestion(
  t: Tidepool,
  kind: QuarantineKind,
  value: string | null,
): Promise<any> {
  return (await questions(t)).find(
    (q: any) =>
      q.question_quarantine_kind === kind &&
      q.question_quarantine_value === value &&
      q.status === "todo",
  );
}

/** その kind・value の、開いている quarantine question(GLOSSARY.md の Quarantine)。
 *  無ければ undefined。行は直に読まず、production の読み口 `openQuarantineQuestion` で引く
 *  (ADR 0107 決定2)。サーバ境界は `servedQuarantineQuestion`。 */
export function quarantineQuestion(db: Db, kind: QuarantineKind, value: string | null): Task | undefined {
  const open = openQuarantineQuestion(db, kind, value);
  return open && getTask(db, open.id);
}

/** task の報告後の書き込みの観測(ADR 0359 決定3)。 */
export const writeObservations = (db: Db, taskId: string) =>
  listEvents(db, taskId).map(({ payload }) => payload).filter(({ kind }) => kind === "task_checkout_written_after_completion");

/** read-only 保証を運ぶ type の解放が記録した read-only の残り物(ADR 0463 決定2)。 */
export const readOnlyResidues = (db: Db, taskId: string) =>
  listEvents(db, taskId).map(({ payload }) => payload).filter(({ kind }) => kind === "task_checkout_read_only_residue");

/** 渡された指摘と異議の項目(ADR 0551 決定4 / ADR 0552 決定8)の全部に、1つの指摘の記録で答える。項目が無ければ空。 */
const answeringGiven = (items: readonly ItemToAnswer[]) => {
  const answers = items.flatMap(({ item, finding, objection }) => (finding === undefined && objection === undefined ? [] : [item]));
  return answers.length > 0 ? { findings: [{ finding: "what was given to repair", handling: "fixed" as const, reason: "they are repaired", answers }] } : {};
};

/** work は木の文脈も書く(ADR 0453 決定2)。修理は、渡された指摘と異議にも答える。 */
export async function completeViaMcp(t: Tidepool, taskId: string, work = true): Promise<any> {
  return callAsTask(t, taskId, "complete_task", work ? { ...WORK_COMPLETION, ...answeringGiven(givenItems(t.db, getTask(t.db, taskId)!)) } : REPORT_ONLY_COMPLETION);
}

/** 直すものが無いレビューの初回の完了(ADR 0551 決定6)。 */
export const REVIEW_COMPLETION = {
  completion: { conclusion: "the deliverable meets its completion criteria", checked: [{ check: "read the diff against the criteria", confidence: "high" as const }], not_done: [] },
  needs_repair: "no" as const,
};

/** 言うことの無いレビューの完了 —— 今の段階が問う項目に答える: 初回は「直すものがあるか」、見届けは渡した指摘の1件ずつ。 */
export const reviewCompletion = (db: Db, review: Task) => {
  const items = itemsToAnswerOf(db, review, []);
  return items.some(({ values }) => values) ? REVIEW_COMPLETION : { completion: REVIEW_COMPLETION.completion, ...answeringGiven(items) };
};

/** レビューが、直す指摘1つから修理の task を立てる decompose の引数(ADR 0551 決定11)。 */
export const repairFiling = (repair: { title: string; assignee?: string }) => ({
  repair,
  findings: [{ finding: "a gap", handling: "repair" as const, repair_instruction: "close it" }],
});

/** レビューを MCP の complete_task で、直すもの無しで完了させる。 */
export async function completeIntegrationReviewViaMcp(t: Tidepool, reviewId: string): Promise<any> {
  return callAsTask(t, reviewId, "complete_task", reviewCompletion(t.db, getTask(t.db, reviewId)!));
}

/** meta-review の spawn の注入を記録し、材料を返す(setup、ADR 0278 追記4): 記録を書くのは `WorkerSessions` の spawn だけで ScriptedWorker は
 *  刻まないので、WORKER_SPAWNED の写しを刻み、その event id で材料の節を記録する。 */
function injectMaterial(db: Db, reviewId: string, actorId: string, at: Date, agents?: readonly RegistryAgent[]) {
  const material = buildMetaReviewMaterial(db, reviewId, declared, agents);
  if (!material) throw new Error(`${reviewId} is not a meta-review`);
  const spawned = appendEvent(db, { taskId: reviewId, actorId, origin: "board", at, payload: WORKER_SPAWNED });
  recordMetaReviewMaterial(db, reviewId, actorId, spawned, material, at);
  return material;
}

/** memory meta-review の注入を記録し、注入した「Items to judge」の項目を返す(setup)。 */
export function injectMemoryMaterial(db: Db, reviewId: string, actorId: string, at: Date) {
  const material = injectMaterial(db, reviewId, actorId, at);
  if (material.subject !== "memory") throw new Error(`${reviewId} is not a memory meta-review`);
  return material.parts.items;
}

/** routing meta-review の注入を記録し、節の「Items to judge」が並べる判断の鍵(agent が写す形)を返す(setup)。 */
export function injectRoutingMaterial(db: Db, reviewId: string, actorId: string, at: Date, agents?: readonly RegistryAgent[]) {
  const material = injectMaterial(db, reviewId, actorId, at, agents);
  if (material.subject !== "routing") throw new Error(`${reviewId} is not a routing meta-review`);
  return material.parts.items.map(judgmentKey);
}

/** 型つきの判断の行(ADR 0278 決定4)を書いた memory meta-review(setup は domain): 前の周期を閉じてから stock() で窓の中に店を作り、
 *  周期を登録して材料を注入し、act(review) の後に注入した項目をすべて left_as_is で完了する。row は項目(エントリの id か枝の (path, scope))の
 *  判断の行の id。executor は review を走らせた agent。 */
export function judgedMemoryReview(db: Db, at: Date, stock: () => void, act: (review: Task) => void = () => {}, executor = "fugu") {
  registerMetaReview(db, "memory", at);
  db.prepare("UPDATE tasks SET status = 'done' WHERE meta_review_subject = 'memory'").run();
  stock();
  registerMetaReview(db, "memory", at);
  const review = getTask(db, listBoard(db).find((task) => task.meta_review_subject === "memory" && task.status === "todo")!.id)!;
  const items = injectMemoryMaterial(db, review.id, executor, at);
  act(review);
  completeMemoryReview(db, getTask(db, review.id)!, { judgments: items }, executor, at, "worker");
  const row = (object: number | { branch: string; scope: string | null }) =>
    listEvents(db, review.id).find(({ payload: p }) => {
      const j = p.kind === "decision_logged" ? p.judgment : undefined;
      if (j?.kind !== "memory") return false;
      return "memory_entry" in j ? j.memory_entry === object : typeof object === "object" && j.branch === object.branch && j.scope === object.scope;
    })!.id;
  return { review, row };
}

/** memory meta-review の行への異議で束ねた memory_repair。rows は異議を打つ行: judgment は型つきの判断の行(ADR 0279 決定3)、write は
 *  同じ review の書き込みの行(エントリの移動)、both は両方を同じ commit で —— 両方の行を運ぶ修理子になる(ADR 0281)。修理子は executor の名前を写す。 */
export function judgmentRepairTask(db: Db, at: Date, { rows = "judgment", executor = "fugu" }: { rows?: "judgment" | "write" | "both"; executor?: string } = {}): Task {
  const author = { activity: "worker_verb" as const, name: "deckhand" };
  const note = (title: string, path: string) => recordKnowledge(db, fixtureMemoryWrites(declared), { scope: null, path, title, text: `${title}.`, source: { commit: "0a46a46" }, author }, "worker", at).entry_id;
  const moving = note("Moving note", "misc");
  let judged = 0;
  let moved: number | undefined;
  const { review, row } = judgedMemoryReview(
    db,
    at,
    () => (judged = note("Squash", "build")),
    (review) => {
      if (rows !== "judgment") moved = moveMemoryByMetaReview(db, declared, { entry_id: moving, scope: null, path: "misc/old", mover: { activity: "meta_review", name: executor } }, "worker", at, review.id).event_id;
    },
    executor,
  );
  if (rows !== "write") raiseObjection(db, row(judged), "fold it into the build notes", at);
  if (moved !== undefined) raiseObjection(db, moved, "move it back", at);
  handOverAll(db, at);
  return listChildren(db, review.id).find((child) => child.type === "memory_repair")!;
}

/** `task` に `worker` の判断の行を書き、capability と帰責した異議を修理へ渡して、立った auditor RCA(open)を返す。 */
export function auditorRcaOn(db: Db, task: Task, at: Date, worker = "auditor"): Task {
  const row = logDecision(db, task, `${worker}'s call`, worker, at, "worker");
  raiseObjection(db, row, "redo it", at);
  handOverAll(db, at, new Map([[row, { cause: "capability", evidence: "e", wrong_memory_entries: null }]]));
  return listChildren(db, task.id).find((child) => child.title.startsWith("rca (auditor)"))!;
}

/** routing の材料の setup で走る行(段 standard)。 */
export const OPUS_ROW = { provider: "anthropic" as const, model: "claude-opus-5-6", effort: "medium" };
/** registry の agent deckhand(組み込みでない)。`deckhandOnTier` が盤面の既定ティアを書く。 */
export const DECKHAND_AGENT: AgentView = { name: "deckhand", version: "1", authority: "standard", description: "agent", provider: "anthropic", skills: ["*"], unknownFields: [], systemPrompt: "p" };

const registryAgent = (name: string, provider: string, extra: Partial<AgentView> = {}): AgentView => ({
  name,
  version: "1",
  authority: "standard",
  description: `${name} agent`,
  provider,
  skills: ["*"],
  unknownFields: [],
  systemPrompt: "p",
  ...extra,
});

/** registry の agent 一覧の fake(可変 —— 人間が registry から agent を消した、を表す)。`unreadable` を立てると読めない。 */
export function fakeRegistry() {
  const agents = new Map<string, AgentView>([
    ["deckhand", registryAgent("deckhand", "openai")],
    ["fugu", registryAgent("fugu", "anthropic", { builtin: true })],
  ]);
  const state = { unreadable: false };
  const list = () => {
    if (state.unreadable) throw new Error("registry clone is broken");
    return [...agents.values()];
  };
  return { agents, state, agentAdmin: { list } };
}

/** setup のみ: deckhand の既定ティアを盤面に書く(既定 standard —— agent_tier で1段下げられる、ADR 0410 決定1)。設定の event は
 *  「材料の記録の後に対象を変えた event」に載る(ADR 0410 決定8 / ADR 0278 追記4)ので、routing meta-review の材料を注入する前に呼ぶ。 */
export function deckhandOnTier(db: Db, at: Date, tier = "standard"): void {
  applyExecutionSettingsChange(db, { setting: "agent_tier", agent: "deckhand", tier }, "webui", at, { listAgents: () => [DECKHAND_AGENT] });
}

export const NO_RECORD: TrackRecord = { board: { accepted: 0, rejected: 0 }, workspace: { accepted: 0, rejected: 0 }, seed: null };

/** setup のみ: deckhand の既定ティアを standard にし、standard を求めた task の opus の行の session が2つ走る —— 1つは乖離した shadow 行の
 *  pickup で段の出所が agent、もう1つは段の出所が task で、どちらにも配分評価が付く。routing meta-review の窓の中なら項目は opus の行・
 *  agent deckhand・段 standard・学習器。返り値は2つの worker_spawned の id(出所 agent、task の順)。 */
export function routedOpusSessions(db: Db, at: Date): number[] {
  deckhandOnTier(db, at);
  const work = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", tier: "standard", workspace: "reef" }, at, ...HUMAN_WEBUI).id;
  recordShadow(db, work, { recommended: executionSetting("anthropic", "claude-sonnet-5-6"), actual: executionSetting("anthropic", OPUS_ROW.model, { effort: OPUS_ROW.effort }), basis: "prior", recommended_record: NO_RECORD, actual_record: NO_RECORD, candidates: 2 }, at, markPickedUp(db, work, at));
  const spawn = (tier: "agent" | "task") =>
    appendEvent(db, { taskId: work, actorId: "deckhand", origin: "board", at, payload: { ...WORKER_SPAWNED, ...OPUS_ROW, tier_id: tierIdOf(db, "standard"), source: { tier, provider: "rank" } } });
  const evidence = [spawn("agent"), spawn("task")];
  for (const spawned of evidence) {
    const payload = { kind: "allocation_reviewed", review_task_id: "r", worker_spawned_event_id: spawned, judge: { provider: "anthropic", model: "fable", effort: "high" }, allocation: "overpowered", cause: "uncertain", evidence: "e" };
    appendEvent(db, { taskId: work, actorId: "tidepool", origin: "board", at, payload: payload as Extract<EventPayload, { kind: "allocation_reviewed" }> });
  }
  return evidence;
}

/** setup のみ: 段 standard の work task(workspace は既定 reef)の pickup で学習器と表が分かれた shadow 行を書き、その pickup が開いた
 *  session を刻んで worker_spawned の id を返す。昇格前の行(`learner` 無し)は表のセル(OPUS_ROW の model)が走り、昇格後の行は
 *  学習器のセル(既定 sonnet)が出所 learner で走る(ADR 0150 決定3)。実績は既定で空。`workspace` が null の task は盤面全体の行で、記録を
 *  宣言と比べない(ADR 0435 決定1)—— 宣言を持たないサーバ境界の盤面の根拠はこれを使う。 */
export function divergedSession(
  db: Db,
  at: Date,
  options: { learner?: boolean; tier?: string; workspace?: string | null; learnerModel?: string; learnerRecord?: TrackRecord; tableRecord?: TrackRecord } = {},
): number {
  const { learner = false, tier = "standard", workspace = "reef", learnerModel = "claude-sonnet-5-6", learnerRecord = NO_RECORD, tableRecord = NO_RECORD } = options;
  const work = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", tier, workspace: workspace ?? undefined }, at, ...HUMAN_WEBUI).id;
  const tier_id = tierIdOf(db, tier);
  const table = executionSetting("anthropic", OPUS_ROW.model, { effort: OPUS_ROW.effort, tier_id, source: { tier: "task", provider: "rank" } });
  const chosen = executionSetting("anthropic", learnerModel, { tier_id, source: { tier: "task", provider: learner ? "learner" : "rank" } });
  const [recommended, actual] = learner ? [table, chosen] : [chosen, table];
  const [recommended_record, actual_record] = learner ? [tableRecord, learnerRecord] : [learnerRecord, tableRecord];
  recordShadow(db, work, { recommended, actual, basis: "data", recommended_record, actual_record, candidates: 2 }, at, markPickedUp(db, work, at));
  return appendEvent(db, {
    taskId: work,
    actorId: "deckhand",
    origin: "board",
    at,
    payload: { ...WORKER_SPAWNED, provider: "anthropic", model: actual.model, effort: actual.effort, tier_id, source: actual.source },
  });
}

/** setup のみ: 表の行 `row` で、その行の今の段で走った本番の work session を1つ刻み、worker_spawned の id を返す —— 行・段を足す・Interview の
 *  提案の根拠の母集団に入る(ADR 0302)。task はその段を要求し人間が登録するので、出所 task なら段の説明の提案の根拠にもなる。`workspace` は
 *  divergedSession と同じ。 */
export function rowSession(db: Db, row: { provider: string; model: string; effort: string | null }, at: Date, agent = "deckhand", workspace: string | null = "reef"): number {
  const tier = readExecutionSettings(db).table.find((r) => matchesRowKey(r, row))!.tier;
  const work = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", tier, workspace: workspace ?? undefined }, at, ...HUMAN_WEBUI).id;
  // pickup が記録する宣言の repo(ADR 0399 決定1)—— 読み手は `declared` を今の宣言にする(ADR 0435 決定1)
  if (workspace !== null) stampTaskRecord(db, work, declared(workspace));
  return appendEvent(db, {
    taskId: work,
    actorId: agent,
    origin: "board",
    at,
    payload: { ...WORKER_SPAWNED, ...row, provider: row.provider as Provider, tier_id: tierIdOf(db, tier), source: { tier: "task", provider: "rank" } },
  });
}

/** 型つきの判断の行(ADR 0278 決定4)を書いた routing meta-review(setup は domain): 前の周期を閉じてから stock() で窓の中に材料を作り、
 *  周期を登録して材料を注入し、注入した項目をすべて no_change で完了する。row(object) はその対象の判断の行の id。executor は review を
 *  走らせた agent。registry は DECKHAND_AGENT だけ。 */
export function judgedRoutingReview(db: Db, at: Date, stock: () => void = () => {}, executor = "auditor") {
  registerMetaReview(db, "routing", at);
  db.prepare("UPDATE tasks SET status = 'done' WHERE meta_review_subject = 'routing'").run();
  stock();
  registerMetaReview(db, "routing", at);
  const review = getTask(db, listBoard(db).find((task) => task.meta_review_subject === "routing" && task.status === "todo")!.id)!;
  const judgments = injectRoutingMaterial(db, review.id, executor, at, [DECKHAND_AGENT]);
  completeRoutingReview(db, getTask(db, review.id)!, { judgments }, executor, at, "worker", routingPrecedents(db, review.id), declared, [DECKHAND_AGENT]);
  const row = (object: RoutingObject) =>
    listEvents(db, review.id).find(({ payload: p }) => {
      if (p.kind !== "decision_logged" || p.judgment?.kind !== "routing") return false;
      const { kind: _, value: __, reason: ___, ...named } = p.judgment;
      return isDeepStrictEqual(named, object);
    })!.id;
  return { review, row };
}

/** routing meta-review の学習器の no_change の行への異議で束ねた routing_repair(ADR 0279 決定4)。修理子は executor の名前を写す。 */
export function routingJudgmentRepairTask(db: Db, at: Date, { executor = "auditor" } = {}): Task {
  const { review, row } = judgedRoutingReview(db, at, undefined, executor);
  raiseObjection(db, row({ learner: true }), "promote the learner", at);
  handOverAll(db, at);
  return listChildren(db, review.id).find((child) => child.type === "routing_repair")!;
}

/** 判断ログのうち完了の verb が書いた型つきの行(ADR 0278 決定4)。 */
export const judgmentRows = (db: Db, taskId: string) =>
  listEvents(db, taskId).flatMap((e) => (e.payload.kind === "decision_logged" && e.payload.judgment ? [e.payload] : []));

/** memory meta-review を MCP の complete_memory_review で、材料を注入して記録し、注入した項目をすべて据え置いて完了させる(ADR 0278 決定5)。 */
export async function completeMemoryReviewViaMcp(t: Tidepool, reviewId: string): Promise<any> {
  const judgments = injectMemoryMaterial(t.db, reviewId, t.worker.id, t.clock.now());
  return callAsTask(t, reviewId, "complete_memory_review", { judgments });
}

/** routing meta-review を MCP の complete_routing_review で、材料を注入して記録し、注入した対象をすべて no_change にして完了させる(ADR 0278 決定5)。 */
export async function completeRoutingReviewViaMcp(t: Tidepool, reviewId: string): Promise<any> {
  const judgments = injectRoutingMaterial(t.db, reviewId, t.worker.id, t.clock.now());
  return callAsTask(t, reviewId, "complete_routing_review", { judgments });
}

/** harness の complete_rca の所見の根本原因の既定。 */
export const RCA_ROOT_CAUSE = "the objection came from the call itself";

/** RCA の材料の全エントリを1つの所見に入れた complete_rca の引数(ADR 0278 決定5 / ADR 0280)。no_act は行為が無い所見に要り、
 *  行為があれば無害。完了報告には通常の完了と同じ値を残す。 */
export function rcaFindings(db: Db, reviewId: string, root_cause = RCA_ROOT_CAUSE) {
  const objections = latestEventOfTask(db, reviewId, "task_registered")!.payload.opened_on_event_ids ?? [];
  const entries = [...new Set(objections.map((id) => (getEvent(db, id)!.payload as Extract<EventPayload, { kind: "objection_raised" }>).entry_id))];
  return { findings: [{ material: entries, root_cause, no_act: true as const }], completion_report: WORK_COMPLETION.completion.conclusion };
}

/** slot task をその種別の完了の verb で完了させる: レビューは直すもの無し、memory meta-review は項目をすべて据え置き、
 *  routing meta-review は対象をすべて no_change、RCA は材料を1つの所見に、他は complete_task(work だけ作業記録付き)。 */
export async function completeByKindViaMcp(t: Tidepool, task: { id: string; type: string }): Promise<any> {
  if (task.type === "review" && writesTaskLog(t.db, getTask(t.db, task.id)!)) return completeIntegrationReviewViaMcp(t, task.id);
  const subject = metaReviewSubjectOf(t.db, task.id);
  if (subject) return (subject === "memory" ? completeMemoryReviewViaMcp : completeRoutingReviewViaMcp)(t, task.id);
  if (isRca(t.db, task.id)) return callAsTask(t, task.id, "complete_rca", rcaFindings(t.db, task.id));
  return completeViaMcp(t, task.id, task.type === "work");
}

/** Finish only the reviews generated for this integration point, through the
 *  public worker verbs, so landing fixtures include the mandatory review gate.
 *  A todo review is started with `runNow`, which first completes whichever task holds the slot
 *  (e.g. the parent that took it once its only work child finished). */
export async function completeIntegrationReviews(t: Tidepool, taskId: string): Promise<void> {
  const children = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
    (task: any) => task.parent_id === taskId && task.type === "review" && ["todo", "in_progress"].includes(task.status),
  );
  for (const review of children) {
    if (!isIntegrationReview(t.db, review.id)) continue;
    if (review.status === "todo") await runNow(t, review.id);
    const result = await completeIntegrationReviewViaMcp(t, review.id);
    if (result.isError) throw new Error(`review completion failed: ${JSON.stringify(result)}`);
  }
}

/** setup のみ: routing の材料を1つ書く —— 人間が settings タブで表の moonshot の行の出力価格を1つ上げる(行でない設定の変更は
 *  routing の材料でない、ADR 0319 決定3)。economy の価格の並びで最後のままなのでどの pickup の選択も変えず、Items to judge にその行が1つ載る。 */
export async function routingMaterialViaWebui(t: Tidepool): Promise<void> {
  const row = readExecutionSettings(t.db).table.find((r) => r.provider === "moonshot")!;
  const written = await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "row", key: { provider: row.provider, model: row.model, effort: row.effort }, row: { ...row, price_out: row.price_out + 1 } });
  expect(written.status, JSON.stringify(written.json)).toBe(200);
}

/** 主題の初回の meta-review を人間の扉(WebUI)で起こす(setup)。周期の登録は初回を立てない(ADR 0300 決定2)ので、材料を書いて
 *  meta-review を立てる setup はこれを通す。扉は登録で pickup を促す。 */
export async function startFirstMetaReviewViaWebui(t: Tidepool, subject: MetaReviewSubject): Promise<void> {
  const started = await api(t.baseUrl, "POST", "/api/settings/meta-review/first", { subject });
  expect(started.status, JSON.stringify(started.json)).toBe(200);
}

/** 帰責の event は memory の、worker_exited と実行設定の変更は routing の meta-review の材料なので、盤面が登録して queue に
 *  置く(issue #618・#917)。後続の work が次の pickup を取れるよう、open な meta-review を `runNow` で走らせて完了させる(setup)。
 *  `runNow` は slot の持ち主を先に完了させるので、別の task が slot を握っていても meta-review は完了する。一覧は1件ごとに
 *  読み直す —— 持ち主として先に完了した meta-review を二度完了させず、途中で登録された meta-review も拾う。 */
export async function completeMetaReviews(tp: Tidepool) {
  for (;;) {
    const review = (await api(tp.baseUrl, "GET", "/api/tasks")).json.find(
      (x: any) => x.meta_review_subject && ["todo", "in_progress"].includes(x.status),
    );
    if (!review) break;
    await runNow(tp, review.id);
    expect((await completeByKindViaMcp(tp, review)).isError).not.toBe(true);
  }
}

/** A valid completion for work tests that have nothing specific to report. */
export const REPORT_ONLY_COMPLETION = { completion_report: "done as specified" };
/** 確かめたこと1つだけの作業記録(ADR 0551)—— ほかの項目は「該当なし」。 */
export const workCompletion = (conclusion: string, check: string) => ({
  completion: { conclusion, checked: [{ check, confidence: "high" as const }], not_done: [], answers: ["verification"] },
  nothing_to_report: ITEMS_TO_ANSWER.flatMap(({ item }) => (item === "verification" ? [] : [item])),
});
export const WORK_COMPLETION = workCompletion(REPORT_ONLY_COMPLETION.completion_report, "checked against the completion criteria");
/** `completion` を history が運ぶ完了の行の欄(`id` は別に言う)。 */
export const completionRow = ({ completion: { conclusion, ...rest } }: Pick<ReturnType<typeof workCompletion>, "completion">) => ({ completion: conclusion, ...rest });
/** BRIDGE(#5682): `workCompletion` から盤面が描く木の文脈と、その描画。 */
export const bridgedTreeContext = (check: string): TreeContextField[] => [{ name: "checked", title: "Checked", text: `- ${check} (confidence: high)` }];
export const bridgedTreeContextRendered = (check: string) => `## Checked\n\n- ${check} (confidence: high)`;
/** 担当に合わせた、言うことの無い work の完了。 */
const completionFor = (db: Db, task: Task): CompletionInput =>
  task.assignee === HUMAN_ACTOR_ID ? HUMAN_WORK_COMPLETION : task.type === "review" && writesTaskLog(db, task) ? reviewCompletion(db, task) : WORK_COMPLETION;
/** 人間の work の完了(ADR 0551 帰結): 結論と、タスクブランチを持つなら要る確かめたこと。 */
export const HUMAN_WORK_COMPLETION = { conclusion: REPORT_ONLY_COMPLETION.completion_report, checked: ["checked against the completion criteria"] };

/** setup のみ: 盤面の書き込みを模す口の記録の文脈(ADR 0478 決定4)—— 理由・task・時刻は基準の扱いに効かない。 */
export const SETUP_REF_WRITE: RefWriteCause = { reason: "merge_back", taskId: null, at: new Date(0) };

/** setup: 盤面の書き手で `task/<id>` を `from` から進める —— `tree` を持ち `from` を親にする commit を書いて返す(帯域外の書き込みにしない)。 */
export function boardAdvancesTaskBranch(db: Db, ws: WorkspaceConfig, taskId: string, from: string, tree: string): string {
  const ref = `refs/heads/task/${taskId}`;
  const moved = git(ws.path, "commit-tree", tree, "-p", from, "-m", "move the task branch");
  boardRefWriter(db, ws, SETUP_REF_WRITE)(ref, moved, () => git(ws.path, "update-ref", ref, moved, from));
  return moved;
}

/** setup のみ: 完了の門を通らずに、門が通した完了と同じ形の完了の記録だけを作る —— `tip`(`task/<id>` に着いた値。`acceptWorkerTip` か
 *  `placeUngatedTip` の答え)を記録の tip として持たせる(ADR 0478 決定5)。`tip` の無い完了は旧版の完了で、解放は `task/<id>` へ運ばずに取り置く(ADR 0478 決定6、ADR 0485 決定1)。 */
export function completeAtGate(db: Db, task: Task, tip: string, now: Date, actorId = "worker"): Task {
  const current = getTask(db, task.id)!;
  return finishTask(db, current, { ...assertCompletable(db, current, WORK_COMPLETION, ITEMS_TO_ANSWER), recorded_tip: tip }, actorId, now, "worker");
}

/** setup のみ: 旧版の盤面が書いた完了 —— 完了の記録が記録の tip を持たない(ADR 0478 決定6)。今の完了の出口はタスクブランチを持つ work を
 *  記録の tip 無しには完了させない(決定5)ので、task の行と完了の記録を直に書く。 */
export function completeAsEarlierVersion(db: Db, task: Task, now: Date): Task {
  db.prepare("UPDATE tasks SET status = 'done', completion_report = ? WHERE id = ?").run(WORK_COMPLETION.completion.conclusion, task.id);
  appendEvent(db, { taskId: task.id, actorId: "worker", origin: "worker", payload: { kind: "task_completed" }, at: now });
  return getTask(db, task.id)!;
}

/** WORK_COMPLETION の木の文脈を、既定でない欄名で保存し直したもの —— 読み手が保存した欄名を描くかを測る(ADR 0453 決定4)。 */
export const STORED_TREE_CONTEXT: TreeContextField[] = [{ name: "verification", title: "Checked by hand", text: "checked against the completion criteria" }];
/** STORED_TREE_CONTEXT の描画(期待値は描画器を通さない逐語)。 */
export const STORED_TREE_CONTEXT_RENDERED = "## Checked by hand\n\nchecked against the completion criteria";

/** setup: 完了した task の木の文脈を `treeContext` で保存し直し(既定の STORED_TREE_CONTEXT は欄名が既定の宣言と違う)、`completion_reported` の木の文脈も
 *  合わせる —— 読み手が宣言でなく保存した欄名を読むかを測る(ADR 0453 決定4)。events は append-only なので trigger を外して書き、戻す。 */
export function rewriteTreeContext(db: Db, taskId: string, treeContext: TreeContextField[] | null = STORED_TREE_CONTEXT): void {
  db.prepare("UPDATE tasks SET tree_context = ? WHERE id = ?").run(treeContext && JSON.stringify(treeContext), taskId);
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'events_no_update'").get() as { sql: string };
  db.exec("DROP TRIGGER events_no_update");
  try {
    db.prepare(
      `UPDATE events SET payload = json_set(payload, '$.tree_context', json(?))
        WHERE task_id = ? AND kind = 'completion_reported'`,
    ).run(JSON.stringify(treeContext), taskId);
  } finally {
    db.exec(sql);
  }
}

/** 盤面の完了時レビューをすべて決着させる —— 着地の門を、fixture の子だけが閉じる形にする。 */
export function settleReviews(db: Db, now: Date): void {
  for (const review of listBoard(db).filter((t) => t.type === "review" && t.status === "todo")) settleReview(db, getTask(db, review.id)!, "shako", now);
}

/** review をドメインで完了させる(setup): レビューは直すもの無し、memory / routing meta-review は
 *  材料の注入を記録して complete_memory_review で項目をすべて据え置き / complete_routing_review で対象をすべて no_change に、RCA は
 *  complete_rca で材料を1つの所見に、他は complete_task。 */
export function settleReview(db: Db, review: Task, actorId: string, now: Date): Task {
  if (writesTaskLog(db, review)) return completeOnTaskBranch(db, review, actorId, now);
  if (review.meta_review_subject === "memory") return completeMemoryReview(db, review, { judgments: injectMemoryMaterial(db, review.id, actorId, now) }, actorId, now, "worker");
  if (review.meta_review_subject === "routing") return completeRoutingReview(db, review, { judgments: injectRoutingMaterial(db, review.id, actorId, now) }, actorId, now, "worker", routingPrecedents(db, review.id), declared);
  if (isRca(db, review.id)) return completeRca(db, review, rcaFindings(db, review.id), actorId, now, "worker");
  return completeOnTaskBranch(db, review, actorId, now, REPORT_ONLY_COMPLETION);
}

/** agent `assignee` が完了させた work(domain 層)。着地の記録はまだ何も無い。 */
export function completedWork(db: Db, now: Date, assignee: string, parentId?: string, workspace?: string): Task {
  const task = registerTask(
    db,
    { type: "work", title: "ship", purpose: "p", completion_criteria: "c", assignee, parent_id: parentId, workspace: parentId === undefined ? workspace : undefined },
    now,
    ...HUMAN_WEBUI,
  );
  if (parentId !== undefined && workspace !== undefined) fillEmptyWorkspace(db, task.id, workspace);
  return completeOnTaskBranch(db, getTask(db, task.id)!, assignee, now);
}

/** agent `assignee` の auto_if_ci_green で無人 merge キューに入った PR #7 を持つ完了タスク(着地待ち)。 */
export function queuedForAutoMerge(db: Db, now: Date, assignee: string): Task {
  const task = completedWork(db, now, assignee);
  recordPrOpened(db, task, 7, fakeHead(7), now, { merge: "auto_if_ci_green" }, undefined);
  return task;
}

// 帰責・起草の撃ち直しの setup(tests/retrospective.test.ts と tests/memory-settings-endpoints.test.ts が共有する)

/** entry に異議を打ち、異議 event の id を返す。 */
export async function object(t: Tidepool, entryId: number, comment: string) {
  return (await api(t.baseUrl, "POST", "/api/triage/objection", { entry_id: entryId, comment }))
    .json.id as number;
}

/** 盤面が今持つ `taskId` の子すべて。 */
export async function children(t: Tidepool, taskId: string) {
  return (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((x: any) => x.parent_id === taskId);
}

/** worker session の記録(偽の worker は `worker_spawned` を刻まないので、episode の要る盤面が置く)。 */
export const WORKER_SPAWNED: Extract<EventPayload, { kind: "worker_spawned" }> = {
  kind: "worker_spawned",
  registry_commit: "commit",
  definition_version: "1",
  provider: "anthropic",
  model: "opus",
  effort: "high",
  tier_id: 1, source: { tier: "task", provider: "only" },
  harness: "claude-code",
  cli_version: "1",
  skills: { workspace: [], host: [], permitted: [] },
};

/** transcript の tool 呼び出し1回 = tool_use と、event_id を返した tool_result の2行(投影器のテストの setup)。 */
export const toolCall = (n: number, name: string, eventId: number | null) => [
  `{"type":"assistant","uuid":"a${n}","message":{"content":[{"type":"tool_use","id":"t${n}","name":"${name}","input":{}}]}}`,
  `{"type":"user","uuid":"r${n}","message":{"content":[{"type":"tool_result","tool_use_id":"t${n}","content":[{"type":"text","text":"{\\"event_id\\":${eventId}}"}]}]}}`,
];

/** worker が見た skill の集合を報告する init 行(固定版 2.1.286 の形、ADR 0325 決定2)。 */
export const skillsInit = (skills: string[]) => JSON.stringify({ type: "system", subtype: "init", skills });

/** transcript の skill の呼び出し1回 = `Skill` の tool_use・commandName つきの結果・本文の合成 user 行の3行(固定版 2.1.286 の形、#2682)。 */
export const skillCall = (n: number, name: string, body: string) => [
  `{"type":"assistant","uuid":"a${n}","message":{"content":[{"type":"tool_use","id":"t${n}","name":"Skill","input":{"skill":"${name}"}}]}}`,
  `{"type":"user","uuid":"r${n}","tool_use_result":{"success":true,"commandName":"${name}"},"message":{"content":[{"type":"tool_result","tool_use_id":"t${n}","content":"Launching skill: ${name}"}]}}`,
  JSON.stringify({ type: "user", uuid: `s${n}`, isSynthetic: true, message: { content: [{ type: "text", text: `Base directory for this skill: /w/.claude/skills/${name}\n\n${body}` }] } }),
];

/** 終わった worker session 1つ(setup): spawn・メモ・`during` が書く記録・exit を記録し、`steps` の順の transcript を `dir` に書いて本物の投影に掛ける。
 *  `unbound` のメモは transcript に id が写らない。`tail` は transcript の末尾に足す行。 */
export function recordedSession(
  db: Db,
  taskId: string,
  at: Date,
  dir: string,
  steps: Array<{ note: string; unbound?: true } | { tool: string; input: Record<string, unknown>; failed?: true }>,
  { during = () => {}, tail = [] }: { during?: (notes: number[]) => void; tail?: string[] } = {},
): { spawned: number; notes: number[] } {
  markPickedUp(db, taskId, at);
  const spawned = appendEvent(db, { taskId, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  const notes: number[] = [];
  const lines = steps.flatMap((step, n) => {
    if ("note" in step) {
      const id = appendEvent(db, { taskId, actorId: "deckhand", origin: "worker", at, payload: { kind: "note_written", body: step.note } });
      notes.push(id);
      return step.unbound ? [] : toolCall(n, "mcp__tidepool__note", id);
    }
    return [
      JSON.stringify({ type: "assistant", uuid: `a${n}`, message: { content: [{ type: "tool_use", id: `t${n}`, name: step.tool, input: step.input }] } }),
      JSON.stringify({ type: "user", uuid: `r${n}`, message: { content: [{ type: "tool_result", tool_use_id: `t${n}`, is_error: step.failed === true }] } }),
    ];
  });
  during(notes);
  appendEvent(db, { taskId, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", ...QUIET_EXIT, model_swaps: [], refusals: [], usage: null, output_closed: true, worker_spawned_event_id: spawned } });
  const transcriptPath = join(dir, `${taskId}.${spawned}.stream.jsonl`);
  writeFileSync(transcriptPath, [...lines, ...tail].join("\n"));
  projectAndPersist(db, { workerSpawnedEventId: spawned, transcriptPath });
  return { spawned, notes };
}

/** 従った skill の行から出所の行動を落とした形 —— tool / args の釘は tests/precedent-projection.test.ts にだけ置く(ADR 0107 決定3)。 */
export const followedRows = (rows: FollowedSkill[] | null) => rows?.map(({ name, position, text }) => ({ name, position, text })) ?? null;

/** 何も観測しなかった exit(exit 0・signal なし・表示用の欄はすべて null)。各テストは上書きする欄だけを書く(issue #1333)。 */
export const QUIET_EXIT: WorkerExit = {
  exit_code: 0,
  signal: null,
  stderr_tail: null,
  reported_error: null,
  last_message: null,
};

/** setup のみ: 盤面の代わりに束の書く step を撃つ —— 分類の Promise は解決を待ってから(runner と同じ順、ADR 0342 決定6)。
 *  本物の watchdog へ渡す fixture では呼ばない —— 2度撃つ。 */
export function fireWrites({ classification, writes }: WorkerExitClassification): void {
  const fire = () => {
    for (const write of writes) write();
  };
  if (classification instanceof Promise) void classification.then(fire);
  else fire();
}

/** setup のみ: 時限の無い watchdog へ root の exit を束付きで渡す —— `WorkerSessions` と同じく、exit で強制回収を撃ってから渡す
 *  (ADR 0109 決定4 / ADR 0201 決定1)。 */
export function exitToWatchdog(
  deps: { db: Db; clock: Clock; slot: Slot; containers: ProcessContainers; resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig; pollNow?: () => void },
  taskId: string,
  facts: Omit<WorkerExitClassification, "workerSpawnedEventId" | "sessionId">,
): void {
  deps.containers.forceReclaim(String(sessionId(deps.db, taskId)));
  startWatchdog({ ...deps, worker: new ScriptedWorker(deps.clock), pollNow: deps.pollNow ?? (() => {}) }).onWorkerExited(taskId, QUIET_EXIT, { ...facts, sessionId: sessionId(deps.db, taskId), workerSpawnedEventId: appendEvent(deps.db, { taskId, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: deps.clock.now() }) });
}

/** agent 名と workspace 名の集合を registry として注入する boot の欄(集合を後から減らすと削除を模せる)。null の workspace は盤面の既定。 */
export function registryOf(
  agents: Set<string>,
  workspaces: Set<string>,
  path = "/workspaces/known",
  /** どの名前にも `declared` の repo を宣言する(ADR 0435 決定1 —— workspace の記憶は宣言の repo の記録で効く)。pickup の無い盤面だけ —— 準備が repo を読む。 */
  { declareRepos = false } = {},
): Pick<BootOptions, "agentRegistered" | "workspace" | "resolveWorkspace"> {
  const config = (name: string): WorkspaceConfig => ({ name, path, ...(declareRepos && { repo: declared(name).repo }) });
  return {
    agentRegistered: (name) => agents.has(name),
    // 既定の workspace は resolver と同じ出所から渡す —— 本番の合成(`workspaceConfig` / `workspaceResolver`)と同じ形
    workspace: config("tidepool"),
    resolveWorkspace: (name) => {
      if (name === null || name === "tidepool" || workspaces.has(name)) return config(name ?? "tidepool");
      throw new UnknownWorkspaceError(name);
    },
  };
}

/** `fallback` を既定にした盤面の resolver: null は `fallback`、名前は `fallback` と `others` から引く。 */
export const defaultingTo = (fallback: WorkspaceConfig, ...others: WorkspaceConfig[]) => (name: string | null) => {
  const found = [fallback, ...others].find((w) => w.name === (name ?? fallback.name));
  if (!found) throw new UnknownWorkspaceError(name ?? fallback.name);
  return found;
};

/** 後から名前を registry から消せる(drift)盤面の resolver: `drifted` を立てると `workspace`(と null)が解けなくなる。`others` は解け続ける。 */
export function driftable(workspace: WorkspaceConfig, ...others: WorkspaceConfig[]) {
  const registry = {
    drifted: false,
    resolveWorkspace: (name: string | null): WorkspaceConfig => {
      if (registry.drifted && (name ?? workspace.name) === workspace.name) throw new UnknownWorkspaceError(workspace.name);
      return defaultingTo(workspace, ...others)(name);
    },
  };
  return registry;
}

/** 起草 client つきの盤面で、work(既定 workspace charts)に1行 log → 完了 → 異議まで進める(修理へ渡すのは呼び手)。
 *  `registrant` を渡すと agent が登録した task(decompose と同じ登録者の形)。
 *  `allocationClient` を渡すと work に worker session を置き、統合点レビューの完了で配分評価が撃たれる。 */
export async function objectedForDraft(
  title: string,
  opts: Pick<BootOptions, "allocationClient" | "agentRegistered"> & {
    /** 盤面の workspace(既定は無し)。起草の INDEX に workspace の記憶を見るテストは repo を宣言する workspace を渡す(ADR 0435 決定1)。 */
    boardWorkspace?: WorkspaceConfig;
    initial?: { cause: Cause; evidence: string };
    registrant?: string;
    /** task を `decomposedBy` の分解判断に乗る子にする(decomposedChild)。workspace が要る。 */
    decomposedBy?: string;
    workspace?: string | null;
  } = {},
) {
  const attributionClient = new FakeAttributionClient();
  const behaviorDraftClient = new FakeBehaviorDraftClient();
  const t = await bootTidepool({ attributionClient, behaviorDraftClient, allocationClient: opts.allocationClient, agentRegistered: opts.agentRegistered, workspace: opts.boardWorkspace });
  const workspace = opts.workspace === null ? undefined : (opts.workspace ?? "charts");
  const task = opts.decomposedBy
    ? decomposedChild(t.db, registerTask(t.db, { type: "work", title: `parent of ${title}`, purpose: "p", completion_criteria: "c", workspace }, t.clock.now(), ...HUMAN_WEBUI), title, opts.decomposedBy, t.clock.now())
    : opts.registrant
      ? registerTask(t.db, { type: "work", title, purpose: "p", completion_criteria: "c", workspace }, t.clock.now(), opts.registrant, "worker")
      : await registerWork(t, title, workspace);
  await t.clock.advance(HOURLY);
  if (opts.allocationClient) appendEvent(t.db, { taskId: task.id, actorId: t.worker.id, origin: "board", at: t.clock.now(), payload: WORKER_SPAWNED });
  const entry = await loggedEntry(t, task.id, "skipped the fixtures");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  if (opts.initial) attributionClient.scriptJudgment(entry.id, opts.initial);
  const objection = await object(t, entry.id, "always keep the fixtures");
  return { t, attributionClient, behaviorDraftClient, task, entry, objection };
}

/** ADR 0197: agent の子は assignee の承認で実体化させる —— 登録者は human、文面の書き手は分解した agent。 */
export function decomposedChild(db: Db, parent: Task, title: string, decomposer: string, now: Date, tier?: string): Task {
  const viaApproval = decomposer !== HUMAN_ACTOR_ID;
  const child = { title, purpose: "p", completion_criteria: "c", tier, assignee: viaApproval ? "deckhand" : undefined };
  const authority = viaApproval ? { assignable_to: [] } : undefined;
  decomposeTask(db, parent, { reason: "split it", children: [child] }, decomposer, now, authority, undefined, viaApproval ? "worker" : "webui", {});
  if (viaApproval) {
    const question = listChildren(db, parent.id).find((x) => x.type === "question")!;
    answerQuestionViaWebui(db, question, ["approve"], now);
  }
  return listChildren(db, parent.id).find((x) => x.type === "work" && x.title === title)!;
}

/** 修理へ渡して RCA 子を返す。 */
export async function handOverForRcas(t: Tidepool, taskId: string, title: string) {
  await handOver(t);
  const kids = await children(t, taskId);
  return {
    self: kids.find((x: any) => x.title === `rca (self): ${title}`),
    auditor: kids.find((x: any) => x.title === `rca (auditor): ${title}`),
  };
}

/** slot を占めている task を順に完了させてから、先頭での2回の move で `taskId` を Run now。 */
export async function runNow(t: Tidepool, taskId: string) {
  for (;;) {
    const running = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((x: any) => x.status === "in_progress");
    if (!running || running.id === taskId) break;
    const res = await completeByKindViaMcp(t, running);
    if (res.isError) throw new Error(`slot holder completion failed: ${JSON.stringify(res)}`);
  }
  const moved = await api(t.baseUrl, "POST", `/api/tasks/${taskId}/move`, { after: null });
  if (moved.status !== 200) throw new Error(`run now failed: ${JSON.stringify(moved.json)}`);
  await api(t.baseUrl, "POST", `/api/tasks/${taskId}/move`, { after: null });
}

/** setup のみ: root が worker MCP で出題し、拾われた監査 review が complete_audit で受理する。立った受験者の id を対象の順に返す
 *  (ADR 0273 決定3)。`release` は解放系 verb の後にその session を終えて枠を空ける —— 既定は偽の worker の exit、実 adapter の盤面は
 *  process の exit を渡す。 */
export async function poseThroughAudit(
  t: Tidepool,
  rootId: string,
  probe: Record<string, string>,
  release: (taskId: string) => Promise<void> = async (taskId) => t.worker.exit(taskId),
): Promise<string[]> {
  const posed = await callAsTask(t, rootId, "pose_probe", probe);
  if (posed.isError) throw new Error(`pose_probe failed: ${posed.content[0].text}`);
  await release(rootId);
  const { audit_id } = JSON.parse(posed.content[0].text);
  await runNow(t, audit_id);
  const accepted = await callAsTask(t, audit_id, "complete_audit", { verdict: "accepted", findings: "the probe asks for the measured tier's work" });
  if (accepted.isError) throw new Error(`complete_audit failed: ${accepted.content[0].text}`);
  await release(audit_id);
  return listExaminees(t.db, rootId).map(({ id }) => id);
}

/** RCA 子を worker の complete_rca で決着させる(材料を1つの所見に、no_act)。RCA review は盤面の名義なので人間の直接 cancel は
 *  届かない(ADR 0194)—— `runNow` で拾わせて完了する。 */
export async function settleRcaByWorker(t: Tidepool, reviewId: string) {
  await runNow(t, reviewId);
  const res = await callAsTask(t, reviewId, "complete_rca", rcaFindings(t.db, reviewId));
  if (res.isError) throw new Error(`RCA completion failed: ${JSON.stringify(res)}`);
}

/** `taskId` の task として RCA の起草 verb `propose_from_material` を呼ぶ(起草の中身は固定)。 */
export async function propose(t: Tidepool, taskId: string, args: Record<string, unknown>) {
  return callAsTask(t, taskId, "propose_from_material", { path: "testing/fixtures", title: "Keep fixtures", text: "Never skip the fixtures.", ...args });
}

/** settings の撃ち直しを打ち切った件の一覧。 */
export const haltedRefires = async (t: Tidepool) => (await api(t.baseUrl, "GET", "/api/settings/execution/halted-refires")).json.halted;

/** 起草 client の成功の応答。 */
export const KEEP_FIXTURES = { path: "testing/fixtures", title: "Keep fixtures", text: "Always keep the fixtures.", addressee: "all" } as const;

const syntheticSessions = new WeakMap<Db, Map<string, number>>();
/** Pickup identity for fixture setup and fake-container observations; direct-adapter fixtures supply distinct synthetic ids. */
export function sessionId(db: Db, taskId: string): number {
  const pickup = latestEventOfTask(db, taskId, "task_picked_up");
  if (pickup) return pickup.id;
  let sessions = syntheticSessions.get(db);
  if (!sessions) syntheticSessions.set(db, sessions = new Map());
  if (!sessions.has(taskId)) sessions.set(taskId, -sessions.size - 1);
  return sessions.get(taskId)!;
}
