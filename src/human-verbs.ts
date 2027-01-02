import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { z } from "zod";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "./actor-id.js";
import { verifyAgentRepaired } from "./agent.js";
import { type AgentAdmin, type AgentView, agentViewProviders } from "./agent-create.js";
import { allotmentOf, currentIngestLimit, parseAllotmentStopValue } from "./allotments.js";
import { type AssigneeDeps, assertAssigneeCanTake } from "./assignee.js";
import { recordedAnswer } from "./board-call-usage.js";
import type { BoardState } from "./board-state.js";
import { withDefinitions } from "./board-terms.js";
import type { NestedDiscoveryProbeResult } from "./claude-nested-discovery-probe.js";
import {
  type CliAuthCheck,
  type ModelProbe,
  quarantineBoardCallRefusal,
  quarantineCliAuthForProvider,
  recordProbeBoardCall,
} from "./cli-auth.js";
import type { Clock } from "./clock.js";
import { assertUsableDeclaration, type CompletionDeclarationDeps, completionDeclarationOf } from "./completion-declaration.js";
import { passStoppedCompletion } from "./completion-gate.js";
import type { ContainmentCapability, ContainmentCheck } from "./containment.js";
import type { Db } from "./db.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { DomainError } from "./domain-error.js";
import type { DraftClient } from "./draft.js";
import { appendEvent, type EventOrigin, getEvent, hideTaskCheckoutLocations, latestEventOfTask, type TaskScopedPayload } from "./events.js";
import {
  type AddTierAmendment,
  applyExecutionSettingsChange,
  assertTierRunnableFor,
  composeRoutingRow,
  type ExecutionSettingsChange,
  type InterviewAmendment,
  type ListAgents,
  parseAddTierAmendment,
  parseAgentTierAmendment,
  parseInterviewAmendment,
  parseRoutingRowChange,
  parseTierDescriptionAmendment,
  type RoutingRowChange,
  registryAgentOf,
} from "./execution-setting.js";
import { assertGhVersion, GhVersionError, ghRefusalText } from "./gh-cli-version.js";
import type { ConflictedPath } from "./git.js";
import { type GitHubClient, IssueGoneError, type IssueReadRef, type PrStateRead, UnreadCommentIdError, type WaitingOn } from "./github.js";
import { type GitHubAuth, workspaceNetworkDestination } from "./github-auth.js";
import {
  type CodexWorkspaceCheck,
  claudeWorkspaceContainment,
  type HarnessContainmentCheck,
} from "./harness-containment.js";
import { INSTRUCTION_STOP_POLICY, type InstructionStop, reassignableMaintainersText } from "./instruction-files.js";
import {
  instructionReassignText,
  instructionRejectedChildText,
  instructionReworkText,
  lastTrustedVersions,
  maintainerNames,
  pendingInstructionsTrusted,
  recordHumanTaskInstructions,
  recordInstructionTrust,
  resolverInstructionReworkText,
  settledInstructionStops,
  stoppedSessionEnded,
} from "./instruction-stop.js";
import { ancestorWaitRefusal } from "./issue-dependencies.js";
import { deliveredIssue, type IssueExpansion, type IssueVersion, issueVersionOf, recordDoorComment } from "./issue-trust.js";
import { actIfGateOpen, assertLandingRefs, blockingRootOf, checkMergeReferenceApproval, checkPrMergeContent, closedByAbandonment, conflictedPrRoute, contentLeftBehindLocally, hasContentToLand, inFlightRefusalOf, type Landing, LandingRefCheckError, type LandingVerdict, landingBlock, landingDeclined, landingInWorkspaceRefusal, lastPushedHead, leftOnGitHub, type MergeReferenceCheck, observePrHead, ownMergeRoute, prHeadOrigin, prInFlightRefusal, promotionAbandoned, promotionFailureOptions, questionTip, type ResolvedPrHeadOrigin, type RootVerdict, raiseRootResolver, refuseUnaskedHead, rootPrOutcome, rootPrRecord, settledByObservation, staleCiPair, stopCiPursuit, UNREPORTED_CI_GRACE_ORIGIN_TEXT, UNREPORTED_CI_GRACE_TEXT, unreportedCiGraceElapsed, writePrOutcome } from "./landing.js";
import { approveMemoryProposal, currentDeclarations, listMemoryEntries, type MemoryAmendment, movedTail, parseMemoryAmendment, rejectMemoryProposal } from "./memory.js";
import { CANCEL_THE_RCAS, conventionCheckoutPath, interviewOwnerOf, isRemoteBacked, namePickupPredicates, type PickupPredicate, protectedBranch, readHeadOf, taskIdOfBranch } from "./pickup-predicates.js";
import { whyNotPositiveInteger } from "./positive-integer.js";
import type { AllotmentHit, ProcessContainers } from "./process-container.js";
import { PROVIDER_VALUES, type Provider } from "./provider.js";
import {
  allotmentHitSentence,
  cancelGateStops,
  DO_NOT_RUN_TASK,
  endSentence,
  GIVE_UP_THE_LOST_REFS,
  openAllotmentStop,
  openQuarantineQuestion,
  parseAgentWorkspacePair,
  parseTableRowEffortValue,
  parseTableRowValue,
  parseWorkspaceContainmentValue,
  type QuarantineChecks,
  type QuarantineKind,
  type QuarantineResolvers,
  RESTORE_THE_BASELINE,
  RESUME_PICKUP,
  RUN_WITH_AN_EMPTY_ROOM,
  registerQuarantine,
  tableRowEffortTrigger,
} from "./quarantine.js";
import { questionKindOf } from "./question-kind.js";
import { placeHasRepository, recordedPlace } from "./recorded-place.js";
import { type AuthorityProfile, canonicalHarness, type Harness, invalidDeclarationOf, isUnresolvableAgentError, prBodyFormFor, type RegistryAvailabilityCheck } from "./registry.js";
import { registryStillUnavailable } from "./registry-unreadable-error.js";
import { repairRepoAccess } from "./repo-access.js";
import { normalizeText, whyBlank } from "./required-text.js";
import { requiredTextSchema } from "./required-text-schema.js";
import { type EffectiveAuthority, taskEffectiveAuthority } from "./role.js";
import { interviewTitle } from "./routing-review.js";
import type { PollOutcome, TaskExecutionCandidates } from "./scheduler.js";
import { isSettled } from "./task-status.js";
import {
  answerCancelRoots,
  answerQuestion,
  assertAnswerable,
  assertCompletable,
  assertInterviewFields,
  assertNoGatingQuestion,
  assertNoUnsettledIssueRef,
  assertRootTakesLeaveCiRed,
  assertTargetsRunnable,
  assertUnsettledNotInProgress,
  assigneeNeedsApproval,
  type BlockingRoot,
  type BoardTask,
  type CancelDefaults,
  CHILD_TAKES_NO_WORKSPACE,
  type ChildSpec,
  CONTINUE_OPTION,
  cancelRcasByAnswer,
  cancelTaskDirectly,
  catchUpPairOf,
  checkHumanCompletionReview,
  completeTask,
  DROP_OPTION,
  delegationParentId,
  derivedWorkspace,
  directCancelDiscards,
  dropsRefusedTarget,
  dropUnsettledUnder,
  type EditTaskInput,
  editTask,
  expandIssue,
  finishTask,
  forgetPrNumber,
  getTask,
  HELD_CHECKOUT_ANSWERS,
  hasStartedWork,
  hasTaskBranch,
  humanDecomposeTask,
  type InterviewProposal,
  interviewRoomPath,
  isHumanAssigned,
  isRca,
  issueRepoOf,
  keptWorkAnswers,
  landingDropped,
  latestChild,
  latestPosedProbe,
  listChildren,
  liveResolverOn,
  logDecision,
  MERGE_QUESTION_OPTIONS,
  mergeQuestionWasReplaced,
  openedPlaceNames,
  openLandingWorkbenchesUnder,
  openPrPromotionQuestionIds,
  PR_PROMOTION_FAILURE_OPTIONS,
  type ProposalAmendment,
  placeInAnotherWorkspace,
  presentTask,
  QuestionClosedError,
  RESUME_OPTION,
  type RecipientRegistry,
  type RegisterTaskInput,
  registerChildrenOfTrustedInstructions,
  registerFailureQuestion,
  registerTask,
  resolverMarkOf,
  resolveTaskAgent,
  retireLandingDecisions,
  retryInterviewRoot,
  runningInCiRepairOf,
  runningResolverFallingWith,
  runningUnderDrop,
  settleQuestionAsObserved,
  stoppingPrPromotionQuestionIds,
  type Task,
  type TaskType,
  type TitledTask,
  taskBranchLostInForce,
  tasksOwingReleaseOn,
  unsettledCancelScope,
  unsettledOpenersOf,
  whyNoReturnDestination,
  workbenchLabel,
} from "./tasks.js";
import { type FailedTeardownCheck, redoReleasesOverLimit, sessionInTeardown, teardownStep, type UnclosedSessionCheck, writeStopping, writeStoppingFallingResolver } from "./teardown.js";
import { proposalTierNames, type Tier, tierNames } from "./tier.js";
import { probeRecordContainer } from "./transcript-store.js";
import { HAND_OVER_AFTER_TEXT, stageFrontInsert, triageActivity } from "./triage.js";
import { retriedOnce } from "./unobserved.js";
import { type PendingReclaim, recordHumanStop, type StopSession } from "./watchdog.js";
import { hasWorkspaceField } from "./webui-rules.js";
import type { SettledMark } from "./wire-contract.js";
import type { WorkerMcpReachabilityCheck } from "./worker-mcp-reachability.js";
import {
  buildWorkspaceResolver,
  checkAcceptanceFirstHalf,
  checkContainmentIntake,
  codexContainmentRepairRoute,
  commitTrustedVersions,
  compareAcceptanceRefs,
  compareContainmentRefs,
  compareSkillInjectionRefs,
  completeHumanWork,
  containmentRepairRoute,
  containmentWorkbenchNotTakenIn,
  contentNotCarried,
  DeclaredRepoMismatchError,
  declaredRepoDisagreement,
  discardHeldCheckout,
  discardMergeBack,
  fetchLostTargets,
  firePickupPredicates,
  type HumanWorkPreparation,
  hasOpenFailureQuestion,
  INTAKE_OPTIONS,
  isLocalRepair,
  keptValueNotice,
  landingEntrance,
  localLandingCommit,
  lostBranchRefusal,
  MERGE_BACK_FAILURE_OPTIONS,
  mergeTaskToProtected,
  NO_WORKBENCH,
  notCarriedNotice,
  notTakenInWarning,
  OutOfBandProtectedBranchError,
  orHumanWorkRefusal,
  PickupGateError,
  prepareHumanWork,
  quarantineWorkspace,
  RefsMovedError,
  recheckSkillInjection,
  recreateEmptyRoom,
  redoMergeBacks,
  redoOwedReleases,
  redoSetAside,
  refreshProtectedBranch,
  refuseWhileHeld,
  removeReleasedTaskCheckoutsOn,
  removeUnheldCheckout,
  resolveOrQuarantine,
  resolveWorkspacesBaseDir,
  restoreBaseline,
  startHumanWork,
  takeInContainmentRepair,
  takeInHumanContentWorkbench,
  takeInHumanWork,
  takeInMergeBackWorkbench,
  takeWorkspaceInFlightKey,
  taskBranch,
  taskBranchTip,
  taskNamedPlace,
  UnknownWorkspaceError,
  unholdCheckout,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
  withProtectedTipCheckout,
  withRememberedRepoCheck,
} from "./workspace.js";

export interface RegisterThroughHumanDoorDeps {
  db: Db;
  agentRegistered?: (name: string) => boolean;
  /** その名前がいま組み込み agent に解決されるか(shadow するエントリが無い)。Absent → registry の無い盤面。 */
  resolvesToBuiltIn?: (name: string) => boolean;
  draftClient?: DraftClient;
  github?: GitHubClient;
  issueReadRecorded?: (ref: IssueReadRef) => void;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** 分解の警告が親の作業台を読む基点(spec #3273 group C)。 */
  workspacesDir?: string;
  /** 登録の成功は pickup の契機である(ADR 0119 決定2)。門で弾かれた登録は撃たない。 */
  pollNow: () => void;
  defaultAgentName?: string;
  auditorName?: string;
  interviewerName?: string;
  /** Interview の対象を既定 agent が走らせられるかの判定の口(ADR 0253 決定3)。Absent → 検査しない。 */
  taskExecutionCandidates?: TaskExecutionCandidates;
}

export type HumanRegisterInput = RegisterTaskInput;

export type GateFailure =
  | { kind: "invalid"; error: string }
  | { kind: "not_found"; error: string }
  | { kind: "issue_unavailable"; error: string }
  | { kind: "inspection_unavailable"; error: string }
  | {
      kind: "issue_rejected";
      error: string;
      missing: string;
      suggested_comment: string;
    };

export type RegisterThroughHumanDoorResult =
  | { ok: true; task: BoardTask; warning?: string; notice?: string }
  | { ok: false; failure: GateFailure };

export type HumanVerbResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      failure:
        | { kind: "not_found"; error: string }
        | { kind: "domain_error"; error: string }
        | (NonNullable<DomainError["details"]> & { error: string });
    };

export interface DecomposeThroughHumanDoorDeps {
  db: Db;
  agentRegistered?: (name: string) => boolean;
  resolvesToBuiltIn?: (name: string) => boolean;
  /** 子の登録は pickup の契機である(ADR 0119 決定2)。拒否された分解は撃たない。 */
  pollNow: () => void;
  /** 親の作業台を読む材料(spec #3273 group C の分解の警告)。Absent → 警告を出さない。 */
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  workspacesDir?: string;
}

/** spec #3273 group C(Surfaces): 作業台に取り込まれていない commit を持つ人間担当の親の分解は、拒まずに1行警告する(子は `task/<H>` から
 *  切られる)。読めなければ言わない —— 分解は拒まれず、子はもう書いてある。 */
function notTakenInWarningOf(deps: DecomposeThroughHumanDoorDeps, task: Task): string | undefined {
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  if (!resolve || !hasTaskBranch(deps.db, task.id)) return undefined;
  try {
    return notTakenInWarning(resolve(derivedWorkspace(deps.db, task)), resolveWorkspacesBaseDir(deps.workspacesDir), task.id);
  } catch {
    return undefined;
  }
}

/** Shared human-surface decomposition. */
export function decomposeThroughHumanDoor(
  deps: DecomposeThroughHumanDoorDeps,
  taskId: string,
  input: { reason: string; children: (ChildSpec & { workspace?: string })[] },
  now: () => Date,
  origin: EventOrigin,
): HumanVerbResult<{ children: Task[]; warning?: string }> {
  try {
    for (const child of input.children) {
      if (child.workspace !== undefined && !hasWorkspaceField({ parent_id: taskId })) throw new DomainError(CHILD_TAKES_NO_WORKSPACE);
      assertAssigneeCanTake(deps, child.assignee, "work");
      assertReviewersKnown(deps.agentRegistered, child.review_by);
    }
    if (whyBlank(input.reason)) throw new DomainError("a decomposition requires a reason");
    const task = getTask(deps.db, taskId);
    if (!task) return { ok: false, failure: { kind: "not_found", error: "parent task not found" } };
    const children = humanDecomposeTask(deps.db, task, input, now(), origin, deps);
    deps.pollNow();
    const warning = notTakenInWarningOf(deps, task);
    return { ok: true, value: { children, ...(warning !== undefined && { warning }) } };
  } catch (err) {
    if (err instanceof DomainError) {
      return { ok: false, failure: { kind: "domain_error", error: err.message } };
    }
    throw err;
  }
}

/** 人間の「別の workspace に置く」(ADR 0384 決定3): 根の登録と同じ registry の検査を通し、分解元を持つ根を承認なしで登録する。 */
export function placeThroughHumanDoor(
  deps: DecomposeThroughHumanDoorDeps & Pick<RegisterThroughHumanDoorDeps, "defaultAgentName" | "auditorName" | "interviewerName">,
  taskId: string,
  input: { reason: string; root: ChildSpec & { workspace: string } },
  now: () => Date,
  origin: EventOrigin,
): HumanVerbResult<BoardTask> {
  try {
    const originTask = getTask(deps.db, taskId);
    if (!originTask) return { ok: false, failure: { kind: "not_found", error: "origin task not found" } };
    if (whyBlank(input.reason)) throw new DomainError("placing work in another workspace requires a reason");
    assertWorkspaceKnown(input.root.workspace, deps.resolveWorkspace, deps.workspace);
    assertAssigneeCanTake(deps, input.root.assignee, "work");
    assertReviewersKnown(deps.agentRegistered, input.root.review_by);
    const root = placeInAnotherWorkspace(deps.db, originTask, input, now(), origin);
    deps.pollNow();
    return { ok: true, value: presentTask(deps.db, root, deps.defaultAgentName, deps.auditorName, deps.interviewerName) };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, failure: { kind: "domain_error", error: err.message } };
    throw err;
  }
}

export type IssueCommentFailure =
  | { kind: "invalid"; error: string }
  | { kind: "not_configured"; error: string }
  | { kind: "unknown_workspace"; error: string }
  | { kind: "github_failed"; error: string }
  /** ADR 0451 決定2: the comment is on GitHub, but the board has no record of it, so it will not reach workers as the human's text. */
  | { kind: "unrecorded"; error: string };

/** Shared human-surface GitHub issue-comment write —— every door that posts an issue comment goes through here and records the comment's
 *  id, the record that makes the App-authored comment the human's (ADR 0451 決定2). */
export async function addIssueCommentThroughHumanDoor(
  deps: Pick<RegisterThroughHumanDoorDeps, "db" | "github" | "workspace" | "resolveWorkspace">,
  input: { workspace: string; github_issue_number: number; body: string },
  now: () => Date,
): Promise<{ ok: true } | { ok: false; failure: IssueCommentFailure }> {
  const issueNumberReason = whyNotPositiveInteger(input.github_issue_number);
  if (issueNumberReason) return { ok: false, failure: { kind: "invalid", error: issueNumberReason } };
  if (whyBlank(input.workspace) || whyBlank(input.body)) {
    return {
      ok: false,
      failure: { kind: "invalid", error: "an issue comment requires a workspace, positive issue number, and body" },
    };
  }
  input = { ...input, workspace: normalizeText(input.workspace), body: normalizeText(input.body) };
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  if (!deps.github || !resolve) {
    return {
      ok: false,
      failure: { kind: "not_configured", error: "GitHub or workspace tracking not configured" },
    };
  }
  let workspace: WorkspaceConfig;
  try {
    workspace = resolve(input.workspace);
  } catch (err) {
    if (!(err instanceof UnknownWorkspaceError)) throw err;
    return {
      ok: false,
      failure: { kind: "unknown_workspace", error: `unknown workspace: ${input.workspace}` },
    };
  }
  // ADR 0430 決定1: the repo taken here is the one the comment is posted to and recorded under —— the key readers look it up by
  const issueRepo = issueRepoOf(workspace);
  if (issueRepo === undefined) {
    return { ok: false, failure: { kind: "invalid", error: `workspace ${input.workspace} declares no repo to post a comment on issue #${input.github_issue_number} to` } };
  }
  const ref = { workspace, number: input.github_issue_number, issueRepo };
  const unrecorded = (cause: string) => ({
    ok: false as const,
    failure: {
      kind: "unrecorded" as const,
      error: `the comment was posted to issue #${ref.number}, but the board could not record it as yours (${cause}), so workers will not receive it as your text`,
    },
  });
  let commentId: number;
  try {
    commentId = (await deps.github.addIssueComment(ref, input.body)).id;
  } catch (err) {
    if (err instanceof UnreadCommentIdError) return unrecorded(err.message);
    return {
      ok: false,
      failure: { kind: "github_failed", error: ghRefusalText(err, "could not post the comment to the issue") },
    };
  }
  try {
    recordDoorComment(deps.db, ref, commentId, now());
  } catch (err) {
    return unrecorded(err instanceof Error ? err.message : String(err));
  }
  return { ok: true };
}

/** A reviewer is always an agent (ADR 0111); unlike an assignee, `human` is
 * not a built-in escape from registry resolution. */
export function assertReviewersKnown(
  agentRegistered: ((name: string) => boolean) | undefined,
  reviewers: string[] | undefined,
): void {
  for (const reviewer of reviewers ?? []) {
    if (reviewer === HUMAN_ACTOR_ID || (agentRegistered && !agentRegistered(reviewer))) {
      throw new DomainError(`unknown agent: ${reviewer}`);
    }
  }
}

/** resolver が無い盤面は workspace を追跡しないので、どの名前も通す。 */
function workspaceKnown(
  workspaceName: string,
  resolveWorkspace: ((taskWorkspace: string | null) => WorkspaceConfig) | undefined,
  workspace: WorkspaceConfig | undefined,
): boolean {
  const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
  if (!resolve) return true;
  try {
    resolve(workspaceName);
    return true;
  } catch (err) {
    if (!(err instanceof UnknownWorkspaceError)) throw err;
    return false;
  }
}

export function assertWorkspaceKnown(
  workspaceName: string,
  resolveWorkspace: ((taskWorkspace: string | null) => WorkspaceConfig) | undefined,
  workspace: WorkspaceConfig | undefined,
): void {
  if (!workspaceKnown(workspaceName, resolveWorkspace, workspace)) throw new DomainError(`unknown workspace: ${workspaceName}`);
}

export type MemoryReferenceDeps = { agentRegistered?: (name: string) => boolean; workspace?: WorkspaceConfig; resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig };

/** 人間と meta-review が記憶に書く参照名 —— 宛先の agent・scope の workspace —— は書く瞬間に registry で解決できなければ拒む
 *  (ADR 0173 決定1・2)。null(全員 / 盤面全体)は常に可、registry の無い盤面では通す。門は選択の入る操作の呼び手が掛け、
 *  domain 層の書き込み・写しは registry を知らない。 */
export function assertMemoryReferencesKnown(deps: MemoryReferenceDeps, { addressee, workspace }: { addressee?: string | null; workspace?: string | null }): void {
  if (addressee != null && deps.agentRegistered && !deps.agentRegistered(addressee)) throw new DomainError(`unknown agent: ${addressee}`);
  if (workspace != null) assertWorkspaceKnown(workspace, deps.resolveWorkspace, deps.workspace);
}

/** 人間の面(WebUI と管理MCP)が共有する記憶の一覧(ADR 0173 決定5)。孤立の印 orphaned は宛先の agent・scope の
 *  workspace のどちらが registry で解決できないかを読むときに導出する(保存しない)。null の宛先・scope は孤立しない。
 *  registry の無い盤面(agentRegistered が無い)では欄ごと付けない。registry は名前ごとに1度だけ引く。 */
