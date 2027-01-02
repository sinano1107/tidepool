import { realpathSync } from "node:fs";
import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Router } from "express";
import { z } from "zod";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "./actor-id.js";
import type { AgentAdmin, AgentView } from "./agent-create.js";
import { assertAssigneeCanTake } from "./assignee.js";
import { ON_TASK_BRANCH, rosterOf } from "./board-prose.js";
import { answerProgramVerb, type BoardSandboxes, type BoardSandboxSession, type BoardSandboxVerb, boardSandboxVerbsOf, isBoardSandboxVerb, isProgramVerb, KEPT_OUTPUT_CHARS, type ProgramVerbInput, runBoardSandboxVerb, STOP_GRACE_MS, type WorkerFloor } from "./board-sandbox.js";
import { authorityScope, BOARD_TERMS, type BoardTerm, withDefinitions } from "./board-terms.js";
import { ACT_INPUT, answerBrowserVerb, type BrowserAnswer, type BrowserVerbInput, ORDINARY, READABLE, SCROLL_DEFAULT_PX, WAIT_DEFAULT_S, WAIT_MAX_S } from "./browser-verbs.js";
import type { Clock } from "./clock.js";
import { commitIdOf, taskLogOfCommit } from "./commit-task-log.js";
import { type CompletionDeclaration, type CompletionDeclarationDeps, completionDeclarationOf } from "./completion-declaration.js";
import { gateWorkerCompletion, type RecordCompletion } from "./completion-gate.js";
import { prBodyInputSchema } from "./completion-input-schema.js";
import type { CompletionInput } from "./completion-records.js";
import type { Db } from "./db.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { DomainError } from "./domain-error.js";
import { EFFORT_LEVELS } from "./effort.js";
import { appendEvent, getEvent, INTERVIEW_VERDICTS, pickupSpawn } from "./events.js";
import { PRIORITY_FIELD_DESCRIPTION, rowKeySchema, tierFieldDescriptions } from "./execution-setting.js";
import { CheckoutUnreadableError, CopyOverLimitError, displayWorktreePath, WorktreeStatusError } from "./git.js";
import type { GitHubClient } from "./github.js";
import type { GitHubAuth } from "./github-auth.js";
import { editScope, GITHUB_VERB_OPERATIONS, type GitHubVerb, type GitHubVerbCallInputs, type GitHubVerbInput, githubVerbSurface, githubWritesShownTo, isGitHubVerb, runGitHubVerb, verbsCarrying } from "./github-verbs.js";
import { assertMemoryReferencesKnown, assertReviewersKnown, assertWorkspaceKnown } from "./human-verbs.js";
import type { UntrustedLineage } from "./instruction-files.js";
import { judgeDecomposedLineage, maintainerNames } from "./instruction-stop.js";
import {
  ANCHOR_FIELDS,
  browseMemory,
  completeMemoryReview,
  currentDeclarations,
  defineMemoryBranch,
  defineMemoryByMetaReview,
  foldMemory,
  injectsMemoryIndex,
  invalidateMemoryByMetaReview,
  invalidationSchema,
  listPrecedents,
  type MemoryWriteDeps,
  memoryListFilterSchema,
  memoryScope,
  memoryWriteDeps,
  metaReviewAnnotationSchema,
  metaReviewInvalidationSchema,
  moveMemoryBranchByMetaReview,
  moveMemoryByMetaReview,
  proposeMemoryChange,
  pullMemoryBranches,
  pullMemoryList,
  pullMemoryProposals,
  readMemory,
  readMemoryEntries,
  recordKnowledge,
  repairMoveBranchBack,
  repairReplace,
  repairRestore,
  routingPrecedents,
  SOURCE_KIND_MEANINGS,
  searchMemory,
  searchMemoryEntries,
} from "./memory.js";
import { injectedMaterial, type MetaReviewSubject, PROMOTION_RULE, TIER_DEFINITION_RULE } from "./meta-review.js";
import type { ProcessContainers } from "./process-container.js";
import { callUpstreamTool, listUpstreamTools, type ProxiedEndpoint, type ProxiedGrant, proxiedMcpSurface, READ_NEXT_TOOL, readRestOfResponse, stopFaultyProxiedServer } from "./proxied-mcp.js";
import { quarantineAgent } from "./quarantine.js";
import {
  type AuthorityProfile,
  type GitHubOperation,
  type Harness,
  isUnresolvableAgentError,
  ownEntry,
  type ProxiedServerDefinition,
  type RosterAgent,
} from "./registry.js";
import { requiredTextSchema } from "./required-text-schema.js";
import { nextDescription, packItems, readPosition } from "./response-budget.js";
import { completeRca, joinMaterialRows, materialStop, proposeFromMaterial, rcaMaterial, rcaMaterialRows, stopMaterialActions } from "./retrospective.js";
import { type EffectiveAuthority, effectiveAuthority, roleOfTask } from "./role.js";
import { completeRoutingReview, listAllocations, listRoutingCells, listRoutingShadow, proposeRoutingChange, readRoutingSettings } from "./routing-review.js";
import type { TaskExecutionCandidates } from "./scheduler.js";
import { COMMITS_NULL } from "./session-commits.js";
import type { Slot } from "./slot.js";
import { createStatelessMcpRouter, wrapEveryVerb } from "./stateless-mcp.js";
import type { SubagentCount } from "./subagent-ledger.js";
import { type EndingLog, endingLogShape, ITEMS_TO_ANSWER, type ItemToAnswer, logTextSchema, TASK_LOG_VERBS, type TaskLogVerb, taskLogShape } from "./task-log.js";
import { describeRows } from "./task-log-rows.js";
import { type BoardVerbs, boardVerbsOf } from "./task-verbs.js";
import {
  assertEndingLog,
  assertPosable,
  assertTargetsRunnable,
  assigneeNeedsApproval,
  auditedPosedEventId,
  breachedRepairFindings,
  carriesReadOnly,
  completeAudit,
  completeInterview,
  completeTask,
  completionOutsideHistory,
  continueDecomposition,
  declarePremiseBreach,
  decomposeTask,
  escalateTask,
  evidenceHistoryRows,
  findingsToAnswer,
  firstCallMade,
  getTask,
  type HistoryRow,
  HUMAN_ROSTER_AGENT,
  inInterviewRoomTree,
  interviewFields,
  interviewTargets,
  isRca,
  isRepairType,
  issueRepoOf,
  itemsToAnswerOf,
  joinHistory,
  listExaminees,
  logDecision,
  metaReviewSubjectOf,
  parentOrOrigin,
  posedProbe,
  poseProbe,
  REPAIR_NOTICES,
  recordTaskLog,
  repairDecomposition,
  reportBrokenProbe,
  resolverMarkOf,
  resolveTaskAgent,
  reviewLogRules,
  sessionNotes,
  sessionReadCheckoutOf,
  sessionRealEnvironmentCheckout,
  type Task,
  type TaskType,
  taskCheckoutPath,
  taskHistoryRows,
  type Unstored,
  writeNote,
  writesTaskLog,
} from "./tasks.js";
import { markTeardown, redecomposeStoppingResolver, runTeardown, type TeardownDeps, teardownStep } from "./teardown.js";
import { readTiers } from "./tier.js";
import { tryRead } from "./unattended-failure.js";
import { reclaimIntoTeardown, registerFailureAndMarkTeardown, type StopSession } from "./watchdog.js";
import { type WorkProcess, workProcesses } from "./work-processes.js";
import { WorkerTreeGitTimeoutError } from "./worker-tree-git-timeout.js";
import {
  buildWorkspaceResolver,
  commitRoomCopy,
  commitSubjects,
  completionTreeGateApplies,
  lineageTipForChildren,
  prepareConflictHandoff,
  RoomCopyDeclarationError,
  RoomCopyGitlinkError,
  RoomCopyStrictError,
  type RunPlace,
  resolveUnlessDrifted,
  resolveWorkspacesBaseDir,
  runPlaceReadPaths,
  TASK_RETRY,
  type TaskCheckoutPlace,
  taskCheckoutCommit,
  taskRunPlace,
  taskRunPlaceForBoard,
  UnknownWorkspaceError,
  type WorkspaceConfig,
} from "./workspace.js";

/** ADR 0015 (2026-08-21 addendum) / issue #415: the board-language rule lives
 *  on each board-write verb's own description, not in the worker's system
 *  prompt — a front-loaded instruction was losing to a task's own non-English
 *  payload by the time the worker reached these verbs. */
export const BOARD_WRITE_LANGUAGE_RULE =
  "Write in English even when the task's own text is in another language; " +
  "human-authored text you quote stays in its original language.";

/** 枝の一覧(ADR 0122 追記 #1209): meta-review と管理MCP が同じ説明を載せる。 */
export const MEMORY_BRANCHES_DESCRIPTION =
  "List every branch of the board's memory in tree order: its path, the Definitions at that path (id, scope, text), and the scopes " +
  "that hold approved entries at or under it (null = the whole board). A whole-board Definition defines the branch for every scope; " +
  "a branch is undefined for a scope that holds entries under it and has neither its own Definition there nor a whole-board one. " +
  "Candidates and invalidated entries make no branch.";

/** ADR 0109 決定6: 最終 verb の返り値に置く終了の指示。**送達であって保証ではない**
 *  —— 不変条件は attribution の門・完了経路の検査・強制回収が持ち、この一文が守るのは
 *  トークンだけである(締めのターンだけは機械で殺せないことが実測で確定している)。 */
const SESSION_OVER_NOTICE =
  "Session over. End your turn now: no further tool calls, no file edits, no closing " +
  "summary. Nothing reads anything you produce after this point, and the board is " +
  "waiting for this session's processes to exit before it releases the workspace.";

const FINAL_VERB_SENTENCE = "Unless the board refuses this call, it ends this session.";
const SECOND_CALL_SENTENCE = "Unless the board refuses it, the second call ends this session.";

/** 作業記録を書いて終える verb の説明が共有する、2回の呼び出しの文(ADR 0551 決定3)。1回目は verb を問わず session に1回。 */
const FIRST_CALL_SENTENCES =
  "The first call a session makes to any verb that ends it does not end the session and records nothing: make it with no arguments, and it returns your notes in time order and " +
  "the items to answer. Then call this verb with the task log. ";
const TEXT_LIMIT_SENTENCE = "Each text field of the task log holds one thing and takes at most 200 characters; the board refuses a longer one and names it. ";
const NOTES_NEXT_DESCRIPTION = "The next string from a previous response of this verb; pass it alone. It reads the rest of your notes and does not count as the second call.";

/** 後始末に入った session からの以降の呼び出しに返すもの(ADR 0109 決定6)。失敗として
 *  読ませると別の手を試されるので、`SESSION_OVER_NOTICE` と同じことを言わせる。 */
const SESSION_OVER_TOOL_ERROR =
  "this session is over; stop and end your turn — no further tool calls, no file edits, " +
  "no closing summary. Nothing reads anything you produce after this point.";

/** What `state_reason` means, in both issue reads' descriptions (#4828). */
const STATE_REASON_DESCRIPTION =
  "state_reason is completed, not_planned or duplicate for a closed issue, and null for an open one or for a closed one GitHub recorded no reason for. ";

export interface McpDeps {
  db: Db;
  slot: Slot;
  clock: Clock;
  /** 再分解の範囲と一緒に倒れる走っている解き手の session を盤面が止める口(ADR 0492 決定8)。Absent → 止められず、その再分解は拒まれる。 */
  stopSession?: StopSession;
  /** 盤面側 supervisor(ADR 0099 決定2)。最終 verb の着地後、後始末はこの
   *  **回収済み観測**の後ろでしか走らない(ADR 0109 決定1)。Absent → 容器を
   *  持たない盤面なので、観測は即座に解決したものとして扱う。 */
  containers?: ProcessContainers;
  /** session ごとの盤面の sandbox(ADR 0556)。 */
  boardSandboxes: BoardSandboxes;
  /** ADR 0452 決定3: Harness ごとの、session の台帳から走っている subagent を読む口。台帳を持つ Harness の session は、口が無ければ
   *  確かめられないので回収される。 */
  subagentLedgers?: Partial<Record<Harness, (taskId: string, sessionId: number) => SubagentCount>>;
  pollNow: () => void;
  workspace?: WorkspaceConfig;
  workspacesDir?: string;
  /** Resolves a task's execution workspace against the registry (issue #26 /
   *  ADR 0009), read fresh every call. Absent → every task releases against
   *  the board's single fixed `workspace` (pre-#26 behavior). */
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** A workspace's entry in the registry commit recorded at spawn (ADR 0453 決定4). Absent → no registry configured. */
  workspaceEntryAt?: CompletionDeclarationDeps["workspaceEntryAt"];
  /** ADR 0442 決定1: what the teardown a verb starts resolves its place through —— the board's own read, which raises the registry's stop. A
   *  verb never reads through it. Absent → `resolveWorkspace`. */
  teardownResolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** The GitHub-facing seam (issue #19): a work task's completion is promoted
   *  to a PR through here. Absent → no PR is ever opened (e.g. a workspaceless
   *  board). */
  github?: GitHubClient;
  /** The board's GitHub identity (ADR 0093) for completion-time workspace refresh. */
  githubAuth?: GitHubAuth;
  /** 盤面の家の識別子(ADR 0436 決定3): 後始末の解放が名前の場所へ運ぶ前に所属の印を照らす。 */
  boardHomeId?: string;
  /** watchdog の `heldForContainment`(ADR 0099 決定3)。梯子の底で保留されている
   *  session の後始末は、遅れて届いた回収済み観測ではなく確認回答だけが進める。
   *  Absent → watchdog を持たない盤面(梯子そのものが無い)。 */
  heldForContainment?: (taskId: string) => boolean;
  /** This board's one configured worker's authority profile (issue #11).
   *  Absent → assignable_to is unrestricted.
   *  Superseded by `resolveAuthority` below when both are given. */
  authority?: AuthorityProfile;
  /** Resolves the executing task's own agent's authority profile (ADR 0012 /
   *  issue #36), read fresh every call from the attributed agent — the task's
   *  `assignee`, else the type-aware pointer (`attributedActorId`: the board's default
   *  agent for work, the Auditor for a review, the Interviewer for an Interview root)
   *  — the delegation-aware successor to the
   *  single fixed `authority` above, which every task shared regardless of
   *  who it was actually assigned to. Absent → falls back to `authority`. */
  resolveAuthority?: (assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined;
  /** The board's default agent name (ADR 0012 / issue #36): every MCP call is
   *  attributed to a real agent session (never human — that's the separate
   *  /answer route), so a task's unspecified (null) `assignee` resolves here,
   *  not to `HUMAN_ACTOR_ID`. Required: no default actor (ADR 0194). */
  defaultAgentName: string;
  /** The board's Auditor pointer (GLOSSARY.md / issue #15 layer 2), same shape
   *  as `defaultAgentName` above — the fallback a `review` task's unset
   *  `assignee` attributes to instead (issue #42), never `defaultAgentName`.
   *  Absent → `DEFAULT_AUDITOR_NAME` (the pointer always resolves —
   *  GLOSSARY.md's Auditor). */
  auditorName?: string;
  /** Interview の root の空の assignee が解決する先(ADR 0269 決定2)。Absent → `DEFAULT_INTERVIEWER_NAME`。 */
  interviewerName?: string;
  /** Whether an agent name is currently registered (ADR 0012 / issue #36),
   *  read fresh against the registry — used to reject a decompose child's
   *  unknown assignee outright (the registering agent's own mistake, same
   *  treatment as an unknown placement workspace). Absent → no registry
   *  configured, so any assignee name is accepted, same as the workspace
   *  check's fallback. */
  agentRegistered?: (name: string) => boolean;
  /** Whether a name resolves to the built-in agent right now (ADR 0228): a
   *  decompose child assigned to it is rejected outright like an unknown name.
   *  Absent → no registry configured. */
  resolvesToBuiltIn?: (name: string) => boolean;
  /** Whether a root placement targets a protected workspace, read fresh
   *  against the registry so its approval question names that protection
   *  (ADR 0377 決定5 / ADR 0384 決定3). */
  isProtectedWorkspace?: (name: string) => boolean;
  /** The pull half of the roster (issue #43 / ADR 0014): every registry
   *  agent's name + description, read fresh against the registry every call
   *  (same pattern as `agentRegistered`) — `list_agents` marks each one
   *  direct/needs-approval against the caller's own `assignable_to` via the
   *  same `assigneeNeedsApproval` decompose enforces, plus a fixed `human`
   *  line (GLOSSARY.md's Roster: human is delegable but carries no registry
   *  definition). Absent → no registry configured, so `list_agents` reports
   *  only the fixed `human` line. */
  listAgents?: () => RosterAgent[];
  /** registry の agent 一覧(issue #920): routing meta-review の tier の提案、`complete_task` の指示の保守役の名前(ADR 0448 決定3)、
   *  GitHub の操作の要求(ADR 0450 決定4、単位は ADR 0495 決定2)が agent の定義を読む。Absent → registry の無い盤面。 */
  agentAdmin?: Partial<Pick<AgentAdmin, "list">>;
  /** pickup と同じ候補の口(ADR 0110 決定3): 出題と Interview の登録が対象の走れる候補を確かめる(ADR 0253 決定3)。Absent → 確かめない。 */
  taskExecutionCandidates?: TaskExecutionCandidates;
  /** ADR 0331 決定8: 開いている Worker MCP の probe の id(`?probe=`)。Absent → probe の扉は閉じている。 */
  probeIds?: ReadonlySet<string>;
  /** registry の代理サーバの定義(ADR 0327 決定4)。Absent → registry の無い盤面で、代理の扉は何も出さない。 */
  proxiedServers?: () => Record<string, ProxiedServerDefinition>;
  /** この盤面の上流の URL と資格情報(ADR 0327 決定4)。呼ぶたびに読み直す。Absent → どのサーバも未設定。 */
  proxiedEndpoints?: () => Record<string, ProxiedEndpoint>;
}

type ActorDeps = Pick<McpDeps, "defaultAgentName" | "auditorName" | "interviewerName">;
type ProfileDeps = ActorDeps & Pick<McpDeps, "resolveAuthority" | "authority">;
type GitHubVerbDeps = ProfileDeps & Pick<McpDeps, "db" | "agentAdmin" | "resolveWorkspace" | "workspace" | "github">;

/** Every MCP call is attributed to a real agent session (never human — that's
 *  the separate /answer route), so an unspecified (null) assignee resolves to
 *  the board's default agent, not `HUMAN_ACTOR_ID` (ADR 0012 / issue #36) —
 *  made type-aware for `review` tasks (issue #42 / GLOSSARY.md's Auditor): a
 *  review task's unset assignee attributes to the Auditor pointer instead —
 *  or, for an Interview root, to the Interviewer pointer (ADR 0269 決定2) —
 *  neither of which is ever unset (each falls back to its `DEFAULT_*`). */
function attributedActorId(deps: ActorDeps, task: Task): string {
  return resolveTaskAgent(
    task,
    deps.defaultAgentName,
    deps.auditorName ?? DEFAULT_AUDITOR_NAME,
    deps.interviewerName ?? DEFAULT_INTERVIEWER_NAME,
  );
}

/** The authority governing this task: the executor's own profile — `resolveAuthority`
 *  read fresh against the attributed agent when configured (ADR 0012 / issue #36), else the
 *  board's single fixed `authority` (pre-#36 shape, and still today's shape for a board with
 *  no registry-backed resolver at all) — intersected per field with the task's role
 *  (ADR 0450 決定5: a review's `assignable_to` stays empty whoever executes it, ADR 0013).
 *  An executor the registry no longer resolves quarantines the agent name and refuses the
 *  verb with a domain error — neither unrestricted nor narrowest is guessed, and the slot
 *  stays (ADR 0224). */
function attributedAuthorityOrQuarantine(deps: McpDeps, task: Task): EffectiveAuthority {
  return effectiveAuthority(attributedProfileOrQuarantine(deps, task), roleOfTask(deps.db, task));
}

/** 帰属する agent の profile(`attributedAuthorityOrQuarantine` の役の交わりの前の値)。registry が解けない executor は同じく quarantine して拒む。 */
function attributedProfileOrQuarantine(deps: McpDeps, task: Task): AuthorityProfile | undefined {
  try {
    // 空の assignee の review / Interview は Auditor / Interviewer の profile を引く(issue #42 / ADR 0269 決定2 —— resolveAuthority の既定は既定 agent)
    return attributedProfile(deps, task);
  } catch (err) {
    if (!isUnresolvableAgentError(err)) throw err;
    quarantineAgent(deps.db, err.agentName, err, deps.clock.now());
    throw new DomainError(
      `the registry cannot resolve agent ${err.agentName}'s definition; ` +
        "the board has asked a human to repair the registry, and this call was not applied." +
        (resolverMarkOf(deps.db, task.id) ? "" : " You do not need to escalate about this."),
    );
  }
}

/** この読み手の spawn の文面に Roster 節があるか(board-prose の rosterOf)。材料が読めなければ節なしと読む(surfacedGitHubOperations と同じく
 *  並べる要求そのものは落とさない)。 */
function hasRosterSection(deps: McpDeps, task: Task | undefined): boolean {
  if (!task || task.type === "question") return false;
  try {
    const agents = Object.fromEntries((deps.listAgents?.() ?? []).map((agent) => [agent.name, agent]));
    return rosterOf(deps.db, task, agents, attributedProfile(deps, task)) !== undefined;
  } catch {
    return false;
  }
}

/** この読み手の spawn の注入に Memory 節があるか(memory.ts の injectsMemoryIndex —— spawn の buildMemoryInjection と同じ引数: task の走る
 *  workspace の宣言と帰属する agent)。材料が読めなければ節なしと読む(hasRosterSection と同じ)。 */
function hasMemorySection(deps: McpDeps, task: Task | undefined): boolean {
  if (!task || task.type === "question") return false;
  try {
    const workspace = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)?.(task.workspace) ?? null;
    return injectsMemoryIndex(deps.db, task, workspace, attributedActorId(deps, task));
  } catch {
    return false;
  }
}

/** 帰属する agent の profile —— `resolveAuthority` があればそれ、無ければ盤面の固定の `authority`(`taskEffectiveAuthority` と同じ引き方)。 */
function attributedProfile(deps: ProfileDeps, task: Task): AuthorityProfile | undefined {
  return deps.resolveAuthority?.(attributedActorId(deps, task), task.type) ?? deps.authority;
}

/** 帰属する agent の、registry の今の定義。registry の無い盤面には無い。 */
const attributedAgent = (deps: ActorDeps & Pick<McpDeps, "agentAdmin">, task: Task) => {
  const attributed = attributedActorId(deps, task);
  return deps.agentAdmin?.list?.().find((view) => view.name === attributed);
};

/** GitHub の verb の面の材料: 帰属する agent の定義の要求と profile(ADR 0450 決定4)、task の workspace の宣言と盤面の GitHub 身元 —— client の有無で、
 *  本番は身元があるときだけ client を組む(ADR 0450 決定2)。書き込みの帰属に名指す、session が帰属する agent の名前と icon も同じ読みから取る。 */
function githubVerbInputs(deps: GitHubVerbDeps, task: Task, profile: AuthorityProfile | undefined): GitHubVerbCallInputs {
  const agent = attributedAgent(deps, task);
  return {
    requested: agent?.githubOperations,
    author: { name: attributedActorId(deps, task), ...(agent?.icon !== undefined && { icon: agent.icon }) },
    profile,
    workspace: buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)?.(task.workspace),
    identity: deps.github !== undefined,
  };
}

