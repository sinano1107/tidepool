import { type ErrorRequestHandler, json, type RequestHandler, type Response, Router } from "express";
import { z } from "zod";
import { HUMAN_ACTOR_ID } from "./actor-id.js";
import {
  type AgentAdmin,
  AgentConfirmationRequiredError,
  BuiltInAgentNotEditableError,
  InvalidAgentIconError,
} from "./agent-create.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import { BelongingMarkMismatchError } from "./belonging-mark.js";
import { listTranslationUsage } from "./board-call-usage.js";
import { boardHalts } from "./board-halt.js";
import type { BoardState } from "./board-state.js";
import { ADVISOR_CEILINGS } from "./claude-model-alias.js";
import { quarantineCliAuthFailure } from "./cli-auth.js";
import type { Clock } from "./clock.js";
import { whyInvalidClockTime } from "./clock-time.js";
import type { Db } from "./db.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import {
  getDisplayLanguage,
  SUPPORTED_DISPLAY_LANGUAGES,
  setDisplayLanguage,
} from "./display-language.js";
import { DomainError } from "./domain-error.js";
import { type ChildDraftContext, type DraftClient, draftCompletion, draftTask } from "./draft.js";
import { advanceLogCursor, getLogCursor, hideTaskCheckoutLocations, listEventsForHumans, withCheckoutLocationsHidden } from "./events.js";
import { applyExecutionSettingsChange, executionSettingsChangeSchema, interviewTargetSchema, readExecutionSettingsWithQuarantine, withAgentTiers } from "./execution-setting.js";
import { ghRefusalText } from "./gh-cli-version.js";
import { type GitHubClient, OPEN_ISSUES_LIMIT } from "./github.js";
import { type GitHubAuth, githubLoggedIn } from "./github-auth.js";
import { listHeldCheckout, readHeldFile } from "./held-checkout.js";
import {
  addIssueCommentThroughHumanDoor,
  answerInputSchema,
  assertMemoryReferencesKnown,
  cancelThroughHumanDoor,
  completeThroughHumanDoor,
  editThroughHumanDoor,
  type GateFailure,
  gatedHumanEntryInput,
  humanCompletionInputSchema,
  listMemoryEntriesForHuman,
  placeThroughHumanDoor,
  registerThroughHumanDoor,
  retryInterviewThroughHumanDoor,
  type SubmitAnswerDeps,
  startWorkThroughHumanDoor,
  stopThroughHumanDoor,
  submitAnswer,
  takeInWorkThroughHumanDoor,
} from "./human-verbs.js";
import { IssueContentCache, type Live } from "./issue-view.js";
import { blockingRootOf, type Landing, landingState, mergedPrRootIdsWithUnfinishedLandingInWorkspace, prRootIdsWithUnpushedContentInWorkspace, taskIdsAwaitingLanding, taskIdsAwaitingLandingInWorkspace, taskIdsBeingLandedInWorkspace } from "./landing.js";
import {
  changeMemorySettings,
  currentDeclarations,
  defineMemoryBranch,
  foldMemoryEntries,
  HUMAN_AUTHOR,
  humanBehaviorSchema,
  humanDefinitionSchema,
  humanExemplarSchema,
  humanKnowledgeSchema,
  invalidateMemoryEntry,
  invalidationSchema,
  memoryBranchMoveSchema,
  memoryFoldSchema,
  memoryListFilterSchema,
  memoryMoveSchema,
  memorySettingsChangeSchema,
  memoryWriteDeps,
  moveMemory,
  moveMemoryBranch,
  OneTreeError,
  previewCase,
  questionAnnotations,
  readMemorySettings,
  recordBehavior,
  recordExemplar,
  recordKnowledge,
  restoreMemoryEntry,
} from "./memory.js";
import {
  changeMetaReviewSettings,
  firstMetaReviewSchema,
  metaReviewSettingsChangeSchema,
  readMetaReviewSettings,
  readMetaReviewStatus,
  startFirstMetaReview,
} from "./meta-review.js";
import { whyInvalidOffset } from "./pace-offset-rule.js";
import {
  isKnownPaceOffsetTarget,
  listProviderPaceOffsets,
  setProviderPaceOffset,
} from "./pace-offsets.js";
import { isPaused, setPaused } from "./pause.js";
import { GitDirNotADirectoryError, NoOwnGitDirError, ShallowRepositoryError } from "./pickup-predicates.js";
import { whyNotPositiveInteger } from "./positive-integer.js";
import { type ProfileAdmin, ProfileConfirmationRequiredError } from "./profile-create.js";
import { PROVIDER_VALUES } from "./provider.js";
import { removePushSubscription, savePushSubscription } from "./push.js";
import { type QuarantineChecks, type QuarantineResolvers, quarantineStops } from "./quarantine.js";
import { getQuietHours, setBoardTimezone, setQuietHours } from "./quiet-hours.js";
import {
  authorityProfileSchema,
  InvalidAgentDefinitionError,
  InvalidAgentNameError,
  InvalidAllowedDomainError,
  InvalidAuthorityProfileNameError,
  InvalidReviewAllowedCommandError,
  InvalidSkillAllowlistError,
  InvalidWorkspaceNameError,
  isBuiltInAgentName,
  PROVIDER_OPTIONS,
  type RegistryCandidates,
  UnknownAgentError,
  UnknownAuthorityProfileError,
} from "./registry.js";
import { RegistryUnreadableError } from "./registry-unreadable.js";
import {
  DeletionBlockedError,
  DeletionConfirmationRequiredError,
} from "./registry-write.js";
import { RepoAccessMissingError, RepoCredentialError } from "./repo-access.js";
import { requiredTextSchema } from "./required-text-schema.js";
import { listFloorRows } from "./response-budget.js";
import { attributeObjections, listHaltedRefires, markHaltedRefire, type RetrospectiveCallDeps, refireKeySchema } from "./retrospective.js";
import {
  entryExclusionPredicate,
  type TaskExecutionCandidates,
} from "./scheduler.js";
import { sendJson } from "./send-json.js";
import { clearSpendDown, getSpendDown, isKnownSpendDownTarget, setSpendDown } from "./spend-down.js";
import {
  type BoardTask,
  countUnsettledTasksReferencing,
  countUnsettledWorkAssignedTo,
  directCancelDiscards,
  getTask,
  holdsCheckout,
  interviewRoomPath,
  latestPosedProbe,
  listBoard,
  listChildren,
  listQueue,
  listYourTasks,
  moveTask,
  nextSlotTask,
  passedCompletionId,
  placedRoots,
  presentTask,
  type RecipientRegistry,
  type Task,
  taskHistoryRows,
} from "./tasks.js";
import { sessionInTeardown } from "./teardown.js";
import { getProviderUsage } from "./throttle.js";
import { PRIORITIES } from "./tier.js";
import type { TranslationClient } from "./translate.js";
import {
  TRANSLATION_FRAGMENTS_PER_CALL,
  TranslationTargetError,
  translateLogEntries,
  translateLogEntry,
  translateMemoryEntry,
  translateQuestion,
  translateSource,
  translateTreeContext,
} from "./translation.js";
import {
  activeTriageSession,
  addScratchpadLine,
  closeTriageSessionOnly,
  commitTriage,
  consumePendingDump,
  listLog,
  listPendingDumps,
  listScratchpad,
  raiseObjection,
  recordDisplayedEntries,
  startTriage,
  type TriageCommitResult,
  TriageError,
  triagePreview,
} from "./triage.js";
import type { PendingReclaim, StopSession } from "./watchdog.js";
import type { AllowlistRefusalSummary, WireContract } from "./wire-contract.js";
import {
  buildWorkspaceResolver,
  heldCheckoutPath,
  humanWorkbenchDisplay,
  resolveWorkspacesBaseDir,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
} from "./workspace.js";
import {
  BoardNamedProtectedBranchError,
  BoardStateOverlapError,
  CheckoutHasOriginError,
  GitHubIdentityMissingError,
  HeadRepoRejectedError,
  HeadRepoTaskBranchesNotSentError,
  LeftoverWorkspaceStateError,
  LiveCheckoutSignalsError,
  NotAGitRepositoryError,
  OrphanCheckoutMismatchError,
  ProtectedBranchMissingError,
  RelativeClonePathError,
  type WorkspaceAdmin,
  WorkspaceAlreadyPublishedError,
  WorkspaceConfirmationRequiredError,
  WorkspaceMergePathsChangedError,
  WorkspaceRegistryUnprotectError,
} from "./workspace-create.js";

function formatValidationError(error: z.ZodError): string {
  return error.issues.map((issue) => issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message).join("; ");
}

// question は人間向け HTTP API の範囲外(issue #38) — question タスクは
// MCP の escalate ツールか tidepool 内部経路(watchdog・quarantine・merge・
// decompose)からしか生まれない。それらは registerTask を直接呼ぶため、
// このスキーマでの絞り込みの影響を受けない。
const registerTaskSchema = z.object({
  type: z.enum(["work", "review", "interview"]),
  // the three content fields are optional at the schema so the issue-backed
  // form (issue #49: a github_issue_number instead of content) can omit
  // them — the same permissive-shape posture as `question` below: the
  // content/reference exclusivity, the workspace requirement, and the
  // work-only rule all live in the domain (assertGithubRef), so callers get
  // a domain error either way
  title: requiredTextSchema.optional(),
  purpose: requiredTextSchema.optional(),
  completion_criteria: requiredTextSchema.optional(),
  github_issue_number: z.number().superRefine((value, ctx) => {
    const reason = whyNotPositiveInteger(value);
    if (reason) ctx.addIssue({ code: "custom", message: reason });
  }).optional(),
  parent_id: z.string().optional(),
  assignee: z.string().optional(),
  workspace: z.string().optional(),
  risk_flag: z.boolean().optional(),
  review_flag: z.boolean().optional(),
  review_by: z.array(requiredTextSchema).optional(),
  review_tier: z.string().optional(),
  // the execution request (ADR 0110 決定2): open strings here, same
  // permissive-shape posture as the content fields above — which tiers and
  // priorities exist is the domain's to say (registerTask), so a bad value
  // is a 400 carrying the domain's own error rather than a schema tree.
  // Work tasks only: a review task's request is review_tier, so registerTask
  // refuses tier / priority on one (ADR 0111 追記10)
  tier: z.string().optional(),
  priority: z.string().optional(),
  // A human decomposition requires a reason (ADR 0047 決定7), including
  // an issue-backed task registered from a parent (ADR 0384 決定2).
  decompose_reason: z.string().optional(),
  // an Interview's targets and fields (ADR 0199 決定3 / ADR 0273 決定9): which values exist is the domain's to say (registerTask)
  interview_targets: z.array(interviewTargetSchema).optional(),
  hypothesis: z.string().optional(),
  measured_work: z.string().optional(),
  evidence_task_ids: z.array(z.string()).optional(),
  // shape stays permissive: the 1-4-item / 2-4-options + recommendation
  // invariants are enforced in the domain so callers get a domain error
  question: z
    .array(
      z.object({
        title: requiredTextSchema,
        detail: requiredTextSchema.optional(),
        options: z.array(requiredTextSchema),
        recommendation: requiredTextSchema,
      }),
    )
    .optional(),
});

function gateFailureStatus(kind: GateFailure["kind"]): 400 | 404 | 422 | 502 | 503 {
  switch (kind) {
    case "invalid":
      return 400;
    case "not_found":
      return 404;
    case "issue_rejected":
      return 422;
    case "issue_unavailable":
      return 502;
    case "inspection_unavailable":
      return 503;
  }
}

// the edit payload (issue #130): a strict subset of registerTaskSchema — only
// the editable fields, and strict so an attempt to edit an immutable field
// (type / parent_id / github_issue_number) is a 400 rather than a silent drop
// (GLOSSARY.md's Edit: those are 編集不可). The issue-backed content/workspace
// immutability and the risk invariant live in the domain (editTask), so a
// caller gets a domain error there — this file's usual split.
const editTaskSchema = z.strictObject({
  title: requiredTextSchema.optional(),
  purpose: requiredTextSchema.optional(),
  completion_criteria: requiredTextSchema.optional(),
  assignee: z.string().optional(),
  workspace: z.string().optional(),
  risk_flag: z.boolean().optional(),
  review_flag: z.boolean().optional(),
  review_by: z.array(requiredTextSchema).optional(),
});

// 人間の「別の workspace に置く」の payload(ADR 0384 決定3): 登録の欄のうち work の根が持つものに、理由と必須の内容・workspace。
// strict なので parent_id や issue の参照は 400 —— 子でも issue つきでもない
const placeTaskSchema = registerTaskSchema
  .pick({ title: true, purpose: true, completion_criteria: true, workspace: true, assignee: true, risk_flag: true, review_by: true, review_tier: true, tier: true, priority: true })
  .required({ title: true, purpose: true, completion_criteria: true, workspace: true })
  .extend({ reason: requiredTextSchema })
  .strict();

// the direct-cancel payload (issue #130): reason is optional (理由の記入は任意)
const cancelTaskSchema = z.object({
  reason: requiredTextSchema.optional(),
  stop_approval: requiredTextSchema.optional(),
});