export function listMemoryEntriesForHuman(
  deps: MemoryReferenceDeps & { db: Db },
  filter: Parameters<typeof listMemoryEntries>[1],
): Array<ReturnType<typeof listMemoryEntries>[number] & { orphaned?: "addressee" | "scope" | "both" | null }> {
  const entries = listMemoryEntries(deps.db, filter);
  if (!deps.agentRegistered) return entries;
  const dead = (names: Array<string | null>, known: (name: string) => boolean) =>
    new Set([...new Set(names)].filter((name) => name !== null && !known(name)));
  const deadAddressees = dead(entries.map((e) => e.addressee), deps.agentRegistered);
  const deadScopes = dead(entries.map((e) => e.scope), (name) => workspaceKnown(name, deps.resolveWorkspace, deps.workspace));
  return entries.map((entry) => {
    const addressee = deadAddressees.has(entry.addressee);
    const scope = deadScopes.has(entry.scope);
    return { ...entry, orphaned: addressee && scope ? "both" : addressee ? "addressee" : scope ? "scope" : null };
  });
}

/** 人間名義の登録と対象の検査を1 transaction で(ADR 0253 決定3: 対象は行の id を得てから判定するので、拒否は登録ごと巻き戻す)。
 *  同期なので、提案 question の approve は回答の transaction の中でこれを呼び、拒否は回答ごと巻き戻る(3つ目の扉、#921)。 */
function registerAsHuman(
  deps: Pick<RegisterThroughHumanDoorDeps, "db" | "taskExecutionCandidates" | "defaultAgentName" | "agentRegistered" | "resolvesToBuiltIn">,
  input: HumanRegisterInput,
  now: Date,
  origin: EventOrigin,
  /** 登録した行を見てから拒む理由 —— 登録が子になったか分解元つきの根になったかは、行で決まる。 */
  refusalOf: (registered: Task) => string | undefined = () => undefined,
): Task {
  return deps.db.transaction(() => {
    const registered = registerTask(deps.db, input, now, HUMAN_ACTOR_ID, origin, deps);
    const refusal = refusalOf(registered);
    if (refusal !== undefined) throw new DomainError(refusal);
    if (deps.taskExecutionCandidates) assertTargetsRunnable(deps.db, registered.id, deps.taskExecutionCandidates, deps.defaultAgentName);
    return registered;
  })();
}

/** Interview の提案の approve(#921 / ADR 0258 決定2・4): 修正値を重ねた欄で、人間の扉と同じ検査を通して人間名義の interview root を
 *  登録する(assignee は空で Interviewer、root の段は selector が判断の段と測る段から引く)。実環境は明示の名前(null だと pickup の
 *  既定が入る、ADR 0233)で、registry に無ければ直す手段を添えて断る —— 回答の transaction の中なので question は開いたまま。 */
function registerProposedInterview(deps: SubmitAnswerDeps, proposal: InterviewProposal<Tier>, amendment: InterviewAmendment | undefined, now: Date, origin: EventOrigin): void {
  const { hypothesis, measured_work, targets, workspace } = { ...proposal, ...amendment };
  if (!workspaceKnown(workspace, deps.resolveWorkspace, deps.workspace)) {
    throw new DomainError(`workspace ${workspace} is not in the registry: approve again with an amendment naming a registered workspace, or reject`);
  }
  const input: HumanRegisterInput = {
    type: "interview",
    title: interviewTitle(targets, proposal.tier),
    hypothesis,
    measured_work,
    // 根拠の event は episode の spawn(提案 verb が確かめた)で、その task が root の根拠の task
    evidence_task_ids: [...new Set(proposal.evidence.map((id) => getEvent(deps.db, id)!.task_id!))],
    tier: proposal.tier,
    interview_targets: targets,
    workspace,
  };
  registerAsHuman(deps, input, now, origin);
}

/** ADR 0451 決定6: registration approves the title and body as they are, so the door names their writer when the board does not trust it. */
function untrustedWritersNotice({ texts: [title, body] }: IssueExpansion): string | undefined {
  const parts = [title, body].filter(({ trusted }) => !trusted).map(({ heading }) => heading);
  return parts.length === 0 ? undefined : `registering this issue approves its ${parts.join(" and ")} as they are now, though the board does not trust their writer`;
}

/**
 * 人間名義の task 登録を実行する正準の application seam。
 * WebUI と管理 MCP は transport の違いだけを持ち、この門を共有する。
 */
export async function registerThroughHumanDoor(
  deps: RegisterThroughHumanDoorDeps,
  input: HumanRegisterInput,
  now: () => Date,
  origin: EventOrigin,
): Promise<RegisterThroughHumanDoorResult> {
  try {
    if (input.type !== "work" && input.type !== "review" && input.type !== "interview") {
      throw new DomainError("a human can register only work, review or interview tasks");
    }
    const issueBacked = input.github_issue_number !== undefined;
    const isHumanDecomposeChild = input.parent_id !== undefined && input.type === "work" && !issueBacked;
    if (!issueBacked && !hasWorkspaceField(input) && input.workspace !== undefined) throw new DomainError(CHILD_TAKES_NO_WORKSPACE);
    // 分解を通る子は registerTask の検査に欄が届かない。issue つきは子になるか根になるかを registerTask が決めてから検査する
    if (!issueBacked) assertRootTakesLeaveCiRed(input, input);
    if (issueBacked && input.parent_id !== undefined && !getTask(deps.db, input.parent_id)) {
      return { ok: false, failure: { kind: "not_found", error: "parent task not found" } };
    }
    // 子の登録は decompose を通り registerTask の検査に届かないので、同じ検査をここで呼ぶ
    if (isHumanDecomposeChild) assertInterviewFields(deps.db, input);
    if (isHumanDecomposeChild) {
      const result = decomposeThroughHumanDoor(
        deps,
        input.parent_id!,
        {
          reason: input.decompose_reason ?? "",
          children: [
            {
              title: input.title ?? "",
              purpose: input.purpose ?? "",
              completion_criteria: input.completion_criteria ?? "",
              assignee: input.assignee,
              risk_flag: input.risk_flag,
              review_flag: input.review_flag,
              review_by: input.review_by,
              review_tier: input.review_tier,
              tier: input.tier,
              priority: input.priority,
            },
          ],
        },
        now,
        origin,
      );
      if (!result.ok) {
        return {
          ok: false,
          failure:
            result.failure.kind === "not_found"
              ? result.failure
              : { kind: "invalid", error: result.failure.error },
        };
      }
      const task = result.value.children[0] ?? latestChild(deps.db, input.parent_id!);
      if (!task) throw new Error("human decompose did not register a child or approval question");
      const presented = presentTask(deps.db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName);
      return { ok: true, task: presented, ...(result.value.warning !== undefined && { warning: result.value.warning }) };
    }
    if (input.workspace !== undefined) {
      assertWorkspaceKnown(input.workspace, deps.resolveWorkspace, deps.workspace);
    }
    assertAssigneeCanTake(deps, input.assignee, input.type);
    assertReviewersKnown(deps.agentRegistered, input.review_by);
    let issueRef: IssueReadRef | undefined;
    let issueApproval: { version: IssueVersion; title: string } | undefined;
    let notice: string | undefined;
    let waitsOn: WaitingOn[] = [];
    if (input.github_issue_number !== undefined && input.workspace) {
      assertNoUnsettledIssueRef(deps.db, input.workspace, input.github_issue_number);
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      if (deps.github && resolve) {
        const workspace = resolve(input.workspace);
        // ADR 0430 決定1: the record is the repo this read goes to, taken here —— never re-resolved after the awaits below
        const issueRepo = issueRepoOf(workspace);
        if (issueRepo === undefined) {
          return { ok: false, failure: { kind: "issue_unavailable", error: `workspace ${input.workspace} declares no repo to read issue #${input.github_issue_number} from` } };
        }
        issueRef = { workspace, number: input.github_issue_number, issueRepo };
        let issue;
        try {
          issue = await deps.github.getIssue(issueRef);
          // ADR 0528 決定5: only work added under a task can wait for an ancestor
          if (input.parent_id !== undefined) waitsOn = await deps.github.waitingOn(issueRef);
        } catch (err) {
          if (err instanceof IssueGoneError) throw new DomainError(err.message);
          return {
            ok: false,
            failure: {
              kind: "issue_unavailable",
              error: ghRefusalText(err, "could not fetch the referenced issue"),
            },
          };
        }
        // ADR 0451 決定6: the registration approves the version this one read fetched —— the version the gate inspects
        const expansion = expandIssue(deps.db, issue, issueRef);
        issueApproval = { version: issueVersionOf(issue), title: issue.title };
        notice = untrustedWritersNotice(expansion);
        if (deps.draftClient) {
          let inspection;
          try {
            // ADR 0451 決定1: the gate inspects what a worker would receive, so an untrusted comment cannot steer it or its suggestion
            const delivered = deliveredIssue(expansion);
            inspection = await recordedAnswer(deps.db, "issue_inspection", now, deps.draftClient.inspectIssue(delivered));
          } catch (err) {
            quarantineBoardCallRefusal(deps.db, err, "issue_inspection", undefined, now());
            const fullError = err instanceof Error ? err.message : String(err);
            console.warn("[issue inspection] LLM inspection failed", fullError);
            const preview = fullError.slice(0, 200);
            return {
              ok: false,
              failure: {
                kind: "inspection_unavailable",
                error: `${preview}${fullError.length > preview.length ? "…" : ""} See server logs for full details.`,
              },
            };
          }
          if (!inspection.ok) {
            return {
              ok: false,
              failure: {
                kind: "issue_rejected",
                error: "the referenced issue fails the registration gate",
                missing: inspection.missing,
                suggested_comment: inspection.suggested_comment,
              },
            };
          }
        }
      }
    }
    const task = registerAsHuman(deps, { ...input, issue_repo: issueRef?.issueRepo, issue_approval: issueApproval }, now(), origin, (registered) =>
      issueRef && ancestorWaitRefusal(deps.db, registered, issueRef, waitsOn));
    if (issueRef) deps.issueReadRecorded?.(issueRef);
    deps.pollNow();
    const parent = issueBacked && task.parent_id ? getTask(deps.db, task.parent_id) : undefined;
    const warning = parent && notTakenInWarningOf(deps, parent);
    return {
      ok: true,
      task: presentTask(deps.db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName),
      ...(warning !== undefined && { warning }),
      ...(notice !== undefined && { notice }),
    };
  } catch (err) {
    if (err instanceof DomainError) {
      return { ok: false, failure: { kind: "invalid", error: err.message } };
    }
    throw err;
  }
}