/** MCP の要求の body が、tool の一覧を求めるかと、名指して呼ぶ tool の名前。 */
function requestedTools(body: unknown): { lists: boolean; called: unknown[] } {
  const messages = [body].flat() as Array<{ method?: unknown; params?: { name?: unknown } } | null | undefined>;
  return {
    lists: messages.some((message) => message?.method === "tools/list"),
    called: messages.flatMap((message) => (message?.method === "tools/call" ? [message.params?.name] : [])),
  };
}

/** 要求に応じて verb に登録する GitHub の操作(verb の欄と説明文はここから作る、ADR 0495 決定2)。`tools/list` は開いた操作だけを並べ、材料が読めなければ何も並べない(並べる要求そのものは落とさない)。
 *  `tools/call` は名指された verb の操作を面に依らず
 *  すべて登録し、handler の床が拒否・記録・回収を決める —— 「知らない tool」で落とさない。他の verb の要求では材料を読まない。 */
function registeredGitHubOperations(deps: McpDeps, taskId: string, body: unknown): GitHubOperation[] {
  const { lists, called } = requestedTools(body);
  const listed = lists ? surfacedGitHubOperations(deps, getTask(deps.db, taskId)) : [];
  return [...new Set([...listed, ...called.filter(isGitHubVerb).flatMap((verb) => GITHUB_VERB_OPERATIONS[verb])])];
}

/** 帰属する agent の定義が盤面の sandbox を許すか(ADR 0556 決定6)。 */
const permitsBoardSandbox = (deps: McpDeps, task: Task): true | undefined => attributedAgent(deps, task)?.boardSandbox;

/** この session の面に出る盤面の sandbox の verb: spawn が記録したもの —— pickup の検査が使えると答えたものだけで、記録が無ければ1つも無い
 *  (ADR 0556 決定3)—— のうち、今の定義と役がまだ開くもの。 */
function surfacedBoardSandboxVerbs(deps: McpDeps, task: Task): readonly BoardSandboxVerb[] {
  const checked = pickupSpawn(deps.db, task.id)?.payload.board_sandbox_verbs ?? [];
  return checked.length === 0 ? [] : boardSandboxVerbsOf(deps.db, task, permitsBoardSandbox(deps, task)).filter((verb) => checked.includes(verb));
}

/** 要求に応じて登録する盤面の sandbox の verb。`registeredGitHubOperations` と同じ分け方: `tools/list` は面に出るものだけを、`tools/call` は名指された
 *  verb を面に依らず登録し、拒否と記録は handler の床が決める。 */
function registeredBoardSandboxVerbs(deps: McpDeps, taskId: string, body: unknown): ReadonlySet<BoardSandboxVerb> {
  const { lists, called } = requestedTools(body);
  const task = lists ? getTask(deps.db, taskId) : undefined;
  const listed = tryRead("verbSurface", () => (!task || task.type === "question" ? [] : surfacedBoardSandboxVerbs(deps, task)));
  return new Set([...(listed.ok ? listed.value : []), ...called.filter(isBoardSandboxVerb)]);
}

/** その task の worker の床のうち、盤面の sandbox の材料になるもの(ADR 0556 決定2)—— 走る場所と読む場所は spawn と同じ引き方。許可リストは、worker の床と
 *  同じく spawn の時点のもの(記録した registry の commit のエントリ)—— 今の registry を読むと、走っている間に足したドメインが worker の床を越えて届く。
 *  プログラムの verb が面に出ない session(決定6)には checkout も読む場所も渡さない: ブラウザはどちらも要らない。 */
function workerFloorOf(deps: McpDeps, task: Task): WorkerFloor {
  const workspace = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)?.(task.workspace);
  if (!workspace) throw new DomainError("this board has no workspace, so it cannot make a board sandbox");
  const place = taskRunPlace(deps.db, task, workspace);
  const commit = pickupSpawn(deps.db, task.id)?.payload.registry_commit;
  const declared = commit !== undefined && deps.workspaceEntryAt ? deps.workspaceEntryAt(commit, workspace.name) : workspace;
  const visible = surfacedBoardSandboxVerbs(deps, task).some(isProgramVerb) ? { checkout: realpathSync(place.path), readPaths: runPlaceReadPaths(place) } : { readPaths: [] };
  return { taskType: task.type, ...visible, allowedDomains: declared?.allowed_domains ?? [] };
}

/** union の全員を満たす型。 */
type AllOf<U> = (U extends unknown ? (member: U) => void : never) extends (all: infer All) => void ? All : never;

/** GitHub の verb の説明文と欄を、開いた操作の部品だけから作る(ADR 0495 決定2)。欄の型は全操作の分 —— `tools/call` は verb の操作をすべて
 *  登録するので、handler に届く引数はこの型で検査済みである。 */
function githubToolConfig<V extends GitHubVerb, P extends Record<(typeof GITHUB_VERB_OPERATIONS)[V][number], { description: string; inputSchema: z.ZodRawShape }>>(
  verb: V,
  open: readonly GitHubOperation[],
  parts: P,
): { description: string; inputSchema: AllOf<P[keyof P]["inputSchema"]> } {
  const opened = (GITHUB_VERB_OPERATIONS[verb] as readonly (typeof GITHUB_VERB_OPERATIONS)[V][number][]).filter((operation) => open.includes(operation)).map((operation) => parts[operation]);
  return { description: opened.map((part) => part.description).join(" "), inputSchema: Object.assign({}, ...opened.map((part) => part.inputSchema)) };
}

/** Whose text each edit scope reaches, as the verbs' descriptions say it (ADR 0495 決定2・3). */
const EDIT_SCOPE_WRITERS = { session: "this session", task: "this task", agent: "you, in any task", any: "anyone" };

/** ADR 0451 決定4: pickup uses the same surface as tools/list, limited to the repo of the issue it is showing. */
export function surfacedGitHubOperations(deps: GitHubVerbDeps, task: Task | undefined, issueRepo?: string): GitHubOperation[] {
  if (!task || task.type === "question") return [];
  const surface = tryRead("verbSurface", () => {
    const inputs = githubVerbInputs(deps, task, attributedProfile(deps, task));
    if (issueRepo !== undefined && (!inputs.workspace || issueRepoOf(inputs.workspace) !== issueRepo)) return [];
    return githubVerbSurface(deps.db, task, inputs).operations;
  });
  return surface.ok ? surface.value : [];
}

/** 読み手へ出す口(ADR 0220): 解決を通っていない行は型で拒む。 */
export function toolResult<T>(payload: Unstored<T>) {
  // biome-ignore lint/plugin: the typed exit itself (ADR 0220)
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

/** 本文に画像を1枚添えた応答。`png` は base64。 */
function imageResult(payload: object, png: string) {
  // biome-ignore lint/plugin: the typed exit for an image (ADR 0220): the text beside it goes through toolResult
  return { content: [...toolResult<unknown>(payload).content, { type: "image" as const, data: png, mimeType: "image/png" }] };
}

export function toolError(message: string) {
  // biome-ignore lint/plugin: the error exit, which carries only a string (ADR 0220)
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Resolve the caller's ?task= attribution against the slot; every agent-facing
 *  verb goes through this (also rejects stray calls from stale killed processes). `sessionId` を渡すと、枠の session も
 *  それのままであることを求める(待ちを挟んだ verb が、同じ task の次の session に着地しない)。 */
function resolveAttributedTask(
  deps: McpDeps,
  attributedTaskId: string | null,
  sessionId?: number | null,
): { task: Task } | { error: string } {
  if (attributedTaskId === null || attributedTaskId !== deps.slot.currentTaskId || (sessionId !== undefined && sessionId !== deps.slot.currentSessionId)) {
    return { error: "call is not attributed to the current slot task" };
  }
  // ADR 0109 決定2/6: 最終 verb が着地した session は、枠こそ握っているが盤面には
  // もう触れない —— 読取(`get_current_task`)も含めて全部ここで拒む。門が閉じるのは
  // verb の**着地の後**なので、最初の解放系 verb 自身はここに掛からない。
  if (deps.slot.inTeardown) return { error: SESSION_OVER_TOOL_ERROR };
  const task = getTask(deps.db, attributedTaskId);
  if (!task) return { error: "current task not found" };
  return { task };
}

/** The shape every Worker MCP verb shares: `runAttributed` around the domain verb, whose return value becomes the tool result. */
export const runVerb = <R>(
  deps: McpDeps,
  attributedTaskId: string | null,
  name: string,
  verb: (task: Task) => Unstored<R> | Promise<Unstored<R>>,
) => runAttributed(deps, attributedTaskId, name, async (task) => toolResult<unknown>(await verb(task)));

/** Resolve attribution, run `respond`, hand a DomainError back as a tool error. ADR 0442 決定3・4: every other throw is a failure the agent
 *  cannot fix, and this is the one place that reclaims the session for it — after any transaction of the call has rolled back, once per
 *  session, with a failure question naming the call `name`. `respond` builds the tool result itself: the proxied MCP returns the
 *  upstream's, cut into pieces when it is over the response budget. */
async function runAttributed(
  deps: McpDeps,
  attributedTaskId: string | null,
  name: string,
  respond: (task: Task) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const resolved = resolveAttributedTask(deps, attributedTaskId);
  if ("error" in resolved) return toolError(resolved.error);
  const sessionId = deps.slot.currentSessionId!;
  try {
    return await respond(resolved.task);
  } catch (err) {
    return toolError((err instanceof DomainError ? err : reclaimUnfixable(deps, resolved.task, sessionId, name, err)).message);
  }
}

/** 完了の門(ADR 0350 決定1)の、verb が持つ側: 走る場所を導いて `gateWorkerCompletion` に渡し、失敗を拒否か回収に分ける(ADR 0539 決定2・4)。
 *  tip を何でどの順に判じるかは `acceptWorkerTip` が持ち(決定1)、書いた後の判定と記録の順は門の module が持つ(決定2)。
 *  拒否は完了記録の拒否と同じ domain error —— 拒否ではセッション・slot・タスクツリーは動かず、worker は直して呼び直せる。
 *  worker に直せない失敗はそのまま投げ、runner が session を回収する(ADR 0442 決定3)。
 *  返すのは門が検査した走る場所(後始末が解放する)と、完了を記録する関数。門の掛からない完了は undefined。 */
function completionGatedPlace(deps: McpDeps, task: Task, declaration: CompletionDeclaration): { workspace: TaskCheckoutPlace; record: RecordCompletion } | undefined {
  if (!completionTreeGateApplies(task)) return undefined;
  // ADR 0424 決定1・2: worker に直せる失敗(拒否の domain error、読めない task の checkout)だけを拒む —— 名前の場所の側・写しの host・動いた
  // task/<id>・registry から消えた workspace・開いていない走る場所は直せないので、runner へ投げる
  let workspace: TaskCheckoutPlace | undefined;
  try {
    // 門が記録へ書く走る場所(task の checkout、ADR 0356 決定1)。workspace はタスク自身のもの(issue #26 / ADR 0009 —— 盤面の既定では
    // ない)。受験者の名前の場所は面接室で、実環境の名前を解かない(ADR 0363 決定1〜3 の Status 追記)
    workspace = taskRunPlaceForBoard(deps.db, task, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace));
    if (!workspace) return undefined;
    const maintainers = () => maintainerNames(deps.agentAdmin?.list?.() ?? []);
    return { workspace, record: gateWorkerCompletion(deps.db, workspace, task, attributedActorId(deps, task), () => deps.clock.now(), maintainers, declaration) };
  } catch (err) {
    if (workspace && err instanceof WorkerTreeGitTimeoutError) throw forceReclaimOnWorkerTreeTimeout(deps, task, workspace, err);
    // worker の repo が読めないのは worker が直せる —— 拒んで session を続ける(読めない checkout の文は pose_probe と同じ形)。view の
    // status の失敗も拒むが、直す先は task branch でなく worktree
    if (err instanceof CheckoutUnreadableError || err instanceof WorktreeStatusError) {
      const [why, fix] = err instanceof WorktreeStatusError
        ? [`the board cannot read the worktree of your task checkout: ${err.message}`, "Fix the worktree"]
        : [err.message, "Restore your task branch"];
      const exit = resolverMarkOf(deps.db, task.id) ? "." : ", or escalate.";
      throw new DomainError(`${why} — the board cannot check your task checkout, so the task is not completed. ${fix} and call complete_task again${exit}`);
    }
    throw err;
  }
}

/** ADR 0357 決定2: 門で盤面の git が上限に達したら、拒まずに session を強制回収で決着させる —— 拒めば worker
 *  は verb を繰り返して凍結を起こし直せる。failure question と後始末の印を1つの transaction で書き、強制回収の回収済み観測に
 *  後始末を繋ぐ(ADR 0331 決定6 の畳み方)。資源の停止は登録しない。worker への tool error は付随で、session はもう終わっている。
 *  出題の写しが root の worktree を読む手も同じ扱い(#3031 の決定)。ADR 0423 決定6: 文は止まった手を示し、原因は断定しない。 */
function forceReclaimOnWorkerTreeTimeout(deps: McpDeps, task: Task, workspace: RunPlace, err: WorkerTreeGitTimeoutError, at = "at the completion gate"): DomainError {
  return reclaimSession(
    deps,
    task,
    deps.slot.currentSessionId!,
    `${err.message}: ${task.title}`,
    `${err.message} ${at}, so the board ended this session.`,
    workspace,
  );
}

/** ADR 0424 決定2・3: agent に直せない失敗は拒まず、盤面が見た失敗の文を載せた failure question を登録して session を回収する。呼ぶのは
 *  `runAttributed` の1か所(ADR 0442 決定3)。資源の停止は登録しない —— 観測者は後始末で、解放する場所も後始末が自分で解く(ADR 0363 決定2)。
 *  ADR 0477 決定3・6: 写しの上限超過だけは task の失敗でなく session の取り分の当たり —— 盤面の帳簿に載せて回収し、停止は exit の決定が立てる。 */
function reclaimUnfixable(deps: McpDeps, task: Task, sessionId: number, verb: string, err: unknown): DomainError {
  if (err instanceof CopyOverLimitError && deps.containers) {
    deps.containers.reportAllotmentHit(String(sessionId), { unit: "worker_session", resource: "tip", amount: err.limit });
    return new DomainError(SESSION_OVER_TOOL_ERROR);
  }
  return reclaimSession(
    deps,
    task,
    sessionId,
    `${verb} failed: ${task.title}`,
    `${verb} hit a failure this task cannot fix, so the board ended this session. The failure: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/** 拒否として投げられた失敗のうち、この verb では worker に直せないもの —— `DomainError` でない失敗にして、runner に回収させる(ADR 0424 決定2)。 */
const unfixable = (err: DomainError) => new Error(err.message, { cause: err });

function runCommitMemoryWrite<R>(
  deps: McpDeps,
  taskId: string | null,
  verb: "record_knowledge" | "replace_memory",
  write: (task: Task, memory: MemoryWriteDeps) => Unstored<R>,
) {
  return runVerb(deps, taskId, verb, (task) => {
    let checkout: TaskCheckoutPlace | undefined;
    const memory = memoryWriteDeps(currentDeclarations(deps), (workspace, prefix) => {
      if (workspace.name !== (task.workspace ?? deps.workspace?.name)) return undefined;
      const place = taskRunPlaceForBoard(deps.db, task, () => workspace);
      if (place.namedPlace.path !== workspace.path) return undefined;
      checkout = place;
      return taskCheckoutCommit(place, task.id, prefix);
    });
    try {
      return write(task, memory);
    } catch (err) {
      if (checkout && err instanceof WorkerTreeGitTimeoutError) throw forceReclaimOnWorkerTreeTimeout(deps, task, checkout, err, `while verifying a commit source for ${verb}`);
      if (err instanceof CheckoutUnreadableError) {
        throw new DomainError(`${err.message} — restore your task branch and call ${verb} again, or cite a board event.`);
      }
      throw err;
    }
  });
}

/** ADR 0424 決定2: 盤面に材料の注入の記録が無い meta-review は worker に直せない。domain の完了は同じ検査で拒むまま(ADR 0278 追記4)で、
 *  verb でだけ回収に替える。 */
function assertMaterialInjected(deps: McpDeps, task: Task, subject: MetaReviewSubject): void {
  try {
    injectedMaterial(deps.db, task.id, subject);
  } catch (err) {
    throw err instanceof DomainError ? unfixable(err) : err;
  }
}

/** 回収の経路1本(時間切れと ADR 0424 の回収が共有する)。返すのは verb が投げる・返す「session は終わった」。ADR 0442 決定4: `sessionId` がもう
 *  後始末に入ったか枠を離れたか、取り分に当たって回収されていれば(記録は exit の決定が立てる停止、ADR 0477 決定6)、何も足さずにそれだけを返す。 */
function reclaimSession(deps: McpDeps, task: Task, sessionId: number, title: string, reason: string, workspace?: RunPlace): DomainError {
  if (!deps.slot.inTeardown && deps.slot.currentSessionId === sessionId && !deps.containers?.observeAllotmentHit(String(sessionId))) {
    registerFailureAndMarkTeardown(deps.db, task, title, reason, deps.clock.now(), TASK_RETRY + withDefinitions("If the board raises a kept-work question, the task does not resume until that question is answered.", "keptWork") + " ");
    reclaimIntoTeardown(teardownDeps(deps), deps.containers, task.id, sessionId, workspace && placeForTeardown(deps, workspace));
  }
  return new DomainError(SESSION_OVER_TOOL_ERROR);
}

/** ADR 0442 決定1: 門が検査した場所を後始末へ渡す形。覚えた repo の確かめは registry を読み直すので、verb の読みを後始末の読みに替える。 */
function placeForTeardown(deps: McpDeps, place: RunPlace): RunPlace {
  const resolve = deps.teardownResolveWorkspace;
  if (!resolve || !place.namedPlace?.checkRememberedRepo) return place;
  return { ...place, namedPlace: { ...place.namedPlace, checkRememberedRepo: (at) => resolve(at.name).checkRememberedRepo?.(at) ?? at } };
}

function teardownDeps(deps: McpDeps): TeardownDeps {
  return {
    db: deps.db,
    clock: deps.clock,
    slot: deps.slot,
    // ADR 0442 決定1: 後始末は registry の観測者 —— verb から始まっても、止まりを立てる読みで解く
    resolve: buildWorkspaceResolver(deps.teardownResolveWorkspace ?? deps.resolveWorkspace, deps.workspace),
    githubAuth: deps.githubAuth,
    boardHomeId: deps.boardHomeId,
    heldForContainment: deps.heldForContainment,
    pollNow: deps.pollNow,
  };
}

/** ADR 0452 決定2: 走っている作業が見えたときの短い待ち —— exit から容器が空くまでの一瞬を吸収する秒の桁。 */
const WORK_PROCESS_SETTLE_MS = 3_000;

/** 拒否文に載せるコマンドラインの長さと行数の上限。worker が起こしたものなので、応答を膨らませない。 */
const COMMAND_LINE_LIMIT = 300;
const COMMAND_LINES_LIMIT = 20;

/** 盤面が見た、まだ走っている作業と、止まっていると確かめられない subagent(ADR 0452 決定2・3 / ADR 0547 決定1)。拒否文の節ごとに1つで、
 *  空なら何も走っていない。材料は容器の作業の process と session の subagent の台帳。容器が無い・一覧が読めない・session の Harness の記録が無い・台帳が読めないのは worker に直せず、拒んでも
 *  門を通らない出口を指すだけなので、拒まずに投げる(runner が回収する、ADR 0424 決定2)。 */
function runningWork(deps: McpDeps, task: Task): string[] {
  const sessionId = deps.slot.currentSessionId!;
  // ADR 0477 決定3: 上限に届いた台帳は以後の subagent を数えない —— 当たった session はもう回収されていて、成果を記録しない
  if (deps.containers?.observeAllotmentHit(String(sessionId))) throw new DomainError(SESSION_OVER_TOOL_ERROR);
  const harness = pickupSpawn(deps.db, task.id)?.payload.harness;
  return [...runningProcesses(deps, sessionId, harness), ...runningSubagents(deps, task, sessionId, harness)];
}

function runningProcesses(deps: McpDeps, sessionId: number, harness: Harness | undefined): string[] {
  const listed = deps.containers?.processes(String(sessionId));
  if (listed === undefined) throw new Error(`the board has no container for session ${sessionId}, so it cannot check that no command is still running`);
  if (listed.length === 0) return [];
  if (!harness) throw new Error(`the board has no worker_spawned record for session ${sessionId}`);
  const processes = workProcesses(harness, listed);
  if (processes.length === 0) return [];
  const origin = ({ startedByChild }: WorkProcess) =>
    startedByChild === undefined ? "the board cannot tell whether you or a subagent started it" : startedByChild ? "started by a subagent" : "started by you";
  const line = (p: WorkProcess) => `- ${p.command.length > COMMAND_LINE_LIMIT ? `${p.command.slice(0, COMMAND_LINE_LIMIT)}…` : p.command} (${origin(p)})`;
  const more = processes.length - COMMAND_LINES_LIMIT;
  return [
    `Commands still running in this session's container:\n${processes.slice(0, COMMAND_LINES_LIMIT).map(line).join("\n")}${more > 0 ? `\n- and ${more} more` : ""}`,
  ];
}

/** ADR 0547 決定1: 盤面の verb にも同じ名前の `list_agents` があり、そちらを呼んでも門は開かない。 */
const CODEX_LIST_AGENTS = "`list_agents` from your own `collaboration` tools, without arguments (it lists your subagents; it is not the Tidepool verb of the same name)";
const UNCONFIRMED_SUBAGENTS = `The board cannot confirm that this session's subagents have stopped. Call ${CODEX_LIST_AGENTS} to show it.`;

/** 走っている subagent の節(ADR 0452 決定3)。台帳はどの Harness の session も持つ。`worker_spawned` の
 *  記録の無い session は worker を起こしていないので数えない。台帳の読み口の無い盤面は数えられないので回収する(容器の無い盤面と同じ)。
 *  数えられなかった Claude の台帳は、待っても開かないので門を通らない出口(escalate、解き手は hand_conflict_to_human)を名指す(ADR 0452 決定4
 *  とその Status 追記、#5541)。Codex の子は、`list_agents` を呼び直せば確かめられる(ADR 0547 決定4)。 */
function runningSubagents(deps: McpDeps, task: Task, sessionId: number, harness: Harness | undefined): string[] {
  if (!harness) return [];
  const count = deps.subagentLedgers?.[harness];
  if (!count) throw new Error(`the board has no ${harness} subagent ledger reader, so it cannot check that no subagent is still running`);
  const counted = count(task.id, sessionId);
  if ("closed" in counted) {
    const exit = resolverMarkOf(deps.db, task.id) ? "hand_conflict_to_human" : "escalate";
    return [`The board cannot count this session's subagents: it saw ${counted.closed}, so this check stays closed for the rest of the session. Call ${exit}.`];
  }
  if ("unconfirmed" in counted) return [UNCONFIRMED_SUBAGENTS];
  if ("listedRunning" in counted) {
    return [`Subagents still running in this session: ${counted.listedRunning.join(", ")}. Wait for them to finish or interrupt them, then call ${CODEX_LIST_AGENTS}.`];
  }
  return counted.running > 0 ? [`Subagents still running in this session: ${counted.running}. Wait for them to finish or interrupt them.`] : [];
}

const RESOLVER_EXIT =
  "If you cannot, or the board still cannot confirm that the work has stopped, commit the merge on your task branch and call hand_conflict_to_human. " +
  "In the analysis, say that the board could not confirm that the work had stopped, and if you finished resolving the merge, say that too.";

/** ADR 0452 決定2・4: 走っている作業の拒否。直し方を先に言い、盤面が見たものを後に名指す。解き手には escalate が無い(ADR 0482 決定11)ので、
 *  代わりの出口と、託した解決を受け取る人間に分析で伝えることを名指す(ADR 0452 の Status 追記、#5541)。
 *  subagent を確かめられないだけなら、もう止まっているかもしれないので「走っている」とも「待て」とも言わない。 */
const stillRunningRefusal = (verb: string, running: string[], resolver: boolean) => {
  const [seen, fix] = running.every((section) => section === UNCONFIRMED_SUBAGENTS)
    ? ["work may still be running", "Do what the next line says"]
    : ["work is still running", "Wait for it to finish or stop it"];
  return new DomainError(
    `${seen} in this session, so the board does not record it as finished. ` +
      `${fix}, then call ${verb} again. ${resolver ? RESOLVER_EXIT : "If you cannot, call escalate."}\n${running.join("\n")}`,
  );
};

type ReleasingVerbCall = [
  /** ADR 0452 決定1: 成果を記録する verb は true を、成果を主張しない verb は false を渡す。線は性質で引くので、解放系 verb
   *  ごとに必ず選ばせる(省略できない)。true の verb だけが、走っている作業の門を通る。 */
  recordsDeliverable: boolean,
  verb: (task: Task) => (actorId: string, now: Date) => object,
  gate?: (task: Task) => TaskCheckoutPlace | undefined,
];

/** ADR 0505 決定1・2: この口だけが後始末の経路に接続し、説明の本文末尾で session が終わることを伝える。 */
function finalVerbRegistrar(server: McpServer, deps: McpDeps, attributedTaskId: string | null) {
  /** Verbs that end the slot session (complete, decompose, escalate, and the other
   *  releasing verbs registered below): run the
   *  domain verb attributed to the slot worker, then hand the release to the
   *  session's 後始末. Work completion opts into lineage merge-back; every other
   *  release only stashes WIP (a read-only type's release only records its residue,
   *  ADR 0463 決定1・2). A refusal (a domain error the verb or its gate
   *  throws before reclaiming) keeps the slot — the session continues. Any other throw, of the gate or of the record transaction
   *  (CONSTRAINT, BUSY) once it has rolled back, goes to `runVerb`, which reclaims the session (ADR 0442 決定3).
   *
   *  ADR 0109 決定1: verb は final MCP call の中で同期に着地し、response はすぐ返る ——
   *  workspace の解放と slot の解放**だけ**が回収済み観測の後ろへ移る。worker exit と
   *  回収済み観測を待つ循環待ちは作らない(待つのは `void` の先である)。
   *
   *  `gate` は verb の**前**に走る(完了の門 —— ADR 0539 決定2、出題の面接室の写し —— ADR 0273 決定3)。ADR 0363 決定3: 門を持つのは
   *  記録へ書く手を持つ verb だけで、門は自分で走る場所を導き(`taskRunPlaceForBoard`)、検査した場所を返す。返した場所は後始末へ
   *  渡り、後始末は門が検査した場所を解放する。返さなければ後始末が自分で解き、drift の観測者になる(ADR 0363 決定2)。
   *  完了の門が掛かる task が門なしに `done` へ決着すれば記録ごと拒む —— `done` ⇔ tip が記録にある(ADR 0359 決定1)。
   *
   *  `firstCall` が応答を返した呼び出しは session を終えず、門にも掛けない(ADR 0551 決定3)。 */
  function runReleasingVerb(name: string, firstCall: ((task: Task) => object | undefined) | undefined, prepareRelease: (task: Task) => ReleasingVerbCall) {
    return runVerb(deps, attributedTaskId, name, async (first) => {
      const reply = firstCall?.(first);
      if (reply) return reply;
      const [recordsDeliverable, verb, gate] = prepareRelease(first);
      let task = first;
      const session = deps.slot.currentSessionId;
      /** 待ちの間に人間の停止・並行の解放系 verb の着地・枠の主の交代がありうる —— 帰属・session・task を読み直す。 */
      const attributedStill = () => {
        const again = resolveAttributedTask(deps, attributedTaskId, session);
        if ("error" in again) throw new DomainError(again.error);
        return again.task;
      };
      const refuseRunningWork = () => {
        const still = runningWork(deps, task);
        if (still.length > 0) throw stillRunningRefusal(name, still, resolverMarkOf(deps.db, task.id) !== undefined);
      };
      // ADR 0452 決定2: 走っている作業が見えたら短く待って判定し直す(exit の観測が届く前の偽の拒否を避ける)。待ちは event loop を
      // 塞がない。待ちは着地の前だけで、着地は final MCP call の中のまま worker の exit を待たない(ADR 0109 決定1)。何も見えなければ
      // await を挟まず、今までどおり同期に着地する
      if (recordsDeliverable && runningWork(deps, task).length > 0) {
        await new Promise<void>((resolve) => deps.clock.setTimeout(resolve, WORK_PROCESS_SETTLE_MS));
        task = attributedStill();
        refuseRunningWork();
      }
      // ADR 0556 決定1: 盤面の sandbox のプログラムは checkout に書けるので、成果を取り込む前に消す。上の拒否より後なのは、走っている作業の拒否で
      // プログラムを失わせないため。消すものが無ければ await を挟まない
      const removal = deps.boardSandboxes.end(session!);
      const reopen = removal && (await removal);
      try {
        if (reopen) {
          task = attributedStill();
          // 消えるのを待つ間にも worker のコマンドは始まりうる
          if (recordsDeliverable) refuseRunningWork();
        }
        // ここから記録の transaction まで await を挟まない —— 門の検査と記録の間に作業ツリーが動かない
        const workspace = gate?.(task);
        // `verb(task)` は transaction の外: 拒否でも残す副作用(authority の quarantine)はここに置き、返す記録だけが中で走る
        const record = verb(task);
        // 後始末に入った(GLOSSARY.md「後始末」)。枠を握っているのは task ではなく
        // session であり、この事実は再起動をまたぐので行にも持つ(ADR 0109 決定5)。
        // 記録と印は同じ transaction(issue #2025)—— 間で落ちると印の無い決着済み session が残る。
        const result: object = deps.db.transaction(() => {
          const now = deps.clock.now();
          const recorded = record(attributedActorId(deps, task), now);
          // ADR 0363 決定3: 完了の門が掛かる task を門なしに `done` へ決着させた verb は、tip を記録へ置かずに完了させるので記録ごと巻き戻す
          if (!gate && completionTreeGateApplies(task) && getTask(deps.db, task.id)?.status === "done") {
            throw new Error(`task ${task.id}: a verb settled it done without the completion gate`);
          }
          markTeardown(deps.db, task.id, now);
          return recorded;
        })();
        deps.slot.enterTeardown();
        const reclaimed = deps.containers?.reclaimed(String(deps.slot.currentSessionId)) ?? Promise.resolve();
        void reclaimed.then(() => runTeardown(teardownDeps(deps), task.id, { ...teardownStep(deps.db, task.id), workspace: workspace && placeForTeardown(deps, workspace) }));
        return { ...result, session_over: SESSION_OVER_NOTICE };
      } catch (err) {
        // 拒まれて session が続く
        reopen?.();
        throw err;
      }
    });
  }

  return <Input extends z.ZodRawShape | z.ZodObject>(
    name: string,
    { description, inputSchema, terms = [], firstCall }: {
      description: string;
      inputSchema: Input;
      terms?: BoardTerm[];
      /** 2回の呼び出しで終わる verb の、終わらせない呼び出しへの応答(ADR 0551 決定3)。undefined なら2回目。 */
      firstCall?: (task: Task, input: object) => object | undefined;
    },
    prepareRelease: (input: Parameters<ToolCallback<NoInfer<Input>>>[0], task: Task) => ReleasingVerbCall,
  ) => {
    const handler = (...[input]: Parameters<ToolCallback<Input>>) => runReleasingVerb(name, firstCall && ((task) => firstCall(task, input as object)), (task) => prepareRelease(input, task));
    server.registerTool(name, { description: withDefinitions(`${description} ${firstCall ? SECOND_CALL_SENTENCE : FINAL_VERB_SENTENCE}`, ...terms), inputSchema }, handler as ToolCallback<Input>);
  };
}

/** interview の envelope の構造欄(ADR 0273 決定2・9): 登録の欄、測る段の名前と説明、実環境の在り処と受験者に効く宣言。 */
function interviewEnvelope(deps: McpDeps, task: Task, realEnvironment: string | undefined) {
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  // ADR 0426 決定3 / ADR 0363 決定2: drift でも記録の在り処を載せ、許可ドメインだけを空にする。
  const workspace = resolve && resolveUnlessDrifted(resolve, task.workspace);
  return {
    ...interviewFields(deps.db, task.id),
    measured_tier: readTiers(deps.db).find((tier) => tier.name === task.tier),
    ...(realEnvironment !== undefined && { real_environment: realEnvironment }),
    allowed_domains: workspace?.allowed_domains ?? [],
  };
}

/** worker が読む history の `retry_of` の面接室を、読む task のこの session の読み専用の checkout にする。ADR 0361 決定1: worker の面の
 *  `interview_room`(監査の envelope・根拠の読み口も)は「面接室をどこで読むか」で、記録と人間の面は面接室の在り処のまま。この session が
 *  読まない面接室は path を載せない。 */
function withReadCheckout(db: Db, readerId: string, row: HistoryRow): HistoryRow {
  if (!("retry_of" in row.entry)) return row;
  const { interview_room: _, ...retry_of } = row.entry.retry_of;
  const room = sessionReadCheckoutOf(db, readerId, retry_of.previous_root_id);
  return { ...row, entry: { ...row.entry, retry_of: { ...retry_of, ...(room !== undefined && { interview_room: room }) } } };
}

/** 監査 review の envelope(ADR 0273 決定3・4): 監査する出題の head と面接室を読む在り処、root の envelope の構造欄。 */
function auditedProbeEnvelope(deps: McpDeps, task: Task) {
  const posedId = auditedPosedEventId(deps.db, task.id);
  if (posedId === undefined) return undefined;
  const { head, root_id } = posedProbe(deps.db, posedId);
  return { interview_audit: { head, interview_room: sessionReadCheckoutOf(deps.db, task.id, root_id), ...interviewEnvelope(deps, getTask(deps.db, root_id)!, taskCheckoutPath(deps.db, task.id)) } };
}

/** 走れない対象の pose_probe の failure question に載せる直し方(人間の扉の retry の文と同じ形、tasks.ts の broken_probe)。 */
const UNRUNNABLE_TARGET_REMEDY = ' — fix the default agent\'s entry and answer "retry", or answer "abandon"';

/** 応答予算で読む読み口の続き(ADR 0195)。 */
const next = z.string().optional().describe("The next string from a previous response of this verb; pass it alone.");

/** session を終える verb の、session を終えない呼び出しへの応答(ADR 0551 決定3): この session の1回目と、メモの続きを読む `next`。`next` を持つ
 *  呼び出しは2回目に数えない。undefined なら2回目で、呼び手が記録して終わらせる。1回目を済ませた印だけを書く —— 記録は何も書かない。 */
function itemsToAnswerReply(deps: McpDeps, task: Task, verb: TaskLogVerb, input: { next?: unknown }, items: readonly ItemToAnswer[]): object | undefined {
  const continues = input.next !== undefined;
  if (!continues && firstCallMade(deps.db, task.id)) return undefined;
  const read = readPosition(verb, continues ? { ...input, next: String(input.next) } : {});
  if (!continues) appendEvent(deps.db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "items_to_answer_returned", verb }, at: deps.clock.now() });
  const answerable = itemsToAnswerOf(deps.db, task, items);
  const given = breachedRepairFindings(deps.db, task);
  return packItems(read, "notes", sessionNotes(deps.db, task.id), {
    session_ended: false,
    items_to_answer: answerable,
    ...(given && { findings_given_to_the_repair: given }),
    next_step:
      "This was the first call: nothing is recorded, any arguments you passed were not used, and the session goes on. Read your notes back and look for mistakes and gaps. " +
      `Then call ${verb} again, or another verb that ends the session, with the task log. ` +
      (answerable.length === 0 ? "" : `${verb === "complete_task" ? "Answer every item." : "Answer the items you can; only complete_task refuses a log that leaves one without an answer."} ${howToAnswer(deps, task, verb, answerable)} `) +
      (given && reviewLogRules(deps.db, task, verb)?.repairVerb ? "redecompose can hand the findings in findings_given_to_the_repair on to the new repair task: answer each that still needs repair with a record in finding_answers that names its item, with handling repair, why it still needs repair and its repair_instruction. None of them has to be answered now. " : "") +
      "Do not write the same thing in two records of this log; what is only in the result or in a commit message still has to be written here.",
  });
}