// root の retry の payload(ADR 0267 決定4): コメントは任意
const retryInterviewSchema = z.object({
  comment: requiredTextSchema.optional(),
});

const draftTaskSchema = z.object({
  dump: requiredTextSchema,
  // human decompose (issue #129): drafting a child from an "add child"
  // screen — present, the draft is given parent/sibling context; absent,
  // this is a plain root draft, unchanged
  parent_id: z.string().optional(),
  decompose_reason: z.string().optional(),
});

// the approval half of the registration gate (issue #49 設計点4): posting
// the AI-suggested comment is the human's own click in the UI — the board
// never posts a suggestion on its own
const issueCommentSchema = z.object({
  workspace: requiredTextSchema,
  github_issue_number: z.number().superRefine((value, ctx) => {
    const reason = whyNotPositiveInteger(value);
    if (reason) ctx.addIssue({ code: "custom", message: reason });
  }),
  body: requiredTextSchema,
});

// the issue-number picker's query (issue #67): workspace is the only input —
// no search term/paging, same "one call per selection" posture as the fetch
// itself
const githubIssuesQuerySchema = z.object({
  workspace: requiredTextSchema,
});

// the shape stays close to CreateWorkspaceInput itself; the name rules
// (charset, uniqueness) live in the domain (assertValidWorkspaceName) so
// callers get a domain error, not a schema error, on a bad name — this file's
// usual split
const createWorkspaceCommon = z.object({
  name: requiredTextSchema,
  notes: z.string().min(1).optional(),
  protected: z.boolean().optional(),
});
const createWorkspaceSchema = z.discriminatedUnion("mode", [
  // confirm は register だけが持つ(issue #383): 信号の同意であって、危険な値
  // (ADR 0061 / GLOSSARY.md「危険な値」)の族ではない
  createWorkspaceCommon.extend({
    mode: z.literal("register"),
    path: requiredTextSchema,
    confirm: z.boolean().optional(),
  }),
  createWorkspaceCommon.extend({ mode: z.literal("clone"), repo: requiredTextSchema }),
  createWorkspaceCommon.extend({ mode: z.literal("create") }),
]);

// notes allows "" here (unlike creation's min(1)): the empty string is the
// edit form's way of removing the field (UpdateWorkspaceInput's contract)
const updateWorkspaceSchema = z.object({
  notes: z.string().optional(),
  protected: z.boolean().optional(),
  // ADR 0061: the array shape only — the grammar (assertValidReviewAllowedCommands)
  // lives in the domain, so a malformed prefix comes back as a domain error,
  // this file's usual split. Absent → untouched; `[]` removes the key.
  review_allowed_commands: z.array(z.string()).optional(),
  allowed_domains: z.array(z.string()).optional(),
  // ADR 0395 決定2: the value checks live in the domain; "" removes it
  head_repo: z.string().optional(),
  human_merge_paths: z.array(z.string()).optional(),
  expected_human_merge_paths: z.array(z.string()).optional(),
  instruction_paths: z.array(z.string()).optional(),
  expected_instruction_paths: z.array(z.string()).optional(),
  confirm: z.boolean().optional(),
});

// ADR 0066 決定8: publish は confirm を要求しない(ADR 0061 の「危険な値」族では
// なく、エージェントの権限を広げない)。宛先の綴りの検証も置かない — 打ち間違いは
// 人間の入力の範疇で、権限が無ければ push が落ちる(ADR 0066 決定2)
const publishWorkspaceSchema = z.object({ repo: requiredTextSchema });

// the shape mirrors CreateAgentInput directly; name/authority validity and
// icon shape live in the domain (assertValidAgentName / assertKnownAuthority
// / assertValidIcon) so callers get a domain error, not a schema error
const createAgentSchema = z.object({
  name: requiredTextSchema,
  authority: requiredTextSchema,
  description: requiredTextSchema,
  // provider (ADR 0097 決定1): required — the string shape only; the enum
  // and the advisor combination (assertValidAgentDefinition) live in
  // the domain, so callers get a domain error, same as name/authority/icon/
  // skills here.
  provider: requiredTextSchema,
  icon: z.string().optional(),
  // advisor は真偽値(ADR 0110 決定1): 相談してよいか、だけ。相談先の model は
  // 表から導出されるので、この境界は model 名を運ばない。
  advisor: z.boolean().optional(),
  // skill allowlist (issue #56 / ADR 0025): required — the array shape only;
  // the vocabulary grammar (assertValidSkillAllowlist) and inventory-agnostic
  // treatment live in the domain, so callers get a domain error, not a schema
  // one, same as name/authority/icon above. The WebUI's picker that fills this
  // in is issue #54.
  skills: z.array(z.string()),
  injectSkills: z.array(z.string()).optional(),
  unlockSkills: z.array(z.string()).optional(),
  // no min(1): ADR 0017's empty-specialty default agent has an empty body,
  // and the empty string is that regular form, not a missing value (issue #75)
  systemPrompt: z.string(),
  // ADR 0448 決定3: 立てるのは危険な値(確認は confirmDangerous、profile の扉と同じ欄)
  instructionMaintainer: z.boolean().optional(),
  confirmDangerous: z.boolean().optional(),
  // strict: 段は盤面の設定の扉だけが書く(ADR 0410 決定3)—— 送られた `tier` を黙って捨てず断る
}).strict();

// the edit form resubmits every field but `name`, which comes from the URL
// (issue #71, same split as updateWorkspaceSchema)
const updateAgentSchema = createAgentSchema.omit({ name: true });

// the profile save payload (issue #77): every authority-profile field, reused
// straight from the registry's own schema so the two never drift, plus `name`
// (picks the file) and `confirmDangerous` — the human's consent to the
// dangerous values in this payload, which rides into the domain verb that owns
// the gate (ADR 0061 決定1).
// The strictObject stays strict through .extend(), so an unknown key is a 400.
const createProfileSchema = authorityProfileSchema.extend({
  name: requiredTextSchema,
  confirmDangerous: z.boolean().optional(),
});

// edit is a partial patch (issue #266 / ADR 0086): `name` comes from the URL
// and absent means untouched, so it never reaches the pure-payload danger
// judgment. `.partial()` keeps the strictObject strict — unknown keys stay 400.
const updateProfileSchema = createProfileSchema.omit({ name: true }).partial();

// ADR 0087 / issue #205 の削除の扉の本文: 人間の明示同意だけ。名前は URL から来る。
const deleteResourceSchema = z.object({
  confirm: z.boolean().optional(),
});

const moveTaskSchema = z.object({
  after: z.string().nullable(),
});

const answerSchema = answerInputSchema.extend({ triage: z.boolean().optional() });

const cursorSchema = z.object({
  last_read: z.number().int().nonnegative(),
});

// the standard browser PushSubscription.toJSON() shape (issue #14) —
// expirationTime is never used, so it's accepted but dropped
const pushSubscribeSchema = z.object({
  endpoint: requiredTextSchema,
  keys: z.object({ p256dh: requiredTextSchema, auth: requiredTextSchema }),
});

const pushUnsubscribeSchema = z.object({
  endpoint: requiredTextSchema,
});

const quietHoursSchema = z.object({
  start: z.string().superRefine((value, ctx) => {
    const reason = whyInvalidClockTime(value);
    if (reason) ctx.addIssue({ code: "custom", message: reason });
  }),
  end: z.string().superRefine((value, ctx) => {
    const reason = whyInvalidClockTime(value);
    if (reason) ctx.addIssue({ code: "custom", message: reason });
  }),
});

// ペースオフセットの入口も reader と同じ leaf の規則を使う(ADR 0212)。
const providerPaceOffsetSchema = z
  .object({
    provider: z.enum(PROVIDER_VALUES),
    window: z.string(),
    offset: z.number().superRefine((value, ctx) => {
      const reason = whyInvalidOffset(value);
      if (reason) ctx.addIssue({ code: "custom", message: reason });
    }),
  })
  .refine((v) => isKnownPaceOffsetTarget(v.provider, v.window), {
    message: "unknown provider/window pair",
  });

// the board timezone (issue #63 / ADR 0022) — a separate sender from
// quiet-hours' start/end: this one is auto-reported by the browser at PWA
// launch, not human-configured, so it gets its own endpoint rather than
// riding along with POST /settings/quiet-hours.
const timezoneSchema = z.object({
  tz: requiredTextSchema,
});

// the board display language (issue #46, tightened by #115): one setting
// read by both this issue's draft-prompt language instruction and
// display-time translation (ADR 0015, issue #47) — validated against
// SUPPORTED_DISPLAY_LANGUAGES, the board's single source of truth for
// legal values. Anything not an exact match (including case variants like
// "japanese") is rejected at this write boundary, so nothing downstream
// needs to normalize or fuzzy-match a language string.
const displayLanguageSchema = z.object({
  language: z.enum(SUPPORTED_DISPLAY_LANGUAGES),
});

// display-time translation (issue #47 / ADR 0015): a discriminated union over
// the 3 UX surfaces (GLOSSARY.md's toggles) — triage log skim (log_entry,
// any decision-log row by event id: a decision line, a completion report, a
// premise breach, a memory write; log_entries is the skim's chunk of them,
// ADR 0296 決定4), question card, tree-context expansion — plus memory (issue
// #593): an agent-written
// entry's text for the settings list, and the write form's free text (a
// human's original into English, and that English back into the display
// language). Neither free-text result is stored on the entry.
// Option labels and task title are never a target (out of scope by design,
// not merely unimplemented).
const translateRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("log_entry"), event_id: z.number().int() }),
  z.object({ type: z.literal("log_entries"), event_ids: z.array(z.number().int()).max(TRANSLATION_FRAGMENTS_PER_CALL) }),
  z.object({ type: z.literal("question"), task_id: requiredTextSchema }),
  z.object({ type: z.literal("tree_context"), task_id: requiredTextSchema }),
  z.object({ type: z.literal("memory_entry"), entry_id: z.number().int() }),
  z.object({ type: z.literal("to_english"), text: requiredTextSchema }),
  z.object({ type: z.literal("back_translation"), text: requiredTextSchema }),
]);

/** IANA name existence check: an unknown zone throws inside the
 *  Intl.DateTimeFormat constructor itself (issue #63) — no separate
 *  allowlist to keep in sync with the runtime's own tz database. */
function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// the human's own pause toggle (GLOSSARY.md's Pause, issue #34) — never
// exposed via MCP (the same human-steering-channel posture as answering and
// reordering)
const pauseSchema = z.object({
  paused: z.boolean(),
});

// Spend-down (ADR 0030 / 0091 / 0143) — pause と同じ人間専用の盤面状態。門は既知の組だけを
// 見る —— 最新の観測にその窓があるかは見ない(ADR 0143 決定5)。唯一の例外のリセット直後の
// 拒否(ADR 0260 決定4)は setSpendDown の DomainError で来る。
const spendDownSchema = z
  .object({ provider: z.enum(PROVIDER_VALUES), window: z.string(), active: z.boolean() })
  .refine((body) => isKnownSpendDownTarget(body.provider, body.window), {
    message: "not a known Spend-down target",
    path: ["window"],
  });

const objectionSchema = z.object({
  entry_id: z.number().int().positive(),
  comment: requiredTextSchema,
});

const scratchpadSchema = z.object({
  line: requiredTextSchema,
});

// z.coerce: route params always arrive as strings — coercing here keeps the
// numeric-id validation on the same zod/validation-error footing as every body
// schema in this file, rather than a hand-rolled Number() check.
const pendingDumpIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const displayedSchema = z.object({
  entry_ids: z.array(z.number().int().positive()).min(1),
});

const closeSchema = z.object({
  close_only: z.boolean().default(false),
  scratchpad: z
    .array(
      z.object({
        id: z.number().int().positive(),
        disposition: z.enum(["task", "register", "discard"]),
      }),
    )
    .default([]),
});