/** 宛先の question の名前と承認で実体化する子の担当は、`AssigneeDeps` の門と `RecipientRegistry` の候補で照らす(ADR 0459 決定5)。 */
export interface SubmitAnswerDeps extends AssigneeDeps, RecipientRegistry {
  db: Db;
  pollNow: () => void;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  github?: GitHubClient;
  /** merge 回答が手元に無い PR の head を取る fetch の、盤面の GitHub 身元(ADR 0093 / ADR 0242 決定1)。 */
  githubAuth?: GitHubAuth;
  landing: Landing;
  /** 回答の cancel と一緒に倒れる走っている解き手(ADR 0492 決定8)と、打ち切りで停止を承認した task(ADR 0555 決定5)の session を止める口。Absent → 止められず、その回答は拒まれる。 */
  stopSession?: StopSession;
  /** 作業台の基点: local 着地の `merge` が conflict でその task の作業台をここに開き(ADR 0371 決定7 / ADR 0382 決定1)、次の `merge` が
   *  取り込む。Absent → `resolveWorkspacesBaseDir` 自身の既定。 */
  workspacesDir?: string;
  /** 盤面の固定点(ADR 0040 / ADR 0377 決定3)と家の識別子(ADR 0436 決定3): 着地の回答が pickup と同じ開く前の項で交差と所属の印を見る(ADR 0399 決定7)。 */
  boardState?: BoardState;
  /** ADR 0099 決定3: 受理された Containment quarantine の確認回答が slot を解放する
   *  唯一の門。空の再観測は containment の検査の側にある。Absent → watchdog を
   *  持たない盤面(回収を待っている slot が存在しない)。 */
  reclaim?: Pick<PendingReclaim, "acceptReclaimed">;
  quarantineChecks?: QuarantineChecks;
  /** registry の agent 一覧: agent の段の提案への approve が agent の存在を読む(ADR 0410 決定4)。Absent → registry の無い盤面。 */
  agentAdmin?: Partial<Pick<AgentAdmin, "list">>;
  /** task の agent の決裁権(ADR 0012): ③の rework が親の `assignable_to` の内外で保守役を並べる(ADR 0448 決定4)。Absent → 決裁権を制限しない。 */
  resolveAuthority?: (assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined;
  /** memory の提案の approve が candidate の宛先を照合する(ADR 0173 決定2)。Absent → registry の無い盤面。 */
  agentRegistered?: (name: string) => boolean;
  defaultAgentName?: string;
  auditorName?: string;
  interviewerName?: string;
  /** Interview の retry が写す対象を既定 agent が走らせられるかの判定の口(ADR 0253 決定3)。Absent → 検査しない。 */
  taskExecutionCandidates?: TaskExecutionCandidates;
}

/** 門の検査の材料。合成 root が一度だけ `quarantineChecks` に束ね、回答の口
 *  (WebUI・管理 MCP)へは map だけが渡る。 */
export interface QuarantineCheckDeps {
  db: Db;
  defaultAgentName?: string;
  auditorName?: string;
  interviewerName?: string;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  github?: GitHubClient;
  /** merge back のやり直し(ADR 0240 決定4)の fetch が使う盤面の GitHub 身元(ADR 0093)。 */
  githubAuth?: GitHubAuth;
  /** ADR 0217 決定5: agent 名の quarantine の解除検査の前に、その agent のキューの PR の
   *  盤面の外での merge を観測する。ADR 0407 決定2: 失われた ref の give-up は、失われる task のどれかに処理中の印(`isMarked`)が
   *  付いているか、収束がその workspace の根を着地させている(`landingRootIn`、#3732)間は、何も書かずに拒む。Absent → 観測せず(キューの PR は
   *  着地待ちに数えられる)、印も着地中も読まない。 */
  landing?: Pick<Landing, "observeAutoMergeOutcomes" | "isMarked" | "landingRootIn">;
  /** 盤面の固定点(ADR 0040 の状態パスと ADR 0377 決定3 の registry clone)。workspace の受理が撃つ pickup の述語が名前の場所との
   *  交差を拒み、所属の印を照らす(ADR 0436 決定3)。Absent → 守る固定点も家も持たない盤面で、項は並ぶが何も拒まない。 */
  boardState?: BoardState;
  /** Whether an agent name is currently registered — one half of the agent
   *  check; absent → only "no unsettled tasks remain" can clear it. */
  agentRegistered?: (name: string) => boolean;
  /** A name resolving to the built-in is not "back in the registry" (ADR 0228 決定4). */
  resolvesToBuiltIn?: (name: string) => boolean;
  /** Why a registered name fails pickup's resolution, or undefined when it resolves
   *  (issue #1745): an entry whose definition does not hold is not "back" either.
   *  Absent → registration alone counts as back. */
  agentDefinitionFailure?: (name: string) => string | undefined;
  listAgents?: AgentAdmin["list"];
  /** 封じ込め能力の合成後の検査(ADR 0033 / ADR 0036)。Absent → containment の
   *  検査が組めず、その確認への回答は拒まれる。 */
  containment?: ContainmentCheck;
  /** ADR 0099 決定3: 回収済み観測を待って止まっている容器の帳簿。 */
  reclaim?: Pick<PendingReclaim, "pendingReclaim">;
  registryAvailability?: RegistryAvailabilityCheck;
  /** ADR 0444 決定2: registry の止まりの受理が、止まりを待っていた後始末を撃ち直す。投げれば回答を拒み、通れば回答の書き込みで読み直す確認を返す(ADR 0343 決定1)。 */
  teardownAwaitingRegistry?: () => Promise<() => void>;
  /** ADR 0112 決定3: 後始末を**投げる版で**もう一度走らせる —— 検査が解放の門そのもの。 */
  teardownQuarantine?: FailedTeardownCheck;
  /** ADR 0344 決定3: その session を閉じ直す —— 検査が解放の門そのもの。 */
  closeUnclosedSession?: UnclosedSessionCheck;
  /** ADR 0294 決定2: 続く poll の失敗の受理の検査は poll の撃ち直しそのもの。Absent → その確認への回答は拒まれる。 */
  rerunPoll?: () => Promise<PollOutcome>;
  /** ADR 0553 決定9: 続く remote の側の失敗の受理の検査は、その repo の用途の確かめ直し。Absent → その確認への回答は拒まれる。 */
  recheckRemote?: (repo: string) => Promise<void>;
  /** ADR 0402 決定3: 「gh の版」の受理の検査は `gh --version` の読み直し。Absent → その確認への回答は拒まれる。 */
  readGhVersion?: () => Promise<string>;
  /** ADR 0535 決定1: 保護ブランチの CI の question の受理の検査は CI の読み直し —— 立てた理由がまだ成り立てば投げる。Absent → その確認への回答は拒まれる。 */
  recheckProtectedBranchCi?: (value: string) => Promise<void>;
  /** ADR 0097 決定2 / issue #446: provider ごとの probe。その provider の口が無ければ拒む。 */
  providerCliAuth?: Partial<Record<Provider, CliAuthCheck>>;
  /** ADR 0184 決定5: 行の Quarantine の probe。その Provider の口が無い行への回答は拒む。 */
  modelProbes?: Partial<Record<Provider, ModelProbe>>;
  /** 検査が書く記録の時刻 —— 既定を持たない(ADR 0404 決定6)。 */
  clock: Clock;
  /** ADR 0098: re-run the named Harness check before accepting repair. */
  harnessContainment?: HarnessContainmentCheck;
  /** ADR 0473 決定3: claude-code の封じ込めの受理の検査に足す入れ子の探索の probe(行は `clock` の時刻)。Absent → その回答は拒まれる。 */
  nestedDiscoveryProbe?: () => Promise<NestedDiscoveryProbeResult>;
  /** ADR 0331 決定8: Worker MCP 到達性の受理の実接続 probe(盤面が id を発行して撃つ形)。Absent → その回答は拒まれる。 */
  workerMcpReachability?: WorkerMcpReachabilityCheck;
  /** ADR 0327 決定7: 代理サーバの故障の受理の検査 —— 故障の理由、戻っていれば undefined。Absent → その回答は拒まれる。 */
  proxiedServerFault?: (server: string) => Promise<string | undefined>;
  /** ADR 0259 決定5: (codex, workspace) の組の検査。Absent → その組への回答は拒まれる。 */
  codexWorkspaceContainment?: CodexWorkspaceCheck;
  /** ADR 0266 決定3: 盤面の記録の器の dir —— 解放の検査はここへ一時ファイルを書いて消す。Absent → その確認への回答は拒まれる。 */
  recordDir?: string;
  /** ADR 0477 決定4・6: 取り分を導き直す口と、使い捨ての checkout を作る worker の区画。Absent → 取り分の停止への回答と、使い捨ての checkout を
   *  読む検査の回答は拒まれる。 */
  containers?: Pick<ProcessContainers, "preflight" | "allotment" | "areaPath">;
  /** 面接室の在り処を導く規約の基点(ADR 0018)。Absent → `resolveWorkspacesBaseDir` 自身の既定(scheduler と同じ)。 */
  workspacesDir?: string;
  /** 面接室の Quarantine への回答が倒す RCA に当てる、直接 cancel と同じ門の resolver(ADR 0385 決定4)。必須の鍵 —— 合成 root が渡し忘れれば
   *  型で落ちる。`{}` は写す resolver の無い盤面で、resolver を要る種類は誰も止めない。 */
  quarantineResolvers: QuarantineResolvers | undefined;
}

/** 取り分の停止が当たった資源の上限を、今のホストから導き直す(ADR 0477 決定6): 容器と区画の取り分は容器の帳簿から、取り込みの上限は、それを
 *  書く盤面の置き場の空きから。 */
function rederivedLimit({ unit, resource }: AllotmentHit, containers: NonNullable<QuarantineCheckDeps["containers"]>, recordDir: string): number {
  switch (resource) {
    case "memory":
    case "pids":
    case "disk":
    case "inodes": {
      const preflight = containers.preflight();
      if (!preflight.available) throw new DomainError(`the board cannot derive the limit again: ${preflight.reason}`);
      return containers.allotment(unit)[resource];
    }
    default:
      return currentIngestLimit(resource, resource === "tip" ? tmpdir() : recordDir);
  }
}

/** 回答の検査が使い捨ての checkout を作る worker の区画。前提検査が落ちていれば作らずに理由で拒む(ADR 0477 決定7)。 */
function checkoutArea({ containers }: Pick<QuarantineCheckDeps, "containers">): string {
  if (!containers) throw new DomainError("the board has no worker area to check this answer in");
  const preflight = containers.preflight();
  if (!preflight.available) throw new DomainError(preflight.reason);
  return containers.areaPath;
}

/** 解除の門の map(ADR 0137 決定5)。材料が無い種類は map に載らず、その確認への
 *  回答は拒まれる —— 検証できないまま受理する経路は無い。 */
export function quarantineChecks(deps: QuarantineCheckDeps): QuarantineChecks {
  const { containment, registryAvailability, teardownAwaitingRegistry, teardownQuarantine, closeUnclosedSession, rerunPoll, recheckRemote, readGhVersion, recheckProtectedBranchCi, providerCliAuth, modelProbes, clock, harnessContainment, workerMcpReachability, proxiedServerFault, recordDir, containers } = deps;
  // modelProbes は下の `modelProbes &&` の内側でだけ呼ぶので、絞った型で受け取る
  const recheckRow = async (
    presentProbes: Partial<Record<Provider, ModelProbe>>,
    { provider, model, effort }: { provider: Provider; model: string; effort?: string | null },
  ) => {
    const row = [provider, model, effort].filter(Boolean).join(" / ");
    const probe = presentProbes[provider];
    if (!probe) throw new DomainError(`this board cannot verify that ${row} runs`);
    const result = await probe(model, effort ?? undefined);
    // the turn ran whether or not the answer is accepted (ADR 0299 決定3・6)
    recordProbeBoardCall(deps.db, "model_probe", result, clock.now());
    if (result.status === "runs") return;
    if (result.status === "unauthorized") quarantineCliAuthForProvider(deps.db, provider, clock.now(), result.reason);
    throw new DomainError(`${row} still cannot run: ${result.reason}`);
  };
  // ADR 0537 決定3: 受理の検査も観測不能なら1回撃ち直す。1回目の間に取り分の停止が開いたら撃ち直さない —— 回答の前から開いていた停止は、
  // この検査が当たったものではないので妨げない。`harnessContainment` が開いているかは、観測不能の回答だけが見る(`breached`)—— それへの回答では答えている
  // question がそれで、`containment` への回答の検査(容器の前提検査と人間面の自己検査)は、それを立てる Codex の Board call の口を通らない
  const recheckContainment = (subject: string, check: ContainmentCheck, breached: () => boolean = () => false) => {
    const alreadyStopped = openAllotmentStop(deps.db) !== undefined;
    return retriedOnce(subject, check, () => !breached() && (alreadyStopped || openAllotmentStop(deps.db) === undefined));
  };
  // workspace の検査の失敗は、どれも理由を人間へ返す回答の拒否である。ADR 0485 決定3: 理由(解放した checkout を消せない fs の失敗など)が
  // 名指す task の checkout の在り処は伏せる —— どの task のものかは理由から分からないので、盤面のどの task のものも
  const refuseOnError = async <T>(check: () => T | Promise<T>): Promise<T> => {
    try {
      return await check();
    } catch (err) {
      throw new DomainError(hideTaskCheckoutLocations(deps.db, null, err instanceof Error ? err.message : String(err)));
    }
  };
  /** 直す先が registry の停止の検査は、fetch してから今の定義を読む。fetch できなければ拒む。 */
  const refreshRegistry = async () => {
    const registry = await registryAvailability?.();
    if (registry && !registry.available) throw new DomainError(registry.reason ?? "cannot refresh the registry");
  };
  // 前半の項1つが落ちるか
  const fails = (predicate: PickupPredicate) => {
    try {
      if (predicate.phase === "before-open") predicate.check();
      return false;
    } catch {
      return true;
    }
  };
  // verify both the named place's Git tree and its separation from the board's own state.
  // ADR 0373 決定2: 回答の文が選択肢を選ぶ —— 完全一致だけで、ほかの文(面接室でない名前への `run with an empty room` も)は `repaired by hand`
  const acceptWorkspaceRepair = async (value: string, answer: string | undefined, target: WorkspaceConfig, origin: EventOrigin): Promise<{ notice?: string; withAnswer?: (questionId: string) => void; afterCommit?: () => void } | undefined> => {
    const room = getTask(deps.db, value)?.type === "interview";
    const giveUp = answer === GIVE_UP_THE_LOST_REFS;
    const restore = answer === RESTORE_THE_BASELINE || giveUp;
    const emptyRoom = room && answer === RUN_WITH_AN_EMPTY_ROOM;
    const cancelRcas = room && answer === CANCEL_THE_RCAS;
    // ADR 0064: 後半の checkout は、その名前を開く session と後始末が終わるまで待つ。ADR 0373 帰結: 解放の中で立った Quarantine はどの選択肢でも
    // その後始末が終わるまで答えられない
    const assertNoSessionRunning = () => {
      const sessions = deps.db.prepare("SELECT id FROM tasks WHERE status = 'in_progress' OR teardown_started_at IS NOT NULL").pluck().all() as string[];
      if (sessions.some((id) => openedPlaceNames(deps.db, id, deps.workspace?.name, "open").includes(value))) {
        throw new DomainError(`a session or its teardown is still running in workspace ${value} — answer again once it has finished`);
      }
    };
    if (room) target.path = interviewRoomPath(deps.db, value) ?? target.path;
    if (emptyRoom) {
      // ADR 0373 決定11: 在り処に repo が無く出題前であることを確かめてから、行と pin を消し、開いた event のある面接室は作り直して、前半の項から続ける。
      // 開いた event の無い面接室は次の pickup が開く(ADR 0329 決定2 の Status 追記)。走行中の session の検査は書く前に —— 解放の中で立った Quarantine に何も書かない(帰結)
      if (placeHasRepository(target.path)) {
        throw new DomainError(`the interview room ${value} at ${target.path} still holds a git repository — \`${RUN_WITH_AN_EMPTY_ROOM}\` re-creates only a room whose repository is gone`);
      }
      // 残ったファイルの上に作り直すと clean の検査で拒まれ、行も pin も消えた後で二度と答えられない
      if (existsSync(target.path) && readdirSync(target.path).length > 0) {
        throw new DomainError(`the interview room ${value} at ${target.path} is not empty — remove or empty that directory, then answer \`${RUN_WITH_AN_EMPTY_ROOM}\` again`);
      }
      if (latestPosedProbe(deps.db, value)) {
        throw new DomainError(`the interview ${value} has already posed, and its readers fetch the posed head from the room — \`${RUN_WITH_AN_EMPTY_ROOM}\` re-creates only a room nothing was posed from`);
      }
      assertNoSessionRunning();
      await refuseOnError(() => recreateEmptyRoom(deps.db, { name: value, path: target.path }));
    }
    // ADR 0373 決定7 / ADR 0329 決定14: 比較 → 前半(全場所) → 読みだけの上乗せ(自分) → 失われた sha を origin から取る(ADR 0380 決定4) →
    // 書き戻し(ADR 0373 決定3、失われた ref を諦めるなら ADR 0373 決定5) → 後半(全場所) → 済まなかった解放の「運ぶ」(ADR 0369 決定1) →
    // 比較 → merge-back → 運んだ checkout の削除(ADR 0369 決定7)。ADR 0373 決定1: 基準は撮り直さない —— 比較の後の盤面の書き込みは全部口を通る
    const compare = () => compareAcceptanceRefs(deps.db, target, clock.now());
    // ADR 0373 決定3・7 / spec #3273 の受理の 3: 戻す2つの選択肢は違いを書き戻しへ運ぶ —— 書き戻しの同期区間が比べ直す
    await refuseOnError(() => {
      try {
        compare();
      } catch (err) {
        if (!restore || !(err instanceof RefsMovedError)) throw err;
      }
    });
    const checked = withRememberedRepoCheck(deps.db, target, () => clock.now());
    // ADR 0386 決定4: 項は pickup の門・本文と同じ並び
    const predicates = namePickupPredicates(deps.db, value, checked, resolveWorkspacesBaseDir(deps.workspacesDir), deps.boardState);
    // ADR 0385 決定2: 倒すのは回答の時点で項が落ちている RCA だけ。項は記録だけから組まれ、ここで初めて git を撃つ
    const rcasToCancel = cancelRcas ? predicates.flatMap(({ rca, ...predicate }) => (rca !== undefined && fails(predicate) ? [{ id: rca, head: readHeadOf(deps.db, getTask(deps.db, rca)!, value)! }] : [])) : [];
    const cancelledByAnswer = new Set(unsettledCancelScope(deps.db, rcasToCancel.map(({ id }) => id)));
    // ADR 0385 決定6: 回答の後に面接室を開く未決着の task が残らず、済まなかった解放も無ければ、面接室そのものの項を撃たない。済まなかった解放
    // (最後の session の作業がまだ面接室のタスクブランチに着いていない task)が残る間は効かない(fail-closed): その解放のやり直しが面接室を要る。回答の transaction の中で、cancel の後にもう一度確かめる
    const stillOpening = () => unsettledOpenersOf(deps.db, value).filter((task) => !cancelledByAnswer.has(task.id));
    // 面接室に着ける解放は宣言の記録と比べない(ADR 0399 決定3)
    const leftOpen = () => stillOpening().length > 0 || tasksOwingReleaseOn(deps.db, value, deps.workspace?.name, () => true).length > 0;
    const unopened = room && !leftOpen();
    const all = predicates.filter(({ own, rca }) => (own ? !unopened : rca === undefined || !cancelledByAnswer.has(rca)));
    // ADR 0361 決定1: 開いた event の無い番地に残る repo は盤面のものか分からない —— 面接室の repo に数えず、clean も求めない
    const repoPresent = !room || recordedPlace(deps.db, value)?.hasRepository === true;
    const nothingToCancel = cancelRcas && rcasToCancel.length === 0 ? `no RCA that opens the interview room ${value} needs missing objects, so \`${CANCEL_THE_RCAS}\` cancels nothing` : undefined;
    // ADR 0385 決定4: 倒す RCA には直接 cancel と同じ門
    const assertRcasUngated = () => {
      const defaults = humanCancelDefaults(deps);
      // ADR 0385 決定4: いま答えている面接室の Quarantine 自身は門から除く —— 今の門は task の workspace 列しか読まないので当たらないが、
      // #2274 が停止の門の名前に揃えると当たる
      const quarantined = defaults.quarantined!.filter((stop) => !(stop.scope === "workspace" && stop.name === value));
      for (const { id } of rcasToCancel) assertNoGatingQuestion(deps.db, id, { ...defaults, quarantined }, `cancel the RCA ${id} by this answer`);
    };
    assertRcasUngated();
    const fire = async (predicates: PickupPredicate[], phase: PickupPredicate["phase"]) => {
      try {
        await firePickupPredicates(deps.db, target, predicates, phase, { githubAuth: deps.githubAuth, fresh: true, now: () => clock.now() });
      } catch (err) {
        let message = err instanceof Error ? err.message : String(err);
        if (phase === "after-open" && deps.github && !(err instanceof PickupGateError && isLocalRepair(err.cause))) {
          const ref = workspaceNetworkDestination(err instanceof PickupGateError ? err.place : checked)?.github;
          if (ref) {
            const { guidance } = await repairRepoAccess(deps.github, ref);
            if (guidance) message += `\n\n${guidance}`;
          }
        }
        throw new DomainError(message);
      }
    };
    // 受験者は task の checkout で走り、名前に掛かる checkout を持たない(ADR 0356 決定1)。面接室の clean は、開いた event と repo があるときだけ
    await refuseOnError(async () => {
      try {
        await checkAcceptanceFirstHalf(deps.db, target, all, repoPresent);
      } catch (err) {
        if (!cancelRcas) throw err;
        const message = err instanceof Error ? err.message : String(err);
        // ADR 0385 決定2: 倒す RCA が無い拒否文は、落ちている他の項を名指す
        if (nothingToCancel) throw new Error(`${nothingToCancel}. ${message}`);
        // #3159 の仕様の決定3: 面接室ごと消えても root が生きていれば面接室そのものの項で拒まれる —— 残る開く task と、ADR 0385 決定1 の
        // その出口を名指す。repo が残っている拒否(作業ツリー、root のブランチの項など)には足さない
        const still = stillOpening();
        if (repoPresent || still.length === 0) throw err;
        const owners = [...new Set(still.filter((task) => !isRca(deps.db, task.id)).map((task) => interviewOwnerOf(deps.db, task)))];
        throw new Error(
          `${message}\n\n${still.map((task) => task.id).join(", ")} still open the interview room ${value} after this answer` +
            (owners.length > 0 ? ` — cancel the Interview ${owners.join(", ")} first, then answer \`${CANCEL_THE_RCAS}\` again.` : "."),
        );
      }
    });
    if (nothingToCancel) throw new DomainError(`${nothingToCancel}.`);
    assertNoSessionRunning();
    // ADR 0380 決定4 / ADR 0395 決定1・3: 失われたと数える前に、タスクブランチの sha は出元 repo、それ以外は origin から取る。
    // ADR 0409 決定4: 書き戻しは、相手が無いと答えた sha(`lacking`)だけを失われたと数える
    const lacking = restore ? await refuseOnError(() => fetchLostTargets(deps.db, checked, deps.githubAuth)) : undefined;
    // ADR 0373 決定3: 書き戻しは走行中の session の検査の後、後半の fetch の前 —— 比べ直しから書くまでは1つの同期区間(spec #3273 の受理の 7b)
    // ADR 0407 決定2: 処理中の印を持つ task のキューの行と question を片づけると印の行為と競る —— 打ち切りと同じ形で拒む
    const giveUpAnswer = giveUp && {
      question: openQuarantineQuestion(deps.db, "workspace", value)!.id,
      refuseIfInFlight: (lostTaskIds: string[]) => {
        const refusal = inFlightRefusalOf(deps.db, deps.landing, lostTaskIds);
        if (refusal) throw new Error(refusal);
        // ADR 0407 決定2 追記(#3732): 着地は根の workspace の task ブランチを読む —— 失われる task が根でなくても、その workspace の着地中は拒む
        const landingRoot = deps.landing?.landingRootIn(value);
        if (landingRoot) throw new Error(landingInWorkspaceRefusal(landingRoot, value));
      },
    };
    const kept = restore ? await refuseOnError(() => restoreBaseline(deps.db, target, clock.now(), lacking, giveUpAnswer || undefined)) : [];
    await fire(all, "after-open");
    // 決着は後始末と同じく記録から導く(ADR 0113 決定3)
    await refuseOnError(() => redoOwedReleases(deps.db, target, deps.workspace?.name, clock.now(), (task) => teardownStep(deps.db, task.id).completion ?? false));
    // ADR 0373 決定7: 2回目の比較は merge back のやり直しの直前 —— どの選択肢も、後半の await の間に動いた ref を運ばない。やり直しが
    // fetch を待つなら、その await の後にもう一度比べてから `task/<id>` を読む(ADR 0370 決定1)
    await refuseOnError(compare);
    // ADR 0492 決定4: 資源の故障で届かなかった merge back を撃ち直す —— conflict した書く先は飛ばして収束に残し、回答を拒まない
    if (placeHasRepository(target.path)) await refuseOnError(() => redoMergeBacks(deps.db, target, deps.workspace?.name, deps.githubAuth, () => clock.now(), compare));
    // ADR 0369 決定7: checkout の削除は merge back の後 —— 消せずに拒んでも、次の回答が消し直す
    await refuseOnError(() => removeReleasedTaskCheckoutsOn(deps.db, target, deps.workspace?.name, clock.now()));
    // spec #3273 text B11: 外した値ごとに1行
    const notices = kept.map(keptValueNotice);
    const notice = notices.length > 0 ? notices.join("\n") : undefined;
    // ADR 0485 決定2: 面接室の作り直しは root の取り置きの ref も消す(ADR 0481 決定4)—— root の取り置きの question を status の許す答えで
    // 閉じ、持っている checkout を手放す(回答と同じ transaction)。消すのは commit の後 —— 消し損ねは後始末の解放済みの掃除が消し直す
    const rootKeptWork = emptyRoom ? listChildren(deps.db, value).filter((child) => child.status === "todo" && child.question_kept_pickup !== null) : [];
    const removals: Array<() => void> = [];
    const closeRootKeptWork = () => {
      for (const question of rootKeptWork) {
        if (keptWorkAnswers(deps.db, question).held) removals.push(unholdCheckout(deps.db, question, "room_rebuilt", origin, clock.now()));
        answerQuestion(deps.db, getTask(deps.db, question.id)!, [keptWorkAnswers(deps.db, question).takes[0]!], clock.now(), undefined, undefined, undefined, origin);
      }
    };
    const removeRootCheckouts = () => {
      for (const remove of removals) {
        try {
          remove();
        } catch {
          // 解放済みの掃除(`removeReleasedTaskCheckout`)が、持たなくなった checkout を消し直す
        }
      }
    };
    const afterCommit = rootKeptWork.length === 0 ? {} : { afterCommit: removeRootCheckouts };
    if (!unopened && !cancelRcas && rootKeptWork.length === 0) return notice === undefined ? undefined : { notice };
    return {
      ...(notice !== undefined && { notice }),
      ...afterCommit,
      // ADR 0385 決定3・6: RCA の cancel と解除は回答と同じ transaction —— 門と開く task をそこで読み直し、当たれば回答ごと巻き戻る
      withAnswer: (questionId) => {
        closeRootKeptWork();
        if (cancelRcas) {
          assertRcasUngated();
          cancelRcasByAnswer(deps.db, rcasToCancel, questionId, clock.now(), origin);
        }
        if (unopened && leftOpen()) throw new DomainError(`a task started opening the interview room ${value} while the board checked this answer — answer again`);
      },
    };
  };
  // ADR 0373 決定7・10: 比較はほかのどの検査よりも前で、purely-local は先頭の1回。ADR 0379 決定7: 比較・fetch・比べ直し・in-flight の鍵・拒否は
  // harness で分けず、違うのは保護ブランチの tip に当てる検査だけ。ADR 0371 決定6: 取り込んだ後の tree は書く前に判定する —— Claude は取り込みの
  // 検査の中で tree を読み、Codex は Board call を待つので書く前に当てる
  const acceptContainmentRepair = async (harness: Harness, workspace: string, target: WorkspaceConfig, origin: EventOrigin, questionId: string | undefined): Promise<{ notice: string } | undefined> => {
    const checked = withRememberedRepoCheck(deps.db, target, () => clock.now());
    const workbenchBase = resolveWorkspacesBaseDir(deps.workspacesDir);
    const intake = { workbenchBase, answerer: { actorId: HUMAN_ACTOR_ID, origin }, now: () => clock.now(), humanInstructionSource: questionId };
    // 拒否の文が修理の道をもう言ったか —— 言っていない拒否にだけ text A8e を足す
    let routeSaid = false;
    const withRoute = (refusal: string, route: string) => {
      routeSaid = true;
      return `${endSentence(refusal)}${route}`;
    };
    const assertEstablished = (capability: ContainmentCapability) => {
      if (capability.available) return;
      const route = harness === "codex" ? codexContainmentRepairRoute(checked, workbenchBase) : containmentRepairRoute(checked, workbenchBase);
      throw new DomainError(withRoute(`${harness} containment in workspace ${workspace} is still not established: ${capability.reason}`, route));
    };
    // ADR 0337 決定3: 回答の Codex の検査は agent に依らず列挙の全部を閉じる。ADR 0379 決定1: 読むのは使い捨ての checkout で、名前の場所の作業ツリーではない
    const codexAt = (path: string) => deps.codexWorkspaceContainment!({ ...checked, path });
    // Claude は名前の場所の保護ブランチの tree を読み直す —— 人間が直せるのは保護ブランチで、作業ツリーではない(ADR 0360 決定3)
    const recheck = () =>
      refuseOnError(() => (harness === "codex" ? withProtectedTipCheckout(checked, checkoutArea(deps), codexAt) : claudeWorkspaceContainment(checked)));
    try {
      const local = await refuseOnError(async (): Promise<{ notice?: string; tip?: string; capability?: ContainmentCapability } | undefined> => {
        compareContainmentRefs(deps.db, target, clock.now());
        if (harness === "codex" && !deps.codexWorkspaceContainment) throw new DomainError(`codex containment in workspace ${workspace} cannot be verified`);
        if (isRemoteBacked(checked)) return undefined;
        if (harness === "claude-code") return { notice: takeInContainmentRepair(deps.db, target, intake) };
        return (await checkContainmentIntake(deps.db, target, workbenchBase, checkoutArea(deps), codexAt)) ?? {};
      });
      if (local?.capability) {
        const { tip, capability } = local;
        const notice = await refuseOnError(() => {
          // 公開は in-flight の鍵を取らない —— 検査を待つ間に remote-backed になった workspace の保護ブランチへは書かない(ADR 0371 決定6)
          if (isRemoteBacked(checked)) {
            throw new DomainError(withRoute(`workspace ${workspace} became remote-backed while the board was checking the workbench tip`, containmentRepairRoute(checked, workbenchBase)));
          }
          assertEstablished(capability);
          return takeInContainmentRepair(deps.db, target, intake, tip);
        });
        return notice === undefined ? undefined : { notice };
      }
      if (local) {
        assertEstablished(await recheck());
        return local.notice === undefined ? undefined : { notice: local.notice };
      }
      // remote-backed なら人間の push を origin から引いてから読み、fetch の間に動いた ref も比べる
      await refuseOnError(() => refreshProtectedBranch(deps.db, target, deps.githubAuth, () => clock.now(), null));
      await refuseOnError(() => compareContainmentRefs(deps.db, target, clock.now()));
      assertEstablished(await recheck());
      return undefined;
    } catch (err) {
      if (!(err instanceof DomainError) || routeSaid) throw err;
      const notTakenIn = await refuseOnError(() => containmentWorkbenchNotTakenIn(checked, workbenchBase));
      if (!notTakenIn) throw err;
      throw new DomainError(`${endSentence(err.message)}${notTakenIn}`);
    }
  };
  return {
    workspace: async (value, answer, origin) => {
      // resolve the named workspace fresh
      const target = resolveWorkspaceForAnswer(deps, value!, "cannot verify repair");
      return await withWorkspaceInFlightKey(deps.db, value!, () => acceptWorkspaceRepair(value!, answer, target, origin));
    },
    agent: async (value) => {
      const quarantineAgentName = value!;
      await deps.landing?.observeAutoMergeOutcomes(quarantineAgentName);
      try {
        // 組み込みの判定が先: 組み込みを work として解決すると定義の不成立になり、組み込みが走らせられる review / interview / 修理子の type まで数えてしまう(ADR 0228 決定4 / ADR 0275 決定1)
        const builtIn = deps.resolvesToBuiltIn?.(quarantineAgentName);
        const registered = !builtIn && deps.agentRegistered?.(quarantineAgentName);
        const definitionFailure = registered ? deps.agentDefinitionFailure?.(quarantineAgentName) : undefined;
        verifyAgentRepaired(
          deps.db,
          quarantineAgentName,
          builtIn ? "built-in" : registered && definitionFailure === undefined ? "registry" : "absent",
          deps.defaultAgentName,
          deps.auditorName,
          definitionFailure,
          buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace),
          deps.interviewerName,
        );
      } catch (err) {
        throw new DomainError(err instanceof Error ? err.message : String(err));
      }
    },
    // ADR 0259 決定5: worker の起動と同じ組の検査を撃ち直す。workspace は今の registry で引き直す。ADR 0373 決定8: 検査の間は in-flight の鍵を持つ
    workspaceContainment: async (value, _answer, origin, questionId) => {
      const { harness, workspace } = parseWorkspaceContainmentValue(value!);
      const target = resolveWorkspaceForAnswer(deps, workspace, "cannot verify repair");
      return withWorkspaceInFlightKey(deps.db, workspace, () => acceptContainmentRepair(harness, workspace, target, origin, questionId));
    },
    // ADR 0453 決定5: 直すのは registry なので、fetch してから今のエントリを読み直す
    workspaceDeclaration: async (value) => {
      const { workspace } = parseAgentWorkspacePair(value!);
      await refreshRegistry();
      const invalid = invalidDeclarationOf(resolveWorkspaceForAnswer(deps, workspace, "cannot recheck its registry entry"));
      if (invalid !== undefined) throw new DomainError(`the ${invalid.key} of workspace ${workspace} is still invalid: ${invalid.reason}`);
    },
    ...(deps.listAgents && {
      skillInjection: async (value, _answer, _origin, questionId) => {
        const { agent, workspace } = parseAgentWorkspacePair(value!);
        const checked = await refuseOnError(async () => {
          await refreshRegistry();
          const target = resolveWorkspaceForAnswer(deps, workspace, "cannot recheck skill injection");
          await withWorkspaceInFlightKey(deps.db, workspace, async () => {
            compareSkillInjectionRefs(deps.db, target, clock.now());
            await refreshProtectedBranch(deps.db, target, deps.githubAuth, () => clock.now(), null);
          });
          return target;
        });
        return () => {
          try {
            const current = resolveWorkspaceForAnswer(deps, workspace, "cannot recheck skill injection");
            if (current.name !== workspace || current.path !== checked.path || current.repo !== checked.repo || protectedBranch(current) !== protectedBranch(checked)) {
              throw new Error(`workspace ${workspace} changed during the recheck. Retry with the current entry.`);
            }
            const definition = deps.listAgents!().find(({ name }) => name === agent);
            const providers = definition ? agentViewProviders(definition) : [];
            const harnesses = [...new Set(PROVIDER_VALUES.filter((provider) => providers.includes(provider)).map(canonicalHarness))];
            const anchor = questionId && latestEventOfTask(deps.db, questionId, "task_registered")?.payload.opened_on_event_ids?.[0];
            const taskId = anchor ? getEvent(deps.db, anchor)?.task_id : undefined;
            const task = taskId ? getTask(deps.db, taskId) : undefined;
            const stopped = task && !isSettled(task.status) &&
              resolveTaskAgent(task, deps.defaultAgentName ?? "", deps.auditorName ?? DEFAULT_AUDITOR_NAME, deps.interviewerName ?? DEFAULT_INTERVIEWER_NAME) === agent &&
              (derivedWorkspace(deps.db, task) ?? deps.workspace?.name) === workspace ? task : undefined;
            // ADR 0453 決定5: 止まった task が着地する根でなければ、次の pickup も PR 本文の形を読まない。止めた task がもう無ければ、次の根が読む
            const prBody = prBodyFormFor(stopped ?? { type: "work", parent_id: null, interview_target_id: null }, current);
            recheckSkillInjection(deps.db, current, checkoutArea(deps), { definition: { ...definition, prBody }, harnesses }, stopped, () => clock.now());
          } catch (error) {
            throw new DomainError(error instanceof Error ? error.message : String(error));
          }
        };
      },
    }),
    ...(containment && {
      containment: async () => {
        const capability = await recheckContainment("containment", containment);
        if (!capability.available) {
          throw new DomainError(
            `worker containment is still not established: ${capability.reason}`,
          );
        }
        // ADR 0099 決定3: 回収失敗で立った Containment quarantine の解除は、容器の空を
        // **回答時にもう一度観測して**から受理する。一回限りの process scan は観測に
        // 数えないので、読むのは supervisor が持つ「空になった signal」の帳簿である。
        // 読むのは worker session の容器だけではない: Board call の容器も同じ門を
        // 通る(ADR 0136 決定6)ので、口が返すのは「どの容器か」を名乗る一句である。
        const pendingReclaim = deps.reclaim?.pendingReclaim();
        if (pendingReclaim !== undefined) {
          throw new DomainError(
            `${pendingReclaim} has still not been observed empty — processes from it may still be ` +
              "running against this host and its workspaces. Kill them by hand, then answer again",
          );
        }
      },
    }),
    // 検査そのものが後始末の再実行なので、投げれば question は開いたまま残り、人間は
    // 直してもう一度答えられる。
    ...(teardownQuarantine && { failedTeardown: (value) => teardownQuarantine(value!) }),
    ...(closeUnclosedSession && { unclosedSession: (value) => closeUnclosedSession(Number(value)) }),
    // 通った poll は開いた question を観測で決着させているので、回答の口は決着済みの形で返る(QuestionClosedError の枝)
    ...(rerunPoll && {
      pollFailure: async () => {
        const result = await rerunPoll();
        if (result.outcome === "threw") throw new DomainError(`the board's poll still throws: ${result.message}`);
        if (result.outcome === "blocked") throw new DomainError(`the board cannot re-run the poll now: ${result.reason}`);
      },
    }),
    ...(recheckRemote && { remoteFailure: (repo) => refuseOnError(() => recheckRemote(repo!)) }),
    // ADR 0402 決定3: 版の門と同じ比較で読み直す —— 不一致は版の不一致を名指す拒否。通った gh の呼び出しは開いた question を観測で決着させる
    ...(readGhVersion && { ghVersion: () => assertGhVersion(readGhVersion) }),
    ...(recheckProtectedBranchCi && { protectedBranchCi: (value) => refuseOnError(() => recheckProtectedBranchCi(value!)) }),
    // ADR 0266 決定3: 解放の門は同じ器への書き込みそのもの
    ...(recordDir !== undefined && {
      recordContainer: async () => {
        try {
          probeRecordContainer(recordDir);
        } catch (err) {
          throw new DomainError(`the board's record container ${recordDir} still cannot be written: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    }),
    // ADR 0477 決定6 の Status 追記: 検査を通らない「走らせない」と「pickup を再開する」は完全一致だけで選ぶ —— 綴りの違う回答で、広げていない取り分の停止が解けないように
    ...(containers && recordDir !== undefined && {
      workerAllotment: async (value, answer) => {
        const stop = parseAllotmentStopValue(value!);
        const { task_id } = stop;
        const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
        const release = (overLimit: Parameters<typeof redoReleasesOverLimit>[2]) => {
          try {
            return redoReleasesOverLimit({ db: deps.db, clock, resolve, githubAuth: deps.githubAuth, boardHomeId: deps.boardState?.homeId, declarations: currentDeclarations(deps) }, deps.workspace?.name, overLimit);
          } catch (err) {
            // ADR 0485 決定3: 拒否の文は人間に届く
            throw new DomainError(hideTaskCheckoutLocations(deps.db, null, err instanceof Error ? err.message : String(err)));
          }
        };
        // ADR 0477 決定6: 停止が名指さない task(停止は Board call が立てた)には「走らせない」の出口が無いので、まだ超えれば取り置く
        const unlessNamed = (taskId: string) => (taskId === task_id ? "stop" : { set_aside: true } as const);
        // 同 Status 追記: 「直した」という確認ではなく「直っていなくても再開する」という判断なので、確かめるものが無い。停止の間に写しの上限を超えた解放だけは
        // 済ませる —— 残したまま停止が閉じると、次の poll が名前の場所の故障に数える(ADR 0369 決定4)。確認として返すので、回答の書き込みと同じ同期区間で
        // 走り、間に届く解放が無い(ADR 0343 決定1)。やり直しが投げても回答は拒まない —— 解放を記録する前に
        // 落ちた分は、その poll が Quarantine に載せる。記録した後なら負った解放は残らず、checkout は `redoReleasesOverLimit` が消している
        if (task_id === undefined && answer === RESUME_PICKUP) {
          return () => {
            try {
              release(unlessNamed);
            } catch (err) {
              console.error("[allotment] a release over the copy limit could not be redone:", err);
            }
          };
        }
        if (task_id !== undefined && answer === DO_NOT_RUN_TASK) {
          const because = `${allotmentHitSentence(stop, `The worker session for task "${getTask(deps.db, task_id)!.title}" (${task_id})`)}. The human answered "${DO_NOT_RUN_TASK}".`;
          release(() => ({ set_aside: true, because }));
          return {
            withAnswer: () => {
              if (sessionInTeardown(deps.db)?.taskId === task_id) {
                throw new DomainError(`the board is still cleaning up after task ${task_id}'s session — answer again once that has finished`);
              }
              const task = getTask(deps.db, task_id)!;
              // 停止の間に cancel された task には問うことが無い。解放の前から、または運べなかった作業の取り置きで、もう問われている task にも重ねない
              if (task.status !== "todo" || hasOpenFailureQuestion(deps.db, task_id)) return;
              registerFailureQuestion(
                deps.db,
                task,
                `stopped at its limit of ${allotmentOf(stop)}: ${task.title}`,
                because,
                clock.now(),
              );
            },
          };
        }
        const now = { resource: stop.resource, amount: rederivedLimit(stop, containers, recordDir) };
        if (now.amount <= stop.amount) {
          throw new DomainError(`the limit was not raised: it is now ${allotmentOf(now)}, and it was ${allotmentOf(stop)} when this question was raised`);
        }
        return () => {
          const [over] = release(unlessNamed);
          if (over) {
            const limit = currentIngestLimit("tip", tmpdir());
            throw new DomainError(`the work in the task checkout of task ${over.id} still exceeds the limit of ${allotmentOf({ resource: "tip", amount: limit })}, so the board has not carried it onto its task branch`);
          }
        };
      },
    }),
    ...(registryAvailability && {
      registryUnreadable: async () => {
        const reachability = await registryAvailability();
        if (!reachability.available) throw new DomainError(registryStillUnavailable(reachability.reason ?? "registry check failed"));
        // ADR 0343 決定1: 撃ち直しは回答より先に commit するので、確認が回答の書き込みと同じ同期区間で残りを読み直す
        return teardownAwaitingRegistry?.();
      },
    }),
    // ADR 0097 決定2 / issue #446: 確認を鵜呑みにせず、その provider を喋る
    // 再検証を回答受理の直前に撃つ(GLOSSARY.md「Quarantine」の検証つき解除)。
    ...(providerCliAuth && {
      providerAuth: async (value) => {
        const provider = value as Provider;
        const check = providerCliAuth[provider];
        if (!check) throw new DomainError(`${provider} authentication cannot be verified`);
        const result = await check();
        // 拒否の前に書く記録(CODING_STANDARDS.md 2つ目): probe のターンが払われたことは回答が拒まれても真(ADR 0299 決定3)
        recordProbeBoardCall(deps.db, "cli_auth_probe", result, clock.now());
        if (result.status !== "authenticated") {
          throw new DomainError(`${provider} authentication is still unavailable: ${result.reason}`);
        }
      },
    }),
    // ADR 0184 決定5: その id で最小の1ターン。通ったときだけ受理し、認証失敗は Provider 認証の経路に落としてから拒む
    ...(modelProbes && {
      tableRow: (value) => recheckRow(modelProbes, parseTableRowValue(value!)),
      // ADR 0218 決定2: effort ごとの行は、その effort でも検査し直す(Codex は一覧の読み直し)。起動時の照合の行は、その probe が
      // effort を読まないので回答では決着させない(決定6)。項目の無い question は `assertAnswerable` が先に拒むので、ここは二重の門
      tableRowEffort: async (value) => {
        const row = parseTableRowEffortValue(value!);
        if (tableRowEffortTrigger(row.provider) === "startupReconciliation") {
          throw new DomainError("only a table edit settles this question: change this row's effort or delete the row in the settings tab");
        }
        await recheckRow(modelProbes, row);
      },
      // 行でない Interview の対象の「走らせ直す」(ADR 0199 決定4): 行の Quarantine の受理と同じ検査
      interviewTarget: (value) => recheckRow(modelProbes, parseTableRowValue(value!)),
      interviewTargetEffort: (value) => recheckRow(modelProbes, parseTableRowEffortValue(value!)),
    }),
    ...(harnessContainment && {
      harnessContainment: async (value) => {
        const harness = value as Harness;
        const capability = await recheckContainment(`harnessContainment ${harness}`, () => harnessContainment(harness));
        if (!capability.available) {
          throw new DomainError(
            `${harness} Harness containment is still not established: ${capability.reason}`,
          );
        }
        if (harness !== "claude-code") return;
        // ADR 0473 決定3: gate が外れたままの再開を通さない。安い検査が通った後にだけ model のターンを払う(観測不能でも撃ち直さない)
        const { nestedDiscoveryProbe } = deps;
        if (!nestedDiscoveryProbe) throw new DomainError(`${harness} Harness containment cannot be verified: the nested-discovery probe is not wired`);
        const probe = await nestedDiscoveryProbe();
        // 拒否の前に書く記録(CODING_STANDARDS.md 2つ目): probe のターンが払われたことは回答が拒まれても真(ADR 0299 決定3)
        recordProbeBoardCall(deps.db, "nested_discovery_probe", probe, clock.now());
        if (!probe.available) throw new DomainError(`${harness} Harness containment is still not established: ${probe.reason}`);
      },
      // ADR 0537 決定5・6: 破れていれば破れの question に替えてから拒む。入れ子の skill の検査は、破れの側の回答だけが撃つ
      harnessContainmentUnobservable: async (value, _answer, _origin, questionId) => {
        const harness = value as Harness;
        const breach = () => openQuarantineQuestion(deps.db, "harnessContainment", harness);
        const capability = await recheckContainment(`harnessContainment ${harness}`, () => harnessContainment(harness), () => breach() !== undefined);
        // ADR 0477 決定6: 取り分の停止が開いていれば、検査自身の Board call が当たったのかもしれない
        if (!capability.available && !capability.unobservable && !openAllotmentStop(deps.db)) {
          registerQuarantine(deps.db, "harnessContainment", harness, capability.reason, clock.now());
        }
        const replacement = breach();
        if (replacement) throw new DomainError(quarantineReplacedRefusal(replacement.id));
        // 検査を待つ間に測り直しが question を閉じていれば、観測の決着として返すのは回答の書き込みの側(`QuestionClosedError`、ADR 0288 決定4)
        if (capability.available || (questionId !== undefined && getTask(deps.db, questionId)?.status !== "todo")) return;
        throw new DomainError(`the ${harness} containment check ${capability.unobservable ? "still got no answer" : "did not pass"}: ${capability.reason}`);
      },
    }),
    ...(workerMcpReachability && {
      workerMcpReachability: async (value) => {
        const reachable = await workerMcpReachability(value as Harness);
        if (!reachable.available) throw new DomainError(`${value} Worker MCP reachability is still not established: ${reachable.reason}`);
      },
    }),
    ...(proxiedServerFault && {
      // 無い tool の付与は registry から外して直す(ADR 0327 決定7)
      proxiedServer: async (value) => {
        await refreshRegistry();
        const fault = await proxiedServerFault(value!);
        if (fault !== undefined) throw new DomainError(`the MCP server still cannot be used: ${fault}`);
      },
    }),
  };
}