/** 渡された指摘の項目への答え方(ADR 0557 決定1・2)。 */
const ANSWER_FINDINGS =
  "An item about a finding is answered only in finding_answers, with one record for each finding that names the item and gives its handling. " +
  "The board shows the finding's text with your answer, so do not write it again.";

/** 項目への答え方。レビューの初回の項目は値で、渡した指摘は「指摘への答え」で答え、直すものの行き先は分解の verb を持つかで変わる(spec #5662「答える項目」)。 */
function howToAnswer(deps: McpDeps, task: Task, verb: TaskLogVerb, items: readonly ItemToAnswer[]): string {
  const review = reviewLogRules(deps.db, task, verb);
  const givenFindings = items.some(({ finding }) => finding !== undefined);
  if (!review) {
    return "A record answers an item by naming it in its answers field; put the names of items you have nothing to report for in nothing_to_report." +
      (givenFindings ? ` ${ANSWER_FINDINGS}` : "") +
      howToAnswerObjections(deps.db, items);
  }
  if (givenFindings) {
    const repair = review.repairVerb ? `If any of them is to repair, end the session with ${review.repairVerb}, not complete_task: it files the findings to repair as one repair task.`
      : typeof review.repair === "object" ? `None of them can be handled as repair: ${review.repair.refused}` : "";
    return `${ANSWER_FINDINGS} Record a defect the repair brought in as a finding in findings. ${repair}`;
  }
  const yes = review.repairVerb
    ? `If the answer is yes, end the session with ${review.repairVerb}, not complete_task: it files the findings to repair as one repair task.`
    : "This review can file no repair, so it completes with yes too, and each finding is tracked or left.";
  return `Pass needs_repair as yes or no. ${yes}`;
}

/** 異議の項目への答え方。改めうるのは決定だけなので、`amends` は決定への異議の項目を名指して頼む —— 盤面の告知も同じ kind の行だが、決定ではない。 */
function howToAnswerObjections(db: Db, items: readonly ItemToAnswer[]): string {
  const objected = items.flatMap(({ item, objection }) => {
    const raised = objection === undefined ? undefined : getEvent(db, objection)?.payload;
    return raised?.kind === "objection_raised" ? [{ item, entry: getEvent(db, raised.entry_id)! }] : [];
  });
  if (objected.length === 0) return "";
  const decisions = objected.filter(({ entry }) => entry.kind === "decision_logged" && entry.origin !== "board").map(({ item, entry }) => `${entry.id} for ${item}`);
  return " An item about an objection takes a record, not nothing_to_report; when it asks for more than one thing, write one record for each and name the item in all of them." +
    (decisions.length === 0 ? "" : ` Only if your answer changes the decision objected to, write what you decided instead as a decision with amends set to the old one's id, so that the old one reads as replaced: ${decisions.join(", ")}.`);
}

/** 分解の子のうち、登録の前の検査が読む欄 —— レビューの修理(`repairInputSchema`)も同じ検査を通る。 */
type ChildToCheck = Pick<z.infer<ReturnType<typeof decomposeChildSchema>>, "assignee" | "review_by" | "place_in_workspace">;

/** decompose と redecompose が共有する。 */
function assertChildrenKnown(deps: McpDeps, children: readonly ChildToCheck[]): void {
  // an explicitly named placement workspace must exist in the registry
  // (issue #26) — this is the registering agent's own mistake, not an
  // authority question, so it's rejected outright before anything
  // registers rather than converted into an approval question (ADR
  // 0009). Absent a real registry, every name is accepted, same as
  // execution-time resolution's fallback.
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  if (resolve) {
    for (const child of children) {
      if (child.place_in_workspace === undefined) continue;
      try {
        resolve(child.place_in_workspace);
      } catch (err) {
        if (!(err instanceof UnknownWorkspaceError)) throw err;
        throw new DomainError(`unknown workspace: ${child.place_in_workspace}`);
      }
    }
  }
  // the agent-name generalization of the check above (ADR 0012 / issue
  // #36): an explicitly named child assignee must exist in the
  // registry, and a child is work so it never falls to the built-in
  // (ADR 0228) — the registering agent's own mistake, not an authority
  // question, so it's rejected outright before the assignable_to check
  // even runs: approving it would leave nothing to run it. `human` is
  // valid only as a work assignee, never a reviewer.
  for (const child of children) {
    assertAssigneeCanTake(deps, child.assignee, "work");
    assertReviewersKnown(deps.agentRegistered, child.review_by);
  }
}

/** ADR 0448 決定4 ④: 子が受け継ぐ系譜の信頼できない指示の file。decompose と redecompose が共有し、記録の transaction の前に呼ぶ(完了の門と同じ
 *  理由、ADR 0424 決定2)。registry から消えた workspace は後始末が観測する(ADR 0363 決定2)。 */
function untrustedLineageOf(deps: McpDeps, task: Task, children: readonly ChildToCheck[]): UntrustedLineage | undefined {
  if (inInterviewRoomTree(deps.db, task)) return undefined;
  if (!children.some((child) => child.place_in_workspace === undefined && child.assignee !== HUMAN_ACTOR_ID)) return undefined;
  const read = tryRead("workspaceDeclaration", () => taskRunPlaceForBoard(deps.db, task, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)));
  if (!read.ok || !read.value) return undefined;
  const tip = lineageTipForChildren(deps.db, read.value, task);
  if (tip === undefined) return undefined;
  return judgeDecomposedLineage(deps.db, read.value.namedPlace, task, tip, () => maintainerNames(deps.agentAdmin?.list?.() ?? []), deps.defaultAgentName);
}

/** review の欄は、完了時レビューが立つ子にしか受け付けない(ADR 0111 追記8)。 */
export const ONLY_WHERE_REVIEW_FIRES =
  "Accepted only on a child whose completion raises a review: not assigned to human, and carrying review_flag or risk_flag.";

/** 名前ごとに完了時レビューを1本立てる、という review_by の意味。decompose と管理MCP の入口が共有する。 */
export const REVIEWER_NAMES = "Reviewer agent names; one completion review per name.";
/** 同じ規則を、root も review type も登録する入口(管理MCP の register_task / edit_task)向けに言い直したもの。
 *  子が前提の ONLY_WHERE_REVIEW_FIRES はそのまま使えない。条件は webui-rules の whyReviewDesignationIsInert /
 *  whyReviewFlagIsInert と同じ。 */
export const ONLY_WHERE_COMPLETION_REVIEW_FIRES =
  "Accepted only on a work task whose completion raises a review: not assigned to human, and either a root " +
  "(every root is reviewed on completion) or a child carrying review_flag or risk_flag.";
export const REVIEW_FLAG_ONLY_ON_WORK_CHILDREN =
  "Opt a child work task into an independent review of its deliverable on completion. " +
  "Accepted only on a child work task not assigned to human; refused on a root, which is already reviewed on " +
  "completion, and on a review task.";
/** review_tier の書き出し。段の一覧(tierFieldDescriptions の review_tier_choices)はこの後に続ける。 */
export const REVIEW_TIER_BY_TYPE =
  "Quality tier whose meaning depends on the task type. " +
  "On a review task, it is the tier that review itself runs at, and no completion-review condition applies. " +
  "On an Interview, it raises the tier its root runs at: at or above the measured tier, and the root runs at the highest of it, the measured tier and the board's judgement tier. " +
  `On a work task, it is the tier of its completion reviews: ${ONLY_WHERE_COMPLETION_REVIEW_FIRES}`;
/** edit_task は変更後の状態で判定する(保存済みの値と同じ呼び出しの値を合わせた状態)。 */
export const JUDGED_AFTER_THE_EDIT =
  "Judged on the task as it stands after this edit — assignee, review_flag and risk_flag from this same call " +
  "applied, stored values otherwise — so an edit that would leave a stored review_flag or review_by with no " +
  "effect (dropping a child's flags, or assigning human) is refused.";

/** decompose と redecompose が共有する子の入力。段の説明は盤面の一覧から組む(ADR 0200 決定3)。Roster の節は持つ読み手にだけ指す(ADR 0438 決定1)。 */
function decomposeChildSchema(db: Db, hasRoster: boolean, reviewCondition = ONLY_WHERE_COMPLETION_REVIEW_FIRES) {
  const tierDescriptions = tierFieldDescriptions(db);
  return z.strictObject({
    title: requiredTextSchema,
    purpose: requiredTextSchema,
    completion_criteria: requiredTextSchema,
    risk_flag: z.boolean().optional(),
    assignee: z
      .string()
      .optional()
      .describe(
        `Who to delegate to. ${hasRoster ? "Your own system prompt's Roster section lists who you can assign directly; call" : "Call"} list_agents for the full board.`,
      ),
    place_in_workspace: requiredTextSchema.optional().describe(
      "Place this work as a separate root in the named workspace. A human must approve it before the root is registered.",
    ),
    review_flag: z
      .boolean()
      .optional()
      .describe(
        "Opt a child into an independent review of its deliverable on completion. " +
          "Use for a child assigned to an agent. A piece with place_in_workspace already has its own completion review.",
      ),
    tier: z.string().optional().describe(tierDescriptions.tier),
    review_by: z.array(requiredTextSchema).optional()
      .describe(`${REVIEWER_NAMES} Omit to have the board's default reviewer agent review it. ${reviewCondition}`),
    review_tier: z.string().optional().describe(`${tierDescriptions.review_tier}\n${reviewCondition}`),
    priority: z.string().optional().describe(PRIORITY_FIELD_DESCRIPTION),
  }, {
    error: (issue) => {
      if (issue.code === "unrecognized_keys" && issue.keys.includes("workspace")) {
        return `Unrecognized keys: ${issue.keys.join(", ")} — use place_in_workspace to propose a root in another workspace.`;
      }
    },
  });
}

/** レビューの分解の入力(ADR 0551 決定11): 修理の task 1つの題と走らせ方だけ。理由・本文・完了基準は盤面が直す指摘から組み、別の workspace には置けない
 *  (ADR 0468 決定3)。 */
function repairInputSchema(db: Db, hasRoster: boolean) {
  // ADR 0558 決定3: 修理の完了時レビューは risk_flag のときだけ立つ。
  const child = decomposeChildSchema(db, hasRoster, "Accepted only on a repair carrying risk_flag and not assigned to human.");
  const { purpose: _, completion_criteria: _criteria, place_in_workspace: _place, review_flag: _flag, ...repair } = child.shape;
  return z.strictObject({
    repair: z.strictObject(repair),
    shared_premise: requiredTextSchema.optional().describe(
      "What is true for all the findings to repair, such as the commit the places in them refer to. Leave it out if there is nothing. No length limit.",
    ),
  });
}

/** Domain verbs only, no generic CRUD (ADR 0002). Attribution comes from the
 *  spawn-time ?task= URL param and must match the current slot task. */