export interface ApiRouterDeps {
  db: Db;
  issueContent?: IssueContentCache;
  clock: Clock;
  pollNow: () => void;
  /** 最後の poll の失敗と issue 展開の失敗の欄(ADR 0294 決定1 / ADR 0328 決定7)。`list_queue` と同じ1つを server が配る。 */
  queueFailuresJson: () => Pick<WireContract["GET /api/queue"], "lastPollFailure" | "lastIssueExpansionFailure">;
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
  /** The GitHub-facing seam (issue #19), reused here for the merge dial's
   *  CI-check-then-merge (issue #11). Absent → same as no workspace. */
  github?: GitHubClient;
  githubAuth?: GitHubAuth;
  landing: Landing;
  /** Assignee/workspace name candidates for the registration screen (issue
   *  #12), resolved from the agent registry by the caller (main.ts) — the
   *  API layer never touches the filesystem/git registry loader itself.
   *  A provider, not a snapshot: it is called per request so an agent or
   *  workspace created through the settings surface (issue #72/#57) shows up
   *  on the register screen without a server restart. Absent → no registry
   *  configured, so no candidates to suggest. */
  registryCandidates?: () => RegistryCandidates | undefined;
  /** The LLM draft seam (issue #12). Absent → /tasks/draft reports the LLM
   *  as unreachable. */
  draftClient?: DraftClient;
  /** The board's default agent name (ADR 0012 / issue #36), mirroring
   *  `workspace?.name` above — gates `/api/queue`'s `skipped` display on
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
   *  受理された Harness Containment の確認回答は、再起動を越えた後始末(`resumeTeardown`)だけを走らせる。
   *  `pendingReclaim` は `GET /api/queue` と `GET /api/pause` の欄も読む(ADR 0347 決定3)。 */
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
  /** 作業台の基点 —— 回答の口(`submitAnswer`)へそのまま渡す。 */
  workspacesDir?: string;
  /** 盤面の固定点(ADR 0040 / ADR 0377 決定3)と家の識別子(ADR 0436 決定3): 人間担当の work の扉の準備が pickup と同じ門で交差と
   *  所属の印を見て、回答の口(`submitAnswer`)の merge の回答の最初の撮りも同じ項で見る(ADR 0399 決定7)。 */
  boardState?: BoardState;
  /** The public half of the board's VAPID keypair (issue #14) — the WebUI
   *  needs this to call `pushManager.subscribe`. Absent → push is not
   *  configured on this board at all. */
  vapidPublicKey?: string;
  /** The board's Auditor pointer (GLOSSARY.md / issue #15 layer 2), threaded to
   *  `/api/queue`'s `skipped` display: a `review` task's unset assignee gates
   *  on this pointer's quarantine instead of `defaultAgentName` (issue #42,
   *  `listQueue`'s own `typeAwareDefaultAgentSql`). Same shape as
   *  `defaultAgentName` above — absent, this gate is skipped for the review
   *  rows that would have fallen back to it. */
  auditorName?: string;
  /** Interview の root の空の assignee が解決する先(ADR 0269 決定2)。Absent → `DEFAULT_INTERVIEWER_NAME`。 */
  interviewerName?: string;
  /** The settings surface's workspace verbs (issue #57), threaded in by
   *  main.ts with the registry clone / base dir / GitHub deps already bound —
   *  the API layer never touches the registry clone itself. Absent (or a verb
   *  absent — tests fake them singly) → not configured, the route reports
   *  503. */
  workspaceAdmin?: Partial<WorkspaceAdmin>;
  /** The settings surface's agent verbs (issue #71), workspaceAdmin's twin —
   *  threaded in by main.ts with the registry clone already bound. Absent (or
   *  a verb absent — tests fake them singly) → not configured, the route
   *  reports 503. */
  agentAdmin?: Partial<AgentAdmin>;
  /** 回答の口が読む task の agent の決裁権(ADR 0448 決定4 ③の割り当て直せる保守役)。Absent → 制限しない。 */
  resolveAuthority?: SubmitAnswerDeps["resolveAuthority"];
  /** The settings surface's profile verbs (issue #77), agentAdmin's twin —
   *  threaded in by main.ts with the registry clone already bound. The danger
   *  gate lives inside these verbs (ADR 0061 決定1); this layer only maps their
   *  `ProfileConfirmationRequiredError` to a 409. Absent (or a verb absent —
   *  tests fake them singly) → not configured, the route reports 503. */
  profileAdmin?: Partial<ProfileAdmin>;
  /** The skills picker's candidate source (issue #106 / ADR 0025 点4), bound by
   *  server-options.ts to claude-worker.ts's `enumerateHostSkills` — the skills of the
   *  neutral-cwd `/usage` ping the spawn also reads for its bundled set (the spawn then
   *  resolves `@host` to it minus the checkout's `.claude/skills` entry names, ADR
   *  0335 決定1・2). Returns the harness-bundled skills, or null on a failed probe.
   *  Absent → no CLI to enumerate against; GET /api/skills degrades to an empty
   *  candidate set (never 503 — see the route). */
  hostSkills?: () => Promise<string[] | null>;
  /** ADR 0093 決定5: `TIDEPOOL_GITHUB_TOKEN_FILE` の**パス**。settings の
   *  「GitHub にログイン済みか」は毎回このファイルを検査し直す —— ログインは
   *  盤面の外(`npm run github-login`)で起きるので、起動時に解決した身元では
   *  再起動するまで映らない。 */
  githubTokenFile?: string;
  /** The display-time translation seam (issue #47 / ADR 0015). Absent →
   *  POST /api/translate reports the LLM as unreachable, same 503 posture as
   *  no draftClient configured. */
  translationClient?: TranslationClient;
  /** The retrospective Board calls: POST /triage/close awaits attribution (ADR 0168);
   *  drafting and allocation review are fired by the poll sweep (ADR 0169 / ADR 0172). */
  retrospectiveCalls: RetrospectiveCallDeps;
}

/** 外部の一手(fetch / push)の失敗の 502(ADR 0052 決定1)。読めない registry は外部の一手ではなく盤面の止まりなので、`/api` の
 *  503 の handler へ投げ直す(ADR 0403 決定5)。 */
function sendExternalStepFailure(res: Response, err: unknown): void {
  if (err instanceof RegistryUnreadableError) throw err;
  sendJson(res.status(502), { error: err instanceof Error ? err.message : String(err) });
}

/** ADR 0087 の3つの削除の扉が共有する失敗の写し。資源固有の 404 は
 *  呼び出し側が先に拾い、ここに来るのは「どの扉でも同じ意味を持つ」4つだけ:
 *  確認不足、確認では買えない拒否、外部の一手(fetch / push)の失敗、読めない registry(503 の handler へ投げ直す)。 */
function respondToDeletionFailure(res: Response, err: unknown): void {
  if (err instanceof DeletionConfirmationRequiredError) {
    // 危険な値の 409 と同じ `confirm_required` の往復に乗る(WebUI 側の
    // `useDangerousSave` がそのまま使える)が、`dangerous_values` は載せない ——
    // 削除は「権限を広げる値」ではないので、その列挙に紛れ込ませない
    // WebUI は3つの削除の扉を同じ確認で読む —— 本文は1つ、照らす行は3つ。欄の綴りは
    // 字面の satisfies(excess property 検査が効く)が1本目で捕まえる
    // ADR 0421 決定1: workspace の削除だけが、着地が終わる task の一覧を運ぶ(他の資源では undefined で、JSON に出ない)
    const body = { error: err.message, confirm_required: true, landing_ends: err.landingEnds } satisfies WireContract["DELETE /api/workspaces/:name 409"];
    body satisfies WireContract["DELETE /api/agents/:name 409"];
    body satisfies WireContract["DELETE /api/profiles/:name 409"];
    sendJson(res.status(409), body);
  } else if (err instanceof DeletionBlockedError) {
    // 409 だが `confirm_required` は立てない: 確認では買えず、参照が決着するまで
    // 状況が変わらない限り出し直しても通らない
    sendJson(res.status(409), { error: err.message, blocked: true, reasons: err.reasons });
  } else {
    // ADR 0052 決定1: 着地しなかった削除は起きなかった削除である(読めない registry は 503、ADR 0403 決定5)
    sendExternalStepFailure(res, err);
  }
}