/** 回答の側が読む task の効く authority(ADR 0448 決定4 ③の割り当て直せる保守役)。worker の側と同じ `taskEffectiveAuthority` を、worker の側と同じ
 *  executor(空の assignee は既定 agent・Auditor・Interviewer)で引く。registry が解けない executor は回答の transaction の中で投げず、空の
 *  assignable_to(どの保守役も割り当てに承認が要る)として読む。 */
function answerSideAuthority(deps: SubmitAnswerDeps, task: Task): Pick<EffectiveAuthority, "assignable_to"> {
  const executor = resolveTaskAgent(task, deps.defaultAgentName ?? "", deps.auditorName ?? DEFAULT_AUDITOR_NAME, deps.interviewerName ?? DEFAULT_INTERVIEWER_NAME);
  try {
    return taskEffectiveAuthority(deps.db, task, executor, deps.resolveAuthority);
  } catch (err) {
    if (!isUnresolvableAgentError(err)) throw err;
    return { assignable_to: [] };
  }
}

/** 回答が読む指示の保守役の名前。registry が読めなければ回答を拒む(question は開いたまま)。 */
function maintainersForAnswer(deps: SubmitAnswerDeps): ReadonlySet<string> {
  try {
    return maintainerNames(deps.agentAdmin?.list?.() ?? []);
  } catch (err) {
    throw new DomainError(`the registry could not be read to tell instruction maintainers apart: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** ADR 0454 決定3: approve が同じ workspace の同じ (path, commit) の止まりも通す —— 今の記録でどの entry も信頼できる開いた承認 question を、
 *  人間の回答としてではなく盤面の観測として閉じ(通した approve の question を刻む)、①なら止めた完了を通す。②③は閉じるだけで、task は次の
 *  pickup で spawn する。tip が動いた止まりは閉じて次の検査に戻す。question ごとに1つの transaction。 */
function settleApprovedInstructionStops(db: Db, named: WorkspaceConfig, approving: string, approved: InstructionStop["entries"], now: () => Date): void {
  for (const { question, stop, tip } of settledInstructionStops(db, named, approved)) {
    const sameTip = tip === stop.tip;
    db.transaction(() => {
      const at = now();
      const settled = settleQuestionAsObserved(db, question.id, {
        kind: "instruction_stop_settled", reason: sameTip ? "approved" : "superseded", question_id: sameTip ? approving : null,
      }, at);
      if (settled && sameTip && INSTRUCTION_STOP_POLICY[stop.raised_at].completes) passStoppedCompletion(db, named, stop, tip, now);
    })();
  }
}

/** ADR 0448 決定4: 答えの時点でタスクブランチが question の tip から動いていれば、問うた内容ではないので答えを適用せず、今の question を盤面が
 *  閉じて task を queue へ戻してから拒む。①も信頼できない entry が残るかに関わらず立て直さない(ADR 0483 決定2)—— 動いた tip は完了の門の
 *  残り(隠せない settings・人間しか書けない path・gitlink・ブランチ外の作業)を通っていない。次の pickup の線が今の tip で指示の file を判じ直し
 *  (ADR 0448 決定1、entry が残れば②で止まり session は走らない)、走った session の complete_task が門の全部に掛かる。 */
function returnMovedInstructionStop(deps: SubmitAnswerDeps, question: Task, tip: string, now: () => Date): never {
  settleQuestionAsObserved(deps.db, question.id, { kind: "instruction_stop_settled", reason: "superseded", question_id: null }, now());
  deps.pollNow();
  throw new DomainError(
    `the task branch moved to ${tip} after this question was asked, so this answer was not applied and the board returned the task to the queue; ` +
      "its next pickup checks its instruction files again, and a session that runs goes through the completion checks.",
  );
}

/** 保護ブランチへ書く回答(local 着地の `merge` と `take in`)の失敗を回答の拒否に写す。
 *  ADR 0103 決定4: 隔離するのは帯域外の書き込みの証拠だけである。コンフリクトも汚れたツリーも git の不調も、書き込みが失敗しただけでは
 *  資源が実行不能だと証明しない —— question は開いたまま残り、人間は直してもう一度答えられる。 */
function refuseProtectedBranchWrite(db: Db, workspaceName: string, err: unknown, now: Date): never {
  if (err instanceof OutOfBandProtectedBranchError) quarantineWorkspace(db, workspaceName, err, now);
  throw new DomainError(err instanceof Error ? err.message : String(err));
}

/** ADR 0373 決定8: 同じ名前の場所の ref を書く回答と操作は in-flight の鍵を1つ共有し、検査中の2つ目を拒む(spec #3273 text B5)。 */
async function withWorkspaceInFlightKey<T>(db: Db, name: string, check: () => Promise<T> | T): Promise<T> {
  const release = takeWorkspaceInFlightKey(db, name);
  if (!release) throw new DomainError(`another answer or operation for workspace ${name} is being checked — try again once it has finished.`);
  try {
    return await check();
  } finally {
    release();
  }
}

function resolveWorkspaceForAnswer(
  deps: Pick<QuarantineCheckDeps, "db" | "workspace" | "resolveWorkspace" | "workspacesDir">,
  taskWorkspace: string | null,
  action: string,
  missingResource = "workspace",
): WorkspaceConfig {
  // 面接室は registry に無く、root の id の名前で止まる(ADR 0273 決定8)。resolver より先に引く —— registry の無い盤面の resolver は
  // どの名前にも既定の workspace を返す。在り処は開いた event からではなく基点と root の id から導く —— 作れずに止まった面接室には
  // event が無く、それでも検査する番地は同じである
  if (taskWorkspace !== null && getTask(deps.db, taskWorkspace)?.type === "interview") {
    return { name: taskWorkspace, path: conventionCheckoutPath(taskWorkspace, resolveWorkspacesBaseDir(deps.workspacesDir)) };
  }
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  if (!resolve) throw new DomainError(`no ${missingResource} configured — ${action}`);
  try {
    return resolve(taskWorkspace);
  } catch (err) {
    if (!(err instanceof UnknownWorkspaceError)) throw err;
    throw new DomainError(`no workspace configured for "${err.workspaceName}" — ${action}`);
  }
}

/** Shared human-surface defaults for direct cancel's scope and quarantine-question gates,
 *  computed here once so the WebUI and MCP cancel routes — and the interview room Quarantine's answer that
 *  cancels RCAs (ADR 0385 決定4) — can't drift apart. */
function humanCancelDefaults(
  deps: Pick<CancelThroughHumanDoorDeps, "db" | "workspace" | "resolveWorkspace" | "defaultAgentName" | "auditorName" | "interviewerName" | "quarantineResolvers">,
): CancelDefaults {
  return {
    defaultWorkspaceName: deps.workspace?.name,
    defaultAgentName: deps.defaultAgentName,
    auditorName: deps.auditorName,
    interviewerName: deps.interviewerName,
    quarantined: cancelGateStops(deps.db, deps.quarantineResolvers),
    // 閉じた根に塞がれた子(ADR 0265 決定6)—— pickup が飛ばすのと同じ1本
    blockingRootOf: blockingRootOf(deps.db, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)),
  };
}

const handOverWait = (count: number) =>
  `${count} objection(s) to this work are not handed over to repair yet; hand them over in the conversation, or the board does it ${HAND_OVER_AFTER_TEXT} after the last one`;

/** ADR 0092 決定5: 着地 question への `merge` 回答を受理する直前の検証。門(決定1)は
 *  question が立つ瞬間の盤面しか見ていないので、立った後に付いた付帯子や、まだ修理へ
 *  渡していない異議はここでしか捕まらない。異議から立つ修理子と RCA は、渡した後は
 *  付帯子の側で捕まる。何も立たなければ、待ちはそこで終わり、渡す口が促す poll の収束が着地を進める(ADR 0552 決定13)。
 *  PR 回答の始めの読みは早期退出、印の後の読みが merge を縛る(ADR 0330 決定1)。
 *  `hold` はこれを通さない — 着地しない決定はいつでもできる。ローカル着地の `hold` が拒まれるのは、履歴で保護ブランチに載ったと
 *  分かるときだけ(ADR 0401 決定4)。 */
function assertLandingAllowed(db: Db, landingTaskId: string): void {
  const block = landingBlock(db, landingTaskId);
  if (!block) return;
  throw new DomainError(
    {
      attached_children: `cannot merge yet: ${block.count} attached child task(s) unsettled`,
      live_receivers: `cannot merge yet: ${liveReceiversWait(db, landingTaskId, block.count)}`,
      objections: `cannot merge yet: ${handOverWait(block.count)}`,
    }[block.kind],
  );
}

/** 積み残しの拒否(ADR 0240 決定5): 運ぶ面を名指しする —— workspace の quarantine question、PR 昇格失敗 question、
 *  どちらも無ければ盤面が運んでいる途中。昇格を断念した根の PR では、問い直しが開いていなければ運ぶ面は無い。積み残し `left` に、記録が今の宣言と食い違って盤面が運ばない内容があれば、待っても question に答えても
 *  届かないので、先にそのタスクブランチを名指す(ADR 0435 決定1)。PR とローカル着地の merge 回答が共有する(ADR 0289 決定2)。 */
function leftBehindRefusal(db: Db, workspace: WorkspaceConfig, landingTaskId: string, subject: string, left: string[]): string {
  const lacking = `cannot merge yet: ${subject} does not carry all of the task's content yet — `;
  const notCarried = contentNotCarried(db, workspace, landingTaskId).filter((id) => left.includes(id)).map(taskBranch).join(", ");
  if (notCarried) {
    return (
      `${lacking}the board does not carry ${notCarried}: the record of its task disagrees with the current declaration of workspace "${workspace.name}". ` +
      `Waiting does not change this; a human has to deal with ${notCarried}`
    );
  }
  const promotionQuestionId = openPrPromotionQuestionIds(db, landingTaskId)[0];
  // ADR 0225 の Status 追記: 断念した根の PR へは、Quarantine に答えても盤面は push しない。PR の無い根のタスクブランチへは、断念していても書く先の pass が運ぶ
  if (!promotionQuestionId && getTask(db, landingTaskId)!.pr_number !== null && promotionAbandoned(db, landingTaskId)) {
    return (
      `cannot merge: ${subject} does not carry all of the task's content, and the board does not carry the rest because promotion of this task was abandoned. ` +
      "To merge the PR as it is, merge it on GitHub"
    );
  }
  const quarantineQuestionId = openQuarantineQuestion(db, "workspace", workspace.name)?.id;
  const carrier = quarantineQuestionId
    ? `the open workspace quarantine question (${quarantineQuestionId})`
    : promotionQuestionId && `the open PR promotion failure question (${promotionQuestionId})`;
  return (
    lacking +
    (carrier
      ? `${carrier} carries it; answer that question first, then answer again`
      : "the board is still carrying it; answer again later")
  );
}

/** 収束を通す回答(retry と、外の push が落とした内容への `merge`)の受理・拒否(ADR 0241 決定5)。verdict が無いのは、候補の読み取り
 *  そのものが失敗した回だけである。 */
function convergenceRefusal(db: Db, taskId: string, verdict: LandingVerdict | undefined): string | undefined {
  if (!verdict) return "the board could not read its landing roots; answer again";
  switch (verdict.kind) {
    case "landed":
    case "up_to_date":
    // 運ぶものが無いのは人間に判断を求めない事実で、retry を選んだ回答はそのまま受理する(ADR 0073 / issue #1725)
    case "nothing_to_land":
      return undefined;
    case "failed":
    case "excluded":
    case "quarantined":
      return verdict.error;
    // ADR 0394 決定6: retry は hold を外すのでここへは来ないが、来れば待っている question を名指す
    case "awaiting_held_question":
      return `PR #${verdict.prNumber} waits on its held merge question ${verdict.question}: the board asks again only once the PR's head or the task's content changes`;
    case "deferred":
      return {
        attached_children: `review still running: ${verdict.count} attached child task(s) unsettled`,
        live_receivers: `cannot land yet: ${liveReceiversWait(db, taskId, verdict.count, true)}`,
        objections: `cannot land yet: ${handOverWait(verdict.count)}`,
      }[verdict.reason];
  }
}

/** ADR 0529 決定5 / ADR 0482 決定10: 古い組への `merge` 回答の追いつきが push しなかったとき、何が止めたかを言う拒否の文。`ownMerge` は人間が外から進める手 ——
 *  昇格を断念した根には盤面がもう push しないので、それだけが残る。 */
function retestStop(db: Db, taskId: string, verdict: LandingVerdict | undefined, ownMerge: string): string {
  const failure = verdict && convergenceRefusal(db, taskId, verdict);
  // ADR 0553 決定7: 収束が remote を待って立てた question は、追いつきを止めない
  const question = stoppingPrPromotionQuestionIds(db, taskId)[0];
  if (question) {
    return `The board did not retest the PR${failure ? `: ${failure.replace(/\.$/, "")}` : ""}. ` +
      `The open PR promotion failure question (${question}) stops it; answer that question first, then answer \`merge\` again.`;
  }
  if (failure) return `The board did not retest the PR: ${failure}`;
  if (promotionAbandoned(db, taskId)) return `The board does not push to the PR, because promotion of this task was abandoned. ${ownMerge}`;
  return "The board could not retest the PR right now; answer `merge` again later.";
}

/** ADR 0492 決定3・4: 着地の門の生きている受け手の待ちを言う句(`merge` と `retry` の拒否が共有)—— 作業台の question は人間が答えるまで閉じないので
 *  名指し、残りの数を解き手として言う。 */
function liveReceiversWait(db: Db, rootId: string, count: number, duringPromotion = false): string {
  const workbenches = openLandingWorkbenchesUnder(db, rootId, duringPromotion);
  const resolvers = `${count - workbenches.length} conflict resolver(s) on the branches this lands are unsettled`;
  if (workbenches.length === 0) return withDefinitions(`${resolvers}; answer again once they have finished.`, "conflictResolver");
  const groups = new Map<string, string[]>();
  for (const id of workbenches) {
    const label = workbenchLabel(db, id);
    const ids = groups.get(label) ?? [];
    ids.push(id);
    groups.set(label, ids);
  }
  const names = Array.from(groups, ([label, questions]) => `${label} question(s) (${questions.join(", ")})`);
  const questions = `the open ${names.join(" and ")} hold content this lands`;
  if (workbenches.length === count) return `${questions}; answer them first, then answer again.`;
  return withDefinitions(`${questions}, and ${resolvers}; answer those questions first, then answer again once the resolvers have finished.`, "conflictResolver");
}

/** 回答を収束に通し、その根の verdict を返す —— 拒否なら投げる。`leftBehind`(積み残しの question への retry)なら、`deferred` で
 *  `live_receivers` の verdict を受理にする —— 届いていない内容を持つ生きている受け手が運び、着地はその後の収束が撃つので、人間に答え直させる
 *  ものが無い(ADR 0492 決定4)。spec #3273 text C6: 追いつきの作業台を残した(か消せなかった)取り込みは、回答が後で拒まれても書いた後なので、
 *  拒否にも添える。 */
async function answerThroughConvergence(db: Db, landing: Landing, question: string, origin: EventOrigin, taskId: string, leftBehind?: true): Promise<RootVerdict | undefined> {
  const verdicts = await landing.converge({ answering: { question, answerer: { actorId: HUMAN_ACTOR_ID, origin } } });
  const root = verdicts.find((verdict) => verdict.taskId === taskId);
  if (leftBehind && root?.verdict?.kind === "deferred" && root.verdict.reason === "live_receivers") return root;
  const error = convergenceRefusal(db, taskId, root?.verdict);
  if (error && root?.reraised) throw new ReraisedRefusal(withNotice(error, root.notice));
  if (error) throw new ConvergenceRefusal(error, root?.notice);
  return root;
}

/** 収束が回答を拒んだ文。ADR 0225 の Status 追記: 断念が閉じた question への retry は断念を理由に言い換えて拒むので、その拒否にも添えられるように `notice` を別にも持つ。 */
class ConvergenceRefusal extends DomainError {
  constructor(message: string, readonly notice: string | undefined) {
    super(withNotice(message, notice));
  }
}

const withNotice = (message: string, notice: string | undefined) => (notice === undefined ? message : `${message}\n${notice}`);

export interface CancelThroughHumanDoorDeps {
  db: Db;
  pollNow: () => void;
  stopSession?: StopSession;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  defaultAgentName?: string;
  auditorName?: string;
  interviewerName?: string;
  quarantineResolvers?: QuarantineResolvers;
}

export interface EditThroughHumanDoorDeps {
  db: Db;
  /** 人間担当への付け替えが倒した解き手の後の作業台を、収束が立てる(ADR 0492 決定7)。 */
  pollNow: () => void;
  stopSession?: StopSession;
  agentRegistered?: (name: string) => boolean;
  resolvesToBuiltIn?: (name: string) => boolean;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  defaultAgentName?: string;
  auditorName?: string;
  interviewerName?: string;
}

/** 人間担当の work の扉(`start_work`・`take_in_work`・完了)が名前の場所に届く材料(ADR 0374 決定2・9): workspace の resolver、準備の fetch の GitHub 身元、
 *  作業台の基点、最初の撮りの確認が引く registry、盤面の固定点。完了は収束を突く(`pollNow`)。 */
export interface HumanWorkDeps {
  db: Db;
  pollNow: () => void;
  agentRegistered?: (name: string) => boolean;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  workspaceEntryAt?: CompletionDeclarationDeps["workspaceEntryAt"];
  githubAuth?: GitHubAuth;
  /** 準備の失敗の Quarantine に添える repo アクセスの修復案内(ADR 0067 決定2)。Absent → 案内を訊かない。 */
  github?: GitHubClient;
  workspacesDir?: string;
  boardState?: BoardState;
  defaultAgentName?: string;
  auditorName?: string;
  interviewerName?: string;
}

/** 人間担当の work の名前の場所: 導出した名前を引く。導けなければ text C1b(子は根の workspace を案内する、ADR 0384 決定1)、registry に
 *  無い名前は pickup と同じく名前の Quarantine を立てて text C1a で拒む。 */
function humanWorkPlace(deps: HumanWorkDeps, task: Task, verb: string, now: Date): WorkspaceConfig {
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  if (!resolve) {
    throw new DomainError(`cannot ${verb}: no workspace can be derived for this task — set ${task.parent_id ? "its root task's" : "its"} workspace with Edit first.`);
  }
  let stopped: string | undefined;
  const named = resolveOrQuarantine(deps.db, resolve, derivedWorkspace(deps.db, task), now, (stop) => (stopped = stop.value ?? undefined));
  if (named) return named;
  throw new DomainError(`cannot ${verb}: workspace ${stopped} is quarantined — answer question ${openQuarantineQuestion(deps.db, "workspace", stopped ?? null)?.id} first.`);
}

function humanWorkPreparation(deps: HumanWorkDeps, now: () => Date): HumanWorkPreparation {
  return {
    githubAuth: deps.githubAuth,
    github: deps.github,
    workspacesBaseDir: resolveWorkspacesBaseDir(deps.workspacesDir),
    now,
    resolveRegistered: deps.resolveWorkspace,
    defaultWorkspaceName: deps.workspace?.name,
    boardState: deps.boardState,
  };
}

/** 書き始めと取り込みが通す task: 人間担当の work。 */
const humanAssignedWork = (task: Task) => task.type === "work" && task.assignee === HUMAN_ACTOR_ID;

/** 人間担当の work の扉ごとの門: 通す task と、拒否の文と、決着の文の動詞。 */
const HUMAN_WORK_GATES = {
  "start work": {
    admits: humanAssignedWork,
    refusal: "only a work task assigned to the human can start work here",
    settled: "started",
  },
  "take in": {
    admits: humanAssignedWork,
    refusal: "only a work task assigned to the human can take work in here",
    settled: "taken in",
  },
  complete: {
    admits: (task: Task) => task.assignee === HUMAN_ACTOR_ID,
    refusal: "only a human-assignee task can be completed here — agents complete via MCP's complete_task",
    settled: "completed",
  },
} as const;

/** 人間担当の work の扉の門を task の今の行に掛け、通れば行を返す —— 準備の await の後にも掛け直す(Edit・cancel は in-flight の鍵を取らない、
 *  ADR 0373 決定8 の鍵は名前の場所の ref を書く回答と操作だけのもの)。`derived` は await の前に読んだ導く名前で、今の行の導く名前がそれと
 *  違えば(その間に Edit で替わった)拒む。 */
function humanWorkGate(db: Db, taskId: string, verb: keyof typeof HUMAN_WORK_GATES, derived?: { name: string | null; place: string }): Task {
  const task = getTask(db, taskId)!;
  const gate = HUMAN_WORK_GATES[verb];
  if (!gate.admits(task)) throw new DomainError(gate.refusal);
  assertUnsettledNotInProgress(task, gate.settled);
  // spec #3273 group H(pin C21): ブランチが失われた H の取り込みと完了は、作り直す `start_work` を案内して拒む
  if (verb !== "start work" && taskBranchLostInForce(db, taskId)) {
    throw new DomainError(lostBranchRefusal(verb, taskBranch(taskId), true));
  }
  // ADR 0421 決定3 / ADR 0301 決定3: 帰り先の無い系譜では書き始めない。登録の床と同じく親の系譜で問い
  // (ADR 0384 決定1)、準備の git より前に拒む。
  const noReturn = verb === "start work" && task.parent_id !== null ? whyNoReturnDestination(db, task.parent_id) : undefined;
  if (noReturn) throw new DomainError(`cannot ${verb}: ${noReturn}.`);
  if (derived && derivedWorkspace(db, task) !== derived.name) {
    throw new DomainError(`cannot ${verb}: this task's workspace changed while the board prepared ${derived.place} — ${verb} again.`);
  }
  return task;
}

const BLOCKING_ROOT_REFUSAL: Record<BlockingRoot["kind"], (root: BlockingRoot) => string> = {
  pr_closed: ({ task_id, pr_number }) =>
    `cannot start work: this task's work returns to the branch of task ${task_id}, whose PR #${pr_number} was closed outside the board, so it would not land. ` +
    `Answer the board's question about the work left under that PR: after \`${CONTINUE_OPTION}\` you can start this task, and \`${DROP_OPTION}\` cancels it with the rest. ` +
    "To stop only this task, cancel it.",
  landing_dropped: (root) =>
    `cannot start work: this task's work returns to the branch of task ${root.task_id}, which a human dropped with ${leftOnGitHub(root)} left as it was, so it would not land. ` +
    `Answer the board's question about the work that appeared under it: after \`${RESUME_OPTION}\` or \`${CONTINUE_OPTION}\`, whichever it offers, you can start this task, and \`${DROP_OPTION}\` cancels it with the rest. ` +
    "To stop only this task, cancel it.",
};

/** ADR 0440 決定1・3: `start_work` の門は、pickup が飛ばすのと同じ述語で塞がれた子も拒む。述語は git を読むので、記録だけの門の後に掛ける。 */
function startWorkGate(deps: HumanWorkDeps, taskId: string, derived?: Parameters<typeof humanWorkGate>[3]): Task {
  const task = humanWorkGate(deps.db, taskId, "start work", derived);
  const blocking = blockingRootOf(deps.db, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace))(task);
  if (blocking) throw new DomainError(BLOCKING_ROOT_REFUSAL[blocking.kind](blocking));
  return task;
}

/** ADR 0374 決定2: 書き始める(`start_work`)—— 人間面だけの、人間担当の work の扉。in-flight の鍵(ADR 0373 決定8)を取り、判定と執行は
 *  `startHumanWork` が持つ。返すのは作業台の在り処。 */
export async function startWorkThroughHumanDoor(deps: HumanWorkDeps, taskId: string, now: () => Date, origin: EventOrigin): Promise<HumanVerbResult<{ path: string }>> {
  const task = getTask(deps.db, taskId);
  if (!task) return { ok: false, failure: { kind: "not_found", error: "task not found" } };
  try {
    startWorkGate(deps, taskId);
    const at = now();
    const named = humanWorkPlace(deps, task, "start work", at);
    // ADR 0453 決定4・5: 完了はここで記録する commit の宣言に照らすので、不正な宣言では書き始めない。2回目以降は最初の commit のまま
    if (!hasStartedWork(deps.db, taskId)) assertUsableDeclaration(named, "start work");
    const derived = { name: derivedWorkspace(deps.db, task), place: named.name };
    const path = await withWorkspaceInFlightKey(deps.db, named.name, () =>
      startHumanWork(deps.db, named, task, { actorId: HUMAN_ACTOR_ID, origin }, humanWorkPreparation(deps, now), () => startWorkGate(deps, taskId, derived)),
    );
    return { ok: true, value: { path } };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, failure: { kind: "domain_error", error: err.message } };
    throw err;
  }
}