function buildMcpServer(deps: McpDeps, attributedTaskId: string | null, body?: unknown): McpServer {
  const server = wrapEveryVerb(new McpServer({ name: "tidepool", version: "0.0.0" }), {
    db: deps.db,
    clock: deps.clock,
    surface: "worker",
    taskId: attributedTaskId,
  });
  // ADR 0122 決定2: task ごとの面は boardVerbsOf が言う。session の途中で変わるので要求のたびに引く
  const verbs = boardVerbsOf(deps.db, attributedTaskId);
  // ADR 0310 決定4: 材料が停止の RCA の verb の文は材料の停止を指す
  const stopRca = attributedTaskId !== null && materialStop(deps.db, attributedTaskId) !== undefined;
  // ADR 0438 決定1: 読み手の持つ節を指す文は、spawn の文面と同じ組み方で節が組まれる読み手にだけ出す。説明は tools/list でしか読まれないので、
  // 材料(registry)は tools/list の要求でだけ読む(registeredGitHubOperations と同じ)
  const listed = attributedTaskId !== null && [body].flat().some((message) => (message as { method?: unknown } | null)?.method === "tools/list")
    ? getTask(deps.db, attributedTaskId)
    : undefined;
  const hasRoster = hasRosterSection(deps, listed);
  // ADR 0438 決定3: Roster の節を指す文(list_agents / decompose / redecompose)だけが Roster の定義を運ぶ
  const rosterTerm = hasRoster ? (["roster"] as const) : [];
  const hasMemory = hasMemorySection(deps, listed);
  const registerFinalVerb = finalVerbRegistrar(server, deps, attributedTaskId);
  /** `done` へ決着させる種別ごとの完了の verb(門は持たない —— ADR 0363 決定3): 完了した task の id と status を返す。
   *  `before` は記録の transaction の前に走り、その値を `complete` が受ける。どれも成果を記録する verb なので、印は true(ADR 0452 決定1)。 */
  const completing =
    <I, B = undefined>(
      complete: (db: Db, task: Task, input: I, actorId: string, now: Date, origin: "worker", before: B) => Task,
      before?: (task: Task) => B,
    ) =>
    (input: I): ReleasingVerbCall => [
      true,
      (task) => {
        const prepared = before?.(task) as B;
        return (actorId, now) => {
          const done = complete(deps.db, task, input, actorId, now, "worker", prepared);
          return { id: done.id, status: done.status };
        };
      },
    ];

  const readsMaterial = attributedTaskId !== null && isRca(deps.db, attributedTaskId);
  server.registerTool(
    "get_current_task",
    {
      description: withDefinitions("Fetch the context of the task occupying the slot, reading history from top to bottom " +
        "in chronological order. A decision's children are the tasks registered based on that " +
        "decision. A child_outside_the_decomposition is based on no decomposition decision, " +
        `such as a repair task from a human objection, ${verbs.has("escalate") ? "this task's own escalation, or a " : "or a "}` +
        "failure question the board raised when a session failed. " +
        "An interrupted_by_limit is an earlier session of the task whose history lists it, cut off by a limit before it finished: limit is usage for a model usage limit, " +
        "and otherwise names a resource: the session reached the limit the board sets on it for one session, and amount_at_that_time is that limit as it was then, which may have changed since; session_records is the records the board keeps of a session, such as its transcript. " +
        (verbs.has("note") ? "A note is an open point this task wrote down with the note verb, or how one was answered; notes on another row are the ids of the notes it comes from. " : "") +
        "Each fact, each decision with its why, each finding with its handling, each answer to a finding with the finding it answers (answered_finding: its id and text) and its handling, and each completion with what was checked and what is not_done is a record " +
        "a session wrote when it ended, whether it completed the task or not. repair_instruction is how to fix a finding to repair, on a finding or an answer that no repair task was given. based_on and amends are the ids of the rows a decision rests on or changes. " +
        "commits is the titles of the commits one write to the task's branch put there, one per line, oldest first; one session can leave several such rows; null means the board could not read them. " +
        "A row with child_id belongs to that child, which is done or cancelled; every other row belongs to the task whose history it is in. " +
        "not_accepted marks a completion the board did not let through, and instruction_files_reverted_by_board names the files the board put back after that completion. " +
        "These rows hold only what somebody wrote down: something they do not mention may still have happened, and a problem they do not mention may still be there. " +
        (readsMaterial
          ? "material_sessions holds the record of each session your material comes from: material is the ids of that material, task_log the log the session " +
            `wrote, notes the open points the worker wrote down while it worked and how they were answered, and commits the subjects of its commits (${COMMITS_NULL}). ` +
            "Each record, note and commit is one row. A session whose rows continue into the next response repeats its material there, a session's field is left out of a response " +
            `that holds no row of it, and a response with no such row has no material_sessions. ${describeRows("any")} `
          : "") +
        (attributedTaskId !== null && listExaminees(deps.db, attributedTaskId).length > 0 ? `An answer's task_log is the log its worker wrote. ${describeRows("without_notes")} ` : "") +
        "The histories and github_writes are read in rows: each child of a decision is one row (a decision without children is one row), and every other entry is " +
        `one row; the parent's rows come first, then ${readsMaterial ? "material_sessions, then " : ""}github_writes, then this task's history. ` +
        "github_writes lists the gh_issue_create, gh_issue_comment and gh_issue_edit calls that wrote to an issue or tried a dependency edge: those of this task's earlier sessions; " +
        "for a completion review, also the reviewed task's; for a repair task of a completion review, also that review's and the reviewed task's, and so on up a chain of repairs. " +
        "edits lists each field an issue edit wrote, or failed to write after another field landed, and dependencies each edge a call tried to add or remove (waiting_issue waits for blocking_issue); " +
        "failure is null, or says why the board could not confirm that field or edge: after a timeout it may still have been written. " +
        "This session's own writes are not listed, a number or url the board could not read is null, and a response with no such row has no github_writes. " +
        "A decision whose children continue into the next response repeats its " +
        "fields there, and once the parent's rows are all read a response carries no parent. " +
        nextDescription("get_current_task", "rows", "The task and the parent's other fields come"), "objection", "slot"),
      inputSchema: { next },
    },
    async (input) =>
      runVerb(deps, attributedTaskId, "get_current_task", async (task) => {
        const read = readPosition("get_current_task", input);
        // ADR 0384 決定4・5: 分解元つきの根は分解元の文面と history を親の欄で受ける
        const parentId = parentOrOrigin(task).taskId;
        const parent = parentId ? (getTask(deps.db, parentId) ?? null) : null;
        const subjects = commitSubjects(deps.db, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace));
        // 親の history の後に task の history を、decision の子ごとの行で1列に詰める(ADR 0195)。境目の鍵は行の event id。verb で書いたものの一覧
        // (ADR 0450 決定7)は session の間に増えないので、末尾に伸びる task の history の前に置く —— 鍵は event id と衝突しない文字列
        const rows: Array<{ id: number | string; entry: object; decision?: number; list: "parent.history" | "material_sessions" | "github_writes" | "history" }> = [
          ...(parent ? taskHistoryRows(deps.db, parent.id, task.id, subjects).map((row) => ({ ...withReadCheckout(deps.db, task.id, row), list: "parent.history" as const })) : []),
          // ADR 0551 決定5: RCA には、材料の session の作業記録・メモ・commit の題
          ...(readsMaterial ? rcaMaterialRows(deps.db, deps, task.id).map((row) => ({ ...row, list: "material_sessions" as const })) : []),
          ...githubWritesShownTo(deps.db, task, deps.slot.currentSessionId!).map(({ id, ...entry }) => ({ id: `github_write:${id}`, entry, list: "github_writes" as const })),
          ...taskHistoryRows(deps.db, task.id, undefined, subjects).map((row) => ({ ...withReadCheckout(deps.db, task.id, row), list: "history" as const })),
        ];
        const rowOf = new Map(rows.map((row) => [row.entry, row]));
        // 対象の一覧は出題の前に読むためのもの。受験者が居れば採点の読み手から伏せる(伏せた作業記録、ADR 0111 決定6)
        const targets = listExaminees(deps.db, task.id).length === 0 && interviewTargets(deps.db, task.id);
        const envelope =
          read.at === undefined && {
            // ADR 0320 決定1: spawn で消費した文面。issue も行も読み直さない(門が後始末の占有を先に拒むので content は在る)
            id: task.id,
            ...deps.slot.content!,
            type: task.type,
            ...(targets && { interview_targets: targets }),
            ...(task.type === "interview" && { interview: interviewEnvelope(deps, task, sessionRealEnvironmentCheckout(deps.db, task.id)?.path) }),
            ...auditedProbeEnvelope(deps, task),
            // ADR 0310 決定4: 材料が停止の RCA には止められた session の行動列(無条件に読むので注入、ADR 0180)
            ...stopMaterialActions(deps.db, task.id),
            // ADR 0322 決定4: purpose の散文が名指す材料の id を、complete_rca の引数と同じ名前で
            ...(readsMaterial && { material: rcaMaterial(deps.db, task.id) }),
            // ADR 0272 決定3 / ADR 0279 決定4: 修理子の射程(spawn の文面と同じ1行)。帰り先の無い task には何も足さない(ADR 0301 決定5)
            ...(isRepairType(task.type) && { [task.type]: REPAIR_NOTICES[task.type] }),
            // ADR 0321: 親の文面も pickup で凍結される。verb は issue も行の文面も読み直さない。
            // ADR 0551 決定5: 作業記録で完了した親の成果は history の行が運ぶ
            parent: parent && { id: parent.id, ...deps.slot.parentBriefing, ...completionOutsideHistory(deps.db, parent) },
          };
        const packed = packItems(read, [...(parent ? ["parent.history"] : []), ...(readsMaterial ? ["material_sessions"] : []), "github_writes", "history"], rows.map((row) => row.entry), envelope || {}, {
          keyOf: (_, i) => rows[i]!.id,
          listOf: (_, i) => rows[i]!.list,
        }) as { parent?: { history: HistoryRow["entry"][] }; material_sessions?: Parameters<typeof joinMaterialRows>[0]; github_writes?: object[]; history: HistoryRow["entry"][] };
        // 同じ decision の子の行を1つの decision に戻す —— 応答は縮むだけ。切れた1件(partial)は複製なので戻す相手が無い
        const join = (entries: HistoryRow["entry"][]) => joinHistory(entries.map((entry) => ({ decision: rowOf.get(entry)?.decision, entry })));
        if (packed.parent) packed.parent.history = join(packed.parent.history);
        packed.history = join(packed.history);
        if (packed.material_sessions) packed.material_sessions = joinMaterialRows(packed.material_sessions);
        if (packed.material_sessions?.length === 0) delete packed.material_sessions;
        if (packed.github_writes?.length === 0) delete packed.github_writes;
        // 続きで親の history を読み終えたら親の欄ごと載せない(続きの最初の item は必ず載るので、空なら読み終えている)
        if (read.at !== undefined && packed.parent?.history.length === 0) delete packed.parent;
        return packed;
      }),
  );

  if (verbs.has("list_agents")) server.registerTool(
    "list_agents",
    {
      description: withDefinitions(
        "List every agent you could delegate to, plus human" +
          (hasRoster
            ? " — the pull half of the roster. Your system prompt's own Roster section already lists who you can delegate to directly; call this only to see the full board"
            : "") +
          ', with each entry marked "direct" or "needs_approval" (converts to a human approval question).',
        ...rosterTerm,
      ),
    },
    async () =>
      runVerb(deps, attributedTaskId, "list_agents", (task) => {
        const authority = attributedAuthorityOrQuarantine(deps, task);
        const entries: RosterAgent[] = [...(deps.listAgents?.() ?? []), HUMAN_ROSTER_AGENT];
        return {
          agents: entries.map((entry) => ({
            ...entry,
            status: assigneeNeedsApproval(deps.db, task, entry.name, authority)
              ? "needs_approval"
              : "direct",
          })),
        };
      }),
  );

  const attributed = attributedTaskId === null ? undefined : getTask(deps.db, attributedTaskId);
  const writesLog = attributed !== undefined && writesTaskLog(deps.db, attributed);
  // ADR 0551 決定6・11: レビューの分解は、理由・本文・完了基準を持たず、直す指摘から盤面が修理の task を組む
  const reviewLog = writesLog && attributed.type === "review" ? attributed : undefined;
  const logRules = (verb: TaskLogVerb) => reviewLog && reviewLogRules(deps.db, reviewLog, verb);
  const toAnswer = writesLog ? findingsToAnswer(deps.db, attributed) : [];
  // ADR 0453 決定4: 答える項目と PR 本文の形は spawn で記録した registry の commit の宣言。git を読むので、面を読む要求と作業記録を書く verb の要求でだけ
  // 引く。レビューの項目は宣言によらないので引かない(`itemsToAnswerOf`)
  const requested = [body].flat().map((message) => (message ?? {}) as { method?: unknown; params?: { name?: unknown } });
  const called = requested.some(({ method, params }) => method === "tools/call" && TASK_LOG_VERBS.some((verb) => verb === params?.name));
  const readsDeclaration = writesLog && !reviewLog && (called || requested.some(({ method }) => method === "tools/list"));
  const read = tryRead("completionDeclaration", (): CompletionDeclaration => (readsDeclaration ? completionDeclarationOf(deps, attributed) : { items: ITEMS_TO_ANSWER }));
  // ADR 0442 決定3: 読めなかった失敗は runner の中で投げ、session を回収させる
  const declaration = () => {
    if (!read.ok) throw read.reason;
    return read.value;
  };
  /** 完了のほかの、session を終える verb。作業記録を書く task では2回の呼び出しになり(ADR 0551 決定3)、作業記録を verb の効果と同じ transaction で、
   *  その前に書く。`limits` は、verb 自身の欄の字数を言う文。 */
  const registerEndingVerb = <Shape extends z.ZodRawShape>(
    name: Exclude<TaskLogVerb, "complete_task">,
    { description, inputSchema, terms, limits = "The other fields have no limit. " }: { description: string; inputSchema: z.ZodObject<Shape>; terms?: BoardTerm[]; limits?: string },
    prepareRelease: (input: z.output<z.ZodObject<Shape>>) => ReleasingVerbCall,
  ) => {
    if (!writesLog) {
      registerFinalVerb(name, { description: `${description}${BOARD_WRITE_LANGUAGE_RULE}`, inputSchema: inputSchema as z.ZodObject, terms }, (input) => prepareRelease(input as z.output<z.ZodObject<Shape>>));
      return;
    }
    const required = Object.entries(inputSchema.shape).flatMap(([field, schema]) => (z.safeParse(schema, undefined).success ? [] : [field]));
    registerFinalVerb(
      name,
      {
        description: `${description}${FIRST_CALL_SENTENCES}Answer the items you can; an item without an answer does not stop this call. The second call requires ${required.join(" and ")}. ${TEXT_LIMIT_SENTENCE}${limits}${BOARD_WRITE_LANGUAGE_RULE}`,
        // ADR 0551 決定3: 形の違反も検査(`assertEndingLog`)が記録の違反と一緒に返すので、呼び出しの schema は何でも受ける。1回目は引数が無いので、
        // `tools/list` の schema は verb の必須の欄も省けると言い、2回目に要ることは説明が言う
        inputSchema: called ? z.looseObject({}) : (z.strictObject({ ...inputSchema.partial().shape, ...endingLogShape(logRules(name), toAnswer), next: next.describe(NOTES_NEXT_DESCRIPTION) }) as z.ZodObject),
        terms,
        firstCall: (task, input) => itemsToAnswerReply(deps, task, name, input, declaration().items),
      },
      (given, task) => {
        const input = assertEndingLog(deps.db, task, name, inputSchema.shape, given, declaration().items);
        const [recordsDeliverable, verb, gate] = prepareRelease(input as z.output<z.ZodObject<Shape>>);
        return [
          recordsDeliverable,
          (current) => {
            const record = verb(current);
            return (actorId, now) => {
              recordTaskLog(deps.db, current, input as EndingLog, actorId, now, "worker");
              return record(actorId, now);
            };
          },
          gate,
        ];
      },
    );
  };

  if (verbs.has("complete_task")) {
    const landing = "Do not describe landing state (push / PR / merge) in these records. The board lands the branch after you complete. ";
    // ADR 0551 決定3: 1回目は引数を見ず、2回目は形の違反も名指しの違反と一緒に全部返すので、呼び出しの schema は何でも受けて完了の検査(checkTaskLog)が見る
    const inputSchema: z.ZodObject = !writesLog
      ? z.object({ completion_report: z.string().optional() })
      : called
        ? z.looseObject({})
        : z.object({
            ...taskLogShape(logRules("complete_task"), toAnswer),
            ...((!read.ok || read.value.prBody) && { pr_body: prBodyInputSchema }),
            next: next.describe(NOTES_NEXT_DESCRIPTION),
          });
    const reviewRules = logRules("complete_task");
    const repairVerb = reviewRules?.repairVerb;
    const reviewAnswer = reviewRules?.stage === "inspection" || reviewRules?.stage === "settled_without_completing"
      ? "a record in finding_answers that names the item and gives its handling"
      : "pass the value you choose in the field with the item's name";
    registerFinalVerb(
      "complete_task",
      {
        description: reviewLog
          ? `Complete the current task with its task log. ${FIRST_CALL_SENTENCES}Every item needs an answer: ${reviewAnswer}. ${TEXT_LIMIT_SENTENCE}` +
            `${repairVerb ? `A finding to repair goes through ${repairVerb}, not here. ` : ""}${landing}${BOARD_WRITE_LANGUAGE_RULE}`
          : writesLog
          ? `Complete the current task with its task log. ${FIRST_CALL_SENTENCES}Every item needs an answer: ${toAnswer.length > 0 ? "for a finding you were given, a record in finding_answers that names the item and gives its handling; for any other item, " : ""}a record that names the item in answers, or the ` +
            `item's name in nothing_to_report; an item with answered_by_memory_writes is already answered by the memory writes it lists. ${TEXT_LIMIT_SENTENCE}` +
            `The second call also requires a committed work tree. ${landing}${BOARD_WRITE_LANGUAGE_RULE}`
          : `Complete the current task. Write the result against the completion criteria, or your findings or judgment, in completion_report. ${landing}${BOARD_WRITE_LANGUAGE_RULE}`,
        inputSchema,
        ...(writesLog && { firstCall: (task: Task, input: object) => itemsToAnswerReply(deps, task, "complete_task", input, declaration().items) }),
      },
      (given) => {
        // 形は完了の検査が見る(上の schema)
        const input = given as CompletionInput;
        // 門が返した、完了を記録する関数を記録へ渡す(pose_probe の head と同じ形)
        let gated: ReturnType<typeof completionGatedPlace>;
        // 着地(PR 昇格)は後始末の中、**merge-back の後**に走る(ADR 0109 決定1):
        // 待たずに PR を開くと tree rule / merge-back より先に昇格が走り、昇格は古い
        // remote-tracking ref を読む。response はここで先に返る。
        return [
          true,
          (task) => (actorId, now) => {
            if (gated) return gated.record(input, now);
            // 門の掛からない完了 —— work 以外の task と、走る場所の解決の口が無い盤面
            const { items, prBody } = declaration();
            const { id, status } = completeTask(deps.db, task, input, actorId, now, "worker", items, prBody && "optional");
            return { id, status };
          },
          (task) => {
            gated = completionGatedPlace(deps, task, declaration());
            return gated?.workspace;
          },
        ];
      },
    );
  }

  if (verbs.has("log_decision")) server.registerTool(
    "log_decision",
    {
      description: "Record an in-authority decision as one log line and keep working. " +
        "The line lands in the human-skimmed decision log. " +
        `${BOARD_WRITE_LANGUAGE_RULE} ${verbs.has("escalate") ? BOARD_TERMS.authority.definition : authorityScope}.`,
      inputSchema: { line: requiredTextSchema },
    },
    async ({ line }) =>
      runVerb(deps, attributedTaskId, "log_decision", (task) => {
        // so the worker's transcript carries this decision's board-issued key (ADR 0083)
        const eventId = logDecision(
          deps.db,
          task,
          line,
          attributedActorId(deps, task),
          deps.clock.now(),
          "worker",
        );
        return { logged: true, event_id: eventId };
      }),
  );

  if (verbs.has("note")) server.registerTool(
    "note",
    {
      description: "Record an open point of the work, or how one was answered, in a sentence or two, and keep working. " +
        "Open: what the task, the code or the documents leave open or contradict, and what would answer it. " +
        "Answered: the answer and what gave it. Not answered: what you went on with. " +
        "If this task runs again in a later session, that session reads your notes in the order you wrote them. " +
        BOARD_WRITE_LANGUAGE_RULE,
      inputSchema: { body: requiredTextSchema },
    },
    async ({ body }) =>
      runVerb(deps, attributedTaskId, "note", (task) => ({
        event_id: writeNote(deps.db, task, body, attributedActorId(deps, task), deps.clock.now(), "worker"),
      })),
  );

  // 作業記録を書く task の分解の理由は「決定」1件の「なぜ」になり(ADR 0551 決定11)、記録の1欄の上限が掛かる(spec #5662「記録」)
  const decompositionInput = z.strictObject({ reason: writesLog ? logTextSchema : requiredTextSchema, children: z.array(decomposeChildSchema(deps.db, hasRoster)) });
  const decompositionLimits =
    "reason takes at most 200 characters too: the board records the split as one decision of the task log, with the children's titles as what you decided and reason as why, " +
    "so do not write it again in decisions. The other fields have no limit. ";
  const repairFromFindings =
    "The board writes the repair task's purpose and completion criteria from each finding whose handling is repair and its repair_instruction" +
    `${toAnswer.length > 0 ? ", first those you answer in finding_answers, with the text they already have and your reason, then those in findings" : ""}, in the order you pass them, ` +
    "so do not write the findings a second time; shared_premise holds only what is true for all of them. At least one such finding is required. ";
  /** 分解と分解し直しの本体。`compose` は、作業記録を書いた後に同じ transaction の中で走る —— レビューの修理は、書いたばかりの指摘から組む。 */
  const splitting = (name: "decompose" | "redecompose", children: readonly ChildToCheck[], compose: (task: Task) => Parameters<typeof decomposeTask>[2]): ReleasingVerbCall => [
    false,
    (task) => {
      assertChildrenKnown(deps, children);
      const authority = attributedAuthorityOrQuarantine(deps, task);
      const untrusted_lineage = untrustedLineageOf(deps, task, children);
      return (actorId, now) => {
        const input = { ...compose(task), untrusted_lineage };
        const registered = name === "decompose"
          ? decomposeTask(deps.db, task, input, actorId, now, authority, deps.isProtectedWorkspace, "worker", deps)
          : redecomposeStoppingResolver(deps.db, deps.stopSession, task, input, actorId, now, authority, deps.isProtectedWorkspace, "worker", deps);
        return { child_ids: registered.map((c) => c.id), parent_status: "blocked" };
      };
    },
  ];
  /** `split` は work と RCA の、`repair` は作業記録を書くレビューの説明。 */
  const registerSplitVerb = (name: "decompose" | "redecompose", { split, repair, terms }: { split: string; repair: string; terms: BoardTerm[] }) => {
    if (reviewLog) {
      const limits = "repair_instruction, shared_premise and the fields of repair have no limit. ";
      registerEndingVerb(name, { description: `${repair}${repairFromFindings}`, limits, terms: terms.filter((term) => term !== "reviewFlag"), inputSchema: repairInputSchema(deps.db, hasRoster) }, (input) =>
        splitting(name, [input.repair], (task) => repairDecomposition(deps.db, task, input)));
      return;
    }
    registerEndingVerb(name, { description: split, limits: decompositionLimits, terms, inputSchema: decompositionInput }, (input) => splitting(name, input.children, () => input));
  };

  if (verbs.has("decompose")) {
    registerSplitVerb("decompose", {
      split: "Split the remaining work into child tasks in one decision: records " +
        `${writesLog ? "it" : "the reason"} in the decision log, queues the children in order behind the current task and ahead of the next unrelated one, blocks the ` +
        "current task until they all finish. Set place_in_workspace on a piece " +
        "that should run as a separate root in another workspace after human approval. Once every child " +
        "settles, the task becomes pickable again in normal queue order to " +
        "integrate and complete for real. ",
      repair: "File the findings to repair as one repair task and block this review until it settles; the review then becomes pickable again. ",
      terms: ["tier", "settled", ...rosterTerm, "reviewFlag", "riskFlag"],
    });
  }

  if (verbs.has("pose_probe")) {
    registerFinalVerb(
      "pose_probe",
      {
        description: "Pose this Interview's probe: the title, the probe (the problem statement every target solves), the completion " +
          "criteria and the rubric you will score the answers against. Before posing, compose the environment the probe needs in your " +
          "working directory, your checkout of the interview room: the board copies your working tree, as it stands, into the room " +
          "as the head every answer starts from, without touching your checkout. The board logs all four as one decision, registers a review that audits the " +
          "probe and blocks this task. If the audit accepts it, the board registers one answer task per target in " +
          "get_current_task's interview_targets with the same title, the probe as its purpose and the same completion criteria, and " +
          "this task stays blocked until every answer settles; once they settle you resume and finish with complete_interview. If the " +
          "audit rejects it, you resume with its findings in your history and pose again. Once answer tasks are registered the probe " +
          "is not posed again. The answer tasks never read the rubric. If a target cannot run as the default agent, the board ends this session " +
          "and asks a human. " +
          BOARD_WRITE_LANGUAGE_RULE,
        terms: ["settled", "interview"],
        inputSchema: {
          title: requiredTextSchema,
          probe: requiredTextSchema,
          completion_criteria: requiredTextSchema,
          rubric: requiredTextSchema,
        },
      },
      (input) => {
        // ADR 0273 決定3: 出題の head は面接室の写しの commit。拒まれる出題は写さない —— 検査を写しの前に置く。門は写すか投げるので、
        // verb が読む head は門が書いたもの
        let head: string;
        return [
          true,
          (task) => (actorId, now) => {
            const audit = poseProbe(deps.db, task, input, actorId, now, "worker", head);
            return { audit_id: audit.id, parent_status: "blocked" };
          },
          (task) => {
            // ADR 0424 決定1・2: root に直せる失敗(入力・状態の拒否、読めない task branch、gitlink、厳しい検査の落第、drift でないときの届けない節の宣言の不一致)だけを拒み、ほかは
            // runner へ投げて回収させる。走れない対象の拒否は domain に残し(人間の扉が共有する)、ここでだけ回収に替える
            let place: TaskCheckoutPlace | undefined;
            let checkingTargets = false;
            let drifted = false;
            try {
              // ADR 0363 決定1〜3 の Status 追記: root の名前の場所は記録にある面接室 —— 場所のために実環境は解かないので resolver を渡さない。root では
              // undefined にならない(開いていなければ PlaceNotOpenError)
              place = taskRunPlaceForBoard(deps.db, task, undefined)!;
              assertPosable(deps.db, task);
              if (deps.taskExecutionCandidates) {
                checkingTargets = true;
                assertTargetsRunnable(deps.db, task.id, deps.taskExecutionCandidates, deps.defaultAgentName, UNRUNNABLE_TARGET_REMEDY);
                checkingTargets = false;
              }
              // ADR 0498 決定3 / ADR 0363 の Status 追記(#4734): 実環境の名前は、受験者の spawn と同じ `instruction_paths` で宣言を読むためにだけ解く。
              // drift なら `instruction_paths` 無しで読み、合わなければ下の catch が回収する。Quarantine は登録しない
              const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
              const realEnvironment = resolve && resolveUnlessDrifted(resolve, task.workspace);
              drifted = resolve !== undefined && realEnvironment === undefined;
              head = commitRoomCopy(deps.db, place, task.id, deps.clock.now(), realEnvironment?.instruction_paths);
              return place;
            } catch (err) {
              if (err instanceof DomainError) throw checkingTargets ? unfixable(err) : err;
              if (place && err instanceof WorkerTreeGitTimeoutError) throw forceReclaimOnWorkerTreeTimeout(deps, task, place, err, "while copying the probe's environment");
              // complete_task と同じ形: worker の repo が読めないのは worker が直せる —— 拒んで session を続ける
              if (err instanceof CheckoutUnreadableError) {
                throw new DomainError(`${err.message} — the board cannot copy your working tree for the targets, so the probe is not posed. Restore your task branch and call pose_probe again, or escalate.`);
              }
              // ADR 0365 決定2: 受験者は populate できない gitlink を環境として受け取る —— root が直して呼び直す
              if (err instanceof RoomCopyGitlinkError) {
                throw new DomainError(
                  "the probe's environment adds or advances a submodule (gitlink); the interview room carries only this repository and the targets " +
                    `cannot populate it — remove the submodule from your working tree, then call pose_probe again\n${err.paths.map((path) => `- ${displayWorktreePath(path)}`).join("\n")}`,
                );
              }
              // ADR 0424 決定1 / ADR 0365 決定2 と同じ線: 厳しい検査(ADR 0481 決定4 の Status 追記、#4497)が拒む object は root の worktree にある
              // —— root が直して呼び直す
              if (err instanceof RoomCopyStrictError) {
                throw new DomainError(
                  `the probe's environment holds an object the board's strict check refuses (${err.reason}), so the probe is not posed. Fix your working tree and call pose_probe again.`,
                );
              }
              if (err instanceof RoomCopyDeclarationError) {
                if (!drifted) throw new DomainError(`${err.message} — fix the declaration, or put back the file or heading it names, then call pose_probe again`);
                // ADR 0424 決定1・2: 不一致は読めなかった `instruction_paths` のせいかもしれず、root は registry を直せない
                throw new Error(
                  `workspace ${task.workspace ?? deps.workspace?.name} is not in the registry, so the board checked the probe without its instruction_paths: ` +
                    `${err.message} — restore the registry entry and answer "retry", or answer "abandon"`,
                  { cause: err },
                );
              }
              // ADR 0424 決定2: 写しの host・面接室の側・盤面の不変条件・記録の食い違い・開いていない走る場所は root に直せない
              throw err;
            }
          },
        ];
      },
    );
  }

  if (verbs.has("complete_audit")) {
    registerFinalVerb(
      "complete_audit",
      {
        description: "Complete this audit of an Interview's probe, in one call: verdict is accepted when the environment, the probe and the " +
          "rubric ask for the work the measured tier's description names in a way the tier below it would not satisfy, rejected " +
          "otherwise, and findings says why. On accepted the board registers one answer task per target; on rejected the " +
          "Interview's root resumes with your findings and poses again. " +
          BOARD_WRITE_LANGUAGE_RULE,
        terms: ["tier", "interview"],
        inputSchema: { verdict: z.enum(INTERVIEW_VERDICTS), findings: requiredTextSchema },
      },
      completing(completeAudit),
    );
  }

  if (verbs.has("complete_memory_review")) {
    registerFinalVerb(
      "complete_memory_review",
      {
        description: "Complete this memory meta-review, in one call. The Items to judge part of your material section lists what this cycle needs a " +
          "judgment on. Entries ({memory_entry: id}) are the candidates drafted in this window, the candidates and entries named by the settled " +
          "proposals and by the objected decisions with cause memory, and the store changes; every entry is listed only while its latest " +
          "copy is still live. Branches ({branch: path, scope: workspace " +
          "name, or null for the whole board}) are those holding entries without a Definition in their scope or whole-board: one item per " +
          "scope that lacks one, or a single whole-board item when whole-board entries sit at or under the path. The live entries and " +
          "branches named by the judgments of the objected decisions are listed too. That list, injected when " +
          "this session started, is the whole set of items: anything added to the store since belongs to the next cycle. An item acted on " +
          "since this session started is already judged: one you wrote, folded, moved, retired, defined or named in a proposal, or one " +
          "anyone else has since folded, moved, retired or defined. Every other item goes in judgments, which means you left it as is, " +
          "with an optional one-line reason; the board records one decision line per item. Listing an item already judged is harmless: " +
          "it is accepted and records nothing. " +
          "A missing item is refused as unjudged, and an entry or branch not on the injected list — even one you wrote in this session — " +
          "is refused; each is named by id, or by path and scope, and nothing is recorded. You may also write an overall completion_report. " +
          BOARD_WRITE_LANGUAGE_RULE,
        terms: ["settled", "definition", "metaReview"],
        inputSchema: {
          judgments: z.array(
            z.union([
              z.strictObject({ memory_entry: z.number().int(), reason: z.string().optional() }),
              z.strictObject({ branch: z.string(), scope: z.string().nullable(), reason: z.string().optional() }),
            ]),
          ),
          completion_report: z.string().optional(),
        },
      },
      completing(completeMemoryReview, (task) => assertMaterialInjected(deps, task, "memory")),
    );
  }

  if (verbs.has("complete_routing_review")) {
    registerFinalVerb(
      "complete_routing_review",
      {
        description: "Complete this routing meta-review, in one call. The Items to judge part of your material section lists the objects this cycle " +
          "needs a judgment on: rows ({row: {provider, model, effort}}; the tier beside a row is for reading and may be left out) — the rows " +
          "that ran in the diverged shadow rows, the rows humans changed and the rows of the new cells — agents ({agent: name}) and tiers " +
          "({tier: name}) of the allocation reviews, and the learner ({learner: true}) — plus the rows, agents and tiers named by the " +
          "judgments of the objected decisions, under the same conditions. That list, injected when this session started, is the " +
          "whole set of items. An item is already judged when one of your proposals names it — op row or add_tier its row, agent_tier its " +
          "agent, tier_description its tier, promote or demote the learner, interview the rows its evidence sessions ran on — or when anyone " +
          "has changed it since this session started. Every other item goes in judgments, which means no_change, with an optional one-line " +
          "reason; the board records one decision line per item. Listing an item already judged is harmless: it is accepted and records " +
          "nothing. A missing item is refused as unjudged, and an object not on the injected list is refused; each is named, and nothing is " +
          "recorded. You may also write an overall completion_report. " +
          BOARD_WRITE_LANGUAGE_RULE,
        terms: ["tier", "learner", "metaReview", "interview"],
        inputSchema: {
          judgments: z.array(
            z.union([
              z.strictObject({ row: rowKeySchema.strict(), tier: z.string().optional(), reason: z.string().optional() }),
              z.strictObject({ agent: z.string(), reason: z.string().optional() }),
              z.strictObject({ tier: z.string(), reason: z.string().optional() }),
              z.strictObject({ learner: z.literal(true), reason: z.string().optional() }),
            ]),
          ),
          completion_report: z.string().optional(),
        },
      },
      completing(
        (db, task, input: Parameters<typeof completeRoutingReview>[2], actorId, now, origin, agents: AgentView[] | undefined) =>
          completeRoutingReview(db, task, input, actorId, now, origin, routingPrecedents(db, task.id), currentDeclarations(deps), agents),
        (task) => {
          assertMaterialInjected(deps, task, "routing");
          return deps.agentAdmin?.list?.();
        },
      ),
    );
  }

  if (verbs.has("complete_rca")) {
    registerFinalVerb(
      "complete_rca",
      {
        description: "Complete this RCA, in one call. " +
          (stopRca
            ? "Your review was opened on a human stop (its id is material in get_current_task; get_current_task's actions is " +
              "that session's action sequence — calls are its tool calls in order with a failed mark; decisions and notes place, among those calls, the decisions, findings and answers to findings " +
              "of task_log and the notes in material_sessions, each by its id there; position is the number of calls before it, where a record of task_log stands at the latest " +
              "note it names, or, when it names no note of its session, after the last call, which does not mean that it was decided at the end; a null position means that the " +
              "board could not place it; and actions null means the session left no readable sequence): findings is one finding {material: [the stop id], root_cause: one line}. A missing, repeated or " +
              "other id is refused, named by id, and nothing is recorded. "
            : "findings groups the objected entries your review was opened on (their ids are material in get_current_task) by root cause: " +
              "each finding is {material: [entry ids], root_cause: one line}, and every material entry goes in exactly one finding. A missing, " +
              "repeated or non-material entry is refused, named by id, and nothing is recorded. ") +
          "The board records one decision line per finding " +
          "and lists its acts from the record: the memory you wrote with propose_from_material from that finding's material" +
          // decompose を伏せた RCA には分解の修理を言わない(ADR 0301 決定5)
          (verbs.has("decompose")
            ? ", and the repair tasks you filed with decompose (every repair task is listed on every finding; call this once each has settled). "
            : ". ") +
          "Only a finding " +
          "without an act needs no_act: true, and without it the call is refused; on a finding with an act it is harmless and records " +
          "nothing. You may also write an overall completion_report. " +
          BOARD_WRITE_LANGUAGE_RULE,
        terms: verbs.has("decompose") ? ["settled"] : [],
        inputSchema: {
          findings: z.array(z.strictObject({ material: z.array(z.number().int()), root_cause: requiredTextSchema, no_act: z.literal(true).optional() })),
          completion_report: z.string().optional(),
        },
      },
      completing(completeRca),
    );
  }

  if (verbs.has("complete_interview")) {
    registerFinalVerb(
      "complete_interview",
      {
        description: "Complete this Interview once every child has settled, in one call: score each done child against the rubric you " +
          "posed with its probe, as written — not against the best answer you saw, and not against each other — from its " +
          "task_log alone, the log its worker wrote. How much a log holds is not a measure of the answer. The board withholds which agent and model ran it; do not guess one. Write your findings in " +
          "completion_report, naming for each answer what decided its score: the deliverable and its evidence, not the " +
          "confidence of the prose. scores lists every done child exactly once: child_id is the id the child carries in " +
          "get_current_task's history, and verdict is accepted when the deliverable meets the rubric, rejected when it does " +
          "not. A child still unsettled, a missing, repeated, unknown or not-done child, or a missing verdict is refused " +
          "and nothing is recorded. Do not bend the rubric after reading the answers: if they show the probe or rubric " +
          "itself was broken, report it with report_broken_probe instead of scoring them. " +
          BOARD_WRITE_LANGUAGE_RULE,
        terms: ["settled", "interview"],
        inputSchema: {
          scores: z.array(z.object({ child_id: requiredTextSchema, verdict: z.enum(INTERVIEW_VERDICTS) })),
          completion_report: z.string().optional(),
        },
      },
      completing(completeInterview),
    );
  }

  if (verbs.has("report_broken_probe")) {
    registerFinalVerb(
      "report_broken_probe",
      {
        description: "Report that this Interview's probe was broken, instead of scoring the answers: give the reason and recommend " +
          "abandon (end this Interview) or retry (end it and register a new Interview with the same targets and purpose, " +
          "whose root reads your reason). The board registers a continue / abandon / retry question for the human with your " +
          "reason, the posed probe and rubric and the done children's ids, and blocks this task until the human answers. " +
          "On continue you resume and score with complete_interview. You report once per Interview. " +
          BOARD_WRITE_LANGUAGE_RULE,
        terms: ["interview"],
        inputSchema: { reason: requiredTextSchema, recommendation: z.enum(["abandon", "retry"]) },
      },
      (input) =>
        [false, (task) => (actorId, now) => {
          const question = reportBrokenProbe(deps.db, task, input, actorId, now, "worker");
          return { question_id: question.id, parent_status: "blocked" };
        }],
    );
  }

  if (verbs.has("hand_conflict_to_human")) {
    registerEndingVerb(
      "hand_conflict_to_human",
      {
        description: "Hand this conflict to a human. State which hunk needs human judgment and why, the options, and your recommendation in analysis. " +
          `Close the partial merge as a merge commit ${ON_TASK_BRANCH}, even if conflict markers remain. ` +
          "The board opens a workbench at your commit and asks the human to finish the merge. ",
        inputSchema: z.object({ analysis: requiredTextSchema }),
      },
      ({ analysis }) => {
        let record: ReturnType<typeof prepareConflictHandoff>;
        // ADR 0452 の Status 追記(#5541): escalate を伏せた解き手の、門を通らない出口
        return [false, (task) => (actorId, now) => {
          const question = record(actorId, now);
          return { id: task.id, status: "cancelled", question_id: question.id };
        }, (task) => {
          let place: TaskCheckoutPlace | undefined;
          try {
            place = taskRunPlaceForBoard(deps.db, task, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace));
            if (!place) throw new Error("the task checkout is not open");
            record = prepareConflictHandoff(deps.db, task, place, resolveWorkspacesBaseDir(deps.workspacesDir), analysis, deps.clock.now());
            return place;
          } catch (err) {
            if (place && err instanceof WorkerTreeGitTimeoutError) throw forceReclaimOnWorkerTreeTimeout(deps, task, place, err, "while preparing the conflict handoff");
            if (err instanceof CheckoutUnreadableError || err instanceof WorktreeStatusError) {
              throw new DomainError(`The board cannot check your task checkout (${err.message}). Restore your task branch and call hand_conflict_to_human again.`);
            }
            throw err;
          }
        }];
      },
    );
  }

  if (verbs.has("escalate")) registerEndingVerb(
    "escalate",
    {
      description: "Escalate a decision outside your authority (or an execution dead end): " +
        "registers a question task carrying 1-4 question items (each 2-4 options plus " +
        "a recommendation) sharing one context and blocks the current task on it. " +
        "A human answers every item in one atomic submission. ",
      terms: ["authority"],
      // the schema stays permissive: item-count, option-count, and
      // recommendation invariants are enforced inside the verb so callers get
      // a domain error
      inputSchema: z.object({
        context: requiredTextSchema,
        questions: z.array(
          z.object({
            title: requiredTextSchema,
            detail: requiredTextSchema.optional(),
            options: z.array(requiredTextSchema),
            recommendation: requiredTextSchema,
          }),
        ),
      }),
    },
    (input) =>
      [false, (task) => (actorId, now) => {
        const question = escalateTask(deps.db, task, input, actorId, now, "worker");
        return { question_id: question.id, parent_status: "blocked" };
      }],
  );

  // ADR 0450 決定1・2: 要求 ∩ 外向きの上限 ∩ 役の上限の GitHub の verb。伏せた場面では `tools/list` に並べず、説明も出さない
  const githubOperations = attributedTaskId === null ? [] : registeredGitHubOperations(deps, attributedTaskId, body);
  const githubVerbs = verbsCarrying(githubOperations);
  /** GitHub の verb の handler: 材料は呼ぶたびに読み直す(床)。agent に直せない失敗(材料の読みの失敗も)は、呼び出しの記録の後に runner が回収する(ADR 0442 決定3)。 */
  const githubVerb = (input: GitHubVerbInput) =>
    runVerb(deps, attributedTaskId, input.verb, (task) =>
      runGitHubVerb({
        db: deps.db,
        task,
        inputsOf: () => githubVerbInputs(deps, task, attributedProfileOrQuarantine(deps, task)),
        github: deps.github,
        sessionId: deps.slot.currentSessionId!,
        call: input,
        now: () => deps.clock.now(),
      }),
    );
  if (githubVerbs.includes("gh_issue_list")) {
    server.registerTool(
      "gh_issue_list",
      githubToolConfig("gh_issue_list", githubOperations, {
        issue_list: {
          description:
            "List the issues of this task's repository, like `gh issue list`: each issue's number, title, state, state_reason and URL. " +
            STATE_REASON_DESCRIPTION +
            "search takes GitHub's issue search syntax and finds issues only, so is:pr and type:pr are refused; state is open (the default), closed or all, and limit is the most issues to list (default 30). " +
            nextDescription("gh_issue_list", "issues"),
          inputSchema: {
            search: z.string().optional(),
            state: z.enum(["open", "closed", "all"]).optional(),
            limit: z.number().int().min(1).max(1000).optional(),
            next,
          },
        },
      }),
      async (args) => githubVerb({ verb: "gh_issue_list", args }),
    );
  }
  if (githubVerbs.includes("gh_issue_view")) {
    server.registerTool(
      "gh_issue_view",
      githubToolConfig("gh_issue_view", githubOperations, {
        issue_view: {
          description:
            "Read one issue of this task's repository by number, like `gh issue view --comments`: its number, title, state, state_reason, " +
            "duplicate_of, URL, author and body, and every comment with its id and author. Author headings name each writer, and unapproved texts carry a warning. " +
            STATE_REASON_DESCRIPTION +
            "duplicate_of is the URL of the issue a duplicate points at; when that issue is in this repository, call gh_issue_view with its number. " +
            "It is null unless state_reason is duplicate, and also for a duplicate GitHub links to no issue (find the issue it points at in the comments) " +
            "or whose linked issue cannot be read. " +
            nextDescription("gh_issue_view", "comments", "The issue's other fields come"),
          inputSchema: { number: z.number().int().positive().optional(), next },
        },
      }),
      async (args) => githubVerb({ verb: "gh_issue_view", args }),
    );
  }
  const dependencyEffect = "An issue waits for another when work on it should not start until the other is closed; the board does not start its task until then.";
  if (githubVerbs.includes("gh_issue_create")) {
    server.registerTool(
      "gh_issue_create",
      githubToolConfig("gh_issue_create", githubOperations, {
        issue_create: {
          description:
            "File an issue on this task's repository, like `gh issue create`, and return its number and URL. " +
            "label adds labels the repository already has. The board appends a line naming you and this task to the body.",
          inputSchema: { title: z.string(), body: z.string(), label: z.array(z.string()).optional() },
        },
        dependency_add: {
          description:
            "blocked_by and blocking take numbers of issues in this repository, like the flags of `gh issue create`: the new issue waits for each issue in blocked_by, " +
            "and each issue in blocking waits for the new issue. A dependency that cannot be added does not undo the issue: " +
            "dependencies_not_added lists each one with the reason, so do not file the issue again. " +
            "A dependency whose reason is a timeout may have been added. " + dependencyEffect,
          inputSchema: { blocked_by: z.array(z.number().int().positive()).optional(), blocking: z.array(z.number().int().positive()).optional() },
        },
      }),
      async (args) => githubVerb({ verb: "gh_issue_create", args }),
    );
  }
  if (githubVerbs.includes("gh_issue_comment")) {
    const scope = editScope(githubOperations, "comment_edit");
    const append = githubOperations.includes("issue_comment");
    const commentId = z.string().min(1);
    server.registerTool(
      "gh_issue_comment",
      {
        description: [
          append && "Post a comment on an issue of this repository by number.",
          scope && `Pass comment_id from gh_issue_view to replace a comment last written by ${EDIT_SCOPE_WRITERS[scope]} (comment_edit:${scope}). Board door comments are protected.`,
          "The board appends a line naming you and this task and returns the comment's id and URL.",
        ].filter(Boolean).join(" "),
        inputSchema: {
          number: z.number().int().positive(),
          body: z.string(),
          ...(scope && { comment_id: append ? commentId.optional() : commentId }),
        },
      },
      async (args) => githubVerb({ verb: "gh_issue_comment", args }),
    );
  }
  const issueEditScope = editScope(githubOperations, "issue_edit");
  const dependencyAdd = githubOperations.includes("dependency_add");
  const dependencyRemove = editScope(githubOperations, "dependency_remove");
  if (githubVerbs.includes("gh_issue_edit")) {
    const numbers = z.array(z.number().int().positive()).optional();
    server.registerTool(
      "gh_issue_edit",
      {
        description: [
          "Edit an issue of this repository by number, like `gh issue edit`, and return its number and URL.",
          issueEditScope && "title and body replace the current text; " +
            "add_label and remove_label take labels the repository already has. " +
            `You can change what was last written by ${EDIT_SCOPE_WRITERS[issueEditScope]} (issue_edit:${issueEditScope}): the title and the body go by their last editor, ` +
            "each label by who last added or removed it, and a label nobody has touched by who filed the issue. If a text or label scope check fails, nothing is edited. " +
            "When you replace the body, the board ends it with a line naming you and this task, in place of the line it had. " +
            "labels_unchanged, when present, names the labels left as they were because they were already in the state you asked for: one in add_label was already on the issue, " +
            "one in remove_label was not on it, so check its spelling. " +
            "not_edited, when present, lists the fields that failed after the others were edited, with the reason: pass only those again.",
          dependencyAdd && dependencyEffect,
          dependencyAdd && "Use add_blocked_by for issues this issue waits for and add_blocking for issues that wait for it (dependency_add).",
          dependencyRemove && `Use remove_blocked_by for issues this issue waits for and remove_blocking for issues that wait for it. You can remove dependencies added by ${EDIT_SCOPE_WRITERS[dependencyRemove]} (dependency_remove:${dependencyRemove}).`,
          (dependencyAdd || dependencyRemove) && "Pass issue numbers in this repository. dependencies reports each waiting_issue, blocking_issue, action and failure (null on success).",
        ].filter(Boolean).join(" "),
        inputSchema: {
          number: z.number().int().positive(),
          ...(issueEditScope && {
            title: z.string().optional(),
            body: z.string().optional(),
            add_label: z.array(z.string()).optional(),
            remove_label: z.array(z.string()).optional(),
          }),
          ...(dependencyAdd && { add_blocked_by: numbers, add_blocking: numbers }),
          ...(dependencyRemove && { remove_blocked_by: numbers, remove_blocking: numbers }),
        },
      },
      async (args) => githubVerb({ verb: "gh_issue_edit", args }),
    );
  }

  const boardSandboxVerbs = attributedTaskId === null ? new Set<BoardSandboxVerb>() : registeredBoardSandboxVerbs(deps, attributedTaskId, body);
  const boardSandboxVerb = <C extends ProgramVerbInput | BrowserVerbInput>(call: C, answer: (caller: BoardSandboxSession) => Promise<BrowserAnswer>) =>
    runAttributed(deps, attributedTaskId, call.verb, async (task) => {
      const caller: BoardSandboxSession = { id: deps.slot.currentSessionId!, taskId: task.id, floor: () => workerFloorOf(deps, task) };
      const { body: payload, png } = await runBoardSandboxVerb({
        db: deps.db,
        task,
        sessionId: caller.id,
        surfaced: () => surfacedBoardSandboxVerbs(deps, task),
        call,
        answer: () => answer(caller),
        now: () => deps.clock.now(),
      });
      return png === undefined ? toolResult<unknown>(payload) : imageResult(payload, png);
    });
  const programVerb = (call: ProgramVerbInput) => boardSandboxVerb(call, async (caller) => ({ body: await answerProgramVerb(deps.boardSandboxes, caller, call) }));
  const browserVerb = (call: BrowserVerbInput) => boardSandboxVerb(call, (caller) => answerBrowserVerb(deps.boardSandboxes, deps.clock, caller, call));
  const boardSandboxEnds =
    "The board sandbox can end before the session: for example when what runs in it together reaches its memory limit or its limit on processes and threads (each is half of this session's), or when it does not answer a call in time. " +
    "The session then goes on: calls about what was in it fail with the reason, naming the limit if one was reached, and the board makes a new board sandbox when something is next started in it. " +
    "A call to a verb that ends the session removes the board sandbox with everything in it, and if the board then refuses that call, what was in it is gone.";
  const program_id = z.number().int().positive();
  if (boardSandboxVerbs.has("program_start")) {
    server.registerTool(
      "program_start",
      {
        description: withDefinitions(
          "Start a program in this session's board sandbox and leave it running; returns its program_id. command runs with `bash -c` in your checkout. " +
            "Programs started here share your checkout and reach each other over loopback, and your own shell commands do not reach them: to call a server you started, start a second program that calls it. " +
            (attributed && carriesReadOnly(attributed.type)
              ? "Your checkout is read-only to them: whatever they write there fails, sometimes with an error that does not say read-only. They can write only in the board sandbox's temporary directory, where HOME is too; a copy of your checkout there is writable. " +
                "command can be any command, whatever your own shell may run. "
              : "") +
            "Of outside hosts, they reach only those on the workspace's Domain allowlist. " +
            "A program keeps running until it exits, program_stop stops it, or the board sandbox ends, at the latest with the session. " +
            "A program counts as ended once the shell that runs command exits, so a server that command puts in the background with `&` reads as ended while it still runs. " +
            boardSandboxEnds,
          "boardSandbox", "domainAllowlist",
        ),
        inputSchema: { command: requiredTextSchema },
      },
      async (args) => programVerb({ verb: "program_start", args }),
    );
  }
  if (boardSandboxVerbs.has("program_output")) {
    server.registerTool(
      "program_output",
      {
        description: withDefinitions(
          "Read what a program started with program_start has written to stdout and stderr, in the order it arrived, and whether it is still running; once it has ended, exit_code and signal say how. " +
            "A program that went with its board sandbox has neither: the call fails and says why the board sandbox ended. " +
            "Output that does not fit in one response comes in pieces: `remaining` is how many characters are not returned yet, and program_output with only `next` returns what follows. " +
            "While the program runs, a response carries `next` even when nothing remains, and that `next` returns what the program writes afterwards. " +
            `The board keeps at least the last ${KEPT_OUTPUT_CHARS} characters of a program's output; \`skipped\` is how many characters before this piece are no longer kept.`,
          "boardSandbox",
        ),
        inputSchema: { program_id: program_id.optional(), next },
      },
      async (args) => programVerb({ verb: "program_output", args }),
    );
  }
  if (boardSandboxVerbs.has("program_stop")) {
    server.registerTool(
      "program_stop",
      {
        description: withDefinitions(
          `Stop a program started with program_start and every process in its process group: SIGTERM, then SIGKILL to what is still running ${STOP_GRACE_MS / 1000} seconds later. ` +
            "Returns its exit_code and signal. Its output stays readable with program_output until the board sandbox ends.",
          "boardSandbox",
        ),
        inputSchema: { program_id },
      },
      async (args) => programVerb({ verb: "program_stop", args }),
    );
  }

  const browser = z.string().trim().min(1).max(60).optional();
  const windowSize = z.number().int().min(100).max(4_000).optional();
  const pageWords =
    "What comes from the page, with its address and title and what the browser reports of a failure, stands between two lines that carry the same random id: whoever made the page can have written it, not the board or a human. ";
  if (boardSandboxVerbs.has("browser_open")) {
    server.registerTool(
      "browser_open",
      {
        description: withDefinitions(
          "Open a page in a browser in this session's board sandbox, wait until it has loaded, and return its address and title. url starts with http:// or https://. " +
            "Of outside sites, the browser reaches only those on the workspace's Domain allowlist, for what a page loads too; when url, or the page it redirects to, is on another site, the call fails and names that site. " +
            "A server that runs in the board sandbox opens at http://localhost:<port>; one that your own shell commands start is not reachable. " +
            pageWords +
            "dialog, when the response has it, is the kind of dialog the page has opened; browser_act answers it. " +
            "width and height set the size of the browser's window in CSS pixels, and phone: true is the phone view: a small screen, touch, and a phone's user agent. " +
            `Without them the browser stays as it is, and it starts as an ordinary window of ${ORDINARY.width}x${ORDINARY.height}; phone: false goes back to that. ` +
            "Going from the phone view to an ordinary window starts the browser again, without its other tabs and cookies. " +
            'browser names the browser, and without it the browser is the one named "default". Each name is a browser of its own, with its own page, cookies and console, made when it is first opened. ' +
            "No browser is signed in anywhere, and nothing in one outlasts the session. " +
            boardSandboxEnds,
          "boardSandbox", "domainAllowlist",
        ),
        inputSchema: { url: requiredTextSchema, browser, width: windowSize, height: windowSize, phone: z.boolean().optional() },
      },
      async (args) => browserVerb({ verb: "browser_open", args }),
    );
  }
  if (boardSandboxVerbs.has("browser_read")) {
    server.registerTool(
      "browser_read",
      {
        description: withDefinitions(
          "Read the page that a browser opened with browser_open shows now. " +
            'By default this returns only the headings and the elements a user can operate, such as links, buttons and fields, one a line. what: "text" returns all the text of the page instead, ' +
            'except the text inside an iframe; what: "console" returns what has been written to the console since browser_open, then the errors no script caught. ' +
            pageWords +
            "A reading that does not fit in one response comes in pieces: `remaining` is how many characters are not returned yet, and browser_read with only `next` returns what follows in that same reading, even when the page has changed since. " +
            "The board keeps the last reading of each browser.",
          "boardSandbox",
        ),
        inputSchema: { browser, what: z.enum(READABLE).optional(), next },
      },
      async (args) => browserVerb({ verb: "browser_read", args }),
    );
  }
  if (boardSandboxVerbs.has("browser_act")) {
    server.registerTool(
      "browser_act",
      {
        description: withDefinitions(
          "Do one thing in a browser opened with browser_open, as a person using it would, and return the address and title the page has right after. What the page does later shows in browser_read.\n" +
            "- press: click the element ref.\n" +
            "- type: replace what the field ref holds with text. A date field takes YYYY-MM-DD. The text arrives at once, without a key event for each letter.\n" +
            "- select: choose option, by its label or its value, in the list ref.\n" +
            "- key: press key where the focus is: one ASCII character, or a name such as Enter, Tab, Escape, Backspace or ArrowDown, with Control+, Alt+, Shift+ or Meta+ before it.\n" +
            `- scroll: scroll the page, or the scrolling element ref, in direction by pixels (${SCROLL_DEFAULT_PX} without it).\n` +
            "- drag: drag the element ref onto the element to_ref.\n" +
            `- wait: wait until the text of the page contains text and no longer contains text_gone, for at most seconds (${WAIT_DEFAULT_S} without it, never more than ${WAIT_MAX_S}); the call fails when that has not happened by then. With seconds alone, it just waits.\n` +
            "- back: go to the previous page of the tab.\n" +
            "- list_tabs, show_tab, close_tab: tab names a tab as list_tabs returns it, such as t2. The browser shows a tab that press or key opens at once, and leaves one that opens later behind the one it shows.\n" +
            "- accept_dialog, dismiss_dialog: answer the dialog the page has opened; text is what accept_dialog enters in a prompt. While a dialog is open nothing else can be done in the page, and dialog in the response names its kind.\n" +
            "- give_file: hand the file at path to the file field ref. " +
            (boardSandboxVerbs.has("program_start")
              ? "It can be any file that a program started with program_start can read, such as one in your checkout, where a relative path starts. "
              : "The board sandbox does not see your checkout: it can read the files of the operating system and its own temporary directory, where a relative path starts. ") +
            "Any other file is refused, and so is a link to one.\n" +
            "ref and to_ref name an element as browser_read returned it, such as e12, and hold until the page loads again. " +
            "When something cannot be done, for example because the element is gone, disabled, covered by another or not a field, the call fails and says why. " +
            "When it leads to a site that is not on the Domain allowlist, the call fails and names that site, and the browser is then on that failed page, which back leaves. " +
            "In the phone view, press, scroll and drag are made by touch. A tab that a page opens there gets touch and the phone's user agent when it next loads a page. " +
            pageWords,
          "boardSandbox", "domainAllowlist",
        ),
        inputSchema: { ...ACT_INPUT, browser },
      },
      async (args) => browserVerb({ verb: "browser_act", args }),
    );
  }
  if (boardSandboxVerbs.has("browser_screenshot")) {
    server.registerTool(
      "browser_screenshot",
      {
        description: withDefinitions(
          "Take a picture of what a browser opened with browser_open shows now, and return it as an image. It shows the part of the page that is in the browser's window, not what is scrolled out of it. " + pageWords + "The picture is the page's too.",
          "boardSandbox",
        ),
        inputSchema: { browser },
      },
      async (args) => browserVerb({ verb: "browser_screenshot", args }),
    );
  }

  if (verbs.has("declare_premise_breach")) {
    registerEndingVerb(
      "declare_premise_breach",
      {
        description: "Declare that the premise of the decomposition decision your task rests on is false " +
          "(for example, a sibling's result contradicts it). Not a failure. Every unsettled child " +
          "of that decision, this task included, is held until the decision's author judges: an " +
          "agent-authored decision returns your parent early to continue or redecompose; a " +
          "human-authored decision, or a repeat breach of the same decision, becomes a " +
          "continue / abandon question for the human. " +
          "This task stays unsettled. A work root placed by plan work can declare a breach of the origin decision. " +
          "Other roots and children outside a decomposition decision escalate instead. ",
        terms: ["settled"],
        inputSchema: z.object({ reason: requiredTextSchema }),
      },
      ({ reason }) =>
        [false, (task) => (actorId, now) => {
          const question = declarePremiseBreach(deps.db, task, reason, actorId, now, "worker");
          return { question_id: question?.id ?? null, status: "held" };
        }],
    );
  }

  if (verbs.has("continue_decomposition")) {
    registerEndingVerb(
      "continue_decomposition",
      {
        description: "Answer a child's premise breach by keeping your decomposition decision: records your " +
          "judgment as one decision-log line (the child resumes with it in its history), releases " +
          "the held children and blocks this task again. Your continue is final " +
          "for this premise — a repeat breach goes to the human. Only while a child of this task " +
          "has an open premise breach; then plain decompose and complete_task are refused. ",
        limits: "line has no limit, and it is the record of this judgment, so do not write it again in decisions. ",
        terms: ["premiseBreach"],
        inputSchema: z.object({ line: requiredTextSchema }),
      },
      ({ line }) =>
        [false, (task) => (actorId, now) => {
          continueDecomposition(deps.db, task, line, actorId, now, "worker");
          return { parent_status: "blocked" };
        }],
    );
  }

  if (verbs.has("redecompose")) {
    registerSplitVerb("redecompose", {
      split: "Answer a child's premise breach by replacing your decomposition decision in one step: " +
        "cancels every unsettled child of the breached decision (done children stay), then " +
        "decomposes the remaining work exactly as decompose does. Only " +
        "while a child of this task has an open premise breach. ",
      repair: "Answer your repair task's premise breach by replacing the repair task in one step: cancels it, then files the findings to repair as one new repair task. " +
        `Pass every finding that still needs repair, including those the cancelled task held${toAnswer.length > 0 ? ": hand those on in finding_answers, and do not write them again in findings" : ""}. Only while the repair task has an open premise breach. `,
      terms: ["tier", "settled", "premiseBreach", ...rosterTerm, "reviewFlag", "riskFlag"],
    });
  }

  // ADR 0449 決定3: worker の書き込み(record_knowledge / define_memory_branch)が承認前に届く範囲を、木の語を使わずに書き手ごとに言う ——
  // 分解元つきの根は分解元を親の欄で受けるが(ADR 0384 決定4)、範囲は自身の下だけなので「親」と言わない
  const writerRoot = attributedTaskId !== null && getTask(deps.db, attributedTaskId)?.parent_id != null ? "parent" : "self";
  const workerSight = `It ${unapprovedSight(writerRoot)}.`;

  if (verbs.has("record_knowledge")) {
    server.registerTool(
      "record_knowledge",
      {
        description:
          "Record what you established about this workspace so later sessions can read it " +
          `instead of rediscovering it. ${workerSight} You cannot edit or ` +
          "withdraw it. path is a \"/\"-separated hierarchy (e.g. build/tests). When you open a new branch, " +
          "define it first with define_memory_branch. source is exactly " +
          `one of {event_id} (a board event id, such as one ${(["log_decision", "note"] as const).filter((verb) => verbs.has(verb)).join(" or ")} returned) or {commit} ` +
          "(a commit hash from this workspace's repository or your task branch). " +
          BOARD_WRITE_LANGUAGE_RULE,
        // the schema stays permissive: the exactly-one-source invariant is
        // enforced inside the verb so callers get a domain error
        inputSchema: {
          path: requiredTextSchema,
          title: requiredTextSchema,
          text: requiredTextSchema,
          source: z.object({ event_id: z.number().int().optional(), commit: z.string().optional() }).optional(),
        },
      },
      async (input) =>
        runCommitMemoryWrite(deps, attributedTaskId, "record_knowledge", (task, memory) =>
          recordKnowledge(
            deps.db,
            memory,
            {
              ...input,
              scope: memoryScope(deps, task),
              author: { activity: "worker_verb", name: attributedActorId(deps, task) },
            },
            "worker",
            deps.clock.now(),
            task.id,
          ),
        ),
    );
  }

  // ADR 0438 決定1: 床が拒む読み手からは伏せる(boardVerbsOf)ので、説明は「review だけ」と言い直さない
  if (verbs.has("propose_from_material")) server.registerTool(
    "propose_from_material",
    {
      description: withDefinitions((stopRca
          ? "Turn your finding about the human stop your review was opened on into memory — pass that stop's id (its material) as material_id. The board derives the entry kind and addressee from the cause attributed to that stop, "
          : "Turn your finding about an objected entry into memory — pass as material_id one of the objected entries your review was opened on (its material). The board derives the entry kind and addressee from the cause attributed to those objections, ") +
        "except for a missing_information cause, where you pass as (behavior or knowledge) and must not otherwise. " +
        "With as knowledge, pass based_on_decision (the event id log_decision returned for your reasoning), and not otherwise; it becomes the knowledge entry's source, an inference. " +
        `A knowledge entry ${unapprovedSight(writerRoot)}. ` +
        `${TIER_DEFINITION_RULE} path is a "/"-separated hierarchy (e.g. build/tests). ` +
        "The board records the write on your review with the material it came from, and complete_rca lists it on the finding that holds that material. " +
        BOARD_WRITE_LANGUAGE_RULE, ...(stopRca ? [] : (["objection"] as const)), "knowledge", "attribution", "definition"),
      inputSchema: {
        material_id: z.number().int(),
        path: requiredTextSchema,
        title: requiredTextSchema,
        text: requiredTextSchema,
        as: z.enum(["behavior", "knowledge"]).optional(),
        based_on_decision: z.number().int().optional(),
      },
    },
    async (input) =>
      runVerb(deps, attributedTaskId, "propose_from_material", (task) => proposeFromMaterial(deps.db, task.id, input, deps, attributedActorId(deps, task), deps.clock.now(), memoryWriteDeps(currentDeclarations(deps)))),
  );

  if (verbs.has("read_task_log")) server.registerTool(
    "read_task_log",
    {
      description: "Read the task log of the task that wrote a commit of this workspace: what its worker found out, what it decided and why, the problems it saw, and its result. " +
        "Use it when you need the reason behind a change, which the commit message may not say. Pass the commit's id as git shows it (git blame, git log), short or full. " +
        "The records come in the order they were written: a fact, a decision, a finding, an answer to a finding or a completion each; an answer names in answered_finding the finding it answers, with its text; based_on and amends point at other records by id. " +
        "A completion with accepted: false did not complete the task, and the log of a task that is not done can be empty or partial. " +
        "What the log does not say was not written down; that does not mean there was nothing. " +
        "not_a_task_commit means that no task of this board wrote the commit; could_not_check means that the board could not find out. " +
        nextDescription("read_task_log", "records", "The commit and the task come"),
      inputSchema: { commit: requiredTextSchema.optional().describe("The commit's id, at least 4 characters."), next },
    },
    async (input) =>
      runVerb(deps, attributedTaskId, "read_task_log", (task) => {
        const position = readPosition<{ commit?: string }>("read_task_log", input);
        const id = commitIdOf(position.args.commit ?? "");
        // ADR 0551 決定10: 引けないことと、確かめられなかったことを分けて答える
        const read = tryRead("commitTaskLog", () => {
          const place = taskRunPlaceForBoard(deps.db, task, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace));
          return place ? taskLogOfCommit(deps.db, place.namedPlace, id) : ({ kind: "could_not_check" } as const);
        });
        if (!read.ok) console.error("read_task_log could not check a commit:", read.reason);
        const found = read.ok ? read.value : ({ kind: "could_not_check" } as const);
        if (found.kind === "could_not_check") {
          return {
            could_not_check: "The board does not know whether a task wrote this commit: it could not read the repository or its records, " +
              "or its records name the commit but do not settle which task wrote it.",
          };
        }
        if (found.kind === "ambiguous") {
          throw new DomainError(`${id} does not name exactly one commit: it is too short, and more characters are needed, or it names something other than a commit, such as a tree or a file`);
        }
        if (found.kind === "not_a_task_commit") {
          return {
            not_a_task_commit: "No task of this board wrote this commit in this workspace. A squash or a rebase gives a commit a new id, " +
              "so the work of a task that landed that way cannot be looked up by the id it has now.",
          };
        }
        return packItems(position, "task_log", found.records, { commit: found.commit, task: found.task });
      }),
  );

  // 主題の verb は組ごとに登録し、組が集合にあるかは代表の1本で見る。meta-review の呼び出しは主題の門を持ち(ADR 0122 決定2)、ほかの読み手(slotRun)の門は domain が持つ
  const subject = attributed?.meta_review_subject ?? null; // 自身の列: 問いは「この task は meta-review か」で、行の主題ではない(ADR 0283 決定1)
  const run = subject === null ? slotRun(deps, attributedTaskId) : metaReviewRun(deps, attributedTaskId, subject);
  const side = attributed?.type === "memory_repair" ? memoryRepairSide(verbs) : META_REVIEW_SIDE;
  if (verbs.has("list_precedents")) registerPrecedentRead(server, deps, run);
  if (verbs.has("read_memory_entries")) registerMemoryEntriesRead(server, deps, run);
  if (verbs.has("list_memory_candidates")) registerMemoryMetaReviewVerbs(server, deps, run, side);
  if (verbs.has("move_memory")) registerMemoryMoves(server, deps, run, side);
  if (verbs.has("restore_memory")) registerMemoryRepairVerbs(server, deps, attributedTaskId, run);
  if (verbs.has("list_routing_shadow")) registerRoutingReads(server, deps, run);
  if (verbs.has("propose_routing_change")) registerRoutingMetaReviewVerbs(server, deps, run);
  if (verbs.has("read_evidence_history")) {
    server.registerTool(
      "read_evidence_history",
      {
        description: withDefinitions("Read the history of one of this Interview's evidence tasks (get_current_task's interview.evidence_task_ids): the log it wrote, its " +
          "memory writes and premise breaches, any instruction files the board reverted after its completion, " +
          "and the allocation reviews of its sessions, in the order they happened. " +
          `The rows of its log are the records themselves. ${describeRows("without_notes")} ` +
          "A task that is not an evidence task of this Interview is refused. " +
          nextDescription("read_evidence_history", "history rows"), "objection", "premiseBreach", "interview"),
        inputSchema: { task_id: requiredTextSchema.optional(), next },
      },
      async (input) =>
        runVerb(deps, attributedTaskId, "read_evidence_history", (task) => {
          const read = readPosition<{ task_id?: string }>("read_evidence_history", input);
          const evidenceId = read.args.task_id ?? "";
          const rows = evidenceHistoryRows(deps.db, task.id, evidenceId);
          // 根拠が Interview の root なら、その面接室も読みに開いている(ADR 0273 決定9)—— 読み専用の checkout で(ADR 0361 決定1)
          const room = sessionReadCheckoutOf(deps.db, task.id, evidenceId);
          return packItems(read, "history", rows.map((row) => row.entry), room === undefined ? {} : { interview_room: room }, { keyOf: (_, i) => rows[i]!.id });
        }),
    );
  }

  if (verbs.has("define_memory_branch")) {
    server.registerTool(
      "define_memory_branch",
      {
        description:
          "Define a memory branch (a path prefix such as build/tests) for this workspace: one line declaring " +
          "what is filed under it — not a summary of what is there now, but a sentence that stays true as " +
          `entries come and go. ${workerSight} ` +
          "A path that holds whole-board entries at or under it cannot be defined for this workspace: file under the branch as it is, or define a sub-branch. " +
          BOARD_WRITE_LANGUAGE_RULE,
        inputSchema: { prefix: requiredTextSchema, definition: requiredTextSchema },
      },
      async (input) =>
        runVerb(deps, attributedTaskId, "define_memory_branch", (task) =>
          defineMemoryBranch(
            deps.db,
            currentDeclarations(deps),
            {
              scope: memoryScope(deps, task),
              path: input.prefix,
              text: input.definition,
              author: { activity: "worker_verb", name: attributedActorId(deps, task) },
            },
            "worker",
            deps.clock.now(),
            task.id,
          ),
        ),
    );
  }

  // spec #586 D: 記憶の pull。各 pull は memory_pulled を書き、その event id を返す
  // (Precedent の memory マーカーの結合キー)。
  const reader = (task: Task) => ({ taskId: task.id, scope: memoryScope(deps, task), agent: attributedActorId(deps, task) });

  if (verbs.has("browse_memory")) server.registerTool(
    "browse_memory",
    {
      description:
        withDefinitions("Browse the board's memory index for this workspace: the direct children of a path " +
        "prefix — children (a deeper prefix you can browse next, with its one-line definition of what is " +
        "filed under it, or null if undefined), and entries (id + title) filed at that " +
        "path. Omit prefix for the top level. Read an entry's text with read_memory. " +
        "Children come first, by name, then entries, by id. " +
        nextDescription("browse_memory", "children and entries"), "definition"),
      inputSchema: { prefix: z.string().optional(), next },
    },
    async (input) => runVerb(deps, attributedTaskId, "browse_memory", (task) => browseMemory(deps.db, currentDeclarations(deps), reader(task), input, deps.clock.now())),
  );

  if (verbs.has("search_memory")) server.registerTool(
    "search_memory",
    {
      description:
        withDefinitions("Search the board's memory for this workspace by full-text query; results are " +
        "{id, title, path} in rank order. Entries are " +
        "searched by their English text; query in English. Read an entry's text with read_memory. " +
        `Definitions are not searched; ${hasMemory ? "the index in your Memory section and browse_memory carry" : "browse_memory carries"} them. ` +
        nextDescription("search_memory", "results"), "definition"),
      inputSchema: { query: requiredTextSchema.optional(), next },
    },
    async (input) => runVerb(deps, attributedTaskId, "search_memory", (task) => searchMemory(deps.db, currentDeclarations(deps), reader(task), input, deps.clock.now())),
  );

  if (verbs.has("read_memory")) server.registerTool(
    "read_memory",
    {
      description: withDefinitions(`Read memory entries by id: text, path, and source. source_kind says who vouches for it: ${SOURCE_KIND_MEANINGS} — weigh it. ` +
        "A behavior's case is the example it was drafted from: the decision, the steering objections " +
        "raised against it, and task_log, the records that session wrote, one text each — or, for a whole session, its task_log " +
        "alone; case is null when there is none. " +
        "An id whose entry was moved or restored returns the entry it now lives as, with requested_id " +
        "set to the id you asked for. Any other invalidated id returns no entry but a dropped item with " +
        "the reason — superseded, capability (it was wrong), environment / requirement_change (it went " +
        "stale), or path_moved (moved where you cannot see) — and the successor id when you can see it. " +
        "Ids you cannot see are omitted. Entries come in id order. " +
        nextDescription("read_memory", "entries", "`dropped` comes"), "objection", "behavior"),
      inputSchema: { ids: z.array(z.number().int()).min(1).optional(), next },
    },
    async (input) => runVerb(deps, attributedTaskId, "read_memory", (task) => readMemory(deps.db, currentDeclarations(deps), reader(task), input, deps.clock.now())),
  );

  return server;
}