export function createApiRouter(deps: ApiRouterDeps): Router {
  const {
    db,
    clock,
    pollNow,
    workspace,
    resolveWorkspace,
    github,
    githubAuth,
    landing,
    registryCandidates,
    draftClient,
    defaultAgentName,
    agentRegistered,
    resolvesToBuiltIn,
    reclaim,
    quarantineChecks,
    vapidPublicKey,
    auditorName,
    interviewerName,
    workspaceAdmin,
    agentAdmin,
    resolveAuthority,
    profileAdmin,
    hostSkills,
    githubTokenFile,
    translationClient,
    retrospectiveCalls,
    quarantineResolvers,
    taskExecutionCandidates,
    workspacesDir,
    boardState,
  } = deps;
  // 人間担当の work の扉(`start_work` と完了)が名前の場所に届く束(ADR 0374 決定2・9)
  const humanWorkDeps = { db, pollNow, agentRegistered, workspace, resolveWorkspace, github: github ?? undefined, githubAuth, workspacesDir, boardState, defaultAgentName, auditorName, interviewerName };
  // registry で名前を引く人間の扉(task の編集・記憶の書き込みと一覧)が共有する束
  const memoryRefDeps = { db, agentRegistered, workspace, resolveWorkspace };
  const router = Router();
  router.use(json());
  const issueContent = deps.issueContent ?? new IssueContentCache(db);
  /** 「この行は全 entry が除外されているか」。scheduler の poll が同じ式を、同じ
   *  poll で観測し直した除外集合に対して当てる(ADR 0110 決定3)。 */
  const entriesAllExcluded = () => entryExclusionPredicate(db, taskExecutionCandidates, workspace?.name);
  // 閉じた根に塞がれた子(ADR 0265 決定6): Pickable head とキューの skipped が scheduler と同じ1本を通る
  const blockingRoot = blockingRootOf(db, buildWorkspaceResolver(resolveWorkspace, workspace));
  // issue 展開の一時的失敗が続く間(ADR 0328 決定7): GitHub を読む task を Pickable head とキューの skipped から外す —— poll の除外は
  // poll 内の memory なので近似(次の poll は1度は試す)だが、scheduler と同じ引数を通る
  const gitHubUnreadable = () => deps.queueFailuresJson().lastIssueExpansionFailure !== undefined;

  router.post("/tasks", async (req, res) => {
    const parsed = registerTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    // human-verbs is the canonical registration door shared by the WebUI and
    // the management MCP; this route owns only HTTP status mapping.
    const result = await registerThroughHumanDoor(
      {
        db,
        workspace,
        resolveWorkspace,
        workspacesDir,
        github,
        issueReadRecorded: issueContent.invalidate,
        draftClient,
        agentRegistered,
        resolvesToBuiltIn,
        pollNow,
        defaultAgentName,
        auditorName,
        interviewerName,
        taskExecutionCandidates,
      },
      parsed.data,
      () => clock.now(),
      "webui",
    );
    if (!result.ok) {
      const { kind, ...body } = result.failure;
      // 登録の門の 422 だけは WebUI が本文を読む —— body は failure から kind を除いただけ
      if (result.failure.kind === "issue_rejected") result.failure satisfies WireContract["POST /api/tasks 422"];
      sendJson(res.status(gateFailureStatus(kind)), body);
      return;
    }
    // spec #3273 group C: 取り込まれていない commit を持つ人間担当の親の分解の警告
    sendJson(res.status(201), {
      ...result.task,
      ...(result.warning !== undefined && { warning: result.warning }),
      ...(result.notice !== undefined && { notice: result.notice }),
    } satisfies WireContract["POST /api/tasks"]);
  });

  // Appends a human-approved comment to a GitHub issue (issue #49 設計点4:
  // 不足サジェスト → UI 提示 → 人間が承認 → issue にコメント追記). The
  // gate's fix lands on the issue, never on the board (ADR 0016: GitHub
  // stays the sole source of truth) — after this, the UI re-POSTs /tasks
  // and the gate re-reads the issue including the new comment.
  router.post("/issue-comments", async (req, res) => {
    const parsed = issueCommentSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const result = await addIssueCommentThroughHumanDoor(
      { db, github, workspace, resolveWorkspace },
      parsed.data,
      () => clock.now(),
    );
    if (!result.ok) {
      switch (result.failure.kind) {
        case "invalid":
          sendJson(res.status(400), { error: result.failure.error });
          return;
        case "not_configured":
          sendJson(res.status(503), { error: result.failure.error });
          return;
        case "unknown_workspace":
          sendJson(res.status(400), { error: result.failure.error });
          return;
        case "github_failed":
          sendJson(res.status(502), { error: result.failure.error });
          return;
        case "unrecorded":
          sendJson(res.status(500), { error: result.failure.error, kind: "unrecorded" } satisfies WireContract["POST /api/issue-comments 500"]);
          return;
      }
    }
    sendJson(res.status(201), {});
  });

  // The issue-number picker's data source (issue #67): the workspace's own
  // open issues, so a human confirms a number by reading "#N — title".
  // ADR 0378 決定8: the network destination check can quarantine the workspace even during an issue read.
  router.get("/github-issues", async (req, res) => {
    const parsed = githubIssuesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
    if (!github || !resolve) {
      sendJson(res.status(503), { error: "GitHub or workspace tracking not configured" });
      return;
    }
    let target: WorkspaceConfig;
    try {
      target = resolve(parsed.data.workspace);
    } catch (err) {
      if (!(err instanceof UnknownWorkspaceError)) throw err;
      sendJson(res.status(400), { error: `unknown workspace: ${parsed.data.workspace}` });
      return;
    }
    try {
      const issues = await github.listIssues({ workspace: target });
      sendJson(res, { issues, truncated: issues.length === OPEN_ISSUES_LIMIT } satisfies WireContract["GET /api/github-issues"]);
    } catch (err) {
      if (err instanceof WorkspaceRepoMismatchError) sendJson(res.status(400), { error: err.message });
      else sendJson(res.status(502), { error: ghRefusalText(err, "could not fetch open issues") });
    }
  });

  router.post("/workspaces", async (req, res) => {
    const parsed = createWorkspaceSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!workspaceAdmin?.create) {
      sendJson(res.status(503), { error: "workspace creation not configured" });
      return;
    }
    try {
      await workspaceAdmin.create(parsed.data);
      sendJson(res.status(201), {});
    } catch (err) {
      // the human's own synchronous request fails fast (ADR 0009): a bad name
      // is the caller's 400; anything else — including a fetch/push that
      // failed to land (ADR 0052 決定1: that means the edit never happened,
      // issue #57 の非致命は撤回)— is an external step failing, 502, and the
      // retry reuses whatever orphan it left behind (issue #57)
      // 400 は呼び出し側の入力か場所の状態の問題: 名前が使えない(#68)、指した checkout が盤面自身の状態パスと
      // 重なる(ADR 0040 / issue #149)、別の家の印を持つ(ADR 0436 決定3)、register の対象が git リポジトリでない
      // (ADR 0066 決定7)、など。どれも直して出し直せば通り得るのであって、
      // 盤面の故障(502)でも未設定(503)でもない
      // ADR 0067: repo アクセスの不足も同じ族 —— 盤面は壊れておらず、案内の一行を
      // 実行して出し直せば通る。message には既に3要素の案内が載っている
      if (
        err instanceof InvalidWorkspaceNameError ||
        err instanceof BoardStateOverlapError ||
        // ADR 0436 決定3: 人間が印を付け替えてから出し直せば通る
        err instanceof BelongingMarkMismatchError ||
        err instanceof RepoAccessMissingError ||
        // ADR 0406: 資格情報を外した URL で出し直せば通る
        err instanceof RepoCredentialError ||
        err instanceof NotAGitRepositoryError ||
        // ADR 0146: linked worktree・submodule・部分ディレクトリは workspace にならない
        err instanceof GitDirNotADirectoryError ||
        err instanceof NoOwnGitDirError ||
        // ADR 0411 決定5: `git fetch --unshallow` の後に出し直せば通る
        err instanceof ShallowRepositoryError ||
        // ADR 0087 決定5: 規約パスに整合しない checkout が居る —— 帯域外で片付けるか
        // register モードで拾えば通る、呼び出し側の状態の問題である
        err instanceof OrphanCheckoutMismatchError ||
        err instanceof RelativeClonePathError ||
        err instanceof BoardNamedProtectedBranchError ||
        // ADR 0401 決定5: 文が名指す出口を辿れば同じ登録が通る
        err instanceof LeftoverWorkspaceStateError
      ) {
        sendJson(res.status(400), { error: err.message });
      } else if (err instanceof LiveCheckoutSignalsError) {
        // issue #383: 危険な値の 409 と同じラウンドトリップ(WebUI の
        // useDangerousSave がそのまま乗る)。ただし理由コードの欄は分ける ——
        // この信号は GLOSSARY.md「危険な値」の族ではなく、同じ欄に載せると
        // ADR 0088 の「確認は WebUI 専用」がここまで及ぶと読める。
        // `clone_landing` はサーバが合成した着地先で、origin を持たない
        // checkout では null —— 出せる代替の入口が無いことを、空文字ではなく null で言う
        sendJson(res.status(409), {
          error: err.message,
          confirm_required: true,
          live_checkout_signals: err.reasons,
          clone_landing: err.cloneLanding,
          ...(err.settingsWarning ? { claude_settings_unhideable_warning: err.settingsWarning } : {}),
        } satisfies WireContract["POST /api/workspaces 409"]);
      } else {
        sendExternalStepFailure(res, err);
      }
    }
  });

  router.get("/workspaces", (_req, res) => {
    if (!workspaceAdmin?.list) {
      sendJson(res.status(503), { error: "workspace settings not configured" });
      return;
    }
    sendJson(res, workspaceAdmin.list() satisfies WireContract["GET /api/workspaces"]);
  });

  router.patch("/workspaces/:name", async (req, res) => {
    const parsed = updateWorkspaceSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!workspaceAdmin?.update) {
      sendJson(res.status(503), { error: "workspace settings not configured" });
      return;
    }
    try {
      await workspaceAdmin.update({ name: req.params.name, ...parsed.data });
      sendJson(res, {});
    } catch (err) {
      if (err instanceof UnknownWorkspaceError) {
        sendJson(res.status(404), { error: err.message });
      } else if (
        err instanceof InvalidReviewAllowedCommandError ||
        err instanceof InvalidAllowedDomainError ||
        err instanceof HeadRepoRejectedError ||
        err instanceof WorkspaceRepoMismatchError ||
        err instanceof BelongingMarkMismatchError
      ) {
        // 400, not 409: no confirmation can buy malformed allowlist grammar, a repo mismatch, or another home's belonging mark
        // (ADR 0061 根拠5 / ADR 0072 決定2), a head repo that fails its checks, or one edited outside the door (ADR 0395 決定2).
        sendJson(res.status(400), { error: err.message });
      } else if (err instanceof WorkspaceConfirmationRequiredError) {
        // machine-readable flag plus the reason codes the dialog enumerates
        // (ADR 0061 決定1 — the same body shape as the profile 409). The WebUI
        // takes this path too (issue #265): it sends the plain body first,
        // shows this 409's reasons in a dialog, and resends with confirm:
        // true once the human accepts — same round trip a direct API caller
        // gets, no client-side pre-judgment of danger (ADR 0027)
        sendJson(res.status(409), { error: err.message, confirm_required: true, dangerous_values: err.reasons } satisfies WireContract["PATCH /api/workspaces/:name 409"]);
      } else if (err instanceof WorkspaceMergePathsChangedError) {
        sendJson(res.status(409), { error: err.message });
      } else if (err instanceof WorkspaceRegistryUnprotectError) {
        // ADR 0377 決定6 / ADR 0381 決定1: confirmation cannot override protection computed from the declared repo.
        sendJson(res.status(403), { error: err.message });
      } else if (err instanceof HeadRepoTaskBranchesNotSentError) {
        // issue #3563: the push failed after the declaration was saved, so the client reloads instead of reading "not saved"
        sendJson(res.status(502), { error: err.message, saved: true } satisfies WireContract["PATCH /api/workspaces/:name 502"]);
      } else {
        sendExternalStepFailure(res, err);
      }
    }
  });

  // ADR 0066 決定2 の扉。PATCH ではなく専用の POST なのは、これが編集ではなく
  // **状態遷移**だからである(決定3): purely-local → remote-backed が起きた瞬間に
  // fork 元も休止位置も着地の形も同時に切り替わる。
  router.post("/workspaces/:name/publish", async (req, res) => {
    const parsed = publishWorkspaceSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!workspaceAdmin?.publish) {
      sendJson(res.status(503), { error: "workspace settings not configured" });
      return;
    }
    try {
      const message = await workspaceAdmin.publish({ name: req.params.name, repo: parsed.data.repo });
      sendJson(res, { message } satisfies WireContract["POST /api/workspaces/:name/publish"]);
    } catch (err) {
      if (err instanceof UnknownWorkspaceError) {
        sendJson(res.status(404), { error: err.message });
      } else if (
        // 出し直せば通り得る呼び出し側の入力・状態の問題(create の扉と同じ読み):
        // 別の宛先を選び直す / 帯域外の origin を手で直す / 案内の一行を実行する
        err instanceof WorkspaceAlreadyPublishedError ||
        err instanceof WorkspaceRepoMismatchError ||
        err instanceof CheckoutHasOriginError ||
        err instanceof ProtectedBranchMissingError ||
        err instanceof RepoAccessMissingError ||
        err instanceof RepoCredentialError ||
        err instanceof BelongingMarkMismatchError
      ) {
        sendJson(res.status(400), { error: err.message });
      } else if (err instanceof GitHubIdentityMissingError) {
        // 上の未設定ゲートと同じ族 — 盤面が GitHub 身元を持たない(ADR 0024)
        sendJson(res.status(503), { error: err.message });
      } else {
        // push が落ちた、registry がランドしなかった(ADR 0052 決定1)—— 外部の一手
        sendExternalStepFailure(res, err);
      }
    }
  });

  // ADR 0371 決定6・8: `open_workbench` —— 人間面だけの workspace の操作(worker MCP には置かない)。拒否は回答の拒否と同じ 409、
  // 登録されていない名前(面接室を含む)は 404
  router.post("/workspaces/:name/workbench", async (req, res) => {
    if (!workspaceAdmin?.openWorkbench) {
      sendJson(res.status(503), { error: "workspace settings not configured" });
      return;
    }
    try {
      const message = await workspaceAdmin.openWorkbench({ name: req.params.name }, "webui");
      sendJson(res, { message } satisfies WireContract["POST /api/workspaces/:name/workbench"]);
    } catch (err) {
      if (err instanceof UnknownWorkspaceError) sendJson(res.status(404), { error: err.message });
      else if (err instanceof DomainError) sendJson(res.status(409), { error: err.message });
      else throw err;
    }
  });

  router.post("/agents", async (req, res) => {
    const parsed = createAgentSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!agentAdmin?.create) {
      sendJson(res.status(503), { error: "agent creation not configured" });
      return;
    }
    try {
      await agentAdmin.create(parsed.data);
      // 静かな shadow は作らない(ADR 0117 決定2): 同名を拒まない代わりに、
      // 作成の扉が「組み込みを shadow した」ことを告げる。真のときだけ載せる
      sendJson(res.status(201), (isBuiltInAgentName(parsed.data.name) ? { shadows_built_in: true } : {}) satisfies WireContract["POST /api/agents"]);
    } catch (err) {
      // same posture as /workspaces' create: the human's own synchronous
      // request fails fast on a bad input (400), anything else — including a
      // fetch/push that failed to land — is 502 (ADR 0052 決定1)
      if (err instanceof AgentConfirmationRequiredError) {
        sendJson(res.status(409), { error: err.message, confirm_required: true, dangerous_values: err.reasons } satisfies WireContract["POST /api/agents 409"]);
      } else if (
        err instanceof InvalidAgentNameError ||
        err instanceof UnknownAuthorityProfileError ||
        err instanceof InvalidAgentIconError ||
        err instanceof InvalidSkillAllowlistError ||
        err instanceof InvalidAgentDefinitionError
      ) {
        sendJson(res.status(400), { error: err.message });
      } else {
        sendExternalStepFailure(res, err);
      }
    }
  });

  // the settings surface's one-round-trip GET (issue #71): bundles the
  // edit-form list with the authority select's candidates here at the route
  // layer — `AgentAdmin.list` itself keeps phase 1's shape (issue #70). The
  // provider select's options ride the same response (ADR 0097): a code
  // constant, not registry data, so no AgentAdmin seam — serving them keeps
  // the WebUI from hard-coding the enumeration and drifting from
  // PROVIDER_VALUES.
  router.get("/agents", (_req, res) => {
    if (!agentAdmin?.list) {
      sendJson(res.status(503), { error: "agent settings not configured" });
      return;
    }
    sendJson(res, {
      ...withAgentTiers(db, agentAdmin.list()),
      authorityProfiles: agentAdmin.authorityProfiles?.() ?? [],
      providers: PROVIDER_OPTIONS,
    } satisfies WireContract["GET /api/agents"]);
  });

  // The skills picker's candidate source (issue #106 / ADR 0025 点4): the
  // harness-bundled skills (ADR 0335 決定2), enumerated fresh per request (no cache) by the adapter's
  // neutral-cwd /usage ping. Deliberately NOT 503 when unconfigured or on a
  // failed probe, unlike the agents/workspaces/profiles settings routes above:
  // this only *assists* input, so it degrades — `{ skills: [], degraded: true }`
  // and the picker still works on the scope words + free entry. (Contrast the
  // spawn-time enumeration, where a failed probe fails the spawn closed — the
  // strictness there is access control, which does not apply to input assist.)
  router.get("/skills", async (_req, res) => {
    const enumerated = hostSkills ? await hostSkills() : null;
    sendJson(res, (enumerated === null ? { skills: [], degraded: true } : { skills: enumerated, degraded: false }) satisfies WireContract["GET /api/skills"]);
  });

  router.patch("/agents/:name", async (req, res) => {
    const parsed = updateAgentSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!agentAdmin?.update) {
      sendJson(res.status(503), { error: "agent settings not configured" });
      return;
    }
    try {
      await agentAdmin.update({ name: req.params.name, ...parsed.data });
      sendJson(res, {});
    } catch (err) {
      if (err instanceof UnknownAgentError) {
        sendJson(res.status(404), { error: err.message });
      } else if (err instanceof AgentConfirmationRequiredError) {
        sendJson(res.status(409), { error: err.message, confirm_required: true, dangerous_values: err.reasons } satisfies WireContract["PATCH /api/agents/:name 409"]);
      } else if (err instanceof BuiltInAgentNotEditableError) {
        // 削除の `blocked` と同じ器(ADR 0117 決定2): 確認では買えず、出し直しても
        // 通らない —— が、盤面の自己拒否ではないので 403 ではない
        sendJson(res.status(409), { error: err.message, blocked: true });
      } else if (
        err instanceof UnknownAuthorityProfileError ||
        err instanceof InvalidAgentIconError ||
        err instanceof InvalidSkillAllowlistError ||
        err instanceof InvalidAgentDefinitionError
      ) {
        sendJson(res.status(400), { error: err.message });
      } else {
        sendExternalStepFailure(res, err);
      }
    }
  });

  // ADR 0087 の削除の扉。WebUI 専用(ADR 0088)で、管理MCP には置かない。
  // 3つの扉に共通する写し: 確認不足は 409 `confirm_required`(危険な値の 409 と
  // 同じ器なので、WebUI の確認ダイアログをそのまま使える)、確認では買えない拒否は
  // 409 `blocked` + 明細つき理由。
  router.delete("/agents/:name", async (req, res) => {
    // 本文なしの DELETE は「確認なしの要求」であって不正な本文ではない ——
    // express の json() は本文が無ければ req.body を undefined のまま残す
    const parsed = deleteResourceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!agentAdmin?.delete) {
      sendJson(res.status(503), { error: "agent settings not configured" });
      return;
    }
    try {
      // 参照検査の事実はここで足す(ADR 0087 決定2/3): db・既定 agent 名・
      // Auditor 名を持つのはこの層だけで、判定と執行は verb の中に1箇所ある
      await agentAdmin.delete(
        { name: req.params.name, ...parsed.data },
        {
          unsettledTaskCount: countUnsettledTasksReferencing(db, "assignee", req.params.name),
          unsettledWorkTaskCount: countUnsettledWorkAssignedTo(db, req.params.name),
          awaitingLandingTaskIds: taskIdsAwaitingLanding(
            db,
            buildWorkspaceResolver(resolveWorkspace, workspace),
            req.params.name,
            defaultAgentName,
          ),
          defaultAgentName,
          // 解決側(mcp / scheduler)と同じ既定へ落とす —— ポインタは常に値を持つ
          auditorName: auditorName ?? DEFAULT_AUDITOR_NAME,
          interviewerName: interviewerName ?? DEFAULT_INTERVIEWER_NAME,
        },
      );
      sendJson(res, {});
    } catch (err) {
      if (err instanceof UnknownAgentError) {
        sendJson(res.status(404), { error: err.message });
      } else {
        respondToDeletionFailure(res, err);
      }
    }
  });

  router.delete("/workspaces/:name", async (req, res) => {
    // 本文なしの DELETE は「確認なしの要求」であって不正な本文ではない ——
    // express の json() は本文が無ければ req.body を undefined のまま残す
    const parsed = deleteResourceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!workspaceAdmin?.delete) {
      sendJson(res.status(503), { error: "workspace settings not configured" });
      return;
    }
    try {
      const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
      const checkout = await workspaceAdmin.delete(
        { name: req.params.name, ...parsed.data },
        {
          countUnsettledTasks: (name) => countUnsettledTasksReferencing(db, "workspace", name),
          listAwaitingLandingTaskIds: (name) => taskIdsAwaitingLandingInWorkspace(db, resolve, name),
          listUnpushedPrRootIds: (name) => prRootIdsWithUnpushedContentInWorkspace(db, resolve, name),
          listLandingInProgressTaskIds: (name) => taskIdsBeingLandedInWorkspace(db, landing, name),
          listMergedPrRootIdsWithUnfinishedLanding: (name) => mergedPrRootIdsWithUnfinishedLandingInWorkspace(db, name),
          listPrRootIdsLackingUnpushedContent: (name) => prRootIdsWithUnpushedContentInWorkspace(db, resolve, name, { declined: true }),
          defaultWorkspaceName: workspace?.name,
        },
      );
      // ADR 0087 決定4: 消えるのは registry エントリだけ —— 残る checkout の
      // 場所を応答が名指しする
      sendJson(res, { checkout } satisfies WireContract["DELETE /api/workspaces/:name"]);
    } catch (err) {
      if (err instanceof UnknownWorkspaceError) {
        sendJson(res.status(404), { error: err.message });
      } else {
        respondToDeletionFailure(res, err);
      }
    }
  });

  router.delete("/profiles/:name", async (req, res) => {
    // 本文なしの DELETE は「確認なしの要求」であって不正な本文ではない ——
    // express の json() は本文が無ければ req.body を undefined のまま残す
    const parsed = deleteResourceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!profileAdmin?.delete) {
      sendJson(res.status(503), { error: "profile settings not configured" });
      return;
    }
    try {
      await profileAdmin.delete({ name: req.params.name, ...parsed.data });
      sendJson(res, {});
    } catch (err) {
      if (err instanceof UnknownAuthorityProfileError) {
        sendJson(res.status(404), { error: err.message });
      } else {
        respondToDeletionFailure(res, err);
      }
    }
  });

  router.post("/profiles", async (req, res) => {
    const parsed = createProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!profileAdmin?.create) {
      sendJson(res.status(503), { error: "profile settings not configured" });
      return;
    }
    try {
      // confirmDangerous rides into the domain verb, which owns the danger gate
      // (ADR 0061 決定1) — the flag is not a profile field, so it never reaches
      // the file (serializeProfileFile writes the four keys only)
      await profileAdmin.create(parsed.data);
      sendJson(res.status(201), {});
    } catch (err) {
      if (err instanceof InvalidAuthorityProfileNameError) {
        sendJson(res.status(400), { error: err.message });
      } else if (err instanceof ProfileConfirmationRequiredError) {
        sendJson(res.status(409), { error: err.message, confirm_required: true, dangerous_values: err.reasons } satisfies WireContract["POST /api/profiles 409"]);
      } else {
        sendExternalStepFailure(res, err);
      }
    }
  });

  // GET returns the full profile (every edit-form field) — the /agents route's
  // twin, but with no `authorityProfiles` candidate list to bundle (profiles
  // have no candidates of their own; the select over them lives on /agents)
  router.get("/profiles", (_req, res) => {
    if (!profileAdmin?.list) {
      sendJson(res.status(503), { error: "profile settings not configured" });
      return;
    }
    sendJson(res, { profiles: profileAdmin.list() } satisfies WireContract["GET /api/profiles"]);
  });

  router.patch("/profiles/:name", async (req, res) => {
    const parsed = updateProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!profileAdmin?.update) {
      sendJson(res.status(503), { error: "profile settings not configured" });
      return;
    }
    try {
      await profileAdmin.update({ name: req.params.name, ...parsed.data });
      sendJson(res, {});
    } catch (err) {
      if (err instanceof UnknownAuthorityProfileError) {
        sendJson(res.status(404), { error: err.message });
      } else if (err instanceof ProfileConfirmationRequiredError) {
        sendJson(res.status(409), { error: err.message, confirm_required: true, dangerous_values: err.reasons } satisfies WireContract["PATCH /api/profiles/:name 409"]);
      } else {
        sendExternalStepFailure(res, err);
      }
    }
  });

  router.post("/tasks/draft", async (req, res) => {
    const parsed = draftTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!draftClient) {
      sendJson(res.status(503), { error: "LLM draft client not configured" });
      return;
    }
    try {
      let context: ChildDraftContext | undefined;
      if (parsed.data.parent_id !== undefined) {
        const parent = getTask(db, parsed.data.parent_id);
        if (!parent) {
          sendJson(res.status(404), { error: "parent task not found" });
          return;
        }
        // resolves an issue-backed parent's *live* content (ADR 0016: the
        // board never special-cases an issue-backed parent — GLOSSARY.md's
        // Decompose point 6), same short-TTL cache/resolver GET routes use
        const live = await presentLiveIssue(presentTask(db, parent, defaultAgentName, auditorName, interviewerName));
        context = {
          // ADR 0430 決定4: an issue the board does not read is named by its recorded repo and number
          parentTitle: live.issue_reference ?? live.title,
          parentPurpose: live.purpose,
          parentCompletionCriteria: live.completion_criteria,
          siblingTitles: listChildren(db, parent.id).map((c) => c.title),
          decomposeReason: parsed.data.decompose_reason,
        };
      }
      const draft = await draftTask(db, draftClient, { dump: parsed.data.dump, language: getDisplayLanguage(db), context }, () => clock.now());
      // ADR 0384 決定1: 子は workspace を持たない —— model が返しても子の下書きから外し、そのまま登録できる形で返す
      sendJson(res, (context ? { ...draft, workspace: undefined } : draft) satisfies WireContract["POST /api/tasks/draft"]);
    } catch (err) {
      // deliberate departure from this file's usual DomainError-only-maps-to-4xx
      // rule: any failure surfacing through the DraftClient seam — timeout,
      // outage, or a bug in the (future) real adapter — is the same
      // "unreachable" signal as no client configured. AC3 (issue #12) is that
      // draft failures never block registration, only push the user to the
      // plain form, so every draftTask() failure gets 503 here, not 500.
      sendJson(res.status(503), { error: err instanceof Error ? err.message : "draft failed" });
    }
  });

  /** Pickable head(issue #299 / ADR 0110 決定3): slot が実際に歩く述語と同じ
   *  歩き方 —— 全 entry が除外された task は候補ではないので、次を見る。 */
  function pickableHead() {
    const excluded = entriesAllExcluded();
    const skipped: string[] = [];
    for (;;) {
      const head = nextSlotTask(
        db,
        workspace?.name,
        defaultAgentName,
        auditorName,
        quarantineStops(db),
        skipped,
        blockingRoot,
        interviewerName,
        gitHubUnreadable(),
      );
      if (!head || !excluded(head)) return head;
      skipped.push(head.id);
    }
  }

  router.post("/tasks/:id/move", (req, res) => {
    const parsed = moveTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const task = getTask(db, req.params.id);
    if (!task) {
      sendJson(res.status(404), { error: "task not found" });
      return;
    }
    let after: Task | null = null;
    if (parsed.data.after !== null) {
      const found = getTask(db, parsed.data.after);
      if (!found) {
        sendJson(res.status(404), { error: "after task not found" });
        return;
      }
      after = found;
    }
    // the *pickable* head, not the raw todo head (issue #299): the same
    // predicate the slot itself walks, with the same argument tuple
    // `GET /queue` passes — a raw head that could never be picked (a blocked
    // parent, a held row, a quarantined workspace/agent, a row whose every
    // entry is excluded) must not swallow the human's first ↑.
    const headBefore = pickableHead()?.id;
    const moved = moveTask(db, task, after, clock.now(), HUMAN_ACTOR_ID, "webui");
    // "run now" is specifically a todo already at the pickable head, moved to
    // the head again — an explicit immediate-poll trigger (issue #82
    // follow-up). Promoting a *different* task to the head is pure
    // reordering: it never itself forces a pickup attempt, waiting instead
    // for the next natural trigger (the running task's teardown freeing the
    // slot, or the hourly tick — ADR 0119) — otherwise every reorder, drag
    // included, would silently double as a pickup request. No pickable candidate at all → nothing to match,
    // so nothing fires.
    if (after === null && moved.status === "todo" && headBefore === task.id) {
      pollNow();
    }
    sendJson(res, presentTask(db, moved, defaultAgentName, auditorName, interviewerName));
  });

  // The shared human door owns lookup, registry checks, and domain rules;
  // this route keeps only schema and HTTP response mapping.
  router.patch("/tasks/:id", async (req, res) => {
    const parsed = editTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const result = editThroughHumanDoor(
      { ...memoryRefDeps, pollNow, stopSession: deps.stopSession, resolvesToBuiltIn, defaultAgentName, auditorName, interviewerName },
      req.params.id,
      parsed.data,
      () => clock.now(),
      "webui",
    );
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 400), { error: result.failure.error });
      return;
    }
    sendJson(res, result.value);
  });

  router.post("/tasks/:id/place", (req, res) => {
    const parsed = placeTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const { reason, ...root } = parsed.data;
    const result = placeThroughHumanDoor(
      { db, workspace, resolveWorkspace, agentRegistered, resolvesToBuiltIn, pollNow, defaultAgentName, auditorName, interviewerName },
      req.params.id,
      { reason, root },
      () => clock.now(),
      "webui",
    );
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 400), { error: result.failure.error });
      return;
    }
    sendJson(res.status(201), result.value satisfies WireContract["POST /api/tasks/:id/place"]);
  });

  router.post("/tasks/:id/stop", (req, res) => {
    const parsed = z.object({ reason: requiredTextSchema.optional() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const result = stopThroughHumanDoor(deps, req.params.id, parsed.data.reason, () => clock.now(), "webui");
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 409), { error: result.failure.error });
      return;
    }
    sendJson(res, result.value);
  });

  // Human direct cancel: schema and HTTP response mapping around the shared door.
  router.post("/tasks/:id/cancel", async (req, res) => {
    const parsed = cancelTaskSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const result = await cancelThroughHumanDoor(
      {
        db,
        pollNow,
        workspace,
        resolveWorkspace,
        defaultAgentName,
        auditorName,
        interviewerName,
        quarantineResolvers,
        stopSession: deps.stopSession,
      },
      req.params.id,
      parsed.data.reason,
      () => clock.now(),
      "webui",
      parsed.data.stop_approval,
    );
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 400), result.failure.kind === "running_task" ? result.failure satisfies WireContract["POST /api/tasks/:id/cancel 400"] : { error: result.failure.error });
      return;
    }
    sendJson(res, result.value);
  });

  // Interview の root の retry(ADR 0267 決定4): 拒否は回答の拒否と同じ 409
  router.post("/tasks/:id/retry", (req, res) => {
    const parsed = retryInterviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const result = retryInterviewThroughHumanDoor(
      { db, pollNow, workspace, resolveWorkspace, defaultAgentName, auditorName, interviewerName, quarantineResolvers, taskExecutionCandidates },
      req.params.id,
      parsed.data.comment,
      () => clock.now(),
      "webui",
    );
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 409), { error: result.failure.error });
      return;
    }
    sendJson(res, result.value);
  });

  // human-verbs is the canonical implementation shared by the WebUI and the
  // management MCP (ADR 0032 / issue #188). This route owns only the
  // HTTP boundary: input validation, lookup, and status/response mapping.
  router.post("/tasks/:id/answer", async (req, res) => {
    const parsed = answerSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const task = getTask(db, req.params.id);
    if (!task) {
      sendJson(res.status(404), { error: "task not found" });
      return;
    }
    try {
      const question = await submitAnswer(
        {
          db,
          pollNow,
          stopSession: deps.stopSession,
          workspace,
          resolveWorkspace,
          github,
          githubAuth,
          landing,
          reclaim,
          quarantineChecks,
          agentAdmin,
          resolveAuthority,
          agentRegistered,
          resolvesToBuiltIn,
          registryCandidates,
          defaultAgentName,
          auditorName,
          interviewerName,
          taskExecutionCandidates,
          workspacesDir,
          boardState,
        },
        task,
        parsed.data.answers,
        parsed.data.comment,
        () => clock.now(),
        "webui",
        parsed.data.triage,
        parsed.data.amendment,
      );
      sendJson(res, question satisfies WireContract["POST /api/tasks/:id/answer"]);
    } catch (err) {
      if (err instanceof DomainError) {
        sendJson(res.status(409), { error: err.message });
        return;
      }
      throw err;
    }
  });

  // Human completion: schema and HTTP response mapping around the shared door.
  router.post("/tasks/:id/complete", async (req, res) => {
    const parsed = humanCompletionInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const result = await completeThroughHumanDoor(humanWorkDeps, req.params.id, parsed.data, () => clock.now(), "webui");
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 409), { error: result.failure.error });
      return;
    }
    sendJson(res, result.value satisfies WireContract["POST /api/tasks/:id/complete"]);
  });

  // ADR 0374 決定2: 書き始める(`start_work`)—— 人間面だけの扉。応答は作業台の在り処
  router.post("/tasks/:id/start-work", async (req, res) => {
    const result = await startWorkThroughHumanDoor(humanWorkDeps, req.params.id, () => clock.now(), "webui");
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 409), { error: result.failure.error });
      return;
    }
    sendJson(res, result.value satisfies WireContract["POST /api/tasks/:id/start-work"]);
  });

  // ADR 0374 決定5: 完了を伴わない取り込み(`take_in_work`)—— 人間面だけの扉。応答は text C6
  router.post("/tasks/:id/take-in", async (req, res) => {
    const result = await takeInWorkThroughHumanDoor(humanWorkDeps, req.params.id, () => clock.now(), "webui");
    if (!result.ok) {
      sendJson(res.status(result.failure.kind === "not_found" ? 404 : 409), { error: result.failure.error });
      return;
    }
    sendJson(res, result.value satisfies WireContract["POST /api/tasks/:id/take-in"]);
  });

  // the completion-draft route (issue #13 / ADR 0453 決定2): same propose-don't-commit shape as
  // /tasks/draft — drafts the completion records from a free-text/voice dump but
  // never completes the task itself; the human reviews/edits, then calls
  // /complete separately. `missing` names what /complete would refuse for this task.
  // Gated to `assignee === human` (code review, issue #13), same reasoning
  // and same "not also blocking a parent" carve-out as /complete above.
  router.post("/tasks/:id/complete/draft", async (req, res) => {
    const parsed = draftTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const task = getTask(db, req.params.id);
    if (!task) {
      sendJson(res.status(404), { error: "task not found" });
      return;
    }
    if (task.assignee !== HUMAN_ACTOR_ID) {
      sendJson(res.status(409), { error: "only a human-assignee task can draft its completion here" });
      return;
    }
    if (!draftClient) {
      sendJson(res.status(503), { error: "LLM draft client not configured" });
      return;
    }
    try {
      const draft = await draftCompletion(db, draftClient, { dump: parsed.data.dump, language: getDisplayLanguage(db), task }, () => clock.now());
      sendJson(res, draft satisfies WireContract["POST /api/tasks/:id/complete/draft"]);
    } catch (err) {
      // same "any failure = unreachable" 503 fallback /tasks/draft uses
      // (AC3: a draft failure never blocks completion, only the assist)
      sendJson(res.status(503), { error: err instanceof Error ? err.message : "draft failed" });
    }
  });

  // display-time translation (issue #47 / ADR 0015): canonical text stays
  // English on every board surface — this derives a translated view at read
  // time, never stored back onto the task/event. Cache-first (translation.ts's
  // translateSource): a re-request for the same source+language never calls
  // the LLM twice. Any TranslationClient failure gets the same "outage" 503
  // /tasks/draft uses — a target that simply doesn't resolve (unknown id,
  // wrong task type, no content) is a 404 instead, since it's a request
  // problem, not an LLM outage.
  router.post("/translate", async (req, res) => {
    const parsed = translateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!translationClient) {
      sendJson(res.status(503), { error: "translation client not configured" });
      return;
    }
    const language = getDisplayLanguage(db);
    try {
      const target = parsed.data;
      let outcome;
      if (target.type === "log_entry") {
        outcome = await translateLogEntry(db, translationClient, target.event_id, language, () => clock.now());
      } else if (target.type === "log_entries") {
        outcome = await translateLogEntries(db, translationClient, target.event_ids, language, () => clock.now());
      } else if (target.type === "memory_entry") {
        outcome = await translateMemoryEntry(db, translationClient, target.entry_id, language, () => clock.now());
      } else if (target.type === "to_english") {
        outcome = await translateSource(db, translationClient, target.text, "English", () => clock.now());
      } else if (target.type === "back_translation") {
        outcome = await translateSource(db, translationClient, target.text, language, () => clock.now());
      } else if (target.type === "question") {
        outcome = await translateQuestion(db, translationClient, target.task_id, language, () => clock.now());
      } else {
        outcome = await translateTreeContext(db, translationClient, target.task_id, language, () => clock.now());
      }
      sendJson(res, outcome satisfies WireContract["POST /api/translate"]);
    } catch (err) {
      if (err instanceof TranslationTargetError) {
        sendJson(res.status(404), { error: err.message });
        return;
      }
      quarantineCliAuthFailure(db, err, clock.now());
      sendJson(res.status(503), { error: err instanceof Error ? err.message : "translation failed" });
    }
  });

  // every translation call's token usage, one record per call (ADR 0296 決定5; issue #47's
  // "record it the same way worker sessions do, make it observable") — a
  // read path parallel to GET /api/tasks/:id/events surfacing worker_exited
  // usage, since translation calls aren't tied to any one task/worker session.
  router.get("/translate/usage", (_req, res) => {
    sendJson(res, { records: listTranslationUsage(db) } satisfies WireContract["GET /api/translate/usage"]);
  });

  // the decision log: events narrowed to human-facing kinds, oldest first,
  // plus the human's read position
  router.get("/log", (_req, res) => {
    const cursor = getLogCursor(db);
    // task ごとに1回だけ引く
    const passedIds = new Map<string, number | undefined>();
    const passedId = (taskId: string) => {
      if (!passedIds.has(taskId)) passedIds.set(taskId, passedCompletionId(db, getTask(db, taskId)!));
      return passedIds.get(taskId);
    };
    const allowlistRefusals = new Map<string, AllowlistRefusalSummary | null>();
    const allowlistRefusalsOf = (taskId: string) => {
      if (!allowlistRefusals.has(taskId)) allowlistRefusals.set(taskId, allowlistRefusalSummary(db, taskId));
      return allowlistRefusals.get(taskId)!;
    };
    // ADR 0485 決定3: 判断ログは event を人間に出す面 —— task の checkout の在り処を伏せる
    const entries = withCheckoutLocationsHidden(db, listLog(db, workspace?.name)).map((entry) => ({
      ...entry,
      // A human-authored entry remains in the log and can still be objected
      // to, but it is never new information to that same single human.
      unread: entry.actor_id !== HUMAN_ACTOR_ID && entry.id > cursor,
      // ADR 0466 決定6・9: WebUI の完了の行の展開は task の行の通した完了を描くので、task の行が持つ報告の行にだけ出す
      passed_completion: entry.payload.kind === "completion_reported" && passedId(entry.task_id) === entry.id,
      // ADR 0490 決定5: 完了報告の行は、その task の全 session の許可リストの拒否を載せる
      allowlist_refusals: entry.payload.kind === "completion_reported" ? allowlistRefusalsOf(entry.task_id) : null,
    }));
    sendJson(res, { entries, cursor } satisfies WireContract["GET /api/log"]);
  });

  router.post("/log/cursor", (req, res) => {
    const parsed = cursorSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    sendJson(res, { cursor: advanceLogCursor(db, parsed.data.last_read) });
  });

  router.get("/push/vapid-public-key", (_req, res) => {
    sendJson(res, { publicKey: vapidPublicKey ?? null } satisfies WireContract["GET /api/push/vapid-public-key"]);
  });

  router.post("/push/subscribe", (req, res) => {
    const parsed = pushSubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    savePushSubscription(db, {
      endpoint: parsed.data.endpoint,
      p256dh: parsed.data.keys.p256dh,
      auth: parsed.data.keys.auth,
    });
    sendJson(res.status(201), { ok: true });
  });

  router.delete("/push/subscribe", (req, res) => {
    const parsed = pushUnsubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    removePushSubscription(db, parsed.data.endpoint);
    sendJson(res, { ok: true });
  });

  router.get("/settings/quiet-hours", (_req, res) => {
    sendJson(res, getQuietHours(db) satisfies WireContract["GET /api/settings/quiet-hours"]);
  });

  router.post("/settings/quiet-hours", (req, res) => {
    const parsed = quietHoursSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    setQuietHours(db, parsed.data);
    sendJson(res, getQuietHours(db) satisfies WireContract["POST /api/settings/quiet-hours"]);
  });

  router.get("/settings/provider-pace-offsets", (_req, res) => {
    sendJson(res, { offsets: listProviderPaceOffsets(db) } satisfies WireContract["GET /api/settings/provider-pace-offsets"]);
  });

  // ADR 0030: 不正値はこの入口で弾く — 範囲外の値が判定式に入ると strict
  // 比較が黙って崩れる(旧 TIDEPOOL_USAGE_THRESHOLD の NaN fail-open の教訓)
  router.post("/settings/provider-pace-offsets", (req, res) => {
    const parsed = providerPaceOffsetSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    setProviderPaceOffset(db, parsed.data);
    // どの組を変えたか・値が実際に変わったかによらず、保存成功後は即時再評価する。
    // 古い offset で立った Provider 使用量の判定を tick 待ちにすると、緩和後も最大
    // 1時間 pickup と表示が止まり続ける(issue #296)。
    pollNow();
    sendJson(res, parsed.data);
  });

  // ADR 0110 決定5 / issue #545: 表・advisor の上限・Provider 順位・優先順位の既定。
  // 選択肢(providers / 盤面の段 / priorities / advisor の上限)もサーバ供給 —— WebUI が列挙を直書きして
  // drift しないため(/api/agents の providers と同じ配線)
  router.get("/settings/execution", (_req, res) => {
    sendJson(res, {
      ...readExecutionSettingsWithQuarantine(db),
      providers: PROVIDER_OPTIONS,
      priorities: PRIORITIES,
      advisorCeilings: ADVISOR_CEILINGS,
    } satisfies WireContract["GET /api/settings/execution"]);
  });

  // 人間の書き込み(schema で弾けば 400、DomainError も 400 —— 重ねた1本の木の門の拒否だけは 409 で名指した組を返す)。実行設定・memory の書き込み(書き手 human、原文の言語は表示言語)と無効化、盤面設定が使う。保存は翻訳 client に依存しない
  const validatedWrite =
    <T>(schema: z.ZodType<T>, write: (input: T) => unknown): RequestHandler =>
    async (req, res) => {
      const parsed = schema.safeParse({ ...req.body, ...req.params });
      if (!parsed.success) {
        sendJson(res.status(400), { error: formatValidationError(parsed.error) });
        return;
      }
      try {
        sendJson(res, await write(parsed.data));
      } catch (err) {
        if (err instanceof OneTreeError) {
          // 重ねた1本の木の門(ADR 0221): 盤面全体のエントリを置く人間の口が、名指された組を WebUI の欄に渡す。本文は1つ、照らす行は7つ
          const body = { error: err.message, pairs: err.pairs } satisfies WireContract["POST /api/settings/memory/knowledge 409"];
          body satisfies WireContract["POST /api/settings/memory/definitions 409"];
          body satisfies WireContract["POST /api/settings/memory/behaviors 409"];
          body satisfies WireContract["POST /api/settings/memory/exemplars 409"];
          body satisfies WireContract["POST /api/settings/memory/entries/:entry_id/move 409"];
          body satisfies WireContract["POST /api/settings/memory/branches/move 409"];
          body satisfies WireContract["POST /api/settings/memory/entries/:entry_id/restore 409"];
          sendJson(res.status(409), body);
          return;
        }
        if (!(err instanceof DomainError)) throw err;
        sendJson(res.status(400), { error: err.message });
      }
    };

  // 1 リクエスト = 1 変更(行の upsert / 削除、段の挿入・編集・改名・削除、advisor の上限、Provider 順位、優先
  // 順位の既定、盤面既定の段、判断の段、agent の既定ティア)。不正値(未知の Provider / ティア / 優先順位、負の価格、順列でない
  // 順位)はこの入口で弾く。保存後は provider-pace-offsets と同じく即時再評価(issue #296)
  router.post(
    "/settings/execution",
    validatedWrite(executionSettingsChangeSchema, async (change) => {
      applyExecutionSettingsChange(db, change, "webui", clock.now(), { listAgents: agentAdmin?.list });
      pollNow();
      return readExecutionSettingsWithQuarantine(db);
    }),
  );

  // spec #586 C / issue #592: spawn 注入のトークン上限。次の spawn から効くので再評価は無い
  router.get("/settings/memory", (_req, res) => {
    sendJson(res, readMemorySettings(db) satisfies WireContract["GET /api/settings/memory"]);
  });

  // spec #586 F / issue #593: 記憶の一覧(candidate・無効化済みも)。GET は盤面を変異させない
  // (ADR 0036)ので、原文の無い agent 由来の表示翻訳は他の面と同じく POST /translate の memory_entry
  const memoryListQuery = memoryListFilterSchema.extend({ board_wide: z.literal("true").optional() });
  router.get("/settings/memory/entries", (req, res) => {
    const parsed = memoryListQuery.safeParse(req.query);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const { workspace: scope, board_wide, ...filter } = parsed.data;
    try {
      sendJson(res, {
        entries: listMemoryEntriesForHuman(memoryRefDeps, { ...filter, scope: board_wide ? null : scope }),
      } satisfies WireContract["GET /api/settings/memory/entries"]);
    } catch (err) {
      // 不正な path(#1209)
      if (!(err instanceof DomainError)) throw err;
      sendJson(res.status(400), { error: err.message });
    }
  });

  router.post(
    "/settings/memory",
    validatedWrite(memorySettingsChangeSchema, (change) => {
      changeMemorySettings(db, change, "webui", clock.now());
      return readMemorySettings(db) satisfies WireContract["POST /api/settings/memory"];
    }),
  );
  // issue #924: 周期 meta-review の間隔の下限。次の poll の due 判定から効く
  router.get("/settings/meta-review", (_req, res) => {
    sendJson(res, readMetaReviewSettings(db) satisfies WireContract["GET /api/settings/meta-review"]);
  });
  router.post(
    "/settings/meta-review",
    validatedWrite(metaReviewSettingsChangeSchema, (change) => {
      changeMetaReviewSettings(db, change, "webui", clock.now());
      return readMetaReviewSettings(db) satisfies WireContract["POST /api/settings/meta-review"];
    }),
  );
  // ADR 0300 決定2: 主題の初回の meta-review は人間が面を見て扉で起こす。周期の設定の読み(`{ period_days }`)とは別の応答
  router.get("/settings/meta-review/status", (_req, res) => {
    sendJson(res, readMetaReviewStatus(db) satisfies WireContract["GET /api/settings/meta-review/status"]);
  });
  router.post(
    "/settings/meta-review/first",
    validatedWrite(firstMetaReviewSchema, ({ subject }) => {
      const { id } = startFirstMetaReview(db, subject, "webui", clock.now(), agentAdmin?.list);
      pollNow();
      return { id } satisfies WireContract["POST /api/settings/meta-review/first"];
    }),
  );
  router.post("/settings/memory/knowledge", validatedWrite(humanKnowledgeSchema, (input) => recordKnowledge(db, memoryWriteDeps(currentDeclarations(memoryRefDeps)), gatedHumanEntryInput(memoryRefDeps, input), "webui", clock.now())));
  router.post("/settings/memory/definitions", validatedWrite(humanDefinitionSchema, (input) => defineMemoryBranch(db, currentDeclarations(memoryRefDeps), gatedHumanEntryInput(memoryRefDeps, input), "webui", clock.now())));
  router.post("/settings/memory/behaviors", validatedWrite(humanBehaviorSchema, (input) => recordBehavior(db, currentDeclarations(memoryRefDeps), gatedHumanEntryInput(memoryRefDeps, input), "webui", clock.now())));
  router.post("/settings/memory/exemplars", validatedWrite(humanExemplarSchema, (input) => recordExemplar(db, currentDeclarations(memoryRefDeps), gatedHumanEntryInput(memoryRefDeps, input), "webui", clock.now())));
  // ADR 0153 決定3: Exemplar の anchor を選ぶための case 描画。読むだけだが検査と DomainError の写し方は書き込みと同じ
  router.get(
    "/settings/memory/cases/:event_id",
    validatedWrite(z.object({ event_id: z.coerce.number().int().positive() }), ({ event_id }) =>
      previewCase(db, event_id) satisfies WireContract["GET /api/settings/memory/cases/:event_id"],
    ),
  );
  router.post(
    "/settings/memory/entries/:entry_id/invalidate",
    validatedWrite(invalidationSchema.extend({ entry_id: z.coerce.number().int().positive() }), (input) => ({
      event_id: invalidateMemoryEntry(db, input, HUMAN_ACTOR_ID, "webui", clock.now()),
    })),
  );
  // ADR 0162 決定1: 既にある後継への畳み。畳んだ者(human)は無効化 event の activity に載る
  router.post("/settings/memory/fold", validatedWrite(memoryFoldSchema, (input) => foldMemoryEntries(db, currentDeclarations(memoryRefDeps), { ...input, author: HUMAN_AUTHOR }, "webui", clock.now())));
  // ADR 0162 決定4: 盤面が本文を写す移動。移した者(human)は event の activity に載り、書き手は旧を継ぐ
  router.post(
    "/settings/memory/entries/:entry_id/move",
    validatedWrite(memoryMoveSchema.extend({ entry_id: z.coerce.number().int().positive() }), ({ entry_id, workspace, path }) => {
      assertMemoryReferencesKnown(memoryRefDeps, { workspace });
      return moveMemory(db, currentDeclarations(memoryRefDeps), { entry_id, scope: workspace, path, mover: HUMAN_AUTHOR }, "webui", clock.now());
    }),
  );
  // ADR 0163: 無効化済みのエントリの本文の側を同じ置き場に写す復元。復元した者(human)は作成 event の activity に載る
  router.post(
    "/settings/memory/entries/:entry_id/restore",
    validatedWrite(z.object({ entry_id: z.coerce.number().int().positive() }), ({ entry_id }) =>
      restoreMemoryEntry(db, currentDeclarations(memoryRefDeps), { entry_id, restorer: HUMAN_AUTHOR }, "webui", clock.now()),
    ),
  );
  // ADR 0164 決定5 / ADR 0172 決定3: 撃ち直しを打ち切った振り返り Board call(起草・第2回の帰責・配分評価)。
  // Retry / Dismiss は打ち切りの行にだけ効き、他は DomainError で 400
  router.get("/settings/execution/halted-refires", (_req, res) => {
    sendJson(res, { halted: listHaltedRefires(db) } satisfies WireContract["GET /api/settings/execution/halted-refires"]);
  });
  // ADR 0219: 応答予算の床の記録。消す操作は置かない(決定3)
  router.get("/settings/response-floors", (_req, res) => {
    sendJson(res, { floors: listFloorRows(db) } satisfies WireContract["GET /api/settings/response-floors"]);
  });
  const haltedRefireKey = refireKeySchema.extend({ target: z.coerce.number().int().positive() });
  router.post(
    "/settings/execution/halted-refires/:refire/:target/retry",
    validatedWrite(haltedRefireKey, (key) => ({ event_id: markHaltedRefire(db, "refire_retried", key, "webui", clock.now()) })),
  );
  router.post(
    "/settings/execution/halted-refires/:refire/:target/dismiss",
    validatedWrite(haltedRefireKey, (key) => ({ event_id: markHaltedRefire(db, "refire_dismissed", key, "webui", clock.now()) })),
  );
  router.post(
    "/settings/memory/branches/move",
    // 門は行き先だけ —— 移動元が消えた workspace の孤立を生きた置き場へ移せるように(ADR 0173 決定2)
    validatedWrite(memoryBranchMoveSchema, ({ workspace, path, to_workspace, to_path, merge }) => {
      assertMemoryReferencesKnown(memoryRefDeps, { workspace: to_workspace });
      return moveMemoryBranch(db, currentDeclarations(memoryRefDeps), { scope: workspace, path, to_scope: to_workspace, to_path, merge, mover: HUMAN_AUTHOR }, "webui", clock.now());
    }),
  );

  router.get("/settings/timezone", (_req, res) => {
    sendJson(res, { tz: getQuietHours(db).tz } satisfies WireContract["GET /api/settings/timezone"]);
  });

  router.post("/settings/timezone", (req, res) => {
    const parsed = timezoneSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    if (!isValidTimezone(parsed.data.tz)) {
      sendJson(res.status(400), { error: `unknown timezone: ${parsed.data.tz}` });
      return;
    }
    setBoardTimezone(db, parsed.data.tz);
    sendJson(res, { tz: getQuietHours(db).tz });
  });

  // ADR 0093 決定5: 読み取り表示だけの面 —— WebUI からログインはできない
  // (credential を書く扉を人間面に増やさない)。人間が打つコマンドは
  // 画面側が文言として持つ。
  router.get("/settings/github", (_req, res) => {
    sendJson(res, { loggedIn: githubLoggedIn(githubTokenFile) } satisfies WireContract["GET /api/settings/github"]);
  });

  router.get("/settings/display-language", (_req, res) => {
    sendJson(res, { language: getDisplayLanguage(db), options: SUPPORTED_DISPLAY_LANGUAGES } satisfies WireContract["GET /api/settings/display-language"]);
  });

  router.post("/settings/display-language", (req, res) => {
    const parsed = displayLanguageSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    setDisplayLanguage(db, parsed.data.language);
    sendJson(res, { language: getDisplayLanguage(db) } satisfies WireContract["POST /api/settings/display-language"]);
  });

  // Spend-down は pause と同じ「盤面状態」応答に同乗する — UI の露出面が同格
  // (ADR 0030: settings ではなく盤面状態としての表示・操作面)
  function spendDownJson(): WireContract["GET /api/pause"]["spendDown"] {
    return Object.fromEntries(
      Object.entries(getSpendDown(db)).map(([provider, windows]) => [
        provider,
        Object.fromEntries(
          Object.entries(windows).map(([window, state]) => [
            window,
            state && { activatedAt: state.activatedAt.toISOString(), resetsAt: state.resetsAt?.toISOString() ?? null },
          ]),
        ),
      ]),
    );
  }

  // 返り値型は wire の契約から —— 呼び手は spread で合成するので、ここで照らさないと
  // 欄の改名が satisfies をすり抜ける(spread された欄は excess property 検査の外)。
  // queue と pause の両方が spread するので、両方の行に照らす
  function providerUsageJson(): Pick<WireContract["GET /api/queue"], "providerUsage"> &
    Pick<WireContract["GET /api/pause"], "providerUsage"> {
    const providerUsage = getProviderUsage(db);
    return providerUsage.length === 0 ? {} : { providerUsage };
  }

  // ADR 0109 決定2 / GLOSSARY.md「後始末」: 「今なぜ pickup が起きないか」に答える
  // 読み口は、盤面全体の停止の列挙と**並べて**後始末を報せる。想定どおり走っている
  // 後始末は停止ではなく枠がまだ空いていないだけなので、列挙には入らない —— 人間から
  // 見れば「タスクは done なのに次が始まらない」であり、説明が無ければ古い停止と
  // 誤読される。**落ちた**後始末だけは列挙の側にも `failedTeardown` として現れ
  // (ADR 0112 決定1)、同じ session について2つが同時に出る —— このフィールドが言う
  // のは「いつ後始末に入ったか」、列挙が言うのは「止まっている」で、別の事実である
  // (把握して受け入れた重複)。
  function teardownJson(): Pick<WireContract["GET /api/queue"], "teardown"> {
    const teardown = sessionInTeardown(db);
    return teardown ? { teardown } : {};
  }

  // ADR 0347 決定3: 後始末の欄と同じく停止の列挙の外。question が開いていれば question とこの欄の両方が出る(把握して受け入れた重複)
  function pendingReclaimJson(): Pick<WireContract["GET /api/queue"], "pendingReclaim"> {
    const pendingReclaim = reclaim?.pendingReclaim();
    return pendingReclaim === undefined ? {} : { pendingReclaim };
  }

  // 盤面全体の停止は列挙が1回で答える(ADR 0068 決定3)。throttle は資源単位なので
  // 列挙に居ず、Provider ごとの使用量(providerUsage)が言う(ADR 0140 決定4)
  router.get("/pause", (_req, res) => {
    sendJson(res, {
      halts: boardHalts(db),
      ...teardownJson(),
      ...pendingReclaimJson(),
      spendDown: spendDownJson(),
      ...providerUsageJson(),
    } satisfies WireContract["GET /api/pause"]);
  });

  router.post("/spend-down", (req, res) => {
    const parsed = spendDownSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    const { provider, window, active } = parsed.data;
    try {
      if (active) setSpendDown(db, provider, window, clock.now());
      else clearSpendDown(db, provider, window);
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      sendJson(res.status(400), { error: err.message });
      return;
    }
    // 有効化(今すぐ残りを燃やせ)も取り消しも即時再評価 — 取り消し側を tick 待ち
    // にすると、spend-down 時代の Provider 使用量の判定が最大1時間 UI に残る
    // (ADR 0028「fail-closed は可視化とセット」の可視化の延長)
    pollNow();
    sendJson(res, { spendDown: spendDownJson() });
  });

  router.post("/pause", (req, res) => {
    const parsed = pauseSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    // resuming is the one explicit "run now" trigger pause carries
    // (GLOSSARY.md's Pause) — pausing itself fires nothing
    const resuming = isPaused(db) && !parsed.data.paused;
    setPaused(db, parsed.data.paused);
    if (resuming) pollNow();
    sendJson(res, { paused: parsed.data.paused });
  });

  router.post("/triage/start", (_req, res) => {
    sendJson(res.status(201), startTriage(db, clock.now()));
  });

  router.get("/triage", (_req, res) => {
    const session = activeTriageSession(db);
    sendJson(res, {
      session: session ?? null,
      queue: triagePreview(db, session?.id, defaultAgentName, auditorName, interviewerName),
      scratchpad: listScratchpad(db),
    } satisfies WireContract["GET /api/triage"]);
  });

  router.post("/triage/scratchpad", (req, res) => {
    const parsed = scratchpadSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    try {
      sendJson(res.status(201), addScratchpadLine(db, parsed.data.line, clock.now()) satisfies WireContract["POST /api/triage/scratchpad"]);
    } catch (err) {
      if (err instanceof TriageError) {
        sendJson(res.status(409), { error: err.message });
        return;
      }
      throw err;
    }
  });

  router.post("/triage/objection", (req, res) => {
    const parsed = objectionSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    try {
      const id = raiseObjection(db, parsed.data.entry_id, parsed.data.comment, clock.now());
      sendJson(res.status(201), { id });
    } catch (err) {
      if (err instanceof TriageError || err instanceof DomainError) {
        sendJson(res.status(409), { error: err.message });
        return;
      }
      throw err;
    }
  });

  router.post("/triage/displayed", (req, res) => {
    const parsed = displayedSchema.safeParse(req.body);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    try {
      recordDisplayedEntries(db, parsed.data.entry_ids, clock.now());
      sendJson(res.status(201), {});
    } catch (err) {
      if (err instanceof TriageError) {
        sendJson(res.status(409), { error: err.message });
        return;
      }
      throw err;
    }
  });

  // The server's half of Commit (ADR 0065 decision 2): apply scratchpad
  // dispositions and close an open session. The read cursor is the other
  // half — the client advances it separately via /log/cursor, never here.
  router.post("/triage/close", async (req, res) => {
    const parsed = closeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    try {
      let result: TriageCommitResult;
      if (parsed.data.close_only) {
        result = closeTriageSessionOnly(db, clock.now(), "commit", { agentRegistered, resolvesToBuiltIn });
      } else {
        // ADR 0115 決定2 / ADR 0437 決定2: the commit asks the Board call for
        // every objected worker entry first (in parallel, outside any transaction —
        // the same await the draft endpoint does), then enters the one
        // transaction that bundles and registers with the judgments in hand
        const open = activeTriageSession(db);
        const judgments = open && (await attributeObjections(db, retrospectiveCalls, open.id, () => clock.now()));
        result = commitTriage(db, clock.now(), parsed.data.scratchpad, judgments, { agentRegistered, resolvesToBuiltIn }, open?.id);
      }
      // ADR 0119 決定2: scratchpad の登録は契機だが、別の session が開いていれば pickup の停止は続く(#4101)。
      if (result.outcome === "closed_now" || (result.created_tasks > 0 && !activeTriageSession(db))) pollNow();
      sendJson(res, result satisfies WireContract["POST /api/triage/close"]);
    } catch (err) {
      if (err instanceof TriageError) {
        sendJson(res.status(409), { error: err.message });
        return;
      }
      throw err;
    }
  });

  // Register's pending-dump queue (issue #61): populated by the triage
  // commit's `register` disposition, consumed by DELETE below — either after
  // a task is registered from the line (client-driven) or an explicit
  // discard. No PATCH/update: a pending dump is either still waiting or gone.
  router.get("/pending-dumps", (_req, res) => {
    sendJson(res, listPendingDumps(db) satisfies WireContract["GET /api/pending-dumps"]);
  });

  router.delete("/pending-dumps/:id", (req, res) => {
    const parsed = pendingDumpIdParamSchema.safeParse(req.params);
    if (!parsed.success) {
      sendJson(res.status(400), { error: formatValidationError(parsed.error) });
      return;
    }
    consumePendingDump(db, parsed.data.id);
    sendJson(res, { ok: true });
  });

  router.get("/registry/candidates", (_req, res) => {
    sendJson(res, (registryCandidates?.() ?? { assignees: [], builtIns: [], workspaces: [], icons: {} }) satisfies WireContract["GET /api/registry/candidates"]);
  });

  // UI display is one of ADR 0016's use-moments: issue-backed rows expand
  // live through the short-TTL cache. A GET must stay side-effect-free, so
  // workspace resolution here never quarantines (resolveOrQuarantine is for
  // board-driven async work, not viewing) — an unresolvable name just leaves
  // the row unexpanded.
  const displayResolver = buildWorkspaceResolver(resolveWorkspace, workspace);
  const displayWorkspace = (taskWorkspace: string | null) => (): WorkspaceConfig | undefined => {
    try {
      return displayResolver?.(taskWorkspace);
    } catch (err) {
      if (err instanceof UnknownWorkspaceError) return undefined;
      throw err;
    }
  };
  // BoardTask carries the derived workspace even before a child is picked up.
  const presentLiveIssue = <T extends BoardTask>(task: T): Promise<Live<T>> =>
    issueContent.present(task, github, displayWorkspace(task.workspace), () => clock.now());
  const presentLive = <T extends BoardTask>(tasks: T[]): Promise<Array<Live<T>>> => Promise.all(tasks.map(presentLiveIssue));

  // ADR 0092 決定4: question 行は「一般 question」と「着地 question」に分かれて出る。
  // 着地 question は `landing` を持ち、その `blocked_by` が回答可否そのもの — 判定は
  // ここ(盤面)で行い、WebUI は描画だけを担う。
  // 宛先の question の候補は、宛先の question を読むときだけ registry から(ADR 0459 決定5)
  const recipientRegistry: RecipientRegistry = { registryCandidates, defaultAgentName };
  router.get("/tasks", async (_req, res) => {
    const board = await presentLive(listBoard(db, defaultAgentName, auditorName, interviewerName));
    sendJson(
      res,
      board.map((task) =>
        task.type === "question" ? { ...task, ...questionAnnotations(db, task, recipientRegistry) } : { ...task, landing_state: landingState(db, task) },
      ) satisfies WireContract["GET /api/tasks"],
    );
  });

  // the persistent your-tasks list (issue #13): every unsettled human-
  // assignee task, never the execution queue's business. Live-expanded like
  // every other board read口 (issue #301) — an issue-backed human task must
  // show the issue's own title, not the "#N" placeholder.
  router.get("/your-tasks", async (_req, res) => {
    sendJson(res, (await presentLive(listYourTasks(db))) satisfies WireContract["GET /api/your-tasks"]);
  });

  // the queue view (#10): an envelope (ADR 0068 決定3) — `halts` says why the
  // board is quiet, `tasks` carries the rows, and a row's `skipped` is its own
  // resource-scoped reason alone. Both come from the same read at the same
  // instant, so no gap between two fetches can make them disagree.
  router.get("/queue", async (_req, res) => {
    sendJson(res, {
      halts: boardHalts(db),
      ...teardownJson(),
      ...pendingReclaimJson(),
      ...deps.queueFailuresJson(),
      ...providerUsageJson(),
      tasks: await presentLive(
        // 資源単位の skip(開いた quarantine ADR 0137 決定6・全 entry の除外 ADR
        // 0110 決定3)に該当するタスクだけが skipped に見える — 盤面全体の停止は
        // 行に現れず、上の halts が一度に答える
        listQueue(
          db,
          workspace?.name,
          defaultAgentName,
          auditorName,
          quarantineStops(db),
          entriesAllExcluded(),
          blockingRoot,
          interviewerName,
          gitHubUnreadable(),
        ),
      ),
    } satisfies WireContract["GET /api/queue"]);
  });

  router.get("/tasks/:id/events", (req, res) => {
    sendJson(res, listEventsForHumans(db, req.params.id));
  });

  // ADR 0485 決定3: 盤面が持つ checkout を、取り置きの question から盤面が lstat で読んだ一覧と中身として読む —— 在り処は返さず、失敗の文からも伏せる
  const readHeldCheckout = <T>(questionId: string, res: Response, read: (checkout: string) => T) => {
    const question = getTask(db, questionId);
    if (!question) return void sendJson(res.status(404), { error: "task not found" });
    const owner = question.parent_id;
    const pickup = question.question_kept_pickup;
    if (owner === null || pickup === null || !holdsCheckout(db, owner, pickup)) return void sendJson(res.status(409), { error: "the board holds no task checkout for this question" });
    try {
      return read(heldCheckoutPath(db, owner, pickup, resolveWorkspacesBaseDir(workspacesDir)));
    } catch (err) {
      sendJson(res.status(409), { error: hideTaskCheckoutLocations(db, owner, err instanceof Error ? err.message : String(err)) });
    }
  };
  router.get("/tasks/:id/held-checkout", (req, res) => {
    const listed = readHeldCheckout(req.params.id, res, listHeldCheckout);
    if (listed) sendJson(res, listed satisfies WireContract["GET /api/tasks/:id/held-checkout"]);
  });
  router.get("/tasks/:id/held-checkout/file", (req, res) => {
    const path = typeof req.query.path === "string" ? req.query.path : "";
    const file = readHeldCheckout(req.params.id, res, (checkout) => readHeldFile(checkout, path));
    if (file) sendJson(res, file satisfies WireContract["GET /api/tasks/:id/held-checkout/file"]);
  });

  router.get("/tasks/:id", async (req, res) => {
    const task = getTask(db, req.params.id);
    if (!task) {
      sendJson(res.status(404), { error: "task not found" });
      return;
    }
    const row = presentTask(db, task, defaultAgentName, auditorName, interviewerName);
    const presented = await issueContent.present(row, github, displayWorkspace(row.workspace), () => clock.now(), true);
    // push の単体ビューは親の行を持たない — 承認 question・着地 question の判定は一覧と同じくここで載せる
    sendJson(res, {
      ...presented,
      human_stops: taskHistoryRows(db, task.id).flatMap(({ id, entry }) => "stopped_by_human" in entry ? [{ id, ...entry.stopped_by_human }] : []),
      // ADR 0384 決定3: 分解元の側から、ここから別の workspace に置いた根を辿る(根の側は origin_task_id)
      placed_roots: placedRoots(db, task.id),
      ...(task.type === "question"
        ? questionAnnotations(db, task, recipientRegistry)
        : { landing_state: landingState(db, task), discards: directCancelDiscards(db, task, blockingRoot) }),
      // ADR 0413 決定3: 塞ぐ根の理由は、保存された status が todo の task に返す(キューは todo / skipped と見える行に当てる)。キューに載らない
      // 人間担当の task は走らせる側が盤面でないので返さない(`listQueue` と同じ線)。question には述語が当たらない
      ...(task.status === "todo" && task.assignee !== HUMAN_ACTOR_ID && { blocking_root: blockingRoot(task) ?? undefined }),
      // 見えないことだけが穴(ADR 0082 の線): Interview の root の面接室のホスト上の在り処と、受験者が分岐する出題の head(ADR 0273 決定1・3)
      ...(task.type === "interview" && { interview_room: interviewRoomPath(db, task.id) ?? null, posed_head: latestPosedProbe(db, task.id)?.head ?? null }),
      // ADR 0374 決定2: 人間担当の work 自身の作業台の在り処(完了の dialog が text C4 で言う)と、開いている間のコマンド
      ...(presented.has_task_branch && humanWorkbenchDisplay(resolveWorkspacesBaseDir(workspacesDir), task)),
    } satisfies WireContract["GET /api/tasks/:id"]);
  });

  // ADR 0403 決定5: 人間の要求が読めない registry に当たったら、止まりは読み込みの1点が立て済み —— 要求にはその場で理由を返す
  router.use(((err, _req, res, next) => {
    if (!(err instanceof RegistryUnreadableError)) return next(err);
    sendJson(res.status(503), { error: err.message });
  }) satisfies ErrorRequestHandler);

  return router;
}