/** 取り込みとタスクブランチを持つ H の完了が共有する扉の準備: 名前の場所を引き、in-flight の鍵(ADR 0373 決定8)を取って準備を通し、
 *  最後の await の後に門を掛け直してから、同期区間 `write` に今の行と名前の場所と作業台の基点を渡す。 */
async function throughHumanWorkPlace<T>(
  deps: HumanWorkDeps,
  task: Task,
  verb: "take in" | "complete",
  now: () => Date,
  write: (fresh: Task, named: WorkspaceConfig, base: string) => T,
): Promise<T> {
  const named = humanWorkPlace(deps, task, verb, now());
  const derived = { name: derivedWorkspace(deps.db, task), place: named.name };
  const board = humanWorkPreparation(deps, now);
  return withWorkspaceInFlightKey(deps.db, named.name, async () => {
    await prepareHumanWork(deps.db, named, task, verb, board);
    return write(humanWorkGate(deps.db, task.id, verb, derived), named, board.workspacesBaseDir);
  });
}

/** ADR 0374 決定5: 完了を伴わない取り込み(`take_in_work`)—— 人間面だけの、人間担当の work の扉。準備と in-flight の鍵は `start_work` と
 *  同じ(ADR 0373 決定8)で、判定と執行は `takeInHumanWork` が持つ。タスクブランチの無い H は作業台も無いので、名前の場所に触れる前に
 *  text C8 の作業台の無い拒否で返す。返すのは text C6 —— 取り込んだ後に指示の file を記録できなければ、そう言う文を添える。 */
export async function takeInWorkThroughHumanDoor(deps: HumanWorkDeps, taskId: string, now: () => Date, origin: EventOrigin): Promise<HumanVerbResult<{ message: string }>> {
  const task = getTask(deps.db, taskId);
  if (!task) return { ok: false, failure: { kind: "not_found", error: "task not found" } };
  try {
    humanWorkGate(deps.db, taskId, "take in");
    if (!hasTaskBranch(deps.db, task.id)) throw new DomainError(NO_WORKBENCH);
    const message = await throughHumanWorkPlace(deps, task, "take in", now, (fresh, named, base) => {
      const taken = takeInHumanWork(deps.db, named, fresh, base, { actorId: HUMAN_ACTOR_ID, origin }, now());
      // ADR 0448 決定1: 人間名義の commit は信頼できる書き手
      try {
        orHumanWorkRefusal(named, () => recordHumanTaskInstructions(deps.db, named, fresh.id, now()));
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        // 取り込みは書き終えている —— 拒めば何も起きなかったと読める。完了が同じ file をブランチの切った sha から記録し直す
        return `${taken} But the board could not record the instruction files you changed: ${endSentence(err.message)} Nothing needs taking in again; once that is fixed, completing this task records them.`;
      }
      return taken;
    });
    return { ok: true, value: { message } };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, failure: { kind: "domain_error", error: err.message } };
    throw err;
  }
}

// 欠けた欄は schema でなく完了の検査が拒む —— 2つの扉が同じ文で、欠けを1度に全部名指す
export const humanCompletionInputSchema = z.strictObject({
  conclusion: z.string().optional().describe("The result against the completion criteria. Always required."),
  checked: z.array(z.string()).optional().describe("What the human checked, how, and what came out, one check per entry. At least one is required when the task has a task branch."),
  not_done: z.array(z.string()).optional().describe("What the human did not check, and what the task asked for that is not met, one per entry."),
  // 項目は task ごとの宣言で決まる(ADR 0453 決定4)ので、宣言に無い名前は完了の検査が拒む
  answers: z.record(z.string(), z.string()).optional().describe("The human's answers to the task's items, by item name; the items and their questions are in get_task's items_to_answer, and none of them is required."),
  pr_body: z.string().optional().describe("The description of the pull request the board opens from this root task's branch, in the form of get_task's pr_body_form. Required when get_task has that form and the branch has content to land."),
  review_flag: z.boolean().optional(),
  review_by: z.array(requiredTextSchema).optional(),
  review_tier: z.string().optional(),
});

export type HumanCompletionInput = z.infer<typeof humanCompletionInputSchema>;

/** Shared human-surface completion for human-assignee tasks. ADR 0374 決定1: 動作は「タスクブランチを持つか」で分ける —— 持たなければ
 *  今どおり記録だけを閉じ、持てば in-flight の鍵を取って準備を通し、作業台の取り込みと `done` を `completeHumanWork` に
 *  任せ、収束を突く —— H の merge back は収束の書く先の pass が運ぶ(ADR 0492 決定4)。作業台を残した完了は text C7 を、作業台を消せなかった完了はそう言う文を `notice` に添える。 */
export async function completeThroughHumanDoor(
  deps: HumanWorkDeps,
  taskId: string,
  { review_flag, review_by, review_tier, ...input }: HumanCompletionInput,
  now: () => Date,
  origin: EventOrigin,
): Promise<HumanVerbResult<BoardTask & { notice?: string }>> {
  const task = getTask(deps.db, taskId);
  if (!task) return { ok: false, failure: { kind: "not_found", error: "task not found" } };
  try {
    humanWorkGate(deps.db, taskId, "complete");
    const checkReview = (current: Task) => {
      const designation = checkHumanCompletionReview(deps.db, current, { review_flag, review_by, review_tier });
      assertReviewersKnown(deps.agentRegistered, designation.review_by);
      return designation;
    };
    // ADR 0374 決定15: 準備の fetch や Quarantine より先に指名を検査し、準備を待った後にも現在の値で検査する。
    checkReview(task);
    let notice: string | undefined;
    if (!hasTaskBranch(deps.db, task.id)) {
      // 答えも PR 本文も書かない完了は registry を読まない —— 物理作業は workspace の宣言が壊れていても結論だけで閉じる
      const declared = Object.keys(input.answers ?? {}).length > 0 || input.pr_body !== undefined ? completionDeclarationOf(deps, task) : undefined;
      completeTask(deps.db, task, input, HUMAN_ACTOR_ID, now(), origin, declared?.items, declared?.prBody && "optional");
    } else {
      notice = await throughHumanWorkPlace(deps, task, "complete", now, (fresh, named, base) => {
        const at = now();
        const { items, prBody } = completionDeclarationOf(deps, fresh);
        const records = assertCompletable(deps.db, fresh, input, items, prBody && "optional");
        const designation = checkReview(fresh);
        return completeHumanWork(deps.db, named, fresh, base, { actorId: HUMAN_ACTOR_ID, origin }, at, (forkSource, recordedTip) => {
          // ADR 0448 決定1: 人間名義の commit は信頼できる書き手。ADR 0405 決定1・4: 完了と記録は両方残るか両方残らないか —— 呼び手のここで1つの
          // transaction に包む。ref を読めずに落ちれば完了も書かず、扉が拒む(ADR 0427 決定3)
          deps.db.transaction(() => {
            finishTask(deps.db, fresh, { ...records, fork_source: forkSource, recorded_tip: recordedTip }, HUMAN_ACTOR_ID, at, origin, designation);
            recordHumanTaskInstructions(deps.db, named, fresh.id, at);
          })();
        }, ({ tip, base: protectedTip, repo }) => {
          // ADR 0453 決定6: 着地する中身は、取り込む tip を読んで初めて判じられる
          if (records.pr_body_omitted && hasContentToLand(repo, tip, protectedTip)) throw new DomainError("completion requires: pr_body");
        });
      });
    }
    deps.pollNow();
    const done = presentTask(deps.db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName);
    return { ok: true, value: notice === undefined ? done : { ...done, notice } };
  } catch (err) {
    if (err instanceof DomainError) {
      return { ok: false, failure: { kind: "domain_error", error: err.message } };
    }
    throw err;
  }
}