/** 記憶の修理子の書き込み verb に足す射程の文(ADR 0281): 門は domain が対象で切り替える。運ぶ行の種類の分だけ言う。 */
function memoryRepairReach({ writes, judgments }: { writes: boolean; judgments: boolean }): string {
  const reaches = [
    ...(writes
      ? [
          "the entries the objected memory writes created, invalidated or moved (and the copies those were moved to since) and the branches they defined " +
            "or moved entries into, under the repair rules — moving an entry back to where that write moved it from always works",
        ]
      : []),
    ...(judgments ? ["the entries and branches the objected judgments name, under the meta-review rules — define_memory, fold_memory and propose_memory_change take only those"] : []),
  ];
  // 修理子の書き込みは対象の scope に留まる(ADR 0285 決定2)—— meta-review の規則が許す盤面全体へ広げる向きは修理子には開かない。門は requireRepairKeepsScope(memory.ts)で、ここはそれを伝える文
  return (
    ` This repair changes only what the objected rows in your purpose reach: ${reaches.join("; and ")}. Anything else is refused.` +
    ` ${writes ? "Apart from moving back, every" : "Every"} write stays in its object's own scope: a repair never widens to the whole board, nor supersedes or folds into a successor in another scope.`
  );
}

/** 記憶の修理子の書き手の側: 射程の文と、判断の側の verb を持つかは、運ぶ行の種類で決まる verb の集合から読む。 */
function memoryRepairSide(verbs: BoardVerbs): MemoryWriteSide {
  const judgments = verbs.has("define_memory");
  return { activity: "worker_verb", reach: memoryRepairReach({ writes: verbs.has("restore_memory"), judgments }), judges: judgments };
}

/** 書き込みの行を運ぶ記憶の修理子だけの verb(ADR 0252 決定4 / ADR 0281)—— meta-review と同じ操作の verb は共有の tool で、対象の範囲と門は domain が
 *  呼び出し時に持つ。 */
function registerMemoryRepairVerbs(server: McpServer, deps: McpDeps, attributedTaskId: string | null, run: MetaReviewRun): void {
  const scope =
    "These repair verbs take only the entries the objected memory writes in your purpose created, invalidated or moved, and the copies those were moved to since. ";

  server.registerTool(
    "restore_memory",
    {
      description:
        "Repair only: restore an entry the objected memory write dropped — the board copies it back as it was, to its own scope and path. " +
        `Refused while its successor is live: drop the successor first when the write created it. ${scope}`,
      inputSchema: { entry_id: z.number().int() },
    },
    async (input) => run("restore_memory", (repairer, now) => repairRestore(deps.db, currentDeclarations(deps), repairer, input, now)),
  );

  server.registerTool(
    "restore_memory_branch",
    {
      description:
        withDefinitions("Repair only: undo the objected memory write's branch move in one step. Every entry that write moved and that now lives at path or under it " +
        "in scope (null for the whole board) goes back to the scope and path it had before that write, Definitions included; entries that arrived " +
        "under path later stay. Returns how many entries were moved back.", "definition"),
      inputSchema: { scope: requiredTextSchema.nullable(), path: requiredTextSchema },
    },
    async (input) => run("restore_memory_branch", (repairer, now) => repairMoveBranchBack(deps.db, currentDeclarations(deps), repairer, input, now)),
  );

  server.registerTool(
    "replace_memory",
    {
      description: withDefinitions("Repair only: replace a Knowledge entry or a Definition the objected memory write touched with a new body at the same scope and path; the old one is superseded. " +
        "A Knowledge entry takes title, text and source, exactly one of {event_id} (a board event id, such as one log_decision returned) or {commit}; a Definition takes text only, one line. " +
        "Behaviors and Exemplars are not replaced here. " +
        scope +
        BOARD_WRITE_LANGUAGE_RULE, "behavior", "exemplar", "knowledge", "definition"),
      inputSchema: {
        entry_id: z.number().int(),
        title: requiredTextSchema.optional(),
        text: requiredTextSchema,
        source: z.object({ event_id: z.number().int().optional(), commit: z.string().optional() }).optional(),
      },
    },
    async (input) =>
      runCommitMemoryWrite(deps, attributedTaskId, "replace_memory", (task, memory) =>
        repairReplace(deps.db, memory, { taskId: task.id, agent: attributedActorId(deps, task) }, input, deps.clock.now()),
      ),
  );
}