/** Shared human-surface edit. */
export function editThroughHumanDoor(
  deps: EditThroughHumanDoorDeps,
  taskId: string,
  input: EditTaskInput,
  now: () => Date,
  origin: EventOrigin,
): HumanVerbResult<BoardTask> {
  const task = getTask(deps.db, taskId);
  if (!task) return { ok: false, failure: { kind: "not_found", error: "task not found" } };
  try {
    if (input.assignee) assertAssigneeCanTake(deps, input.assignee, task.type);
    assertReviewersKnown(deps.agentRegistered, input.review_by);
    // 変えられない workspace(子 / issue-backed)は editTask の拒否を先に返す —— 名前を直しても通らない
    if (input.workspace && hasWorkspaceField(task) && task.github_issue_number === null) {
      assertWorkspaceKnown(input.workspace, deps.resolveWorkspace, deps.workspace);
    }
    const at = now();
    // ADR 0492 決定7: 人間担当への付け替えは生きている解き手を倒す —— 走っていれば盤面が同じ行為でその session を終わらせる(ADR 0304 決定1)
    const resolver = input.assignee === HUMAN_ACTOR_ID && !isHumanAssigned(task) ? liveResolverOn(deps.db, `task/${task.id}`) : undefined;
    const edit = () => editTask(deps.db, task, input, at, origin, resolver);
    if (resolver !== undefined && getTask(deps.db, resolver)!.status === "in_progress") writeStopping(deps.db, deps.stopSession, resolver, at, edit);
    else if (input.leave_ci_red && task.pr_number !== null) {
      const pr = task.pr_number;
      // ADR 0516 決定9: 印を付けた同じ transaction で、盤面が追っている CI の赤を止める
      writeStopping(deps.db, deps.stopSession, runningInCiRepairOf(deps.db, task.id), at, (stopped) => deps.db.transaction(() => {
        edit();
        stopCiPursuit(deps.db, task.id, pr, "leave_ci_red", at, stopped);
      })());
      deps.pollNow();
    } else edit();
    if (resolver !== undefined) deps.pollNow();
    return { ok: true, value: presentTask(deps.db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName) };
  } catch (err) {
    if (err instanceof DomainError) {
      return { ok: false, failure: { kind: "domain_error", error: err.message } };
    }
    throw err;
  }
}

/** 人間の停止: task の session を止める手の中で、停止の記録と、渡せば `cancel` を1つの transaction で書く。止められなければ何も書かずに拒む。 */
function stopByHuman(deps: { db: Db; stopSession?: StopSession }, taskId: string, reason: string | undefined, now: Date, origin: EventOrigin, cancel?: () => void): void {
  if (!deps.stopSession) throw new DomainError("session stopping is unavailable");
  const refusal = deps.stopSession(taskId, () => recordHumanStop(deps.db, taskId, reason, now, origin, cancel));
  if (refusal) throw new DomainError(`cannot stop task ${taskId}: ${refusal}`);
}

/** One human stop door: the handle checks the slot before the domain transaction writes. */
export function stopThroughHumanDoor(
  deps: { db: Db; stopSession?: StopSession; defaultAgentName?: string; auditorName?: string; interviewerName?: string },
  taskId: string,
  reason: string | undefined,
  now: () => Date,
  origin: EventOrigin,
): HumanVerbResult<BoardTask> {
  if (!getTask(deps.db, taskId)) return { ok: false, failure: { kind: "not_found", error: "task not found" } };
  try {
    stopByHuman(deps, taskId, reason, now(), origin);
    return { ok: true, value: presentTask(deps.db, { id: taskId }, deps.defaultAgentName, deps.auditorName, deps.interviewerName) };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, failure: { kind: "domain_error", error: err.message } };
    throw err;
  }
}

/** Shared human-surface direct cancel. `discarded` is the done work this cancel discarded (ADR 0271 決定4・5). */
export async function cancelThroughHumanDoor(
  deps: CancelThroughHumanDoorDeps,
  taskId: string,
  reason: string | undefined,
  now: () => Date,
  origin: EventOrigin,
  stopApproval?: string,
): Promise<HumanVerbResult<{ task: BoardTask; discarded: TitledTask[] }>> {
  const task = getTask(deps.db, taskId);
  if (!task) return { ok: false, failure: { kind: "not_found", error: "task not found" } };
  try {
    const at = now();
    // ADR 0492 決定8: 持ち主と一緒に倒れる走っている解き手は、人間の承認なしに盤面が止める
    const falling = stopApproval === undefined ? runningResolverFallingWith(deps.db, [task.id]) : undefined;
    const defaults = humanCancelDefaults(deps);
    // ADR 0525 決定6: cancel の後は根が cancelled で読みが空になるので先に読む。閉じた根の述語は cancel の門と同じ1本。gate にはしない
    const discarded = directCancelDiscards(deps.db, task, defaults.blockingRootOf);
    cancelTaskDirectly(
      deps.db,
      task,
      reason ?? null,
      at,
      defaults,
      origin,
      undefined,
      stopApproval !== undefined
        ? {
            taskId: stopApproval,
            stop: (cancel) => stopByHuman(deps, stopApproval, reason, at, origin, cancel),
          }
        : falling !== undefined
          ? { taskId: falling, stop: (cancel) => writeStopping(deps.db, deps.stopSession, falling, at, cancel) }
          : undefined,
    );
    deps.pollNow();
    return { ok: true, value: { task: presentTask(deps.db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName), discarded } };
  } catch (err) {
    if (err instanceof DomainError) {
      return { ok: false, failure: { ...err.details ?? { kind: "domain_error" }, error: err.message } };
    }
    throw err;
  }
}

/** Shared human-surface retry of a posed Interview root (ADR 0267 決定4): the direct cancel's gates and spread, then a new root.
 *  Returns the new root. */
export function retryInterviewThroughHumanDoor(
  deps: CancelThroughHumanDoorDeps & { taskExecutionCandidates?: TaskExecutionCandidates },
  taskId: string,
  comment: string | undefined,
  now: () => Date,
  origin: EventOrigin,
): HumanVerbResult<BoardTask> {
  const task = getTask(deps.db, taskId);
  if (!task) return { ok: false, failure: { kind: "not_found", error: "task not found" } };
  try {
    const runnable = deps.taskExecutionCandidates && { candidates: deps.taskExecutionCandidates, agentName: deps.defaultAgentName };
    const again = retryInterviewRoot(deps.db, task, comment, now(), humanCancelDefaults(deps), origin, runnable);
    deps.pollNow();
    return { ok: true, value: presentTask(deps.db, again, deps.defaultAgentName, deps.auditorName, deps.interviewerName) };
  } catch (err) {
    if (err instanceof DomainError) {
      return { ok: false, failure: { kind: "domain_error", error: err.message } };
    }
    throw err;
  }
}

/** 回答の応答: 盤面の行と同じ形に、観測で閉じた印を添える(ADR 0265 決定7)。HTTP と管理 MCP の扉がこれを返す。
 *  `notice` は盤面が回答の中で書いたこと(`restore the baseline` が外した値、ADR 0373 決定4)。 */
export type AnsweredTask = BoardTask & SettledMark & { notice?: string };

function presentAnswered(deps: SubmitAnswerDeps, task: Task): AnsweredTask {
  return { ...presentTask(deps.db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName), settled_by_observation: settledByObservation(deps.db, task) };
}

/** ADR 0485 決定2: 取り置きの question への、盤面が checkout を持つ間の答え —— どちらも question を閉じない。「捨てる」は持たなくなったことを
 *  書いてから消す。「取り置きをやり直す」は名前の場所が要る —— Quarantine の間と workspace を外した後は拒む(どちらも名前の場所の側の持ち主が
 *  直す)。名前の場所の側で落ちれば拒み、持ったまま。持たなくなった後に消し損ねれば、閉じる答えが消し直すと言って拒む。 */
async function answerHeldCheckout(deps: SubmitAnswerDeps, question: Task, answer: string, now: () => Date, origin: EventOrigin): Promise<AnsweredTask> {
  const { owner, held, takes } = keptWorkAnswers(deps.db, question);
  if (!held) throw new DomainError(`the board no longer holds the task checkout of task ${owner.id}, so this question takes only "${takes[0]}"`);
  const hidden = (err: unknown) => hideTaskCheckoutLocations(deps.db, owner.id, err instanceof Error ? err.message : String(err));
  let remove: (() => void) | undefined;
  if (answer === HELD_CHECKOUT_ANSWERS[0]) remove = discardHeldCheckout(deps.db, question, now(), origin);
  else {
    const named = taskNamedPlace(deps.db, owner, resolveWorkspaceForAnswer(deps, derivedWorkspace(deps.db, owner), "cannot redo the set-aside without the workspace it keeps into"));
    refuseWhileHeld(deps.db, named.name, "redo the set-aside");
    remove = await withWorkspaceInFlightKey(deps.db, named.name, () => {
      try {
        return redoSetAside(deps.db, named, question, now(), origin);
      } catch (err) {
        throw err instanceof DomainError ? err : new DomainError(hidden(err));
      }
    });
  }
  try {
    remove?.();
  } catch (err) {
    throw new DomainError(`the board no longer holds the task checkout but could not remove it (${hidden(err)}); answering "${keptWorkAnswers(deps.db, question).takes[0]}" removes it again`);
  }
  return presentAnswered(deps, getTask(deps.db, question.id)!);
}

/** ADR 0394 決定3: 回答自身が question を立て直して返す拒否 —— 下の catch が立て直しで閉じた question への「question closed」に読み替えない。 */
class ReraisedRefusal extends DomainError {}

/** ADR 0394 決定2: 立て直しで閉じた question には答えられない。 */
function assertMergeQuestionNotReplaced(db: Db, question: Task): void {
  if (mergeQuestionWasReplaced(db, question)) throw new DomainError("question closed — read the replacement merge question before answering");
}

const quarantineReplacedRefusal = (replacementId: string): string =>
  `question closed — the containment was found broken, so question ${replacementId} replaced it. Read that question and answer it after the repair`;

/** ADR 0537 決定5: 破れの question に替わって閉じた観測不能の question には答えられない。 */
function assertQuarantineNotReplaced(db: Db, question: Task): void {
  const replaced = latestEventOfTask(db, question.id, "quarantine_replaced");
  if (replaced) throw new DomainError(quarantineReplacedRefusal(replaced.payload.replacement_question_id));
}

/** agent の段の提案の approve の前の照合(ADR 0410 決定4): registry を読んで agent の存在だけを確かめる。消えていれば question を stale
 *  (changed null —— pin が名指したものが無い)で閉じて null、読めなければ回答を断る(question は開いたまま)。在れば下げ先の走れる行を
 *  確かめ(spec #916 B)、回答の transaction の書き込みが読む一覧を返す —— transaction の中で registry を読み直さない。 */
function listAgentsOrSettleStale(deps: SubmitAnswerDeps, questionId: string, agent: string, to: Tier, now: () => Date): ListAgents | null {
  const list = deps.agentAdmin?.list;
  if (!list) throw new DomainError("no registry configured — cannot set the agent's default tier");
  let agents: AgentView[];
  try {
    agents = list();
  } catch (err) {
    throw new DomainError(`the registry could not be read to check that agent ${agent} still exists: ${err instanceof Error ? err.message : String(err)}`);
  }
  const found = registryAgentOf(agents, agent);
  if (!found) {
    settleQuestionAsObserved(deps.db, questionId, { kind: "routing_proposal_stale", question_id: questionId, proposal_kind: "routing", changed: null, observed_event_id: null }, now());
    return null;
  }
  assertTierRunnableFor(deps.db, agent, agentViewProviders(found), to);
  return () => agents;
}

/** 回答の入力 schema。HTTP と管理 MCP の両方の扉がこれを使い、扉ごとの食い違いを作らない(issue #1310)。 */
export const answerInputSchema = z.object({
  // one answer per question item, in item order (issue #30) — the domain
  // enforces the length match against the question's own item count so callers
  // get a domain error, not a schema error, on a partial submission
  answers: z.array(requiredTextSchema).min(1),
  // the steering channel for a reject's reason (issue #40) — optional here;
  // which answers require it is the domain gate's call (ADR 0179). A blank one
  // is folded to "no comment" by submitAnswer (issue #1310); any other is
  // carried through verbatim onto the question_answered event
  comment: z.string().optional(),
  // routing の提案の approve に添える修正値(ADR 0150 決定2)。形は提案の種別ごとなので、検査は submitAnswer が持つ
  amendment: z.record(z.string(), z.unknown()).optional(),
  // 打ち切りが倒す範囲で走っている task の id —— その session を止める人間の承認。直接 cancel と同じ(ADR 0304 / ADR 0555 決定5)
  stop_approval: requiredTextSchema.optional(),
});

/**
 * question への人間回答を実行する正準の application seam。
 * WebUI と管理 MCP は transport の違いだけを持ち、この副作用列を共有する。
 * `now` は snapshot ではなく provider — 外部副作用の await 後に都度読むことで、
 * 抽出前と同じ event / DB timestamp の順序を保つ。
 */