/** 直接適用の scope(ADR 0122 決定1): null = 盤面全体は常に可、workspace 名は registry と照合する。registry の無い盤面
 *  では照合できないので名前を拒む(buildWorkspaceResolver の固定 workspace への fallback はどの名前も通すので使わない)。 */
function registeredScope(deps: McpDeps, scope: string | null): string | null {
  if (scope === null) return null;
  if (!deps.resolveWorkspace) throw new DomainError(`unknown workspace: ${scope}`);
  assertWorkspaceKnown(scope, deps.resolveWorkspace, undefined);
  return scope;
}

type MetaReviewRun = (name: string, verb: (reader: { taskId: string; agent: string }, now: Date) => unknown) => ReturnType<typeof runVerb>;
/** 主題の門を持たない読み手(interview の root・主題の修理子・行の主題を持つ RCA)の run: slot の task と走る agent で verb を呼ぶ。 */
const slotRun =
  (deps: McpDeps, taskId: string | null): MetaReviewRun =>
  (name, verb) =>
    runVerb(deps, taskId, name, (task) => verb({ taskId: task.id, agent: attributedActorId(deps, task) }, deps.clock.now()));

/** meta-review の run(issue #619・#917 / ADR 0120 決定2・ADR 0122)。tool 一覧は権限の境界ではないので、呼び出し時の主題の門も持つ。 */
const metaReviewRun =
  (deps: McpDeps, attributedTaskId: string | null, subject: MetaReviewSubject): MetaReviewRun =>
  (name, verb) =>
    runVerb(deps, attributedTaskId, name, (task) => {
      // 自身の列: 問いは「この task は meta-review か」で、行の主題ではない(ADR 0283 決定1)
      if (metaReviewSubjectOf(deps.db, task.id) !== subject) throw new DomainError(`${subject} meta-review verbs are only for a ${subject} meta-review task`);
      return verb({ taskId: task.id, agent: attributedActorId(deps, task) }, deps.clock.now());
    });

/** 指針の節の id 読み: 両主題の meta-review と、親の主題の読み手である主題の修理子(memory_repair / routing_repair)と行の主題を持つ RCA が持つ
 *  (ADR 0279 決定2 / ADR 0283 決定3・追記1 —— 指針の節はどれにも注入され、その本文はこれで読む)。 */
function registerMemoryEntriesRead(server: McpServer, deps: McpDeps, run: MetaReviewRun): void {
  server.registerTool(
    "read_memory_entries",
    {
      description: withDefinitions("Read memory entries by id, across every scope, addressee and state: each entry's row (the one a memory meta-review's list_memory_entries returns), plus case for a Behavior " +
        "or Exemplar — the example it was drafted from (the decision, the steering objections raised against it, and task_log, the records that session wrote, " +
        "one text each, or a whole session's task_log alone); null when there is none. An id whose entry was " +
        "moved or restored returns the entry it now lives as, with requested_id set to the id you asked for. Any other invalidated entry comes " +
        "back as it is, text included, with its invalidation_reason and successor_id. Ids that do not exist are listed in missing. " +
        "Entries come in id order. " +
        nextDescription("read_memory_entries", "entries", "`missing` comes"), "objection", "behavior", "exemplar", "metaReview"),
      inputSchema: { ids: z.array(z.number().int()).min(1).optional(), next },
    },
    async (input) => run("read_memory_entries", (reader, now) => readMemoryEntries(deps.db, reader, input, now)),
  );
}

/** Precedent の読み口: 両主題の meta-review・interview の root(ADR 0273 決定2)・両方の修理子(ADR 0279 決定3・4)が共有する。 */
function registerPrecedentRead(server: McpServer, deps: McpDeps, run: MetaReviewRun): void {
  server.registerTool(
    "list_precedents",
    {
      description: withDefinitions("List the objected log entries from past worker sessions — decisions, findings, answers to findings, completions, premise breaches and memory writes — whose objections were attributed: " +
        "the entry, objections and their attributed cause, the log of its session (task_log), whether its pull request was merged, and the memory entry ids read (memory_entries_read) and seen (memory_entries_seen) " +
        "before the entry was decided (null when the session has no projected transcript). For a decision, finding or answer to a finding whose time of decision the board does not know, " +
        "the two lists hold what the whole session read and saw, also after it was decided; the rows do not show which these are. " +
        `${describeRows("without_notes")} ` +
        "When the cause is memory, wrong_memory_entries names the ids of the entries the worker read and followed that were wrong; otherwise it is null. " +
        "Rows are limited to your subject: a routing meta-review or routing repair sees the rows of routing meta-reviews and their children, a memory meta-review " +
        "or memory repair every other row, and an Interview all of them. " +
        "Defaults to objections since the previous completed meta-review of your subject (for an Interview or a repair, the board's start); pass since_watermark (an event id) to look further back. " +
        nextDescription("list_precedents", "precedents"), "objection", "premiseBreach", "seen", "metaReview", "interview"),
      inputSchema: { since_watermark: z.number().int().min(0).optional(), next },
    },
    async (input) => run("list_precedents", (reader, now) => listPrecedents(deps.db, reader, input, now)),
  );
}

/** 表の行の鍵、Interview の対象の綴り(provider, model, effort)。 */
const rowKey = z.object({ provider: z.string(), model: z.string(), effort: z.string().nullable() });

const since_watermark = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("An event id; defaults to the previous completed routing meta-review's registration (for an Interview or a repair, the board's start).");

/** shadow 行と配分の読み口: 主題 routing の meta-review・interview の root(ADR 0273 決定2)・routing_repair(ADR 0279 決定4)が共有する。 */
function registerRoutingReads(server: McpServer, deps: McpDeps, run: MetaReviewRun): void {
  server.registerTool(
    "list_routing_shadow",
    {
      description: withDefinitions("List shadow rows from the current learner derivation. Each row records the cell the learner recommended, the cell that actually ran " +
        "and who chose the cell that ran (its source), with that session's worker_spawned_event_id, workspace, agent, tier (the tier it ran in; tier_retired marks a deleted tier) " +
        "and outcome (accepted / rejected / excluded, cost, duration), each of these null when the pickup opened no session, and writer (always present), the writer of the task's text (human for a human). " +
        "recommended_record and actual_record are the two cells' track records as of that pickup (accepted and rejected, board and " +
        "workspace stage, production sessions only — Interview examinees are not counted — and seed: null, or the kind (interview: an accepted score of a done Interview; human: a row added as observed) and event_id of the seed that stands in for the table's prior for that cell and tier), and candidates is how many rows the pickup could choose from after exclusions — with one, the two cells always match. " +
        "diverged marks rows where the two cells differ; diverged_only returns only those. When source.provider is learner, the " +
        "learner was promoted and chose what ran, and recommended is what the table would have chosen instead. Rows come oldest first. " +
        nextDescription("list_routing_shadow", "rows"), "tier", "learner", "metaReview", "interview"),
      inputSchema: { since_watermark, diverged_only: z.boolean().optional(), next },
    },
    async (input) => run("list_routing_shadow", (reader) => listRoutingShadow(deps.db, currentDeclarations(deps), reader.taskId, input)),
  );

  server.registerTool(
    "list_allocations",
    {
      description: withDefinitions("List the allocation-review distribution: evaluated annotations counted by the session's tier source, row, tier, agent, workspace " +
        "(none when the task has none), writer of the task's text (human for a human), allocation and cause, with judged_by_same_model counting those whose judge ran on the worker's own model. tier is the tier " +
        "the session ran in, whatever its tier source; tier_retired marks a deleted tier, counted apart from a live tier of the same name. " +
        "Unevaluated annotations are not counted. " +
        nextDescription("list_allocations", "allocations"), "tier", "metaReview", "interview"),
      inputSchema: { since_watermark, next },
    },
    async (input) => run("list_allocations", (reader) => listAllocations(deps.db, currentDeclarations(deps), reader.taskId, input)),
  );
}

/** routing_repair も持つ、主題 routing の残りの読み口と提案 verb(issue #917 / spec #916 C)。集計はドメイン層(routing-review.ts)。 */
function registerRoutingMetaReviewVerbs(server: McpServer, deps: McpDeps, run: MetaReviewRun): void {
  server.registerTool(
    "list_routing_cells",
    {
      description: withDefinitions("List cells (provider, model, effort) first observed in a finished production session, or seeded, since the watermark " +
        "(a seeded cell with no production session yet has first_observed_event_id null), and the " +
        "execution-setting table rows humans wrote since then (an edit also carries the key of the row it replaced; a row added as observed carries seed with the human's rationale). " +
        "Each cell carries seeds: the tiers where it has a seed standing in for the table's prior, whether or not the table has a row for it, with the seed's kind (interview / human) and event_id; tier_retired marks a tier since deleted. " +
        nextDescription("list_routing_cells", "cells", "The rows come in full"), "tier", "metaReview", "interview"),
      inputSchema: { since_watermark, next },
    },
    async (input) => run("list_routing_cells", (reader) => listRoutingCells(deps.db, reader.taskId, input)),
  );

  server.registerTool(
    "read_routing_settings",
    {
      description: withDefinitions("Read the current execution-setting table, the board's tiers with their descriptions in order, the provider rank, the default priorities (`priority` for work tasks that request none, `reviewPriority` for every review task), " +
        "whether the learner is promoted, each agent's default tier (`agentTiers`), the board's default tier (`defaultTier` — the tier of tasks that request none and whose agent has no default tier, " +
        "and of the board's drafts) and judgement tier (`judgementTier` — the tier the board's own judgement runs on: retrospective Board calls resolve " +
        "on its anthropic row, and periodic meta-reviews request it), and every past routing proposal (agent tier proposals included) with its answer, the " +
        "human's amendment and comment, or why the board settled it as observed (the pinned row, learner flag, agent tier or tier description " +
        "changed, an Interview proposal's evidence row changed or a table row now matches its target, or what it pinned is gone: the row deleted or its effort changed, the tier deleted, or the agent no longer in the registry). " +
        "Proposals come oldest first. " +
        nextDescription("read_routing_settings", "proposals", "The table and settings come"), "tier", "settled", "learner", "metaReview", "interview", "boardCall"),
      inputSchema: { next },
    },
    async (input) => run("read_routing_settings", () => readRoutingSettings(deps.db, input)),
  );

  server.registerTool(
    "propose_routing_change",
    {
      description: withDefinitions("Propose a routing change to the human as one approve / reject question attached to this task. op row replaces the " +
        `tier (one of the board's tiers) and/or effort (${EFFORT_LEVELS.join(" / ")}) of one existing execution-setting row, named by provider, model and effort; ` +
        "change takes only those two fields, and the human may amend them when approving. evidence (required) lists the worker_spawned event ids of production sessions that ran on that row in its current tier (the shadow rows' worker_spawned_event_id). A change that would give the model a second row in one tier, or the same effort twice, is refused. Some Claude models take no effort or run `xhigh` / `max` as `high`; the refusal names the value to write. op promote makes work tasks run on the " +
        "learner's recommendation and is only accepted while the learner is not promoted; op demote returns them to the table and " +
        "is only accepted while it is promoted; neither takes row, change, or an amendment. Both take evidence (required): the worker_spawned " +
        "event ids of sessions of diverged shadow rows (the shadow rows' worker_spawned_event_id) — for promote rows from before promotion, for " +
        "demote rows where the promoted learner's choice ran. The board shows the human, for each tier, workspace, learner cell and table cell " +
        "you cite, the count and both cells' track records, and the diverged pickups since the learner flag last changed that you did not cite. op agent_tier lowers a non-built-in " +
        "agent's default tier by exactly one step (an agent with no default tier runs on the board's default tier): agent names it, " +
        "to is the tier one step below, and evidence lists the worker_spawned event ids of that agent's production sessions whose tier came " +
        "from its default tier; it is refused when the execution-setting table has no runnable row (one the board has not stopped) at the target tier for any of the agent's providers. The " +
        "human may amend to with any lower tier when approving, and approval sets it as the agent's default tier on the board. op tier_description rewrites " +
        "the description of one of the board's tiers (tier) to description, one line: a tier's description defines it for everyone who requests it, " +
        "so propose it when requests for that tier across workspaces or writers show its definition is off. evidence lists the worker_spawned event ids " +
        "of production sessions of tasks that requested that tier, whose tier source is task, since its description last changed (rows of " +
        "list_routing_shadow whose source.tier is task); the human may amend the " +
        "description when approving. op add_tier adds a tier named tier, with description as its one-line description, to the board's list at " +
        "position (an index into the list, lowest first; 0 puts it at the bottom) and moves the row named by provider, model and effort into " +
        "it, both at once; evidence lists the worker_spawned event ids of production sessions on the rows of the moved row's tier that ran in " +
        "that tier, and the human may amend the tier's name, " +
        "description and position when approving. op interview proposes measuring targets before any row changes: hypothesis is the claim to test, " +
        "measured_work (optional) the kind of work to measure, tier the one tier measured, and targets one or more (provider, model, effort) of that tier — " +
        "each another effort or tier of a model already in the table, never a row of the table in that tier. evidence (required) lists the worker_spawned " +
        "event ids of the production sessions your case rests on, each in its row's current tier (the shadow rows' worker_spawned_event_id); workspace is the real environment the " +
        "Interview's root reads, a registered workspace that one of those sessions ran in (the shadow rows' workspace). Approval registers the Interview " +
        "in the human's name; the human may amend the hypothesis, measured_work, the targets' efforts and the workspace. For op row, agent_tier, " +
        "tier_description, add_tier and interview, the board shows the human the sessions you cite, grouped with their count, task ids, outcomes and " +
        "allocation reviews, and the sessions of the same kind you did not cite; an evidence id outside those sessions is refused with the reason. " +
        "rationale is your reading of the evidence and is shown with the diff. The board applies the answer itself, so you can complete " +
        "this task without waiting for it. Returns the question id. " +
        BOARD_WRITE_LANGUAGE_RULE, "tier", "learner", "definition", "interview", "builtInAgent"),
      inputSchema: {
        op: z.enum(["row", "promote", "demote", "agent_tier", "tier_description", "add_tier", "interview"]),
        row: rowKey.optional().describe("op row and add_tier only."),
        change: z.record(z.string(), z.unknown()).optional().describe(`op row only: tier and/or effort (${EFFORT_LEVELS.join(" / ")}), nothing else.`),
        agent: z.string().optional().describe("op agent_tier only: the agent whose default tier to lower."),
        to: z.string().optional().describe("op agent_tier only: the tier one step below the agent's current tier."),
        evidence: z
          .array(z.number().int())
          .optional()
          .describe("required for every op: worker_spawned event ids of the production sessions your case rests on, of the kind the tool description names for the op. op promote and demote: the worker_spawned_event_id of diverged shadow rows."),
        tier: z.string().optional().describe("op tier_description: the tier whose description to rewrite. op add_tier: the new tier's name. op interview: the tier measured."),
        hypothesis: z.string().optional().describe("op interview only: the claim the Interview tests."),
        measured_work: z.string().optional().describe("op interview only, optional: the kind of work to measure."),
        targets: z.array(rowKey).optional().describe("op interview only: the (provider, model, effort) targets to measure in the tier."),
        workspace: z.string().optional().describe("op interview only: the real environment the Interview's root reads, the workspace of one of the evidence sessions."),
        description: z.string().optional().describe("op tier_description and add_tier only: the tier's description, one line."),
        position: z.number().int().nonnegative().optional().describe("op add_tier only: where the new tier goes, an index into the board's list (lowest first)."),
        rationale: requiredTextSchema,
      },
    },
    async (input) =>
      run("propose_routing_change", (reader, now) => {
        return proposeRoutingChange(
          deps.db,
          reader.taskId,
          input,
          reader.agent,
          now,
          currentDeclarations(deps),
          deps.agentAdmin?.list,
          (name) => assertWorkspaceKnown(name, deps.resolveWorkspace, deps.workspace),
        );
      }),
  );
}

/** 書き込み verb の書き手の側: meta-review か記憶の修理子(ADR 0281)。activity は書き込みの印、reach は修理子の射程の文、judges は
 *  判断の側の verb(define_memory / fold_memory / propose_memory_change)を持つか —— 説明文が持たない verb を指さないため。 */
type MemoryWriteSide = { activity: "meta_review" | "worker_verb"; reach: string; judges: boolean };

/** AI の書き込みが承認前に視界に入る範囲の文(ADR 0449 決定1・3、主語は呼び手が付ける)。`root` は部分木の根: 親を持たない meta-review は
 *  無し(none)、親を持つ書き手は親の task(parent)、根は自分(self)。 */
const unapprovedSight = (root: "none" | "parent" | "self") =>
  root === "none"
    ? "starts unapproved and reaches no task until a human approves it"
    : `starts unapproved: it reaches ${root === "parent" ? "your parent task and the tasks under it" : "you and the tasks under you"} right away, and every other task only after a human approves it`;

/** meta-review の側が新しく書く本文(fold_memory の後継、define_memory の定義)が承認前に視界に入る範囲: meta-review は誰にも、記憶の修理子は親の task の下に。 */
const newTextSight = (side: MemoryWriteSide) => unapprovedSight(side.activity === "meta_review" ? "none" : "parent");
const META_REVIEW_SIDE: MemoryWriteSide = { activity: "meta_review", reach: "", judges: true };
const memoryScopeSchema = requiredTextSchema.nullable().describe("A registry workspace name, or null for the whole board.");

/** 主題 memory の専用 verb(issue #619)。判断の行を運ぶ記憶の修理子も同じ組を持つ(ADR 0279 決定3)。 */
function registerMemoryMetaReviewVerbs(server: McpServer, deps: McpDeps, run: MetaReviewRun, side: MemoryWriteSide): void {
  const author = (reader: { agent: string }) => ({ activity: side.activity, name: reader.agent });
  // ADR 0438 決定3: meta-review を名指すのは修理子の射程の文(side.reach)だけ
  const reachTerms = /meta-review/.test(side.reach) ? (["metaReview"] as const) : [];
  const scope = memoryScopeSchema;

  server.registerTool(
    "list_memory_candidates",
    {
      description:
        withDefinitions("List memory candidates with their cause, author, and source. include_invalidated adds invalidated " +
        "candidates with their invalidation reason (capability: it was wrong; environment / requirement_change: it went stale), successor, and invalidated_by: question_id when a human answered a proposal " +
        "(read its comment in list_memory_proposals), activity when a meta-review retired or replaced it, worker otherwise. A candidate superseded " +
          "by a successor a human wrote was approved with the human's amendment, or replaced by a consolidation the human amended; successor " +
          "shows the wording they approved instead. Candidates come in id order. " +
        nextDescription("list_memory_candidates", "candidates"), "metaReview", "attribution"),
      inputSchema: { include_invalidated: z.boolean().optional(), kind: memoryListFilterSchema.shape.kind, next },
    },
    async (input) => run("list_memory_candidates", (reader, now) => pullMemoryList(deps.db, reader, "list_memory_candidates", input, now)),
  );

  server.registerTool(
    "list_memory_entries",
    {
      description:
        "List the memory entries the human settings view lists, each entry's original wording omitted — candidates and invalidated entries " +
        "included. scope: a workspace name, null for board-wide only, omit for all. " +
        "path: only the entries at that branch or under it (path/…). " +
        nextDescription("list_memory_entries", "entries"),
      inputSchema: {
        scope: scope.optional(),
        kind: memoryListFilterSchema.shape.kind,
        state: memoryListFilterSchema.shape.state,
        path: memoryListFilterSchema.shape.path,
        next,
      },
    },
    async (input) => run("list_memory_entries", (reader, now) => pullMemoryList(deps.db, reader, "list_memory_entries", input, now)),
  );

  server.registerTool(
    "list_memory_branches",
    { description: withDefinitions(`${MEMORY_BRANCHES_DESCRIPTION} ${nextDescription("list_memory_branches", "branches")}`, "definition"), inputSchema: { next } },
    async (input) => run("list_memory_branches", (reader, now) => pullMemoryBranches(deps.db, reader, input, now)),
  );

  server.registerTool(
    "list_memory_proposals",
    {
      description: withDefinitions("List every past memory proposal (approve, consolidate, invalidate, move) with the human's answer, amendment and comment, or " +
        "why the board settled it as observed (an entry it pinned was invalidated first). A rejected or deferred proposal always carries the " +
        "human's reason or what is still undecided in comment — read it so you re-propose a rejected one only when that reason no longer holds, and can redraft closer to what they want. " +
        "Each pinned entry that was since moved or restored is listed in relocated with the entry its body now lives as (tail_id, path, scope) " +
        "and that entry's invalidation_reason (null while it is live): re-propose with tail_id, not the pinned id. " +
        "Proposals come oldest first. " +
        nextDescription("list_memory_proposals", "proposals"), "settled"),
      inputSchema: { next },
    },
    async (input) => run("list_memory_proposals", (reader, now) => pullMemoryProposals(deps.db, reader, input, now)),
  );

  server.registerTool(
    "search_memory_entries",
    {
      description: withDefinitions("Search the board's memory across every scope and addressee: Knowledge, Behaviors and Exemplars that are live (approved or candidate) " +
        "or were dropped without a successor, with the reason. Pass query (free text; terms are OR-ed and ranked) or like (an entry id: searches " +
        "with that entry's own title and text, excluding the entry itself). Returns pointers only — read the text with read_memory_entries. " +
        "Definitions are not searched: the branch list carries them. Results come in rank order. " +
        nextDescription("search_memory_entries", "results"), "behavior", "exemplar", "knowledge", "definition"),
      inputSchema: { query: requiredTextSchema.optional(), like: z.number().int().optional(), next },
    },
    async (input) => run("search_memory_entries", (reader, now) => searchMemoryEntries(deps.db, reader, input, now)),
  );

  server.registerTool(
    "define_memory",
    {
      description:
        withDefinitions("Draft or revise a branch definition in the given scope: one line declaring what is filed under the path. " +
        `The definition ${newTextSight(side)}; the definitions it replaces — the one already at this path in this scope, and those in ` +
        "supersedes — stay until then. The board asks the human at once with a proposal question (question_id); do not propose it again while that is open. supersedes lists definitions at this path only; a " +
        "definition at another path is refused. To rename a branch or merge two, use move_memory_branch, then revise the " +
        "definition in place. A definition in supersedes must " +
        "be in the same scope or, when this definition is whole-board, in any scope. " +
        "A workspace definition is refused at a path that holds whole-board entries at or under it, and a whole-board entry is refused at or under a path a workspace defines. " +
        "To clear the way, write a whole-board definition at the workspace definition's path with supersedes (an unapproved workspace definition cannot be replaced: invalidate it instead), " +
        "or rename the workspace branch with move_memory_branch. " +
        BOARD_WRITE_LANGUAGE_RULE + side.reach, "definition", ...reachTerms),
      inputSchema: { scope, path: requiredTextSchema, definition: requiredTextSchema, supersedes: z.array(z.number().int()).min(1).optional() },
    },
    async (input) =>
      run("define_memory", (reader, now) =>
        defineMemoryByMetaReview(
          deps.db,
          currentDeclarations(deps),
          {
            scope: registeredScope(deps, input.scope),
            path: input.path,
            text: input.definition,
            supersedes: input.supersedes,
            author: author(reader),
          },
          "worker",
          now,
          reader.taskId,
        ),
      ),
  );

  server.registerTool(
    "fold_memory",
    {
      description: withDefinitions("Fold the entries in replaces into one successor. Give exactly one of: " +
        "scope, path, title, text and based_on_decision, to write a new Knowledge entry replacing Knowledge entries (based_on_decision " +
        `is the event id log_decision returned for your reasoning; it becomes the source, an inference) — it ${newTextSight(side)}; the entries in replaces ` +
        "stay until a human approves it, and the board asks at once with a proposal question (question_id); or successor_id, an existing " +
        "approved entry: Knowledge into Knowledge, Behavior and Exemplar candidates into an approved Behavior or Exemplar — each entry in replaces is invalidated as superseded by it. The successor must cover every entry in replaces: its scope is whole-board or the same scope, and its addressee " +
        "is every agent or the same agent. An approved Behavior or Exemplar cannot be replaced here — propose a consolidate instead. " +
        BOARD_WRITE_LANGUAGE_RULE + side.reach, "behavior", "exemplar", "knowledge", ...reachTerms),
      inputSchema: {
        replaces: z.array(z.number().int()),
        successor_id: z.number().int().optional(),
        scope: scope.optional(),
        path: requiredTextSchema.optional(),
        title: requiredTextSchema.optional(),
        text: requiredTextSchema.optional(),
        based_on_decision: z.number().int().optional(),
      },
    },
    async (input) =>
      run("fold_memory", (reader, now) => foldMemory(deps.db, memoryWriteDeps(currentDeclarations(deps)), reader.taskId, { ...input, scope: input.scope && registeredScope(deps, input.scope), author: author(reader) }, "worker", now)),
  );

  server.registerTool(
    "propose_memory_change",
    {
      description: withDefinitions("Propose a memory change to the human as one approve / reject / defer question attached to this task. op approve asks to " +
        "approve a candidate of any kind exactly as worded (candidate_id). Approving a Knowledge or Definition candidate also replaces the entries it was written to " +
        "replace, and the question shows them; a Behavior or Exemplar candidate can be approved even while entries it once proposed to replace are " +
        "still live. op move asks to widen a workspace entry or branch to the whole board (move); approval moves exactly the entries the question shows, " +
        "and each keeps its text and state, so a candidate stays a candidate. It is refused when it includes an approved Behavior or Exemplar or an entry an open proposal " +
        "question names. op consolidate replaces the candidates, approved Behaviors and Exemplars in replaces with one successor: text, " +
        "drafted as a new candidate; successor_id, an approved Behavior or Exemplar you keep instead; or candidate_id, an existing " +
        "Behavior or Exemplar candidate. With successor_id, replaces takes approved entries only; fold a candidate into an existing approved " +
        "entry with fold_memory's successor_id. Re-propose a consolidation that went stale or was deferred with its candidate_id and the " +
        "replaces you now judge right. When re-proposing a past proposal, take each id from list_memory_proposals' relocated tail_id " +
        "where that entry was moved or restored. With text, based_on_decision is the event id log_decision returned for your reasoning; the new " +
        "candidate keeps the source the replaced entries share, and takes based_on_decision as its source when they share none. With " +
        "text.kind exemplar it is an Exemplar: give annotations instead of text.text; the replaced entries must share a source that " +
        "renders a case; an Exemplar candidate_id likewise needs replaces that share its source. op invalidate asks to drop the " +
        "approved Behavior or Exemplar target_id, with no successor, for reason capability (it was wrong) or environment / requirement_change (it went stale). rationale is why you propose it (the question's context). " +
        PROMOTION_RULE +
        " " +
        "The board applies the answer itself, so you can complete this task without waiting for it. Returns the question id. " +
        BOARD_WRITE_LANGUAGE_RULE + side.reach, "behavior", "exemplar", "knowledge", "definition", ...reachTerms),
      inputSchema: {
        op: z.enum(["approve", "consolidate", "invalidate", "move"]),
        move: z
          .object({
            entry_id: z.number().int().optional(),
            branch: z.object({ scope: requiredTextSchema, path: requiredTextSchema }).optional(),
            to_path: requiredTextSchema,
            merge: z.boolean().optional(),
          })
          .optional()
          .describe("op move: one entry (entry_id) or a whole branch (branch: a workspace name and a path), and its path in the whole board. merge is for a branch, as in move_memory_branch."),
        candidate_id: z.number().int().optional(),
        text: z
          .object({
            scope,
            path: requiredTextSchema,
            title: requiredTextSchema,
            text: requiredTextSchema.optional(),
            addressee: requiredTextSchema.nullable(),
            kind: z.enum(["behavior", "exemplar"]).optional(),
            annotations: z
              .array(metaReviewAnnotationSchema)
              .optional()
              .describe(
                `kind exemplar only. anchor is whole, or a case field (${ANCHOR_FIELDS.join(" / ")}) with a quote copied verbatim ` +
                  "from it — read the case with read_memory_entries (any entry in replaces carries it); polarity is imitate or avoid; text says what to imitate or avoid.",
              ),
          })
          .optional()
          .describe("op consolidate: the new candidate — a Behavior (text.text) unless kind is exemplar. addressee is an agent name, or null for every agent."),
        successor_id: z.number().int().optional(),
        replaces: z.array(z.number().int()).optional(),
        based_on_decision: z.number().int().optional(),
        target_id: z.number().int().optional(),
        reason: invalidationSchema.shape.reason.optional(),
        rationale: requiredTextSchema,
      },
    },
    async (input) =>
      run("propose_memory_change", (reader, now) => {
        // 宛先も scope と同じく registry と照合する(ADR 0173 決定2)—— typo の宛先を人間の approve へ回さない
        assertMemoryReferencesKnown(deps, { addressee: input.text?.addressee });
        return proposeMemoryChange(
          deps.db,
          currentDeclarations(deps),
          reader.taskId,
          { ...input, text: input.text && { ...input.text, scope: registeredScope(deps, input.text.scope) } },
          reader.agent,
          now,
        );
      }),
  );
}

/** 同じ操作の書き込み verb(ADR 0281 決定1): meta-review と記憶の修理子のどの組でも1つの tool で、入力の形は meta-review 版。
 *  どちらの規則で動くかは domain が対象で決める。 */
function registerMemoryMoves(server: McpServer, deps: McpDeps, run: MetaReviewRun, side: MemoryWriteSide): void {
  const author = (reader: { agent: string }) => ({ activity: side.activity, name: reader.agent });
  // ADR 0438 決定3: meta-review を名指すのは修理子の射程の文(side.reach)だけ
  const reachTerms = /meta-review/.test(side.reach) ? (["metaReview"] as const) : [];
  const scope = memoryScopeSchema;

  server.registerTool(
    "move_memory",
    {
      description: withDefinitions("Move one entry to another path in its scope: the board copies it — title, text, " +
        "source, author, state and approval included — into a new entry and invalidates the old one as path_moved. Any kind, " +
        "approved or candidate. scope is the entry's own scope (null = whole-board). Refused: changing the scope" +
        (side.activity === "meta_review" ? " (to widen an entry to the whole board, use propose_memory_change op move)" : "") +
        "; changing a Definition's path (use move_memory_branch)." + side.reach, "definition", ...reachTerms),
      inputSchema: { entry_id: z.number().int(), scope, path: requiredTextSchema },
    },
    async (input) =>
      run("move_memory", (reader, now) => moveMemoryByMetaReview(deps.db, currentDeclarations(deps), { ...input, scope: registeredScope(deps, input.scope), mover: author(reader) }, "worker", now, reader.taskId)),
  );

  server.registerTool(
    "move_memory_branch",
    {
      description: withDefinitions("Move a branch — every live entry at path or under it in scope — to to_path in to_scope, in one step. This is how " +
        "a branch is renamed and how two branches are merged. to_scope is the same as scope" +
        (side.activity === "meta_review" ? " (to widen a branch to the whole board, use propose_memory_change op move). " : ". ") +
        "Moving a whole-board branch to another whole-board path also carries every workspace's entries under path, each " +
        "staying in its own scope. When a moved Definition would land on a path already defined in its scope, the move is " +
        "refused and names every such pair. To merge, pass merge: true: each of those Definitions is folded into the one " +
        "already there (superseded — the destination's wording stays; revise it in place with " + (side.judges ? "define_memory" : "replace_memory") + " before or " +
        "after) and everything else moves. merge: true is refused when no such pair exists. Returns moved and folded (how " +
        "many entries were moved and how many Definitions were folded) with to_scope and to_path." + side.reach, "definition", ...reachTerms),
      inputSchema: { scope, path: requiredTextSchema, to_scope: scope, to_path: requiredTextSchema, merge: z.boolean().optional() },
    },
    // 照合は行き先の scope だけ —— 移動元は行を引くだけ(人間の面の枝ごとの移動と同じ、ADR 0173 決定2)
    async (input) =>
      run("move_memory_branch", (reader, now) => {
        const { moved, folded, event_id } = moveMemoryBranchByMetaReview(deps.db, currentDeclarations(deps), { ...input, to_scope: registeredScope(deps, input.to_scope), mover: author(reader) }, "worker", now, reader.taskId);
        return { moved: moved.length, folded: folded.length, to_scope: input.to_scope, to_path: input.to_path, event_id };
      }),
  );

  server.registerTool(
    "invalidate_memory",
    {
      description: withDefinitions("Drop a candidate of any kind, a Knowledge entry, or a Definition with no successor. reason is " +
        "capability (it was wrong), environment / requirement_change (it went stale), or rejected — only for a candidate you judge should not be approved. " +
        (side.judges
          ? "To replace an entry, use fold_memory, define_memory's supersedes, move_memory or move_memory_branch. " +
            "An approved Behavior or Exemplar cannot be invalidated here — propose it instead."
          : "To replace an entry, use replace_memory, move_memory or move_memory_branch.") +
        side.reach, "behavior", "exemplar", "knowledge", "definition", ...reachTerms, "attribution"),
      inputSchema: metaReviewInvalidationSchema.extend({ entry_id: z.number().int() }),
    },
    async (input) => run("invalidate_memory", (reader, now) => ({ event_id: invalidateMemoryByMetaReview(deps.db, input, reader.agent, "worker", now, reader.taskId) })),
  );
}

export function createMcpRouter(deps: McpDeps): Router {
  return createStatelessMcpRouter((req) => {
    const { task, probe } = req.query;
    if (probe === undefined) return buildMcpServer(deps, typeof task === "string" ? task : null, req.body);
    // ADR 0331 決定8: probe の帰属は task の帰属と別の扉。開いている id だけを、どの要求でも通す(閉じた後は initialize も拒む)
    if (task !== undefined || typeof probe !== "string" || !deps.probeIds?.has(probe)) {
      return "call is not attributed to an open Worker MCP probe";
    }
    return probeServer();
  });
}

/** probe が開いている間に出す面: tools の capability を宣言し、`tools/list` は空、verb は1本も無い。
 *  capability が無いと Codex は `tools/list` の -32601 で起動を断る(#2701 の実測)。 */
function probeServer(): McpServer {
  const server = new McpServer({ name: "tidepool", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  return server;
}

/** この task の面に出る代理サーバ `server` の付与(無ければ undefined)。材料は呼ぶたびに読み直す(GitHub の verb と同じ床)。 */
function proxiedGrant(deps: McpDeps, task: Task, server: string, endpoints: Record<string, ProxiedEndpoint>, profile: AuthorityProfile | undefined): ProxiedGrant | undefined {
  const requested = deps.agentAdmin?.list?.().find((agent) => agent.name === attributedActorId(deps, task))?.mcp;
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  const workspace = resolve && resolveUnlessDrifted(resolve, task.workspace);
  return proxiedMcpSurface(deps.db, task, { requested, profile, servers: deps.proxiedServers?.() ?? {}, endpoints, workspace }).find((grant) => grant.server === server);
}

/** 上流とのやり取りを待ち、失敗したらサーバを検査してから投げ直す(ADR 0331 決定1: 走行中に観測した故障もサーバの停止に登録する)。上流が断っただけの
 *  要求は検査が通るので、停止は立たない。worker が切った要求は故障の証拠でなく、盤面の故障(ADR 0442 決定3)は上流に関わらないので、検査しない。 */
async function stoppingFaultyServer<T>(deps: McpDeps, server: string, signal: AbortSignal, exchange: Promise<T>): Promise<T> {
  try {
    return await exchange;
  } catch (err) {
    if (err instanceof DomainError && !signal.aborted) await stopFaultyProxiedServer(deps.db, deps, server, () => deps.clock.now());
    throw err;
  }
}

/** 代理 MCP の扉(ADR 0327): `/<server>?task=<id>`。`tools/list` は上流の列を付与で絞り、outputSchema を除き、続きを読む盤面の tool を足し、`tools/call` は
 *  照合 → 記録 → 転送 → 予算まで切る。帰属の門は Worker MCP と同じ。 */
export function createProxiedMcpRouter(deps: McpDeps): Router {
  return createStatelessMcpRouter((req) => {
    const name = String(req.params.server);
    const taskId = typeof req.query.task === "string" ? req.query.task : null;
    const server = new McpServer({ name, version: "0.0.0" }, { capabilities: { tools: {} } });
    server.server.setRequestHandler(ListToolsRequestSchema, async (_request, { signal }) => {
      const resolved = resolveAttributedTask(deps, taskId);
      if ("error" in resolved) return { tools: [] };
      const endpoints = deps.proxiedEndpoints?.() ?? {};
      const grant = proxiedGrant(deps, resolved.task, name, endpoints, attributedProfile(deps, resolved.task));
      if (!grant) return { tools: [] };
      const tools = await stoppingFaultyServer(deps, name, signal, listUpstreamTools(ownEntry(endpoints, name)!, signal));
      // 切った応答は structuredContent を持たない —— outputSchema を見せると、照合する client がその応答を next ごと捨てる
      return { tools: [...tools.filter((tool) => grant.tools.includes(tool.name)).map(({ outputSchema: _, ...tool }) => tool), READ_NEXT_TOOL] };
    });
    server.server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) =>
      runAttributed(deps, taskId, `mcp__${name}__${params.name}`, async (task) => {
        const endpoints = deps.proxiedEndpoints?.() ?? {};
        const grant = proxiedGrant(deps, task, name, endpoints, attributedProfileOrQuarantine(deps, task));
        if (grant && params.name === READ_NEXT_TOOL.name) return readRestOfResponse(deps.db, task.id, grant, params.arguments?.next);
        if (!grant?.tools.includes(params.name)) throw new DomainError(`the tool ${JSON.stringify(params.name)} of the MCP server ${JSON.stringify(name)} is not granted to this session`);
        const call = { taskId: task.id, sessionId: deps.slot.currentSessionId!, server: name, tool: params.name, args: params.arguments ?? {} };
        return stoppingFaultyServer(deps, name, signal, callUpstreamTool(deps.db, call, ownEntry(endpoints, name)!, deps.clock, signal));
      }),
    );
    return server;
  }, "/:server");
}