export async function submitAnswer(
  deps: SubmitAnswerDeps,
  task: Task,
  answers: string[],
  comment: string | undefined,
  now: () => Date,
  origin: EventOrigin,
  openTriage = false,
  amendment?: unknown,
  stopApproval?: string,
): Promise<AnsweredTask> {
  // 空・空白だけの comment は「comment なし」に畳む(issue #1310)。空白でない comment は手を加えない。以降はこの値だけを見る
  if (comment === undefined || whyBlank(comment)) comment = undefined;
  // Every special-case side effect below must come after this validation.
  // Otherwise a malformed answer can retry promotion, inspect/merge a PR, or
  // verify quarantine before answerQuestion eventually rejects the payload.
  if (task.status !== "todo") {
    assertMergeQuestionNotReplaced(deps.db, task);
    assertQuarantineNotReplaced(deps.db, task);
  }
  answers = assertAnswerable(task, answers, comment);
  // 提案は段を id で持つ。修正値・書き込みは名前で喋るので、いまの名前に引いた形で読む(issue #1436)
  const kind = questionKindOf(task);
  const dropping = kind.kind === "pr_promotion_retry" && answers[0] === DROP_OPTION;
  const continuing = kind.kind === "pr_promotion_retry" && (answers[0] === CONTINUE_OPTION || answers[0] === RESUME_OPTION);
  if (stopApproval !== undefined && !dropping) throw new DomainError(`only the answer "${DROP_OPTION}" takes a stop approval`);
  if (kind.kind === "kept_work") {
    // ADR 0485 決定2: 盤面が checkout を持つ間の答えは question を閉じない —— 理由の comment も修正値も受けない(黙って捨てない)
    if ((HELD_CHECKOUT_ANSWERS as readonly string[]).includes(answers[0]!)) {
      if (comment !== undefined || amendment !== undefined) throw new DomainError(`"${answers[0]}" takes no comment and no amendment`);
      return answerHeldCheckout(deps, task, answers[0]!, now, origin);
    }
    // 閉じる前に、持たなくなって残っている checkout を消し直す —— 消せなければ閉じない
    if (!keptWorkAnswers(deps.db, task).held) {
      try {
        removeUnheldCheckout(deps.db, task);
      } catch (err) {
        throw new DomainError(`the board could not remove the task checkout it no longer holds: ${hideTaskCheckoutLocations(deps.db, task.parent_id, err instanceof Error ? err.message : String(err))}`);
      }
    }
  }
  const proposal = kind.kind === "proposal" ? proposalTierNames(deps.db, kind.proposal) : null;
  // 修正値は approve だけが種別ごとの schema で受ける(ADR 0150 決定2・ADR 0152 決定2)。昇格 / 降格・candidate を持たない memory の提案(invalidate・既存の後継の consolidate)・reject の修正値も黙って捨てず断る
  let amended: ProposalAmendment | undefined;
  if (amendment !== undefined) {
    if (answers[0] === "approve" && proposal?.kind === "routing" && proposal.op === "row") amended = parseRoutingRowChange(tierNames(deps.db), amendment);
    else if (answers[0] === "approve" && proposal?.kind === "routing" && proposal.op === "add_tier") amended = parseAddTierAmendment(amendment);
    else if (answers[0] === "approve" && proposal?.kind === "routing" && proposal.op === "tier_description") amended = { description: parseTierDescriptionAmendment(amendment) };
    else if (answers[0] === "approve" && proposal?.kind === "routing" && proposal.op === "interview") amended = parseInterviewAmendment(proposal, amendment);
    else if (answers[0] === "approve" && proposal?.kind === "routing" && proposal.op === "agent_tier") amended = { to: parseAgentTierAmendment(tierNames(deps.db), proposal, amendment) };
    else if (answers[0] === "approve" && proposal?.kind === "memory" && "candidate_id" in proposal) amended = parseMemoryAmendment(amendment);
    else throw new DomainError("only an approve answer to a routing row, add-tier, tier description, Interview, agent tier, or memory proposal with a candidate takes an amendment");
  }
  // agent の段の提案の下げ先(修正値があればそれ)—— 承認前の照合と回答の transaction の書き込みが同じ値を読む
  const agentTierTo = proposal?.kind === "routing" && proposal.op === "agent_tier" ? ((amended as { to: Tier } | undefined)?.to ?? proposal.to) : undefined;
  // approve は「これを注入する」宣言 —— candidate の宛先(修正値があればそれ)と scope が解決できなければ、付け替えるか reject する(ADR 0173 決定2)。
  // 移された candidate は複製の scope で見る(ADR 0162 決定6)
  if (answers[0] === "approve" && proposal?.kind === "memory" && "candidate_id" in proposal) {
    const named = movedTail(deps.db, proposal.candidate_id);
    assertMemoryReferencesKnown(deps, { addressee: amended && "addressee" in amended ? amended.addressee : named.addressee, workspace: named.scope });
  }

  const mark: { release: (() => void) | null } = { release: null };
  let endAnswer: (() => void) | undefined;
  let notice: string | undefined;
  // 回答の書き込みと同じ transaction で撃つ Quarantine の受理の段(ADR 0385 決定3・6)
  let withAnswer: ((questionId: string, stopped?: string) => void) | undefined;
  // 同じ transaction で、question を閉じた後に撃つ段(閉じる前の完了は未完了の子として拒まれる)と、commit の後に撃つ外への書き込み
  let afterAnswer: (() => void) | undefined;
  let afterCommit: (() => void) | undefined;
  // agent の段の提案の approve が回答の transaction で書く registry の一覧(ADR 0410 決定4)
  let approvedAgents: ListAgents | undefined;
  // 着地の回答が根に刻む事実 —— 回答と同じトランザクションで刻む(PR の merge は ADR 0265 決定1、ローカル着地の merge と hold は ADR 0289 決定1・3、
  // 断る回答は ADR 0394 決定5)。merge も断りも選択肢が名指す行為なので、どれも回答した人間の名義(ADR 0400 決定1・3)
  let rootRecord: { root: string; payload: TaskScopedPayload } | undefined;
  // 続ける答えが、打ち切りを終わらせるか(ADR 0555 決定6)
  let resumed = false;
  /** 運ばれないと言う文(ADR 0504 決定3)のためだけの解決 —— 解けない・registry を読めないときは undefined。 */
  const resolvedOrUndefined = (workspace: string | null): WorkspaceConfig | undefined => {
    try {
      return buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)?.(workspace);
    } catch {
      return undefined;
    }
  };
  const registerTrustedChildren = () => registerChildrenOfTrustedInstructions(deps.db, task.id, (files) => pendingInstructionsTrusted(deps.db, files), deps, now(), origin);
  const lockInstructionWorkspace = (workspace: string) => {
    const named = resolveWorkspaceForAnswer(deps, workspace, "cannot settle the instruction files");
    // 名前の場所の ref を書く回答なので、人間担当の work の扉と同じく Quarantine の間は拒む
    refuseWhileHeld(deps.db, named.name, "settle the instruction files");
    mark.release = takeWorkspaceInFlightKey(deps.db, named.name);
    if (!mark.release) throw new DomainError(`another answer or operation for workspace ${named.name} is being checked — try again once it has finished.`);
    return named;
  };
  try {
    // 回答を記録する前に済ませる種類ごとの副作用。種類は1つなので順は互いに独立
    switch (kind.kind) {
      case "pr_promotion_retry": {
        // 下の収束か PR の探索を待つ間に、tick と走査が question を観測で閉じないように(ADR 0549 決定4)
        endAnswer = deps.landing.beginAnswer(task.id);
        const pair = catchUpPairOf(deps.db, task.id);
        if (pair) {
          // この告知は workspace が解けたときだけ読む。打ち切りは workspace を要らず、断念も、番号が無く出元 repo の記録がある根が PR を探せずに
          // 拒まれる(ADR 0431 決定3)ほかは、解けなくても進む
          const named = resolvedOrUndefined(task.workspace);
          if (named) notice = notCarriedNotice(deps.db, named, pair, now, true);
          if (notice) break;
        }
        if (answers[0] === PR_PROMOTION_FAILURE_OPTIONS[0]) {
          // ADR 0119 決定2: 拒まれた retry も poll を撃つ —— 収束が回答の中で立てた解き手(ADR 0482 決定10)の登録は pickup の契機
          const verdict = await answerThroughConvergence(deps.db, deps.landing, task.id, origin, kind.task_id, kind.left_behind).catch((err: unknown) => {
            deps.pollNow();
            // ADR 0288 決定4: 待つ間に閉じた question への回答は、収束の verdict でなく閉じた理由で応える
            if (getTask(deps.db, task.id)?.status === "todo") throw err;
            if (err instanceof ConvergenceRefusal) notice = err.notice;
            throw new QuestionClosedError();
          });
          notice = verdict?.notice;
        } else if (dropping || continuing) {
          const root = kind.task_id;
          // ADR 0555 決定3: 残った task の cancel は戻せず、merge された根に2つ目の PR は要らないので、merge されていないと読めてから受ける。ここから回答の commit まで
          // await を挟まない
          if (await deps.landing.observeMergeBeforeAnswer(task, { continuing })) {
            return {
              ...presentAnswered(deps, task),
              notice: `PR #${getTask(deps.db, root)!.pr_number} is already merged, so ${continuing ? "this answer was not carried out" : "this work was not dropped and nothing was cancelled"}. The board closed this question; what is left lands on its own.`,
            };
          }
          if (getTask(deps.db, task.id)!.status !== "todo") throw new QuestionClosedError();
          // 無人 merge の tick は await をまたいで処理中の印を持つ。印がある間に終えると、キューの行の取り下げ(ADR 0399 決定6)が執行中の merge と競る
          const refusal = inFlightRefusalOf(deps.db, deps.landing, [root]);
          if (refusal) throw new DomainError(refusal);
          const { pr_number, workspace: rootWorkspace } = getTask(deps.db, root)!;
          resumed = continuing && landingDropped(deps.db, root);
          // 打ち切りが断るのは、question が立った時でなく答えた時の内容の全部 —— その間に完了した内容だけで問い直さない(ADR 0555 決定6、ADR 0394 決定5 の例外)
          const tip = continuing ? null : questionTip(root, resolvedOrUndefined(rootWorkspace));
          // 回答と同じ transaction で: 続けるなら、前の PR の記録を終わらせて PR を持たない根に戻す(ADR 0555 決定3)。打ち切るなら、根の下の未決着の task の cancel と、
          // キューの行と開いた着地の question の後始末(ADR 0555 決定5 / ADR 0399 決定6)
          withAnswer = continuing ? (questionId) => {
            rootRecord = { root, payload: { kind: "landing_continued", question_id: questionId, pr_number } };
            forgetPrNumber(deps.db, root);
          } : (questionId, stopped) => {
            dropUnsettledUnder(deps.db, root, questionId, now(), origin, stopped);
            const closed = retireLandingDecisions(deps.db, root, now(), { answering: questionId });
            rootRecord = { root, payload: { ...landingDeclined(questionId, { ...kind, tip }), closed_question_ids: closed, dropped: true } };
          };
        } else {
          const root = kind.task_id;
          // ADR 0431 決定5: question を立てたときの組でなく、答える時点の根で判じる。workspace を解けなければ食い違いは読めないので、ここでは
          // 拒まない —— 番号が無く出元 repo の記録がある根は、下の探索が落ちて拒まれる(決定3)
          const assertAbandonOffered = () => {
            const named = resolvedOrUndefined(task.workspace);
            const mismatch = named && declaredRepoDisagreement(deps.db, root, named);
            if (promotionFailureOptions(deps.db, root, mismatch !== undefined).includes(PR_PROMOTION_FAILURE_OPTIONS[1])) return;
            const pr = rootPrOutcome(deps.db, root)?.state === "MERGED" ? `the PR of task ${root} is already merged` : `task ${root} may have an open PR on GitHub`;
            throw new DomainError(
              mismatch === undefined
                ? `cannot abandon promotion: ${pr}. Answer \`retry\` and the board finishes its landing.`
                : `cannot abandon promotion: ${pr}, and ${mismatch} Answer \`retry\` once the workspace declares the recorded repo again.`,
            );
          };
          assertAbandonOffered();
          // ADR 0225 の Status 追記: 受けると、断念したと記録した PR が merge されるか push される。ここから回答の commit まで、番号のある根では await を挟まない
          if (deps.landing.refusesAbandon(root)) throw new DomainError(inFlightRefusalOf(deps.db, deps.landing, [root])!);
          const record = rootPrRecord(deps.db, root);
          if (record !== "recorded") {
            // 番号の無い根の印は回答の commit まで持つ —— 印を持つ収束は PR を作る途中でありえ、下の探索の間に収束が PR を作れば探した答えが古くなる
            // (ADR 0236 決定2)
            mark.release = deps.landing.takeInFlightMark(root);
            if (!mark.release) throw new DomainError(inFlightRefusalOf(deps.db, deps.landing, [root])!);
          }
          // ADR 0431 決定3: PR を持ちうる根の断念は、探して無いと確かめたときだけ受ける。番号のある根は探さない
          if (record === "possible") {
            const found = await deps.landing.findPrOf(root).catch((err: unknown) => {
              throw new DomainError(
                `cannot abandon promotion: the board pushed ${taskBranch(root)} but could not check whether it has a PR on GitHub — ` +
                  `${(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")}. Answer \`retry\`, or \`abandon promotion\` again once the check can succeed.`,
              );
            });
            if (found) {
              throw new DomainError(
                `cannot abandon promotion: ${taskBranch(root)} has PR #${found.number} on GitHub (${found.state.toLowerCase()}), which the board has not recorded. ` +
                  "Answer `retry` instead.",
              );
            }
            assertAbandonOffered();
          }
          // ADR 0225 の Status 追記: 断念は根への判断なので、同じ根の開いている他の昇格失敗の question も回答と同じ transaction で閉じる
          withAnswer = (questionId) => {
            const others = openPrPromotionQuestionIds(deps.db, root).filter((id) => id !== questionId);
            for (const id of others) settleQuestionAsObserved(deps.db, id, null, now());
            rootRecord = { root, payload: { ...landingDeclined(questionId, kind), closed_question_ids: others } };
          };
        }
        break;
      }
      case "local_merge":
        if (answers[0] === MERGE_QUESTION_OPTIONS[0]) {
          assertLandingAllowed(deps.db, kind.task_id);
          const mergeWorkspace = resolveWorkspaceForAnswer(
            deps,
            task.workspace,
            "cannot land the task branch",
          );
          assertLandingRefs(deps.db, mergeWorkspace, deps.resolveWorkspace, deps.boardState, now());
          // ADR 0289 決定2: 積み残しは PR の回答と同じ問いで、比べる相手はローカルのタスクブランチ —— 盤面が書く値なので履歴で読む(ADR 0507 決定1)。
          // 同期で読み、merge の実行まで await を挟まない(ADR 0288 決定2)。比べられなければ積み残し
          const branch = taskBranch(kind.task_id);
          let left: string[];
          try {
            left = contentLeftBehindLocally(deps.db, mergeWorkspace, kind.task_id, branch, "board");
          } catch (err) {
            throw new DomainError(
              `cannot merge: could not compare the task branch ${branch} with the task's content — ` +
                (err instanceof Error ? err.message : String(err)),
            );
          }
          if (left.length > 0) throw new DomainError(leftBehindRefusal(deps.db, mergeWorkspace, kind.task_id, `the task branch ${branch}`, left));
          // ADR 0482 決定10: conflict は回答を拒んで解き手を立てる。ADR 0405 決定3(a): 解き手の登録は回答が commit されなくても真の事実で、
          // 回答の transaction の外に置く —— 拒まれた回答の後も生きている受け手
          const raiseResolver = (conflicted: ConflictedPath[]) => {
            const outcome = raiseRootResolver(deps.db, getTask(deps.db, kind.task_id)!, mergeWorkspace, conflicted, now(), deps);
            // ADR 0119 決定2: 解き手の登録は pickup の契機 —— 拒む回答も poll を撃つ
            if (outcome === "resolver raised") deps.pollNow();
            return outcome;
          };
          try {
            // ADR 0371 決定4 / ADR 0373 決定8: 同時の回答は旧値の CAS で守る —— `merge` は in-flight の守りの対象ではない
            const { landed, kept } = mergeTaskToProtected(deps.db, mergeWorkspace, kind.task_id, {
              workbenchBase: resolveWorkspacesBaseDir(deps.workspacesDir),
              answerer: { actorId: HUMAN_ACTOR_ID, origin },
              now,
            }, raiseResolver);
            rootRecord = { root: kind.task_id, payload: { kind: "local_merge_executed", sha: landed } };
            notice = kept;
          } catch (err) {
            refuseProtectedBranchWrite(deps.db, mergeWorkspace.name, err, now());
          }
        } else {
          // ADR 0401 決定4: 履歴で保護ブランチに載ったと分かる内容にだけ断念を刻まない。ADR 0289 Status 追記 / ADR 0370 決定1: それ以外の
          // hold は拒まない —— workspace が引けない・git が読めないときも刻む。ADR 0401 帰結: task のブランチが無ければ含まれていると読まない。
          // ADR 0401 追記(#3647): 判定するのは断る値と同じ問うた tip —— 死の後にタスクブランチだけが先へ進みうる。tip の無い question
          // (ADR 0403 決定1)は今のタスクブランチで判定する
          const branch = taskBranch(kind.task_id);
          const judged =
            kind.tip === null
              ? { tip: `refs/heads/${branch}`, subject: branch }
              : { tip: kind.tip, subject: `${kind.tip}, the tip of ${branch} this question asked about,` };
          let landedOn: string | undefined;
          try {
            const holdWorkspace = resolveWorkspaceForAnswer(deps, task.workspace, "cannot tell whether the task branch has landed");
            if (localLandingCommit(holdWorkspace, kind.task_id, judged.tip) !== undefined) landedOn = protectedBranch(holdWorkspace);
          } catch {}
          if (landedOn !== undefined) {
            throw new DomainError(`cannot hold: ${judged.subject} has already landed on ${landedOn} — answer \`merge\` to record the landing.`);
          }
          // ADR 0289 決定3 / ADR 0394 決定5: hold が断るのは question が問うた時点の内容
          rootRecord = { root: kind.task_id, payload: landingDeclined(task.id, kind) };
        }
        break;
      case "pr_merge": {
        // 下の PR の読みを待つ間に、走査が question を閉じて PR をキューに戻さないように、最初の await より前に
        endAnswer = deps.landing.beginAnswer(task.id);
        const mergePr = kind.pr;
        const merging = answers[0] === MERGE_QUESTION_OPTIONS[0];
        // ADR 0079 決定3 / ADR 0229 決定4 のバックストップ。回答の値に依らず、かつ CI ゲートより**先**に
        // 走る — merge 済み・閉じた PR は CI が赤/pending でも観測決着に到達しなければならず、
        // 「hold」の回答も決定として記録されてはならない(誰も決めていない)。workspace が引けない・
        // 網が届かないなど同じ repo の PR を読めなければ、merge も hold も拒む(ADR 0265 決定4)。観測決着の書き込みの
        // 失敗も落とさず投げる —— どちらも回答は失敗し question は開いたまま。
        const observed = await deps.landing.observePullRequestOutcome(task).catch((error) => {
          // ADR 0399 決定3 / ADR 0394 決定5: 食い違う repo を読まず、hold は問うた内容を断る。
          if (!merging && error instanceof DeclaredRepoMismatchError) return false;
          throw error;
        });
        if (getTask(deps.db, task.id)?.status !== "todo") assertMergeQuestionNotReplaced(deps.db, task);
        if (observed) return presentAnswered(deps, task);
        const beingMerged = prInFlightRefusal(mergePr);
        // ADR 0288 決定2(印の後): 盤面が merge 中の PR の merge question は、値に依らずどの回答も拒む
        if (deps.landing.isMarked(kind.task_id)) throw new DomainError(beingMerged);
        if (merging) {
          const assertQuestionOpen = () => {
            if (getTask(deps.db, task.id)!.status !== "todo") throw new QuestionClosedError();
          };
          assertLandingAllowed(deps.db, kind.task_id);
          if (!deps.github) {
            throw new DomainError("no GitHub/workspace configured — cannot check CI or merge");
          }
          const workspace = resolveWorkspaceForAnswer(
            deps,
            task.workspace,
            "cannot check CI or merge",
            "GitHub/workspace",
          );
          // ADR 0242 決定1: 読んだ head と同じ head で積み残し・CI・merge を通す —— 内容が落ちた head は寄り道の後にもう一度読む(ADR 0394 決定3)
          const mergeWorkspace = landingEntrance(deps.db, workspace, kind.task_id, now, deps.resolveWorkspace);
          const assertMergeRepo = () => {
            workspaceNetworkDestination(mergeWorkspace);
          };
          const github = deps.github;
          // 比べられなかった head の拒否文(ADR 0242 決定3、#1854)
          const couldNotCompare = (head: string, err: unknown) =>
            `cannot merge: could not compare PR #${mergePr}'s head ${head} with the task's content — ${err instanceof Error ? err.message : String(err)}`;
          // ADR 0229 決定4: 最初の確かめの後に決着した PR も同じ形で決着させる。応答は下の `QuestionClosedError` の枝が返す —— 待つ間に別の回答が
          // 閉じた question なら、書かずに拒む(ADR 0288 決定4)
          const settleUnlessOpen = (read: PrStateRead) => {
            if (read.state === "OPEN") return;
            assertQuestionOpen();
            deps.landing.settleReadOutcome(task, read);
            throw new QuestionClosedError();
          };
          // spec #3273 text A10: push の後の拒否は、取り込みと push が済んだことを言う
          let pushed = "";
          const refuse = (message: string) => new DomainError(withNotice(`${pushed}${message}`, notice));
          const readAndCompare = async () => {
            const lastPushed = lastPushedHead(deps.db, kind.task_id);
            assertMergeRepo();
            const pr = await github.readPullRequest({ workspace: mergeWorkspace, number: mergePr });
            assertMergeRepo();
            // ADR 0242 決定3: 比べられなければ積み残し —— 拒否文は「運んでいる途中」でなく、比べられなかった事実と理由を言う(#1854)
            if (pr.state === "unreadable") {
              throw new DomainError(`cannot merge: could not read PR #${mergePr}, so its head could not be compared with the task's content`);
            }
            // 読んだ後の同期区間で、印・決着・push の記録の順に見る。印があれば、決着は印を持つ経路が書くので答え直させる(ADR 0236 決定3)。決着した PR は
            // head を判定しないので、読む間に push が記録されていても決着させる。開いた PR は、読む間に収束が push を記録していれば判定せずに答え直させる ——
            // 収束の push の前後の head を、盤面の push していない head とも書き換えとも読まない(ADR 0387 決定4)
            if (deps.landing.isMarked(kind.task_id)) throw new DomainError(beingMerged);
            settleUnlessOpen(pr);
            if (lastPushedHead(deps.db, kind.task_id) !== lastPushed) throw new DomainError(beingMerged);
            if (prHeadOrigin(deps.db, kind.task_id, pr.head, lastPushed, now()).kind === "lagging") {
              throw refuse(`GitHub has not yet reflected the board's last push to PR #${mergePr}. Wait a little and answer \`merge\` again.`);
            }
            // 記録に無い head は拒否より前に刻む —— escalate の PR はキューの行を持たないので、起点はここで残す(ADR 0231 決定4)
            observePrHead(deps.db, kind.task_id, mergePr, pr.head, now());
            // ADR 0231 決定3: 積み残しは門の検査と同じ時点で、門とは別に読む
            const content = await checkPrMergeContent(
              deps.db, mergeWorkspace, kind.task_id, { ...pr, number: mergePr, lastPushed },
              {
                auth: deps.githubAuth,
                fetchProtectedBase: true,
                now,
                compareRefs: () => {
                  // ADR 0288 決定4: 待つ間に観測で閉じた回答は、比較で止める前に決着を返す。
                  assertQuestionOpen();
                  assertLandingRefs(deps.db, mergeWorkspace, deps.resolveWorkspace, deps.boardState, now());
                },
              },
            ).catch((err) => {
              if (err instanceof WorkspaceRepoMismatchError || err instanceof LandingRefCheckError || err instanceof QuestionClosedError) throw err;
              // ADR 0419 決定2: 待つ間の repo の食い違いは、この読み直しが投げる
              assertMergeRepo();
              throw new DomainError(couldNotCompare(pr.head, err));
            });
            return { pr, ...content };
          };
          let { pr, left, head } = await readAndCompare();
          assertQuestionOpen();
          const refuseIfLeftBehind = (carried: string[]) => {
            if (carried.length > 0) throw refuse(leftBehindRefusal(deps.db, mergeWorkspace, kind.task_id, `PR #${mergePr}`, carried));
          };
          // ADR 0394 決定3: question が問うていない外の部分は、書き手で立て直して拒む。question が開いていると読んだ同期区間で立て直すので、
          // 同時に走るもう一方の回答は question closed で拒まれる(ADR 0387 Status 追記 (1) を記録を足さずに保つ)
          const refuseUnasked = (origin: Exclude<ResolvedPrHeadOrigin, { kind: "pushed" }>) => {
            // ADR 0288 決定2(印の後): 比べる await の間に別の回答が印を取って merge していれば、その question を取り下げない
            if (deps.landing.isMarked(kind.task_id)) return new DomainError(beingMerged);
            const root = getTask(deps.db, kind.task_id)!;
            const refusal = refuseUnaskedHead(
              deps.db, mergeWorkspace, resolveWorkspacesBaseDir(deps.workspacesDir), root,
              {
                pr: { ...pr, number: mergePr }, origin, answeredQuestion: task.id, ciRed: pr.ci === "failure",
                pathReview: deps.landing.reviewMergePaths(mergeWorkspace, root, pr),
              }, now(),
            );
            return new ReraisedRefusal(withNotice(`${pushed}${refusal}`, notice));
          };
          if (head.kind !== "pushed" && !(kind.outside?.kind === head.kind && kind.outside.sha === pr.head)) throw refuseUnasked(head);
          if (head.kind === "rewritten") {
            // ADR 0376 決定7・8 / ADR 0371 決定10: 外の push が head から落とした内容は、最初の `merge` が作業台を開いて拒まれ、次の `merge` が
            // 取り込み → 追いつき → push を収束で通す —— 昇格失敗 question を名指して返さない(#3250 の loop)
            const root = await answerThroughConvergence(deps.db, deps.landing, task.id, origin, kind.task_id);
            notice = root?.notice;
            pushed = `${root?.takenIn ? "took your merge in and pushed" : "pushed"} ${taskBranch(kind.task_id)}; `;
            ({ pr, left, head } = await readAndCompare());
            assertQuestionOpen();
            // ADR 0394 決定3: 寄り道の後は外の部分が無しのときだけ通す —— 同じ書き換えへ戻されても拒む(#3485)
            if (head.kind !== "pushed") throw refuseUnasked(head);
          }
          refuseIfLeftBehind(left);
          // ADR 0227 決定2・3: check 未報告は猶予の間だけ pending と同じに拒み、過ぎれば回答の中の人間の判断で通す
          if (pr.ci === "unreported" && !unreportedCiGraceElapsed(deps.db, kind.task_id, pr.head, now())) {
            throw refuse(
              `CI checks on PR #${mergePr} have not reported yet — answer again once they report, or ` +
                `${UNREPORTED_CI_GRACE_TEXT} after ${UNREPORTED_CI_GRACE_ORIGIN_TEXT}`,
            );
          }
          if (pr.ci !== "success" && pr.ci !== "unreported") {
            throw refuse(`CI is not green yet (status: ${pr.ci}) — cannot merge`);
          }
          // ADR 0236 決定2・3: 印は merge の準備の待ちの前に同期で取り、取れなければ拒む(question は開いたまま)。待ちの間も印を持つので、
          // 収束はその間に push も question の立て直しもしない(ADR 0394 決定2 の書き手 / ADR 0288 決定2 の印の後)。merge する回答は
          // この関数が返るまで印を持つ —— 決着(回答と pr_merged)を書いた後に await は無い。印は finally が放す。組が古ければ走らせ直しの前に放す(下)
          mark.release = deps.landing.takeInFlightMark(kind.task_id);
          if (!mark.release) throw new DomainError(beingMerged);
          // External merge precedes the persisted answer. Failure leaves the question open.
          // 失敗の理由の文。それ自身が止まりである失敗(覚えた repo の食い違い、版の門の拒否 —— ADR 0402 決定3、ref の比較、閉じた question)は投げ直し、
          // 根の記録の食い違いは宣言の読み直しが投げる(ADR 0419 決定2)
          const failureText = (err: unknown): string => {
            if (
              err instanceof WorkspaceRepoMismatchError || err instanceof GhVersionError ||
              err instanceof LandingRefCheckError || err instanceof QuestionClosedError
            ) throw err;
            assertMergeRepo();
            return (err instanceof Error ? err.message : String(err)).replace(/\.$/, "");
          };
          // ADR 0229 決定2: CI を読んでから merge するまでに決着しうるので、拒むか走らせ直す前に読み直す。根の印は自分が持つので、決着は自分で書く
          // (ADR 0236 決定3)。読み直せなければ、開いている PR と同じに進む
          const settleIfDecided = async () => {
            const after = await github.getPullRequestState({ workspace: mergeWorkspace, number: mergePr }).catch(() => undefined);
            assertMergeRepo();
            if (after) settleUnlessOpen(after);
          };
          // CI を読んだ head に固定する(ADR 0231 決定1)。失敗は文面で分けず DomainError に包む
          const mergeFailed = async (err: unknown): Promise<never> => {
            const failure = failureText(err);
            await settleIfDecided();
            throw refuse(`merging PR #${mergePr} failed: ${failure}.${conflictedPrRoute(mergePr, mergeWorkspace, pr.headRef)}`);
          };
          const assertReferencesShown = (previous?: MergeReferenceCheck) => {
            const approval = checkMergeReferenceApproval(deps.db, mergeWorkspace, task, {
              pr: { ...pr, number: mergePr }, origin: head, now, previous,
              beforeReplacement: () => {
                assertQuestionOpen();
                assertLandingAllowed(deps.db, kind.task_id);
                assertLandingRefs(deps.db, mergeWorkspace, deps.resolveWorkspace, deps.boardState, now());
              },
              reviewPaths: (root) => deps.landing.reviewMergePaths(mergeWorkspace, root, pr),
            });
            if (approval.kind === "unreadable") {
              throw refuse(`cannot merge: could not inspect PR #${mergePr}'s head ${pr.head} for unwrapped GitHub references in its commits`);
            }
            if (approval.kind === "replacement") {
              throw new ReraisedRefusal(withNotice(`${pushed}PR #${mergePr} contains unwrapped GitHub references in its commits. See question ${approval.id} and answer \`merge\` there to merge it.`, notice));
            }
            return approval.inspected;
          };
          const inspected = assertReferencesShown();
          // ADR 0529 決定5: CI の試した組が古ければ回答を拒み、question を開いたまま走らせ直す。ADR 0227 決定3: 猶予を過ぎた `unreported` は確かめない ——
          // 固定する組が無く、回答の中の人間の判断で通す
          if (pr.ci === "success") {
            const compareRefs = () => {
              assertQuestionOpen();
              assertLandingRefs(deps.db, mergeWorkspace, deps.resolveWorkspace, deps.boardState, now());
            };
            const pair = await staleCiPair(
              { db: deps.db, github, workspace: mergeWorkspace, auth: deps.githubAuth, now, compareRefs }, pr, { prNumber: mergePr, trigger: "answer" },
            ).catch(async (err: unknown): Promise<never> => {
              const failure = failureText(err);
              await settleIfDecided();
              throw refuse(`cannot merge: could not read whether PR #${mergePr}'s CI tested the current tip of ${protectedBranch(mergeWorkspace)} — ${failure}. Answer \`merge\` again.`);
            });
            if (pair) {
              // 外の merge はそれ自身が保護ブランチを進める
              await settleIfDecided();
              compareRefs();
              assertLandingAllowed(deps.db, kind.task_id);
              const advanced = `The protected branch ${protectedBranch(mergeWorkspace)} advanced, so PR #${mergePr}'s green CI does not cover what would merge.`;
              const ownMerge = `To move on, ${ownMergeRoute(mergeWorkspace, pr.headRef)}`;
              // ADR 0482 決定4: 外の head には盤面が push しないので、走らせ直しは始まらない
              if (head.kind !== "pushed") throw refuse(`${advanced} The board does not push to a head that holds commits it did not push. ${ownMerge}`);
              // 収束の push が根の印を取る(ADR 0387 決定4)ので、突く前に放す
              mark.release();
              mark.release = null;
              const verdicts = await deps.landing.converge({ staleAnswer: { root: kind.task_id, pair } });
              // ADR 0119 決定2: 収束が立てた解き手(ADR 0482 決定10)の登録は pickup の契機 —— 拒む回答も poll を撃つ
              deps.pollNow();
              if (lastPushedHead(deps.db, kind.task_id) !== pr.head) {
                throw refuse(`${advanced} The board merged that branch into the PR and is retesting it. Answer \`merge\` again once CI is green.`);
              }
              throw refuse(`${advanced} ${retestStop(deps.db, kind.task_id, verdicts.find(({ taskId }) => taskId === kind.task_id)?.verdict, ownMerge)}`);
            }
          }
          const issueNumber = getTask(deps.db, kind.task_id)!.github_issue_number;
          const merge = await github.prepareMerge({ workspace: mergeWorkspace, number: mergePr, issueNumber }).catch(mergeFailed);
          // ADR 0288 決定2 / ADR 0330 決定1・4: 上の await の間の変化は、gh を撃つ同期区間のこの1箇所で読む —— question・
          // 着地の門・出元 repo・ref(ADR 0370 決定1)・積み残し(ADR 0231 決定3 / ADR 0242 決定3、比べられなければ積み残し)
          await actIfGateOpen(() => {
            assertQuestionOpen();
            assertLandingAllowed(deps.db, kind.task_id);
            assertLandingRefs(deps.db, mergeWorkspace, deps.resolveWorkspace, deps.boardState, now());
            let leftNow: string[];
            try {
              leftNow = contentLeftBehindLocally(deps.db, mergeWorkspace, kind.task_id, pr.head, "outside");
            } catch (err) {
              throw refuse(couldNotCompare(pr.head, err));
            }
            refuseIfLeftBehind(leftNow);
            assertReferencesShown(inspected);
            return null;
          }, () => merge(pr.head).catch(mergeFailed));
          // ADR 0500 決定5: 決着は merge した head を持ち、回答と同じ transaction で刻む(下の `writePrOutcome`)。着地を終える記録は、回答の後に突く
          // 収束が写しを読み直して書く —— 印を持つ間に await は無い
          rootRecord = { root: kind.task_id, payload: { kind: "pr_merged", pr_number: mergePr, head: pr.head } };
        } else {
          // ADR 0394 決定5: 外の部分が今と違っても拒まない —— 断るのは人間が見た question の内容
          rootRecord = { root: kind.task_id, payload: landingDeclined(task.id, kind) };
        }
        break;
      }
      case "quarantine": {
        // Quarantine confirmation is never taken on faith (ADR 0137 決定5): the
        // kind's check runs immediately before accepting, and a board that cannot
        // check that kind refuses the answer rather than accepting it unverified.
        // 行でない Interview の対象を「測らない」答えは修理の確認ではないので検査しない(ADR 0199 決定4)
        if (dropsRefusedTarget(kind, answers[0])) break;
        const check = deps.quarantineChecks?.[kind.quarantine as QuarantineKind];
        if (!check) throw new DomainError(`this board cannot verify a ${kind.quarantine} repair`);
        const confirm = await check(kind.value, answers[0], origin, task.id);
        // ADR 0343 決定1: 確認から回答の transaction まで await が無いので、検査の再開までに立った条件を見落とさない
        if (typeof confirm === "function") confirm();
        else if (confirm) ({ notice, withAnswer, afterCommit } = confirm);
        break;
      }
      case "proposal":
        if (proposal?.kind === "routing" && proposal.op === "agent_tier" && answers[0] === "approve") {
          const listed = listAgentsOrSettleStale(deps, task.id, proposal.agent, agentTierTo!, now);
          // agent が消えていれば question は観測で閉じた —— merge の観測決着と同じ 200 + 印で返す(ADR 0265 決定7)
          if (listed === null) return presentAnswered(deps, task);
          approvedAgents = listed;
        }
        break;
      case "intake":
        // ADR 0371 決定6: `close` は question を閉じるだけで、何も取り込まず作業台は disk に残す
        if (answers[0] === INTAKE_OPTIONS[0]) {
          const intakeWorkspace = resolveWorkspaceForAnswer(deps, kind.workspace, "cannot take in");
          notice = await withWorkspaceInFlightKey(deps.db, kind.workspace, () => {
            try {
              return takeInHumanContentWorkbench(deps.db, intakeWorkspace, {
                workbenchBase: resolveWorkspacesBaseDir(deps.workspacesDir),
                answerer: { actorId: HUMAN_ACTOR_ID, origin },
                humanInstructionSource: task.id,
                now,
              });
            } catch (err) {
              // local 着地の `merge` と同じ条件(spec #3273 の入口の表)
              refuseProtectedBranchWrite(deps.db, kind.workspace, err, now());
            }
          });
        }
        break;
      case "instruction_approval": {
        // ADR 0448 決定4: 通すか戻すかは人間、戻す作業は盤面。戻す commit を書いてから回答を記録し、完了は同じ transaction、merge back は commit の後
        const { stop } = kind;
        const stopped = getTask(deps.db, stop.task_id);
        if (stopped?.status !== "todo") throw new DomainError(`task ${stop.task_id} is no longer waiting for this question`);
        const named = lockInstructionWorkspace(stop.workspace);
        // 答えはその session の後始末が checkout を片付けるまで待たせる —— 答えが当たる tip を、解放が残した tip にする(#4203)
        if (!stoppedSessionEnded(deps.db, stop.task_id)) throw new DomainError(`task ${stop.task_id}'s session has not ended yet — try again once the session has ended.`);
        // registry の読みより先に —— registry が読めなくても、動いた tip の question を開いたままにしない
        const tip = orHumanWorkRefusal(named, () => taskBranchTip(named, stop.task_id));
        if (tip !== stop.tip) returnMovedInstructionStop(deps, task, tip, now);
        const maintainers = maintainersForAnswer(deps);
        if (answers[0] === "approve" && (stop.entries.length === 0 || stop.entries.some(({ commit }) => !commit))) {
          throw new DomainError("this question lacks a writer commit for the instructions it shows. Answer rework so the board can check the instructions again.");
        }
        const policy = INSTRUCTION_STOP_POLICY[stop.raised_at];
        // ③の rework は戻さない —— 分解の判断ごとの abandon は回答(failure question と同じ cancel option)が倒し、親に割り当て直せる保守役を渡す。
        // 親の決裁権は transaction の前に読む —— registry が解けない担当は、割り当てに承認が要る側(空の assignable_to)として並べる
        // 渡す先は abandon が計画に戻す委譲の親(ADR 0384 決定4)
        const parentId = policy.reworkAbandons ? delegationParentId(deps.db, stopped) : null;
        const parent = parentId !== null ? getTask(deps.db, parentId)! : undefined;
        const parentAuthority = parent && answers[0] === "rework" ? answerSideAuthority(deps, parent) : undefined;
        let answeredTip = tip;
        if (answers[0] !== "approve" && !policy.reworkAbandons) {
          const reverted = orHumanWorkRefusal(named, () => lastTrustedVersions(deps.db, named, stop));
          const message = `Revert instruction files to their last trusted versions\n\nA human answered "${answers[0]}" to question ${task.id}.`;
          const commit = orHumanWorkRefusal(named, () => commitTrustedVersions(deps.db, named, stop.task_id, reverted, message, now()));
          // ADR 0405 決定3(a): ref を進めた事実は、回答が commit されなくても真。
          if (commit) appendEvent(deps.db, { taskId: stop.task_id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "instruction_reverted", commit, paths: reverted.map(({ path }) => path), question_id: task.id }, at: now() });
          answeredTip = commit ?? tip;
        }
        withAnswer = (questionId) => {
          if (answers[0] === "approve") recordInstructionTrust(deps.db, named.name, stop.entries, "approved", questionId, now());
          if (answers[0] !== "rework") return;
          const reassign = parent && reassignableMaintainersText([...maintainers], (name) => assigneeNeedsApproval(deps.db, parent, name, parentAuthority));
          const recipient = parent?.id ?? stop.task_id;
          const text = reassign ? instructionReassignText(stop, stopped, reassign, comment) : instructionReworkText(stop, comment);
          appendEvent(deps.db, {
            taskId: recipient,
            actorId: BOARD_ACTOR_ID,
            origin: "board",
            payload: { kind: "instruction_rework_requested", text: resolverMarkOf(deps.db, recipient) ? resolverInstructionReworkText(text) : text, question_id: questionId },
            at: now(),
          });
        };
        // ①は approve と revert and continue で完了を通す。②③は何も完了させない —— 回答が task を先頭へ戻し、次の pickup で spawn する
        afterAnswer = () => {
          if (policy.completes && answers[0] !== "rework") passStoppedCompletion(deps.db, named, stop, answeredTip, now);
          if (answers[0] === "approve") registerTrustedChildren();
        };
        afterCommit = () => {
          if (answers[0] === "approve") settleApprovedInstructionStops(deps.db, named, task.id, stop.entries, now);
        };
        break;
      }
      case "approval": {
        const { instruction_files: files } = kind.pending_child;
        if (!files) break;
        // ADR 0448 決定4 ④: approve は子を作り、見せた版を書いた commit を承認する
        if (answers[0] === "approve") {
          const named = lockInstructionWorkspace(files.workspace);
          withAnswer = (questionId) => recordInstructionTrust(deps.db, named.name, files.entries, "approved", questionId, now());
          afterAnswer = registerTrustedChildren;
          afterCommit = () => settleApprovedInstructionStops(deps.db, named, task.id, files.entries, now);
        } else if (!pendingInstructionsTrusted(deps.db, files)) {
          // 別の approve がもうこの版を認めていれば、断ったのは残りの理由 —— 指示の file の文は渡さない
          const parent = getTask(deps.db, task.parent_id!)!;
          const parentAuthority = answerSideAuthority(deps, parent);
          const reassign = reassignableMaintainersText([...maintainersForAnswer(deps)], (name) => assigneeNeedsApproval(deps.db, parent, name, parentAuthority));
          const text = instructionRejectedChildText(files, kind.pending_child.title!, reassign, comment);
          withAnswer = (questionId) =>
            appendEvent(deps.db, { taskId: parent.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "instruction_rework_requested", text, question_id: questionId }, at: now() });
        }
        break;
      }
      case "escalation":
      case "failure":
      case "premise_breach":
      case "broken_probe":
      case "recipient":
      case "stop_reason":
      case "cli_auth_expiry_warning":
      case "issue_version_approval":
      case "kept_work":
        break;
      case "merge_back_failure": {
        // ADR 0492 決定9: `retry` は question を閉じるだけ —— 回答の後の poll が突く収束が撃ち直す。`abandon` は運ばれる側の内容を捨てる記録を書く
        const ownerWorkspace = derivedWorkspace(deps.db, getTask(deps.db, taskIdOfBranch(kind.target))!);
        if (answers[0] !== MERGE_BACK_FAILURE_OPTIONS[1]) {
          // ADR 0504 決定3: 運ばれない書く先への `retry` は、そう言って閉じる。workspace を解けない・判じられないときは今どおり閉じて収束に任せる —— 収束は
          // 導かれる組にしか配達しない
          const named = resolvedOrUndefined(ownerWorkspace);
          if (named) notice = notCarriedNotice(deps.db, named, kind, now, false);
          break;
        }
        const named = resolveWorkspaceForAnswer(deps, ownerWorkspace, "cannot discard the work");
        // 名前の場所の ref を書く回答なので、取り込みの回答と同じく Quarantine の間は拒む
        refuseWhileHeld(deps.db, named.name, "discard the work");
        await withWorkspaceInFlightKey(deps.db, named.name, () => {
          try {
            notice = orHumanWorkRefusal(named, () => discardMergeBack(deps.db, named, kind, now()));
          } catch (err) {
            if (err instanceof DomainError) throw err;
            // ADR 0370 決定1: 盤面が比べた値から動いた ref は workspace の Quarantine。どの失敗も人間の扉では拒否文で返す(ADR 0433 決定1)
            if (err instanceof RefsMovedError) quarantineWorkspace(deps.db, named.name, err, now());
            throw new DomainError(err instanceof Error ? err.message : String(err));
          }
        });
        break;
      }
      case "merge_back_workbench": {
        // ADR 0492 決定6: 取り込みの回答が受け手を閉じる —— 持ち主の塞ぎが解け、回答が突く収束が残りを運ぶ
        const named = resolveWorkspaceForAnswer(deps, derivedWorkspace(deps.db, getTask(deps.db, task.parent_id!)!), "cannot take in");
        // 名前の場所の ref を書く回答なので、人間担当の work の扉と同じく Quarantine の間は拒む
        refuseWhileHeld(deps.db, named.name, "take in");
        notice = await withWorkspaceInFlightKey(deps.db, named.name, () =>
          takeInMergeBackWorkbench(deps.db, named, kind, {
            workbenchBase: resolveWorkspacesBaseDir(deps.workspacesDir),
            entry: "merge_back_workbench",
            answerer: { actorId: HUMAN_ACTOR_ID, origin },
            now,
          }),
        );
        break;
      }
      default:
        kind satisfies never;
    }

    // An answer during triage is durable immediately, but its parent unblock is
    // staged until commit. The activity touch also defers the timeout close.
    const session = triageActivity(deps.db, now(), openTriage);
    // 提案 question(ADR 0120 決定3・spec #615 F / ADR 0150)は回答と適用を1 transaction にする。memory の approve は承認の
    // export(pin 不一致の DomainError は回答ごと巻き戻す)、reject は reject の export、defer は何もしない(ADR 0165)。routing の approve は表の書き口で
    // 行を書く —— 回答が先に question を done にするので、書き口の陳腐化の hook はこの question 自身を決着させない
    // ADR 0492 決定8: 回答の cancel と一緒に倒れる走っている解き手は、盤面がその session を止める手の中で回答ごと書く
    const heldPr = kind.kind === "pr_merge" && rootRecord?.payload.kind === "landing_declined" ? kind.pr : undefined;
    const write = (falling?: string) => deps.db.transaction(() => {
      withAnswer?.(task.id, falling);
      const answered = answerQuestion(
        deps.db,
        task,
        answers,
        now(),
        session && ((taskId) => stageFrontInsert(deps.db, session.id, taskId)),
        comment,
        amended,
        origin,
        deps.taskExecutionCandidates && { candidates: deps.taskExecutionCandidates, agentName: deps.defaultAgentName },
        deps,
        falling,
      );
      afterAnswer?.();
      if (rootRecord?.payload.kind === "pr_merged") {
        // ADR 0500 決定5: 根の決着は決着の口と同じ書き手で、人間の名義のまま回答と同じ transaction に(ADR 0405)
        writePrOutcome(deps.db, rootRecord.root, rootRecord.payload, now(), { actorId: HUMAN_ACTOR_ID, origin });
      } else if (rootRecord) {
        appendEvent(deps.db, {
          taskId: rootRecord.root,
          actorId: HUMAN_ACTOR_ID,
          origin,
          payload: rootRecord.payload,
          at: now(),
        });
        // ADR 0516 決定9: 断った PR の CI の赤を追うのを、hold と同じ transaction で止める
        if (heldPr !== undefined) stopCiPursuit(deps.db, rootRecord.root, heldPr, "held", now(), falling);
      }
      if (proposal?.kind === "memory") {
        if (answers[0] === "approve") {
          approveMemoryProposal(deps.db, currentDeclarations(deps), proposal, task.id, origin, now(), amended as MemoryAmendment | undefined);
        }
        else if (answers[0] === "reject") rejectMemoryProposal(deps.db, proposal, task.id, origin, now());
      } else if (proposal?.kind === "routing" && answers[0] === "approve") {
        if (proposal.op === "interview") {
          registerProposedInterview(deps, proposal, amended as InterviewAmendment | undefined, now(), origin);
        } else if (proposal.op === "add_tier") {
          // 段の挿入と行の移動を1つの transaction で(ADR 0200 決定8)。修正後の値の検査は挿入の扉がやり直し、拒めば回答ごと巻き戻る
          const tier = { ...proposal.tier, ...(amended as AddTierAmendment | undefined) };
          applyExecutionSettingsChange(deps.db, { setting: "insert_tier", ...tier }, origin, now(), { questionId: task.id });
          applyExecutionSettingsChange(deps.db, { setting: "row", key: proposal.row, row: { ...proposal.pin.row, tier: tier.name } }, origin, now(), { questionId: task.id });
        } else {
          const change: ExecutionSettingsChange =
            proposal.op === "row"
              ? { setting: "row", key: proposal.row, row: composeRoutingRow(proposal, amended as RoutingRowChange | undefined) }
              : proposal.op === "tier_description"
                ? { setting: "edit_tier", name: proposal.tier, description: (amended as { description: string } | undefined)?.description ?? proposal.description }
                : proposal.op === "agent_tier"
                  ? { setting: "agent_tier", agent: proposal.agent, tier: agentTierTo! }
                  : { setting: "learner_promoted", value: proposal.op === "promote" };
          // ADR 0410 決定4: agent の既定ティアも回答と同じ transaction で書く
          applyExecutionSettingsChange(deps.db, change, origin, now(), { questionId: task.id, listAgents: approvedAgents });
        }
      }
      // The decision log line on the question states why promotion was given up (the root holds only `landing_declined`).
      // ADR 0405 決定2: 回答が commit されなければ偽になる行なので、回答と同じ transaction で
      if (kind.kind === "pr_promotion_retry" && answers[0] === PR_PROMOTION_FAILURE_OPTIONS[1]) {
        logDecision(
          deps.db,
          answered,
          `PR promotion abandoned for task ${kind.task_id} — this content stays on its task branch; a change from the content this question asked about asks again`,
          HUMAN_ACTOR_ID,
          now(),
          origin,
        );
      }
      if (rootRecord?.payload.kind === "landing_continued") {
        logDecision(
          deps.db,
          answered,
          `Task ${rootRecord.root} goes on after ${resumed ? "it was dropped" : `its PR #${rootRecord.payload.pr_number} was closed`} — the tasks left under it can start, and once they have settled all of its work goes into one open PR that a human decides to merge`,
          HUMAN_ACTOR_ID,
          now(),
          origin,
        );
      }
      if (rootRecord?.payload.kind === "landing_declined" && rootRecord.payload.dropped) {
        logDecision(
          deps.db,
          answered,
          `Task ${rootRecord.root} dropped — its finished work that has not landed is not delivered, and the unsettled tasks under it are cancelled`,
          HUMAN_ACTOR_ID,
          now(),
          origin,
        );
      }
    })();
    if (dropping) {
      // 打ち切りを実行しない回答(`notice` で閉じるもの)は、何も止めない
      const running = withAnswer && runningUnderDrop(deps.db, kind.task_id);
      // 承認の無い走っている task は、cascade の門が名指して拒む
      if (running && !running.resolver && running.id === stopApproval) stopByHuman(deps, stopApproval, comment, now(), origin, () => write(stopApproval));
      else writeStopping(deps.db, deps.stopSession, running?.resolver ? running.id : undefined, now(), write);
    } else if (heldPr !== undefined) writeStopping(deps.db, deps.stopSession, runningInCiRepairOf(deps.db, rootRecord!.root), now(), write);
    else writeStoppingFallingResolver(deps.db, deps.stopSession, answerCancelRoots(deps.db, task, answers[0]!), now(), write);
    // 受理された確認回答が slot を解放する唯一の門(ADR 0099 決定3)。空の再観測は
    // 上の検証節で済んでいる — ここは効果の側で、slot-release tree rule はこの
    // 解放と対で走る。再起動を越えて後始末の印だけが残っていれば、その後始末を走らせる
    // (ADR 0254 決定2)。待っている回収も残った印も無い Containment quarantine では no-op。
    afterCommit?.();
    if (kind.kind === "quarantine" && kind.quarantine === "containment") deps.reclaim?.acceptReclaimed();
    // 受理された回答は常に poll を撃つ —— 何が pickable になったかの判定は poll の1点で行い、契機の側は判定しない
    // (ADR 0119 決定1)。triage 中は盤面が止まっていて、session の commit が poll を撃つ(ADR 0065 決定9)
    if (!session) deps.pollNow();
    return { ...presentAnswered(deps, task), ...(notice !== undefined && { notice }) };
  } catch (err) {
    // ADR 0394 決定2: GitHub の読みが失敗しても、立て直しで閉じた question への拒否を返す。
    if (kind.kind === "pr_merge" && err instanceof DomainError && !(err instanceof ReraisedRefusal) && !(err instanceof WorkspaceRepoMismatchError)) assertMergeQuestionNotReplaced(deps.db, task);
    // 待つ間に question が閉じていた(ADR 0288 決定4): PR などの決着を観測していれば 200 + 印、別の回答か cancel なら拒否
    if (err instanceof QuestionClosedError) {
      assertQuarantineNotReplaced(deps.db, task);
      if (settledByObservation(deps.db, task)) {
        // `merge` 回答の寄り道の取り込みは済んでいるので、残した作業台の告知(text C6)も返す
        return { ...presentAnswered(deps, task), ...(kind.kind === "pr_merge" && notice !== undefined && { notice }) };
      }
      // ADR 0225 の Status 追記: 断念が閉じた question への処理中の retry は、断念を理由に拒む。取り込みは済んでいるので、残した作業台の告知(text C6)も添える
      if (kind.kind === "pr_promotion_retry" && closedByAbandonment(deps.db, kind.task_id, task.id)) {
        throw new DomainError(
          withNotice("promotion of this task was abandoned while this answer was being checked, which closed this question — the answer was not recorded", notice),
        );
      }
    }
    throw err;
  } finally {
    mark.release?.();
    endAnswer?.();
  }
}
