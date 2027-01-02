import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { BOARD_ACTOR_ID } from "./actor-id.js";
import type { AssigneeDeps } from "./assignee.js";
import type { BoardState } from "./board-state.js";
import { withDefinitions } from "./board-terms.js";
import { type CiFailureLogs, checkoutMergeBase, ciFailureExcerpts } from "./ci-log.js";
import type { Clock } from "./clock.js";
import { commitsWithUnwrappedReferences, type MergeReferenceWarning } from "./commit-references.js";
import { isUnder } from "./conversation-roots.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import {
  appendEvent, type CiPursuitStop, type EventOrigin, type EventRowOf, type LandingFailureAsker,
  latestEventId, latestEventOfTask, listEvents, listEventsOfKinds, type PrOutsideChange, parseEventRow, type ResolverBoardCancel, type ResourceStop,
  type TaskScopedPayload, type UncheckedProtectedBranch,
} from "./events.js";
import { type ConflictedPath, diffTreeEntries, git, isAncestor, keepAroundRef, overlapsAnyOf, refsOrAbsent, requiredRef, resolvedCommit, workerRepoGitWithoutHistoryOverrides } from "./git.js";
import {
  type CommitChecks, cancelledChecks, ciRepairVerdict, ciStatusOf, codeFailures, commitCiVerdict, type FoundPr, forkPrCredentialRefusal, GhProcessError, type GitHubClient, gitHubSide, isPursuedCiRed, type PrCheck, type PrHeadRef, 
  type ProtectedBranchWaitReason, type PrStateRead, RunRerunRefusedError, UnreadCommentIdError,
} from "./github.js";
import { type GitHubAuth, type GitRemote, headRepoId, headRepoRecordRef, landingHeadRepo, probeRemote, RemoteSideError, retold, unansweredRemote, workspaceNetworkDestination } from "./github-auth.js";
import { composeGitHubBody, GITHUB_BODY_MAX, GITHUB_PR_TITLE_MAX, wrapReferencesInBackticks } from "./github-body.js";
import { GITHUB_APP_SLUG } from "./github-login.js";
import { attribution, type VerbAuthor } from "./github-verbs.js";
import { type HumanMergePathReview, humanMergePathChanges } from "./human-merge-paths.js";
import { changedInstructionFiles, judgedTip } from "./instruction-stop.js";
import { causeMessage, createRemoteFailures, describeStreak, extendStreak, FAILURE_QUESTION_AFTER, type FailureStreak, isPastQuestionLine, type RemoteFailures, type RemoteRecheck } from "./lasting-failures.js";
import { declaredProtectedBranchRef, exactProtectedBranchRef, isRemoteBacked, taskIdOfBranch } from "./pickup-predicates.js";
import { renderPrBody, renderPrTaskLog } from "./pr-text.js";
import { openQuarantineQuestion, openQuarantineValues, parseWorkspaceContainmentValue, type QuarantineKind, quarantineAgent } from "./quarantine.js";
import { type PrMergeQuestionContent, type PrMergeReason, type QuestionColumns, type QuestionKind, questionKindOf } from "./question-kind.js";
import type { AuthorityProfile, InvalidAgentDefinitionError, MergeDial, RegistryCandidates, UnknownAgentError } from "./registry.js";
import { registryUnreadableOpen } from "./registry-unreadable.js";
import { repositoryLabel } from "./repo-access.js";
import { isSettled, unsettledSql } from "./task-status.js";
import {
  ancestorsFromTop,
  ancestorsSql,
  awaitsLandingSql,
  type BlockingRoot,
  type BlockingRootOf,
  CONTINUE_OPTION,
  cancelCiRepairByBoard,
  cancelResolverByBoard,
  catchUpPairOf,
  clearPendingAutoMerge,
  contentGivenUp,
  countLiveReceivers,
  countUnsettledAttachedChildren,
  DROP_OPTION,
  derivedWorkspace,
  doneTaskIdsInWorkspace,
  droppedRootIds,
  executionEvent,
  getTask,
  integrationReviewSql,
  isHumanAssigned,
  isRootResolver,
  issueRepoOf,
  landedTipForLineage,
  landingContinuedAt,
  landingContinuedAtSql,
  landingDropped,
  landingEnded,
  landingEndedSql,
  landingOver,
  landingSurface,
  landingUnendedSql,
  leftWorkQuestionOpen,
  liveCatchUpWorkbench,
  liveMergeBackReceiverOn,
  liveRootResolver,
  localLandingOpenOrExecutedSql,
  lostWorkIsDead,
  MERGE_QUESTION_OPTIONS,
  type MergeQuestionReason,
  mergeBackWorkbenchSql,
  mergeQuestionWasReplaced,
  namedMergeReferenceDigest,
  nextCatchUpReceiver,
  openAskedLandingFailures,
  openLandingWorkbenchesUnder,
  openPrPromotionQuestionIds,
  openWorkbenchQuestionIds,
  PR_PROMOTION_FAILURE_OPTIONS,
  prTitleOf,
  QuestionClosedError,
  queuePendingAutoMerge,
  RESUME_OPTION,
  receiversAndPairQuestions,
  recordPrNumber,
  recordPrOpened,
  registerCiRepair,
  registerMergeQuestion,
  registerResolver,
  registerTask,
  resolverMarkOf,
  resolverRaisedInPeriod,
  resolverSql,
  retireLandingDecisions,
  rootResolversAhead,
  runningInCiRepairOf,
  settleQuestionAsObserved,
  stoppingPrPromotionQuestionIds,
  subtreeSql,
  type Task,
  type TaskType,
  type TierRef,
  type TitledTask,
  teardownUnfinishedUnder,
  unsettledCiRepairOf,
  unsettledUnderClosedPr,
  whyNoReturnDestination,
} from "./tasks.js";
import { stopRunningTaskByBoard } from "./teardown.js";
import { unhandedObjections } from "./triage.js";
import { type Failure, type ReadResult, settleFailure, tryRead, tryReadAsync } from "./unattended-failure.js";
import type { StopSession } from "./watchdog.js";
import type { LandingState, LandingWait, QueueFailure, QueueReason, QueueWait, RootLandingWait, RootSettledByObservation, SettledByObservation, WaitedFor } from "./wire-contract.js";
import {
  type Answerer,
  boardRefWriter,
  branchMergeEffect,
  buildWorkspaceResolver,
  CatchUpConflictStop,
  catchUpTaskBranch,
  clearRefusedOnce,
  compareRefsBeforeLanding,
  DeclaredRepoMismatchError,
  declaredRepoDisagreement,
  deliverMergeBacks,
  type EnteredPlace,
  FirstCaptureRefusedError,
  heldByMergeBackRefusal,
  historyHolds,
  humanReceivesConflict,
  type IntakeContext,
  judgedPairRetirement,
  landingEntrance,
  lineageTaskBranch,
  mergeBackWorkspaceNames,
  noReturnAncestor,
  outsideCommitsStop,
  outsidePushRefusal,
  PromotionStopError,
  prepareFetchCommitIfMissing,
  protectedBranch,
  protectedBranchRef,
  quarantineWorkspace,
  type RootConflictOutcome,
  readTaskBranchHead,
  recordedDeclaredRepo,
  recordHeadRepo,
  recordLandedTipsMissing,
  recordPublishedDeclaredRepo,
  refreshProtectedBranch,
  refusedOnceHead,
  resolveOrQuarantine,
  resolverRetirement,
  resolveTaskBranchLineage,
  resolveWorkspacesBaseDir,
  rewindStop,
  takeInCatchUp,
  takeInOutsideHead,
  taskBranch,
  taskBranchExists,
  taskBranchTip,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
  type WorkspaceResolver,
  withRememberedRepoCheck,
  workspaceNeedsHuman,
  writeMergeTree,
} from "./workspace.js";

export type LandingVerdict =
  | { kind: "nothing_to_land"; base: string }
  | { kind: "deferred"; reason: LandingBlock["kind"]; count: number }
  | {
      kind: "landed";
      form: "local_merge_question" | "pull_request_opened" | "open_pull_request_updated" | "merge_question";
      prNumber?: number;
    }
  // 開いている PR に積み残しが無い —— push も GitHub の読み取りもしない(ADR 0241)
  | { kind: "up_to_date"; prNumber: number }
  // PR の hold が効き、hold した question と同じ内容のまま —— question を立てず、書き換えの head にも push しない(ADR 0394 決定6・7)
  | { kind: "awaiting_held_question"; prNumber: number; question: string }
  // 回答が待つ根を、この回の収束は撃たなかった(ADR 0241 決定5 / ADR 0394 決定4)。error は回答の拒否文
  | { kind: "excluded"; reason: "pull_request_closed" | "teardown_unfinished" | "root_pull_request_open" | "not_a_root"; error: string }
  // 止まっている原因が quarantine の question としてすでに出ている —— 失敗 question を重ねない(ADR 0241 決定6)。error は retry の拒否文
  | { kind: "quarantined"; error: string }
  | {
      kind: "failed";
      reason:
        | "workspace_unavailable"
        | "github_not_configured"
        | "pull_request_closed"
        | "content_left_behind"
        | "promotion_failed"
        // 根の着地が回の中で例外に落ちた —— 無人の回は tip 無しの昇格失敗 question を立て、答えている回は回答を拒むだけ(ADR 0403 決定3)
        | "landing_failed";
      error: string;
    };

export type LandingBlock = { kind: "attached_children" | "live_receivers" | "objections"; count: number };

/** 比較で止まった根(ADR 0370 決定1)—— 着地の読みの catch を素通りして、回の verdict になる。 */
class RootStopped extends Error {
  constructor(readonly verdict: Extract<LandingVerdict, { kind: "quarantined" }>) {
    super(verdict.error);
  }
}

/** ADR 0330: 縛りの読みと行為を同じ同期の区間に置く。gate は Promise を返せない。 */
export async function actIfGateOpen<T, Refusal>(
  gate: () => (Refusal & { then?: never }) | null,
  act: () => Promise<T>,
): Promise<T | Refusal> {
  const refusal = gate();
  return refusal === null ? act() : refusal;
}

/** ADR 0092 決定1 / ADR 0552 決定13: 着地する task とその子孫への、まだ修理へ渡していない異議の数。その中の task を名指す質問の行への異議も入る。 */
const countUnhandedObjections = (db: Db, landingTaskId: string): number =>
  unhandedObjections(db).filter(({ task_id }) => isUnder(db, task_id, landingTaskId)).length;

/** 着地を待つ完了タスクの id を agent 名の参照で返す(ADR 0217 決定4)—— agent 名の quarantine の解除と agent 削除の扉。
 *  集合の定義は `tasksAwaitingLanding` にある。 */
export function taskIdsAwaitingLanding(
  db: Db,
  resolve: WorkspaceResolver | undefined,
  agentName: string,
  defaultAgentName?: string,
): string[] {
  return tasksAwaitingLanding(db, resolve)
    .filter((task) => (task.assignee ?? defaultAgentName) === agentName)
    .map(({ id }) => id);
}

/** 同じ集合を、タスクの `workspace` の参照で返す —— workspace の削除の扉(ADR 0226)。 */
export function taskIdsAwaitingLandingInWorkspace(db: Db, resolve: WorkspaceResolver | undefined, workspaceName: string): string[] {
  return tasksAwaitingLanding(db, resolve)
    .filter((task) => task.workspace === workspaceName)
    .map(({ id }) => id);
}

/** PR の根 `rootId` の下の、盤面が PR へ最後に push した head に入っていない完了済みの内容を持つ task の id。根のブランチが無いか、比べられなければ投げる ——
 *  読めないことをどう扱うかは呼び手が決める(削除の確認は数えず、閉じた PR の question は読めなかったと言う)。 */
function contentMissingFromPr(db: Db, workspace: WorkspaceConfig, rootId: string): string[] {
  if (!taskBranchExists(workspace, rootId)) throw new Error(`${taskBranch(rootId)} is not in the checkout of workspace ${workspace.name}`);
  return contentLeftBehindLocally(db, workspace, rootId, lastPushedHead(db, rootId), "board");
}

/** 根 `rootId` の、commit `since`(既定は PR へ最後に push した head)に入っていない完了済みの内容 `missing` のうち、まだ残った仕事を持つ task の id。自分の PR を持つか
 *  着地が終わった子孫と、その着地が運んだ子孫は残りでない —— 行き先は、それ自身の着地が決めた(ADR 0555 決定1)。 */
function undeliveredUnder(db: Db, workspace: WorkspaceConfig, rootId: string, missing: string[], since = lastPushedHead(db, rootId)!): string[] {
  // 根のブランチは子孫の内容も持つので、子孫があれば子孫を名指す(`outsidePushOf` と同じ)
  const descendants = missing.filter((id) => id !== rootId);
  if (descendants.length === 0) return missing;
  const own = descendants.filter((id) => getTask(db, id)!.pr_number !== null || landingOver(db, id));
  // 打ち切った着地は、ブランチの内容全部を届けないと決めた(ADR 0555 決定5)
  const heads = own.flatMap((id) => (landingDropped(db, id) ? `refs/heads/${taskBranch(id)}` : (lastPushedHead(db, id) ?? landedTipForLineage(db, id))) ?? []);
  const left = descendants.filter((id) => !own.includes(id) && !heads.some((head) => historyHolds(workspace, head, `refs/heads/${taskBranch(id)}`)));
  if (left.length > 0 || !missing.includes(rootId)) return left;
  // 名指す子孫が無くなっても、根自身の commit が残っていれば根を名指す
  const held = [since, protectedBranchRef(workspace), ...descendants.map((id) => `refs/heads/${taskBranch(id)}`)];
  return Number(git(workspace.path, "rev-list", "--count", "--no-merges", `refs/heads/${taskBranch(rootId)}`, "--not", ...held)) > 0 ? [rootId] : [];
}

/** 閉じた PR の根に残った仕事(ADR 0555 決定1): 未決着の task と、PR に入っていない完了済みの内容を持つ task(null は読めなかった)。 */
type WorkLeft = { unsettled: TitledTask[]; undelivered: TitledTask[] | null };

/** ADR 0555 決定1: 閉じたと記録した PR の根 `rootId` に残った仕事 —— question を立てる・閉じる・立て直すのが読む1つの判定(走査は、開いた question を通して読む)。
 *  昇格を断念した時のままの内容は、届けないと人間が決めた記録があるので数えない(同決定、ADR 0225)。`landed` は、根のブランチの内容が別の経路で全部保護ブランチに届いていること —— 根はもう子を塞がず、残りは自分で根になって着地する(ADR 0250 決定1)。 */
function workLeftUnderClosedPr(db: Db, workspace: WorkspaceConfig, rootId: string): WorkLeft | "landed" {
  const unsettled = unsettledUnderClosedPr(db, rootId, exactProtectedBranchRef(workspace));
  const abandoned = declineInForce(db, rootId, "pr_promotion_retry");
  const read = tryRead("contentLeftBehind", () => {
    const missing = contentMissingFromPr(db, workspace, rootId);
    return taskHasContentToLand(workspace, rootId) ? undeliveredUnder(db, workspace, rootId, missing) : "landed";
  });
  if (!read.ok) {
    console.error(`[landing] could not read what is left under closed root ${rootId}:`, read.reason);
    return { unsettled, undelivered: null };
  }
  if (read.value === "landed") return "landed";
  if (abandoned && !declinedContentChanged(() => workspace, getTask(db, rootId)!, abandoned.payload)) return { unsettled, undelivered: [] };
  return { unsettled, undelivered: read.value.map((id) => getTask(db, id)!) };
}

/** 閉じた PR の question の本文: 何が残っているかと、続ける道。`unreachable` は、記録の repo が今の宣言と食い違って盤面がその PR を読めない理由。 */
function closedPrPurpose(root: Task, { unsettled, undelivered }: WorkLeft, unreachable: string | undefined): string {
  const names = (tasks: TitledTask[]) => tasks.map(({ id, title }) => `"${title}" (task ${id})`).join(", ");
  const left = [
    ...(undelivered === null ? ["The board could not read whether finished work is missing from the PR."] : []),
    ...(undelivered?.length ? [`Finished, but not in the PR: ${names(undelivered)}.`] : []),
    ...(unsettled.length > 0 ? [`Not finished: ${names(unsettled)}. Tasks that return to its branch do not start while the PR stays closed; one that is already running can finish.`] : []),
  ];
  const goOn = unreachable === undefined
    ? `To go on, answer \`${CONTINUE_OPTION}\`. If you reopen the PR on GitHub and merge it instead, the board sees the merge within about ten minutes while this question is open, closes this question, ` +
      "and the work left lands in pull requests of its own."
    : `The board can neither open a new PR for this task nor read this one, so \`${DROP_OPTION}\` is the only answer: ${unreachable}`;
  return `PR #${root.pr_number} of completed task "${root.title}" was closed outside the board, and work is left under it.\n\n${left.join("\n")}\n\n${goOn}\n\n` +
    "If you have not decided yet, leave this question open: nothing is discarded, and those tasks stay where they are.";
}

/** 打ち切った根に、打ち切りの後に現れた仕事(ADR 0555 決定6)。打ち切りは未決着を全部 cancel したので、未決着の task は後から登録されたものである。 */
type WorkSinceDrop = {
  /** 後から登録された未決着の task。 */
  registered: TitledTask[];
  /** そのうち、この根に塞がれているもの —— 下で自分の PR を持つ task の修理は塞がれず、自分で着地する。 */
  blocked: TitledTask[];
  /** 打ち切った時に無かった完了済みの内容を持つ task。打ち切った時か今の内容を読めなければ、変わったと読まない。 */
  arrived: TitledTask[];
};

function workSinceDrop(db: Db, resolve: WorkspaceResolver, workspace: WorkspaceConfig, rootId: string): WorkSinceDrop {
  const registered = unsettledUnderClosedPr(db, rootId, exactProtectedBranchRef(workspace));
  const blockedBy = blockingRootOf(db, resolve);
  const { tip } = latestEventOfTask(db, rootId, "landing_declined")!.payload;
  const arrived = tryRead("contentLeftBehind", () => {
    if (tip === null || !taskBranchExists(workspace, rootId) || taskBranchTip(workspace, rootId) === tip || !taskHasContentToLand(workspace, rootId)) return [];
    return undeliveredUnder(db, workspace, rootId, contentLeftBehindLocally(db, workspace, rootId, tip, "board"), tip);
  });
  if (!arrived.ok) console.error(`[landing] could not read what changed under dropped root ${rootId}:`, arrived.reason);
  return {
    registered,
    blocked: registered.filter(({ id }) => blockedBy(getTask(db, id)!)?.task_id === rootId),
    arrived: (arrived.ok ? arrived.value : []).map((id) => getTask(db, id)!),
  };
}

/** 打ち切った根の PR の今の状態。`unread` は、読めなかった。 */
const READ_PR_STATES = ["closed", "open", "none"] as const;
type DroppedPrState = (typeof READ_PR_STATES)[number] | "unread";

/** 打ち切った根を続ける答え(ADR 0555 決定6)—— 新しい PR を約束するのは、PR が閉じている根だけ。 */
const goOnOption = (pr: DroppedPrState): string => (pr === "closed" ? CONTINUE_OPTION : RESUME_OPTION);

/** 打ち切った根に現れた仕事を問う question の本文: 根の今の状態、現れた仕事、続ける道。`unlandable` は、盤面がこの根を着地させられない理由。 */
function droppedPurpose(root: Task, { blocked, arrived }: WorkSinceDrop, pr: DroppedPrState, unlandable: string | undefined): string {
  const names = (tasks: TitledTask[]) => tasks.map(({ id, title }) => `"${title}" (task ${id})`).join(", ");
  const state = {
    closed: `PR #${root.pr_number} is closed.`,
    open: `PR #${root.pr_number} is still open.`,
    none: "It has no PR.",
    unread: root.pr_number === null ? "The board could not read whether it has a PR." : `The board could not read the state of PR #${root.pr_number}.`,
  }[pr];
  const left = [
    ...(arrived.length > 0 ? [`Finished after it was dropped: ${names(arrived)}.`] : []),
    ...(blocked.length > 0 ? [`Not finished: ${names(blocked)}. Tasks that return to its branch do not start until you answer.`] : []),
  ];
  const goOn = unlandable === undefined
    ? `To go on, answer \`${goOnOption(pr)}\`. All of its work goes with it, including what was finished before it was dropped; the tasks cancelled then stay cancelled.` +
      (root.pr_number === null ? "" : " If its PR is merged on GitHub instead, the board sees the merge within about ten minutes while this question is open, closes this question, and the work left lands in pull requests of its own.")
    : `The board cannot land this task, so \`${DROP_OPTION}\` is the only answer: ${unlandable}`;
  return `A human dropped completed task "${root.title}", and work has appeared under it since. ${state}\n\n${left.join("\n")}\n\n${goOn}\n\n` +
    "If you have not decided yet, leave this question open: nothing is discarded, and those tasks stay where they are.";
}

/** 名前の場所のタスクブランチが、盤面が PR へ push していない内容を持つ PR の根(着地が終わった根は除く)。内容を読めない根(名前を解決
 *  できない、根のブランチが無い、比べられない)は数えない(issue #3893 の (b)、spec #3891)—— 数えるとブランチの無い checkout で扉が止まる。
 *  積み残しの fail-closed(ADR 0242 決定3)とは逆の向きである。2つの読み手がある:
 *  - 既定は削除の扉の拒否 (b)(ADR 0421 決定4): 収束がまだ push する根だけ。merge か close の決着した根、断念が効いている根、盤面の外で書き換え
 *    られた head の hold が効いている根(ADR 0394 決定6・7)は、収束が push しないので数えない —— 数えると待っても通らない。素の hold の後は
 *    収束がまだ push するので数える。
 *  - `declined` は削除の確認の一覧(ADR 0421 帰結): GitHub に残る PR の head が内容を欠く根。断念・hold の根も、閉じた PR の根(開き直して
 *    merge すると内容を欠く)も数える。merge された根は記録した時点で着地を終え、終える前は扉が拒むので、一覧には来ない(ADR 0500 決定4 / ADR 0434 決定2)。 */
export function prRootIdsWithUnpushedContentInWorkspace(db: Db, resolve: WorkspaceResolver | undefined, workspaceName: string, { declined = false } = {}): string[] {
  let workspace: WorkspaceConfig | undefined;
  try {
    workspace = resolve?.(workspaceName);
  } catch {}
  if (!workspace) return [];
  return doneTaskIdsInWorkspace(db, workspaceName).filter((id) => {
    if (getTask(db, id)!.pr_number === null || landingEnded(db, id)) return false;
    if (!declined && rootPrOutcome(db, id) !== null) return false;
    if (!declined && (declineInForce(db, id, "pr_promotion_retry") || declineInForce(db, id, "pr_merge")?.payload.outside != null)) return false;
    try {
      return contentMissingFromPr(db, workspace, id).length > 0;
    } catch {
      return false;
    }
  });
}

/** ADR 0434 決定2: PR の merge を記録したが着地がまだ終わっていない根 —— 保護ブランチの写しの読み直しか merge された head の取り込みが落ちた間だけ
 *  在り、収束は次の回で書き直す(ADR 0500 決定5)ので、待てば通る。記録だけで読む(ADR 0421 決定3)。断念が効いていても数える —— merge を記録した根の
 *  着地は断念に依らず収束が終える(ADR 0500 決定4)ので、ADR 0421 決定4 の「待っても通らない」に当たらない。 */
export function mergedPrRootIdsWithUnfinishedLandingInWorkspace(db: Db, workspaceName: string): string[] {
  return doneTaskIdsInWorkspace(db, workspaceName).filter((id) => rootPrOutcome(db, id)?.state === "MERGED" && !landingEnded(db, id));
}

/** ADR 0421 決定4 追記: 着地の執行中の task —— その名前の task への処理中の印か、収束がその名前で着地させている根。打ち切りの回答と
 *  「諦める」の受理が拒むのと同じ2つの読み口(ADR 0399 決定6 / ADR 0407 決定2)。 */
export function taskIdsBeingLandedInWorkspace(db: Db, landing: Pick<Landing, "isMarked" | "landingRootIn">, workspaceName: string): string[] {
  const landingRoot = landing.landingRootIn(workspaceName);
  const marked = doneTaskIdsInWorkspace(db, workspaceName).filter((id) => landing.isMarked(id));
  return [...new Set([...marked, ...(landingRoot ? [landingRoot] : [])])];
}

/** 着地を待つ完了タスク(ADR 0217 決定4 / ADR 0226 / ADR 0241 決定6): 収束の導出を1回走らせ、PR をまだ開いていない
 *  未着地の根と、無人 merge キューにいるものを返す。何も書かない。profile を読むのは面を開くとき(PR の作成)と無人
 *  merge の瞬間だけなので(ADR 0217 決定3・4)、この2つに絞る —— 開いている PR への push は profile を読まない。
 *  根は、門・quarantine・開いた失敗 question で止まっているものを含み、断念が効いている根(ADR 0225)と、ローカル着地を
 *  hold した内容のままの根(ADR 0289 決定3)は除く。立て直した
 *  昇格の question が開いていれば、その retry が profile を読むので数える。 */
function tasksAwaitingLanding(db: Db, resolve: WorkspaceResolver | undefined): Task[] {
  const roots = landingCandidateIds(db)
    .flatMap((id) => landingRootOf(db, resolve, id)?.task ?? [])
    .filter((task) => {
      const held = declineInForce(db, task.id, "local_merge");
      return (
        task.pr_number === null &&
        // ADR 0289 決定3: hold した内容のままの根は、断念の根と同じく着地を待たない。変わった根は立て直しを待つ
        ((!declineInForce(db, task.id, "pr_promotion_retry") && !(held && !declinedContentChanged(resolve, task, held.payload))) ||
          openPrPromotionQuestionIds(db, task.id).length > 0)
      );
    });
  return [...roots, ...listPendingAutoMerges(db).map(({ task_id }) => getTask(db, task_id)!)];
}

type Declined = EventRowOf<"landing_declined">["payload"];
/** 断った内容のうち、今の内容と比べる外の部分(PR の外の push の段だけが今の値を持つ)。 */
type DeclinedOutside = Pick<Declined, "outside" | "missing_branches">;
/** 断る回答を受ける question の種類(ADR 0394 決定5)。 */
type DeclinableQuestion = Extract<QuestionKind, { kind: "pr_merge" | "local_merge" | "pr_promotion_retry" }>;

/** ADR 0394 決定5: 断る回答が根に刻む記録 —— 答えた question が問うた内容を、その question の列から写す。打ち切りだけは、呼び手が `kind.tip` に答えた時の根の tip を
 *  入れて渡す(ADR 0555 決定6)。 */
export function landingDeclined(questionId: string, kind: DeclinableQuestion): Declined {
  const pr = kind.kind === "pr_merge" ? kind : undefined;
  return { kind: "landing_declined", question_id: questionId, tip: kind.tip, outside: pr?.outside ?? null, missing_branches: pr?.missingBranches ?? null };
}

/** 欠けたブランチの組 —— 並びは読み手の列挙の順に依るので、順に依らずに比べる。 */
const branchSet = (branches: string[] | null) => JSON.stringify(branches && [...branches].sort());

/** ADR 0394 決定5: 断った内容と今の内容が違うか —— 比べ方はここだけ。盤面の部分は tip の sha、外の部分は sha と種類の組で、写した全体を
 *  比べる(`current` は今の外の部分。PR の外の push の段だけが渡す)。tip が無い・読めない・workspace を解決できなければ「変わった」——
 *  修理を捨てない側(ADR 0225 決定1 / ADR 0234 決定3)。 */
function declinedContentChanged(
  resolve: WorkspaceResolver | undefined,
  task: Task,
  declined: Declined,
  current: DeclinedOutside = { outside: null, missing_branches: null },
): boolean {
  if (declined.tip === null || !resolve) return true;
  if (declined.outside?.sha !== current.outside?.sha || declined.outside?.kind !== current.outside?.kind) return true;
  if (branchSet(declined.missing_branches) !== branchSet(current.missing_branches)) return true;
  return resolvedQuestionTip(task, resolve) !== declined.tip;
}

/** ADR 0394 決定6: 根の断る記録のうち、`kind` の question を断った最新のもの —— 効いている間だけ返す。種類は記録が指す question から
 *  読む(`questionKindOf`)。効かなくなる条件は種類ごと: abandon は後の retry が PR を開くか push したとき(ADR 0225 決定2)か、push するものが無くても受理されたとき
 *  (ADR 0394 決定6 の Status 追記 —— 拒まれた retry は回答を残さない)か、打ち切ったとき(ADR 0555 決定5 —— 打ち切りは断念ではない)、ローカル着地の
 *  hold は merge の執行の記録(ADR 0289 決定1・3)、PR の hold はその PR の決着(ADR 0265)か、同じ PR に新しい question が立ったとき。
 *  閉じた PR の根を続ける答えは、それより前のどの種類も終わらせる(ADR 0555 決定3)。 */
function declineInForce(db: Db, taskId: string, kind: DeclinableQuestion["kind"]): EventRowOf<"landing_declined"> | undefined {
  const rows = db.prepare("SELECT * FROM events WHERE task_id = ? AND kind = 'landing_declined' AND id > ? ORDER BY id DESC").all(taskId, landingContinuedAt(db, taskId));
  for (const row of rows) {
    const declined = parseEventRow(row) as EventRowOf<"landing_declined">;
    const question = getTask(db, declined.payload.question_id);
    const asked = question && questionKindOf(question);
    if (asked?.kind !== kind) continue;
    if (declined.payload.dropped) return undefined;
    if (asked.kind === "pr_merge") {
      const stillAsked = latestMergeQuestion(db, asked.task_id)?.id === question!.id;
      return rootPrOutcome(db, taskId) === null && stillAsked ? declined : undefined;
    }
    const ends = kind === "local_merge" ? ["local_merge_executed"] : ["pr_opened", "pr_branch_pushed"];
    const ended = db
      .prepare(`SELECT 1 FROM events WHERE task_id = ? AND kind IN (${ends.map(() => "?").join(", ")}) AND id > ?`)
      .get(taskId, ...ends, declined.id);
    if (ended !== undefined || (kind === "pr_promotion_retry" && retryAcceptedSince(db, taskId, declined.id))) return undefined;
    return declined;
  }
  return undefined;
}

const retryAcceptedSince = (db: Db, taskId: string, eventId: number): boolean =>
  db
    .prepare(
      `SELECT 1 FROM tasks q JOIN events e ON e.task_id = q.id AND e.kind = 'question_answered' AND e.id > ?
        WHERE q.question_pending_pr_promotion_task_id = ? AND json_extract(e.payload, '$.answers[0].answer') = ?`,
    )
    .get(eventId, taskId, PR_PROMOTION_FAILURE_OPTIONS[0]) !== undefined;

/** 根の昇格を人間が断念したままか —— その間、収束はこの根を push しない(ADR 0225)。 */
export const promotionAbandoned = (db: Db, taskId: string): boolean => declineInForce(db, taskId, "pr_promotion_retry") !== undefined;

/** 昇格失敗の question を閉じたのが、同じ根の別の question への断念か(ADR 0225 の Status 追記)。 */
export const closedByAbandonment = (db: Db, rootId: string, questionId: string): boolean =>
  db
    .prepare("SELECT 1 FROM events e, json_each(e.payload, '$.closed_question_ids') closed WHERE e.task_id = ? AND e.kind = 'landing_declined' AND json_extract(e.payload, '$.dropped') IS NULL AND closed.value = ?")
    .get(rootId, questionId) !== undefined;

export function landingBlock(db: Db, taskId: string, duringPromotion = false): LandingBlock | null {
  const attached = countUnsettledAttachedChildren(db, taskId);
  if (attached > 0) return { kind: "attached_children", count: attached };
  // ADR 0492 決定3: 書く先に生きている受け手がいる間は、その内容を運ぶ根の着地を待たせる
  const receivers = countLiveReceivers(db, taskId, duringPromotion);
  if (receivers > 0) return { kind: "live_receivers", count: receivers };
  const objections = countUnhandedObjections(db, taskId);
  return objections > 0 ? { kind: "objections", count: objections } : null;
}

/** 無人 merge のキューに PR を残した、とその理由。`stopped` は、着地の門か自分の question を持つ停止で止まり、処理を試していない(ADR 0549 決定3)。 */
type Kept = { kind: "kept"; reason: QueueReason; stopped?: true };
/** ADR 0549 決定1: 無人 merge の tick が PR 1件を処理した結果 —— 決着した、人間に渡した、残した(理由)のどれか。 */
type QueuedPrResult = { kind: "settled" | "handed_over" } | Kept;
const waiting = (wait: QueueWait): Kept => ({ kind: "kept", reason: { waiting: wait } });
const stoppedAt = (wait: QueueWait): Kept => ({ ...waiting(wait), stopped: true });
const failing = (failure: QueueFailure): Kept => ({ kind: "kept", reason: { failing: failure } });
/** 処理の途中の手が落ちた。原因の行き先は呼び手の段が決める(ADR 0549 決定3)。 */
type StepFailed = { kind: "failed"; failure: QueueFailure; cause: unknown };

/** 着地の門が閉じていれば、キューの PR がそれを待つ理由。門を閉じているのが CI 修理子か受け手だけなら、門でなくそれを名指す。 */
function keptByGate(db: Db, rootId: string): Kept | undefined {
  const block = landingBlock(db, rootId);
  if (!block) return undefined;
  if (block.kind === "live_receivers") return stoppedAt(openLandingWorkbenchesUnder(db, rootId, false).length > 0 ? "question" : "conflict");
  return stoppedAt(block.kind === "attached_children" && block.count === 1 && unsettledCiRepairOf(db, rootId) ? "ci_repair" : "landing_gate");
}

export class LandingRefCheckError extends DomainError {}
class LandingRefsRefusedError extends LandingRefCheckError {}

function workspaceQuarantinedMessage(name: string): string {
  return `workspace "${name}" is quarantined and needs human attention before landing; answer its quarantine question`;
}

/** ADR 0370 決定1: 基準と違う ref は着地を止め、workspace の Quarantine を立てる。最初の撮りを待つ場合は、すでに止めている
 *  Quarantine の question を名指す(ADR 0373 決定13 追記)。最初の撮りの前の開く前の項(固定点との交差と所属の印を含む)に落ちた名前も
 *  workspace の Quarantine を立てる(ADR 0399 決定7)。git の失敗で ref が読めない checkout も同じく Quarantine を立てる(ADR 0403 決定4)。
 *  host の失敗と盤面のバグはどこも止めない(ADR 0545 決定2)—— どの根の話かが決まる前の確認(`rootlessRefCheck`)だけは止める(決定5)。
 *  ADR 0399 決定3・5: 比べる前に、渡された workspace が持つ確かめで登録を確かめ直す(素の workspace は確かめを持たない)—— 呼び手が
 *  await の後かを覚えなくても、その間の登録し直しを古い宣言で名前の場所を比べた workspace の Quarantine にせず、根の止まりにする。
 *  項が根の記録と宣言の食い違いに落ちたときも立てず、`DeclaredRepoMismatchError` のまま投げる(ADR 0399 決定5)。どの失敗がどこへ行くかは
 *  表の `stage` の列。 */
export function assertLandingRefs(
  db: Db,
  workspace: WorkspaceConfig,
  resolveRegistered: WorkspaceResolver | undefined,
  boardState: BoardState | undefined,
  now: Date,
  stage: "landingRefCheck" | "rootlessRefCheck" = "landingRefCheck",
): void {
  // ADR 0399 追記(#3699): 下の catch の外 —— 中に置くと、根だけを止める食い違いが workspace の Quarantine になる
  workspaceNetworkDestination(workspace);
  try {
    compareRefsBeforeLanding(db, workspace, { resolveRegistered, boardState, now });
  } catch (error) {
    const unverifiedMessage = `could not verify refs for workspace "${workspace.name}" before landing: ${(error instanceof Error ? error.message : String(error)).trim()}`;
    // `place`: 開く前の項の失敗は門の包みで来る —— 理由と落ちた項は question が持つので、着地には止まっていることだけを返す
    const refusedAfterStop = (place: WorkspaceConfig | undefined, reason: string) =>
      new LandingRefsRefusedError(place ? workspaceQuarantinedMessage(workspace.name) : `${reason}; answer the quarantine question of workspace "${workspace.name}" before landing`);
    settleFailure(stage, error, {
      raisedStop: ({ cause }) => {
        const { quarantine, value } = (cause as FirstCaptureRefusedError).stop;
        if (quarantine === "workspaceContainment") {
          throw new LandingRefsRefusedError(
            `the containment of workspace "${parseWorkspaceContainmentValue(value!).workspace}" is quarantined, and a workspace the board holds no baseline for ` +
              `waits until it is closed; answer question ${openQuarantineQuestion(db, quarantine, value)?.id}`,
          );
        }
        throw new LandingRefsRefusedError(workspaceQuarantinedMessage(value!));
      },
      rootFailure: () => {
        throw new LandingRefCheckError(unverifiedMessage);
      },
      placeQuarantine: ({ error, place }) => {
        quarantineWorkspace(db, workspace.name, error, now);
        throw refusedAfterStop(place, (error as Error).message);
      },
      unverifiedQuarantine: ({ error, place }) => {
        quarantineWorkspace(db, workspace.name, place ? error : new Error(unverifiedMessage), now);
        throw refusedAfterStop(place, unverifiedMessage);
      },
    });
  }
}

/** ADR 0507 決定1・2: 積み残しを比べる candidate を書いたのは誰か —— `board` は盤面が書く値(ローカルのタスクブランチ・盤面が最後に push した値)で
 *  履歴で読み、`outside` は盤面の外で書かれうる値(PR の head)で内容で読む。 */
export type CandidateWriter = "board" | "outside";

/** ADR 0231 決定2 / ADR 0239 / ADR 0242: 積み残し —— 盤面が持つ着地の内容が、まだ PR の head に載っていない。着地する
 *  タスク自身と、cancelled の祖先を挟まない done の work の子孫それぞれのブランチを、呼び手が渡す head(candidate)と比べ、
 *  1つでも届いていなければ積み残しとする。読み方は candidate を書いた者で決まる(ADR 0507 決定1・2、`CandidateWriter`)——
 *  収束は盤面が最後に push した head を渡して履歴で読み、merge の門は GitHub が報告した head を必要なら fetch して内容で読む。
 *  head を candidate に置くので、盤面の外の push で先へ進んでいても積み残しと読まない。ブランチが無ければ運ぶ内容も無い。
 *  比べられなければ積み残しとする(fail-closed)。門(`landingBlock`)とは別の述語である(ADR 0231 決定3)。 */
function hasContentLeftBehind(
  db: Db,
  workspace: WorkspaceConfig,
  taskId: string,
  candidate: string | undefined,
  writer: CandidateWriter,
): boolean {
  return keptByContent(db, workspace, taskId, candidate, writer) !== undefined;
}

/** `hasContentLeftBehind` のとき、キューの PR が残る理由 —— 比べられないことは、積み残しでなく失敗と言う。 */
function keptByContent(db: Db, workspace: WorkspaceConfig, taskId: string, candidate: string | undefined, writer: CandidateWriter): Kept | StepFailed | undefined {
  const left = tryRead("contentLeftBehind", () => contentLeftBehindLocally(db, workspace, taskId, candidate, writer));
  if (!left.ok) return { kind: "failed", failure: "head_uncomparable", cause: left.reason };
  return left.value.length > 0 ? waiting("content_left_behind") : undefined;
}

/** 手元の candidate に積み残しを運ぶタスクの id —— 比べられなければ throw する。ローカル着地の merge 回答は同期で読み、
 *  merge の実行まで await を挟まない(ADR 0289 決定2 / ADR 0288 決定2)。 */
export function contentLeftBehindLocally(
  db: Db,
  workspace: WorkspaceConfig,
  taskId: string,
  candidate: string | undefined,
  writer: CandidateWriter,
): string[] {
  return targetsLeftBehind(workspace, taskId, leftBehindTargets(db, workspace, taskId), candidate, writer);
}

function targetsLeftBehind(workspace: WorkspaceConfig, taskId: string, targets: string[], candidate: string | undefined, writer: CandidateWriter): string[] {
  if (targets.length === 0) return [];
  if (candidate === undefined) throw new Error(`the board has no record of pushing ${taskBranch(taskId)}`);
  return targets.filter((id) =>
    writer === "board" ? !historyHolds(workspace, candidate, `refs/heads/${taskBranch(id)}`) : branchMergeEffect(workspace, candidate, taskBranch(id)).changesCandidate,
  );
}

function leftBehindTargets(db: Db, workspace: WorkspaceConfig, taskId: string): string[] {
  return (
    db
      .prepare(
        `${subtreeSql("@root", "c.status <> 'cancelled'")}
       SELECT id FROM tasks
        WHERE id IN (SELECT id FROM subtree) AND (id = @root OR (type = 'work' AND status = 'done'))`,
      )
      .pluck()
      .all({ root: taskId }) as string[]
  ).filter(
    // ADR 0375 決定6 / ADR 0380 決定3: 生きている根の積み残しに、死んだ task も帰り先なしの task も数えない —— 失われた ref は git で読まない。
    // ADR 0492 決定8: 運ぶ内容が諦められた解き手も数えない(配達と同じ述語)
    (id) => !contentGivenUp(db, id, exactProtectedBranchRef(workspace)) && !noReturnAncestor(db, workspace, getTask(db, id)!) && taskBranchExists(workspace, id),
  );
}

/** ADR 0242 決定2: 盤面が最後に push した head(`pr_opened` / `pr_branch_pushed` の sha)—— 収束が積み残しを比べる相手 */
export function lastPushedHead(db: Db, taskId: string): string | undefined {
  const row = db
    .prepare(
      `SELECT json_extract(payload, '$.sha') AS sha FROM events
        WHERE task_id = ? AND kind IN ('pr_opened', 'pr_branch_pushed') ORDER BY id DESC LIMIT 1`,
    )
    .get(taskId) as { sha: string | null } | undefined;
  return row?.sha ?? undefined;
}

/** ADR 0376 決定7: 記録済みの PR の head が、盤面が最後に push した値を祖先に持たない(書き換え・巻き戻し)。`rewound` は head が local の
 *  `task/<root>` の祖先(text A4a)で、そうでなければ書き換え(A4b)。`droppedBranches` は外の push が落とした内容、`unpushedBranches` は盤面がまだ push して
 *  おらず head も欠く内容(text A4d —— 未 push のものを落とされたとは言わない)。根のブランチは子孫の内容も持つので、子孫があれば子孫を名指す。
 *  同じ内容のまま書き換えた head(rebase)は何も落としていないので `droppedBranches` は空。 */
export type OutsidePush = { head: string; lastPushed: string; rewound: boolean; droppedBranches: string[]; unpushedBranches: string[] };

/** head は手元にある前提。最後に push した値が無い・その commit が手元に無い・head の祖先なら undefined —— 収束はそれを止めない
 *  (ADR 0376 決定2)。無人 merge と人間の `merge` 回答は、祖先関係を確かめてから中身を読むためだけに呼ぶ(`classifyOutsideHead`)。 */
function outsidePushOf(
  workspace: WorkspaceConfig,
  taskId: string,
  head: string,
  targets: string[],
  lastPushed: string | undefined,
): OutsidePush | undefined {
  if (lastPushed === undefined || resolvedCommit(workspace, lastPushed) === undefined || isAncestor(workspace, lastPushed, head)) return undefined;
  const unpushed = targetsLeftBehind(workspace, taskId, targets, lastPushed, "board");
  const lacking = targetsLeftBehind(workspace, taskId, targets, head, "outside");
  const droppedDescendants = lacking.filter((id) => id !== taskId && !unpushed.includes(id));
  // 子孫の名指せない落ちた内容は根のもの —— head が最後に push した値の内容を欠くときだけそう言う
  const dropped = droppedDescendants.length > 0 ? droppedDescendants : branchMergeEffect(workspace, head, lastPushed).changesCandidate ? [taskId] : [];
  // ADR 0507 決定1・2: 未 push は履歴で読むが、head が欠くかは内容で読む —— 同じ内容が head にある未 push のものを、欠くとは言わない
  const unpushedLacking = unpushed.filter((id) => lacking.includes(id));
  const unpushedDescendants = unpushedLacking.filter((id) => id !== taskId);
  return {
    head,
    lastPushed,
    // 手元に根のブランチが無ければ巻き戻しとは確かめられない —— 書き換えと読む
    rewound: taskBranchExists(workspace, taskId) && isAncestor(workspace, head, `refs/heads/${taskBranch(taskId)}`),
    droppedBranches: dropped.map(taskBranch),
    // 根自身の未 push の内容は、何も落ちていないときにだけ名指す —— 落ちた根の内容と同じブランチを2度言わない
    unpushedBranches: (unpushedDescendants.length > 0 || dropped.length > 0 ? unpushedDescendants : unpushedLacking).map(taskBranch),
  };
}

const PR_HEAD_LAG_MS = 5 * 60_000;

type PrHeadOrigin = { kind: "pushed" } | { kind: "lagging" } | { kind: "outside" };

/** ADR 0387 の Status 追記(#3551): 根の印が外れた後も、GitHub は直近の push の lease に載せた head を返しうる。 */
export function prHeadOrigin(db: Db, taskId: string, head: string, lastPushed: string | undefined, now: Date): PrHeadOrigin {
  if (head === lastPushed) return { kind: "pushed" };
  if (lastPushed === undefined) return { kind: "outside" };
  const replaced = db.prepare(
    `SELECT 1 FROM events WHERE task_id = ? AND kind IN ('pr_opened', 'pr_branch_pushed')
       AND created_at > ? AND json_extract(payload, '$.replaced_head') = ? LIMIT 1`,
  ).get(taskId, new Date(now.getTime() - PR_HEAD_LAG_MS).toISOString(), head);
  return replaced ? { kind: "lagging" } : { kind: "outside" };
}

/** ADR 0387 決定1・2: 記録済みの PR の head の出所 —— 盤面が最後に push した値(`pushed`)、それを祖先に持たないと確かめられた
 *  書き換え・巻き戻し(`rewritten`、ADR 0376 決定7)、それ以外(`not_pushed` —— 外から進んだ head、祖先関係を確かめられない head、
 *  最後に push した値が無い head)。 */
export type ResolvedPrHeadOrigin = Extract<PrHeadOrigin, { kind: "pushed" }> | { kind: "rewritten"; outside: OutsidePush } | { kind: "not_pushed"; lastPushed: string | undefined };

/** 無人 merge と人間の `merge` 回答が読む1つの判定。判定は一致だけで、祖先関係は倒し先を選ぶのにだけ使う —— 確かめられなければ
 *  `not_pushed`(fail-closed)。`lastPushed` は呼び手が head を読んだ同期区間で読んだ値(ADR 0387 決定4)。 */
function classifyOutsideHead(workspace: WorkspaceConfig, taskId: string, head: string, lastPushed: string | undefined, targets: string[]): ResolvedPrHeadOrigin {
  if (head === lastPushed) return { kind: "pushed" };
  const rewritten = tryRead(
    "prHeadAncestry",
    () =>
      lastPushed !== undefined &&
      resolvedCommit(workspace, lastPushed) !== undefined &&
      resolvedCommit(workspace, head) !== undefined &&
      !isAncestor(workspace, lastPushed, head),
  );
  const outside = rewritten.ok && rewritten.value ? outsidePushOf(workspace, taskId, head, targets, lastPushed) : undefined;
  return outside ? { kind: "rewritten", outside } : { kind: "not_pushed", lastPushed };
}

/** spec #3273 text A4 の `<branches>` の句 —— 未 push の内容が重なれば text A4d の形に分け、真であるものだけを言う。何も欠いていない
 *  (同じ内容の rebase)なら、最後に push した値を持たない事実だけを言う。 */
function lacksContentOf({ lastPushed, droppedBranches, unpushedBranches }: OutsidePush): string {
  if (droppedBranches.length > 0 && unpushedBranches.length > 0) {
    return `lacks the content of ${droppedBranches.join(", ")} (dropped by the outside push) and of ${unpushedBranches.join(", ")} (not pushed by the board yet)`;
  }
  if (droppedBranches.length > 0) return `lacks the content of ${droppedBranches.join(", ")}`;
  if (unpushedBranches.length > 0) return `lacks the content of ${unpushedBranches.join(", ")} (not pushed by the board yet)`;
  return `no longer contains ${lastPushed}, which the board pushed`;
}

/** 盤面がその PR に in-flight 印を持つ(merge しているか、push して記録するまでの)間の回答の拒否文(ADR 0236 決定3 / ADR 0387 決定4)。 */
export const prInFlightRefusal = (prNumber: number) => `PR #${prNumber} is being merged or pushed to by the board right now — answer again in a moment`;

/** 収束が workspace の根を着地させている間の give-up の拒否文(ADR 0407 決定2 追記、#3732)。 */
export const landingInWorkspaceRefusal = (rootId: string, workspace: string) =>
  `the board is landing task ${rootId} in workspace ${workspace} right now — answer again in a moment`;

/** 処理中の印を持つ task への回答の拒否文(ADR 0236 決定3・ADR 0399 決定6・ADR 0407 決定2)、印が無ければ undefined。PR をまだ記録して
 *  いない根(収束が PR を探して作っている途中か、断念の回答が PR を探している途中 —— ADR 0431 決定3)は task を名指す。 */
export function inFlightRefusalOf(db: Db, landing: Pick<Landing, "isMarked"> | undefined, taskIds: string[]): string | undefined {
  const marked = taskIds.find((id) => landing?.isMarked(id));
  if (marked === undefined) return undefined;
  const prNumber = getTask(db, marked)!.pr_number;
  return prNumber === null ? `the board is looking for or opening the PR of task ${marked} right now — answer again in a moment` : prInFlightRefusal(prNumber);
}

const headBranchLabel = (head: PrHeadRef) => `${head.branch} on head repo ${repositoryLabel(head.repo)}`;
const headLocation = (head: PrHeadRef | undefined) => head === undefined ? "" : ` (${headBranchLabel(head)})`;

/** spec #3273 text A6: PR の merge の失敗の拒否と tick の question 本文に、失敗が何でも足す。ADR 0482 決定2・4・9・10: GitHub が保護ブランチとの
 *  conflict と言う、盤面が最後に push した head の PR は盤面が追いつき、clean なら push、conflict なら解き手(受けられなければ作業台と question)が
 *  解き、人間は新しい head の CI の後に答え直す。CI が緑の head を解く契機は `merge` の回答(ADR 0482 の Status 追記)。外から head への merge で解く道も残る(ADR 0376 決定9)—— rebase・force-push した head は書き換えと
 *  して扱われ(決定7)、盤面は人間の push を見分けないので、答え直した `merge` は push した commit を列挙して1回拒まれ、question が立て直される
 *  (ADR 0387 決定3 / ADR 0394 決定3)。 */
export function conflictedPrRoute(prNumber: number, workspace: WorkspaceConfig, head: PrHeadRef | undefined): string {
  const protectedName = protectedBranch(workspace);
  // ADR 0438 決定2・3: 待つか外から解くか(解き手を cancel するか)の選択に語の意味が要るので、定義を挿す
  return withDefinitions(` If PR #${prNumber} conflicts with ${protectedName} and its head is the one the board last pushed, the board resolves that. ` +
    "While that head's CI is green, it starts when you answer `merge`, and refuses that answer; otherwise it starts without an answer. " +
    `It merges ${protectedName} into the head and pushes the result when that merge is clean; otherwise it raises a conflict resolver to resolve the merge, ` +
    "or opens a workbench and asks you in a question when a resolver cannot take it. Answer again once the board has pushed the new head and its CI has reported. " +
    `To resolve it yourself instead, ${ownMergeRoute(workspace, head)}`, "conflictResolver");
}

/** 盤面が push しない head を、人間が外からの merge で進める手(ADR 0376 決定9)。 */
export function ownMergeRoute(workspace: WorkspaceConfig, head: PrHeadRef | undefined): string {
  const instructions = head === undefined
    ? "the PR's head in your own clone and push it"
    : `${head.branch} in your own clone and push it to head repo ${repositoryLabel(head.repo)}`;
  return `merge ${protectedBranch(workspace)} into ${instructions} — ` +
    "do not rebase or force-push; the board treats such a head as rewritten outside — " +
    "then answer `merge`: the board refuses it once, listing the commits you pushed, and closes this question — answer `merge` on the new question it names to merge.";
}

/** ADR 0387 決定1・2: 盤面の記録に無い head の question の本文と `merge` の拒否文が共有する句。ADR 0401 決定3: push の後・記録の前に
 *  盤面が落ちると盤面自身の push もこの head になるので、誰が push したかを断定せず、その場合もありうると言う(`ownPush`)。 */
const unrecordedHeadText = {
  subject: (prNumber: number, head: string, headRef?: PrHeadRef) => `PR #${prNumber}'s head ${head}${headLocation(headRef)} holds commits not in the board's push record`,
  noRecord: (prNumber: number) => `, and the board has no record of what it pushed to PR #${prNumber}`,
  onGitHub: "review the PR's commits on GitHub",
  log: (lastPushed: string, head: string) => `\`git log ${lastPushed}..${head}\``,
  ownPush: " The board may have pushed them itself and stopped before recording the push.",
};

/** ADR 0387 決定1: 盤面の記録に無い head の、推奨 hold の merge question の本文 —— 盤面の知らない commit があることと、
 *  それを見るコマンド。最後に push した値が無ければ、比べる起点が無いことを言う。 */
const unrecordedHeadQuestionBody = (task: Task, prNumber: number, { head, headRef }: PrDiff, lastPushed: string | undefined) =>
  `"${task.title}": ${unrecordedHeadText.subject(prNumber, head, headRef)}` +
  (lastPushed === undefined
    ? `${unrecordedHeadText.noRecord(prNumber)} — ${unrecordedHeadText.onGitHub}.${unrecordedHeadText.ownPush} Merge, or hold?`
    : ` — the board's last recorded push is ${lastPushed}. See them with ${unrecordedHeadText.log(lastPushed, head)}.${unrecordedHeadText.ownPush} Merge, or hold?`);

/** spec #3273 text A4c: 外の push が落とした内容の、推奨 hold の merge question の本文。 */
const outsidePushQuestionBody = (task: Task, prNumber: number, outside: OutsidePush, headRef?: PrHeadRef) =>
  `"${task.title}": PR #${prNumber}'s head${headLocation(headRef)} was moved outside the board and ${lacksContentOf(outside)}. Merge, or hold? ` +
  "The first `merge` is refused once and opens a workbench where you decide whether that content comes back.";

/** ADR 0370 決定1 / ADR 0242 決定1: token を待ったら、fetch が交渉用の ref を読む前に比べ直す。
 *  その同期区間で GitHub の head と、必要なら最後に push した head を、検査済みのブランチと比べる。head の出所(ADR 0387 決定1)は
 *  積み残しの比較対象の有無に依らず読む —— 最後に push した値と違う head は、祖先関係を読むために取る。 */
export async function checkPrMergeContent(
  db: Db,
  workspace: WorkspaceConfig,
  taskId: string,
  pr: PrDiff & { number: number; lastPushed: string | undefined },
  { auth, compareRefs, now, fetchProtectedBase }: { auth: GitHubAuth | undefined; compareRefs: () => void; now: () => Date; fetchProtectedBase?: boolean },
): Promise<{ left: string[]; head: ResolvedPrHeadOrigin }> {
  compareRefs();
  let targets = leftBehindTargets(db, workspace, taskId);
  const forContent = targets.length > 0;
  // ADR 0395 決定4: the path floor still needs the exact head when there is no local task branch to compare.
  const forPaths = protectedPrBaseSha(workspace, pr) !== undefined && COMMIT_OID.test(pr.head);
  // 積み残しを比べないなら、取れない head は拒まず、祖先関係を確かめられない head と読む(ADR 0387 決定1)
  const headFetched = <T>(read: ReadResult<T>): T | undefined => {
    if (read.ok) return read.value;
    if (forContent) throw read.reason;
    return undefined;
  };
  const fetching = forContent || forPaths || pr.head !== pr.lastPushed ? prepareFetchCommitIfMissing(db, workspace, pr.head, auth, now) : undefined;
  // ADR 0462 決定3: 人間の merge も、着地済みの commit を除くために PR の保護ブランチの履歴を読める必要がある。
  const fetchingBase = fetchProtectedBase ? prepareProtectedPrBaseFetch(db, workspace, pr, auth, now) : undefined;
  if (fetching || fetchingBase) {
    const [fetch, fetchBase] = await Promise.all([fetching && tryReadAsync("prHeadFetch", () => fetching).then(headFetched), fetchingBase]);
    compareRefs();
    fetchBase?.();
    if (fetch) headFetched(tryRead("prHeadFetch", fetch));
    targets = leftBehindTargets(db, workspace, taskId);
  }
  const left = targetsLeftBehind(workspace, taskId, targets, pr.head, "outside");
  return { left, head: classifyOutsideHead(workspace, taskId, pr.head, pr.lastPushed, targets) };
}

/** 記録と手元の git から導く欄が同じことを言う、tick の待ち —— 二重に出さない(ADR 0549 決定2)。 */
const DERIVED_WAITS: Partial<Record<QueueWait, keyof LandingWait>> = {
  ci_repair: "ci_repair",
  protected_branch_ci: "ci_protected_branch_wait",
  content_left_behind: "content_left_behind",
};

/** 人間の読みに見せる積み残し。盤面が書く値と履歴で比べ(ADR 0507)、GitHub は読まず fetch もしない。比べられなければ積み残し(ADR 0242 決定3)。
 *  出さないのは、比べる値が無い PR(盤面が push した記録が無い)、解決できない workspace、盤面の push していない head を問う merge question が
 *  開いている根 —— その head が内容をもう運んでいるか、`merge` がそれを運ぶ手順である。
 *  表示なので止まりは立てない: 覚えた repo は照らさず(食い違えば Quarantine を立てる、ADR 0378 決定8)、ref は基準と比べない —— 回答時の比較
 *  (ADR 0370)が `merge` を守る。registry が読めないときの盤面全体の停止だけは、解決そのものが立てる。 */
function showsContentLeftBehind(db: Db, resolve: WorkspaceResolver | undefined, rootId: string, prNumber: number | undefined): boolean {
  const candidate = prNumber === undefined ? taskBranch(rootId) : lastPushedHead(db, rootId);
  if (!resolve || candidate === undefined || asksOutsideHead(db, rootId)) return false;
  const place = tryRead("landingRootWorkspace", () => resolve(derivedWorkspace(db, getTask(db, rootId)!)));
  return place.ok && hasContentLeftBehind(db, { ...place.value, checkRememberedRepo: (at) => at }, rootId, candidate, "board");
}

/** 根の開いている merge question が、盤面の push していない head(書き換え・巻き戻しを含む)を問うているか(ADR 0394 決定1)。 */
const asksOutsideHead = (db: Db, rootId: string): boolean =>
  db
    .prepare("SELECT 1 FROM tasks WHERE type = 'question' AND status = 'todo' AND question_pending_merge_task_id = ? AND question_pr_merge_outside_sha IS NOT NULL")
    .get(rootId) !== undefined;

/** `prNumber` が無い着地(ローカルの merge)は、保護ブランチの CI を待たない。`resolve` が無ければ積み残しを読まない。 */
function landingWaitOf(db: Db, resolve: WorkspaceResolver | undefined, rootId: string, prNumber?: number): LandingWait {
  const ciRepair = unsettledCiRepairOf(db, rootId);
  const stage = prNumber === undefined ? undefined : ciRedRecordOf(db, rootId, prNumber).protectedBranchStage(lastPushedHead(db, rootId) ?? "");
  return {
    ...(ciRepair && { ci_repair: ciRepair }),
    ...(typeof stage === "object" && { ci_protected_branch_wait: stage }),
    ...(showsContentLeftBehind(db, resolve, rootId, prNumber) && { content_left_behind: true }),
  };
}

/** PR を開いた根の行が運ぶ、PR が動いていない理由 —— merge question の無い PR(無人 merge のキュー、`external`)でも読める。待ちの記録は PR の決着では
 *  消えないので、着地が終わった根は null。理由が無い PR も null。PR を持たない根は、着地が remote を待つ間だけ値を持つ(ADR 0553 決定3)。`landing` が無ければ、
 *  tick が残した理由も remote の待ちも読まない。 */
export function landingWait(
  db: Db, task: Pick<Task, "id" | "pr_number">, resolve?: WorkspaceResolver, landing?: Pick<Landing, "queueReasonOf" | "remoteWaitOf">,
): RootLandingWait | null {
  const remote = landing?.remoteWaitOf(task.id);
  const waited = remote && { remote };
  if (task.pr_number === null || !yetToLand(db, task.id)) return waited ?? null;
  const wait = landingWaitOf(db, resolve, task.id, task.pr_number);
  const reason = landing?.queueReasonOf(task.id);
  const derived = reason && "waiting" in reason ? DERIVED_WAITS[reason.waiting] : undefined;
  const shown = { ...waited, ...wait, ...(reason && !(derived && wait[derived]) && { queue_reason: reason }) };
  return Object.keys(shown).length > 0 ? shown : null;
}

/** 盤面が根 `rootId` に追いつきを撃たない間 —— 作業台に倒れたか昇格の失敗の question が開いた根は人間の答えを待ち、昇格を断念した根には push しない
 *  (ADR 0225)。 */
const catchUpWaitsForHuman = (db: Db, rootId: string): boolean => catchUpWaitsForAnswer(db, rootId) || promotionAbandoned(db, rootId);
const catchUpWaitsForAnswer = (db: Db, rootId: string): boolean =>
  openWorkbenchQuestionIds(db, rootId).length > 0 || stoppingPrPromotionQuestionIds(db, rootId).length > 0;

/** 根の PR の `head` への人間の `merge` の回答が、古い組に当たって拒まれたことがあるか(ADR 0529 決定5)。 */
const mergeAnsweredOn = (db: Db, rootId: string, head: string): boolean =>
  listEvents(db, rootId).some(({ payload }) => payload.kind === "ci_pair_stale" && payload.trigger === "answer" && payload.head === head);

/** ADR 0482 の Status 追記(決定3・9): 盤面が根の PR の conflict を解かずに置いていれば、その head。 */
function conflictLeftOn(db: Db, rootId: string): string | undefined {
  const left = latestEventOfTask(db, rootId, "pr_conflict_left");
  if (!left || (latestEventOfTask(db, rootId, "pr_conflict_left_ended")?.id ?? 0) > left.id) return undefined;
  const { head } = left.payload;
  return head === lastPushedHead(db, rootId) && !mergeAnsweredOn(db, rootId, head) ? head : undefined;
}

export function landingAnnotation(
  db: Db,
  task: QuestionColumns<TierRef> & Pick<Task, "id">,
  resolve?: WorkspaceResolver,
): ({ blocked_by: LandingBlock["kind"] | null; conflict_awaits_merge?: true } & LandingWait) | null {
  const kind = questionKindOf(task);
  let landingTaskId: string;
  switch (kind.kind) {
    case "local_merge":
    case "pr_merge":
      landingTaskId = kind.task_id;
      break;
    case "escalation":
    case "failure":
    case "premise_breach":
    case "broken_probe":
    case "approval":
    case "recipient":
    case "pr_promotion_retry":
    case "proposal":
    case "quarantine":
    case "stop_reason":
    case "intake":
    case "cli_auth_expiry_warning":
    case "instruction_approval":
    case "issue_version_approval":
    case "kept_work":
    case "merge_back_workbench":
    case "merge_back_failure":
      return null;
  }
  const blocked_by = landingBlock(db, landingTaskId)?.kind ?? null;
  // 渡る行の status は表示用なので保存された値で見る
  const { status } = getTask(db, task.id)!;
  // 盤面の一覧は決着済みの question も全部返すので、そこで git を走らせると費用が盤面の履歴の長さに比例する
  const wait = landingWaitOf(db, isSettled(status) ? undefined : resolve, landingTaskId, kind.kind === "pr_merge" ? kind.pr : undefined);
  return {
    blocked_by,
    ...wait,
    // 門が閉じている間と積み残しがある間の `merge` の回答は、解く契機にならずに拒まれる
    ...(kind.kind === "pr_merge" && status === "todo" && blocked_by === null && !wait.content_left_behind && !catchUpWaitsForHuman(db, landingTaskId) &&
      conflictLeftOn(db, landingTaskId) !== undefined && { conflict_awaits_merge: true as const }),
  };
}

/** `reraised` は回答の寄り道の中で question を立て直して拒んだこと(ADR 0394 決定3)。`notice` は retry の回答の取り込みが作業台を残したときの text C6 か、消せなかったと言う文(1つの作業台に1行)。`takenIn` は回答の取り込みが作業台の tip を
 *  取り込んだこと(spec #3273 text A10)。 */
export type RootVerdict = { taskId: string; verdict: LandingVerdict; notice?: string; takenIn?: true; reraised?: true };

/** 盤面がまだ着地を運ぶ根(GLOSSARY.md「着地」)。`outlivedForkSource` は lineage が読んだ事実で、PR を開く前の追いつきに
 *  使う。`lineageError` は lineage が読めなかった候補 —— 根かどうか分からないので、根として門を読み、開いていれば人間に失敗を見せる
 *  (ADR 0241 決定3)。 */
interface LandingRoot {
  task: Task;
  outlivedForkSource: boolean;
  lineageError?: unknown;
  /** ADR 0500 決定2: 祖先の着地した tip —— task 自身の tip がこれに含まれれば着地済み。 */
  landedTip?: string;
}

/** 盤面の外で決着した PR の観測の綴り —— merge と閉じたことを、互いにも執行とも区別する(ADR 0079 決定4 / ADR 0229 決定4)。 */
const OBSERVED = { MERGED: "pr_merge_observed", CLOSED: "pr_close_observed" } as const;

/** 読んだ PR の決着の綴り(ADR 0265 決定5): 盤面自身の名義の merge は執行(`pr_merged`)—— merge の後・記録の前に落ちた
 *  盤面の merge —— で、それ以外は観測。名義は `gh pr view --json mergedBy` の login で、App は `app/<slug>`(#2079 で実測)。 */
function prOutcomeKind(state: keyof typeof OBSERVED, mergedBy: string | null) {
  return state === "MERGED" && mergedBy === `app/${GITHUB_APP_SLUG}` ? "pr_merged" : OBSERVED[state];
}

/** 根に刻む PR の決着の記録。merge の記録は GitHub がその PR で merge した head を持つ(ADR 0500 決定5)。 */
type PrOutcome = Extract<TaskScopedPayload, { kind: "pr_merged" | "pr_merge_observed" | "pr_close_observed" }>;

/** 読んだ PR の決着の記録(`prOutcomeKind` の綴り)。`head` は読んだ PR の head —— merge の後に push しても動かない(#4748 で実測)。 */
function prOutcome({ state, mergedBy, head }: Pick<PrStateRead, "state" | "mergedBy" | "head">, prNumber: number): PrOutcome {
  if (state === "OPEN") throw new Error(`PR #${prNumber} is still open, so it has no outcome to record`);
  const kind = prOutcomeKind(state, mergedBy);
  return kind === OBSERVED.CLOSED ? { kind, pr_number: prNumber } : { kind, pr_number: prNumber, head };
}

/** 根の PR の決着(ADR 0265 決定2): merge されたか閉じられたか、盤面の執行(`pr_merged`)か観測か。決着していなければ null。
 *  決着はどの経路でも PR を開いた根の id に刻まれる(決定1)ので、根の記録だけを読む。読み手はすべてこれを通る。merge なら GitHub が merge した
 *  head も返す(ADR 0500 決定5)。続けると答えた根では、それより前の決着は前の PR のもので、今の PR(まだ無くても)の決着ではない(ADR 0555 決定3)。
 *  `asked` を渡せば、今の PR でなく、`since` の event の後に刻まれた PR `prNumber` の決着を返す。 */
export function rootPrOutcome(
  db: Db,
  taskId: string,
  asked?: { prNumber: number; since: number },
): { state: "MERGED"; observed: boolean; prNumber: number; head: string } | { state: "CLOSED"; observed: true; prNumber: number } | null {
  const row = db
    .prepare(
      `SELECT kind, json_extract(payload, '$.pr_number') AS pr_number, json_extract(payload, '$.head') AS head FROM events
        WHERE task_id = @taskId AND kind IN ('pr_merged', '${OBSERVED.MERGED}', '${OBSERVED.CLOSED}') AND id > COALESCE(@since, ${landingContinuedAtSql("@taskId")})
          AND (@prNumber IS NULL OR json_extract(payload, '$.pr_number') = @prNumber) ORDER BY id DESC LIMIT 1`,
    )
    .get({ taskId, since: asked?.since ?? null, prNumber: asked?.prNumber ?? null }) as { kind: string; pr_number: number; head: string } | undefined;
  if (!row) return null;
  if (row.kind === OBSERVED.CLOSED) return { state: "CLOSED", observed: true, prNumber: row.pr_number };
  return { state: "MERGED", observed: row.kind !== "pr_merged", prNumber: row.pr_number, head: row.head };
}

/** 根 `rootId` の、閉じたと記録した PR の番号 —— 続けた後の PR の探索が、閉じたままのものを除く(ADR 0555 決定3)。 */
const closedPrNumbers = (db: Db, rootId: string): number[] =>
  listEvents(db, rootId).flatMap(({ payload }) => (payload.kind === OBSERVED.CLOSED ? [payload.pr_number] : []));

/** `rootPrOutcome` の merge だけ —— 着地を終える読み手(ADR 0500 決定5)が読む。 */
type RecordedMerge = Extract<ReturnType<typeof rootPrOutcome>, { state: "MERGED" }>;

/** ADR 0265 決定6 / ADR 0399 決定6: この根が子に課す塞ぎ —— PR と種類(ADR 0413 決定3)。人間が打ち切った根か、盤面の外で閉じた PR の根で、
 *  打ち切りが先(ADR 0555 決定5)。打ち切りは PR 番号の無い根も塞ぐ(ADR 0431 決定4)。どちらでもなければ undefined。 */
function rootBlocking(db: Db, root: Pick<Task, "id" | "pr_number">): Omit<BlockingRoot, "task_id"> | undefined {
  if (landingDropped(db, root.id)) return { pr_number: root.pr_number, kind: "landing_dropped" };
  const outcome = rootPrOutcome(db, root.id);
  return outcome?.state === "CLOSED" ? { pr_number: outcome.prNumber, kind: "pr_closed" } : undefined;
}

/** 打ち切った根が GitHub に残したもの —— 番号の無い根は PR が在るか分からず、push が一度も届いていないこともある(ADR 0553 決定7)ので、ブランチを名指す(ADR 0431 決定4)。 */
export const leftOnGitHub = ({ task_id, pr_number }: BlockingRoot) => (pr_number === null ? `its branch ${taskBranch(task_id)}` : `PR #${pr_number}`);

/** 根の下に未決着の task(question を除く)が残っているか。 */
function hasUnsettledTaskUnder(db: Db, rootId: string): boolean {
  return db
    .prepare(`${subtreeSql("?")} SELECT 1 FROM tasks WHERE id IN (SELECT id FROM subtree) AND type <> 'question' AND ${unsettledSql("status")} LIMIT 1`)
    .get(rootId) !== undefined;
}

/** 根に塞がれた子(ADR 0265 決定6)の唯一の述語: lineage の帰り先を辿ると盤面の外で閉じた PR の根(人間が打ち切った根も、ADR 0399 決定6)のブランチに行き着き、
 *  その根の内容がまだ保護ブランチに無い(ADR 0250 決定1 の前の場合)。帰り先は pickup がブランチを切るときの lineage そのもので、
 *  完了した修理の review は修理のブランチへ、修理は根へ帰るので、行き着く先まで辿る。question は pickup されないので当たらない。
 *  塞ぐ根が祖先にいなければ git を読まない。workspace や git が読めなければ当たらない —— pickup が自分の経路で同じ失敗を見せる。ただし
 *  打ち切った根が祖先にいれば、そのブランチが名前の場所に無いときも読めないときも塞ぐ(別の checkout で登録し直した名前 —— 子の pickup が
 *  workspace を Quarantine に落とさない、ADR 0399 決定5)。 */
export function blockingRootOf(db: Db, resolve: WorkspaceResolver | undefined): BlockingRootOf {
  return (task) => {
    const ancestors: Task[] = [];
    for (let id = task.parent_id; id !== null; ) {
      const ancestor = getTask(db, id)!;
      ancestors.push(ancestor);
      id = ancestor.parent_id;
    }
    if (task.type === "question" || !resolve || !ancestors.some((a) => rootBlocking(db, a) !== undefined)) return null;
    const dropped = ancestors.find((a) => landingDropped(db, a.id));
    const droppedBlock = dropped && { task_id: dropped.id, ...rootBlocking(db, dropped)! };
    const block = tryRead("blockingRoot", () => {
      const workspace = resolve(derivedWorkspace(db, task));
      if (droppedBlock && !taskBranchExists(workspace, droppedBlock.task_id)) return droppedBlock;
      const base = declaredProtectedBranchRef(workspace);
      for (let current: Pick<Task, "type" | "parent_id"> = task; ; ) {
        const branch = lineageTaskBranch(db, workspace, current, base);
        const target = ancestors.find((a) => taskBranch(a.id) === branch);
        if (!target) return null;
        const blocking = rootBlocking(db, target);
        if (blocking !== undefined) return taskHasContentToLand(workspace, target.id, base) ? { task_id: target.id, ...blocking } : null;
        current = target;
      }
    });
    return block.ok ? block.value : (droppedBlock ?? null);
  };
}

/** ADR 0482 決定7 / ADR 0492 決定2: 根の解き手 `resolver` の pickup が待つ相手 —— path が重なり、人間を待たずに着地へ進む根(無人 merge の
 *  キューにいて CI と merge だけを待つ —— 着地の門が開いていて(生きている受け手も、付いた子も、異議も無い)、追いつきの作業台も昇格の question も
 *  無い)か、path が重なる先の根の解き手(`rootResolversAhead`)。重なりは各根の `task/<root>` が保護ブランチに対して変える path で読む(PR の無い根も
 *  同じ)。`named` は解き手の名前の場所で、`task/<root>` がそこに無い根は別の workspace の根なので比べない。merge back の解き手は何も待たない。
 *  generator なのは、pickup は最初の1件で外し、表示は全部を並べる(ADR 0543 決定3)から。 */
export function* resolverPickupAwaits(db: Db, named: WorkspaceConfig, resolver: Task): Generator<Extract<WaitedFor, { kind: "root" }>, void> {
  const protectedRef = exactProtectedBranchRef(named);
  if (!isRootResolver(db, resolver.id, protectedRef)) return;
  const rootPaths = new Map<string, string[]>();
  const pathsOfRoot = (rootId: string) => {
    let paths = rootPaths.get(rootId);
    if (paths === undefined) {
      paths = taskBranchExists(named, rootId) ? diffTreeEntries(named.path, protectedRef, `refs/heads/${taskBranch(rootId)}`, { mergeBase: true }).map(({ path }) => path) : [];
      rootPaths.set(rootId, paths);
    }
    return paths;
  };
  const overlapsOwnRoot = overlapsAnyOf(pathsOfRoot(resolver.parent_id!));
  const rootOverlaps = (rootId: string) => pathsOfRoot(rootId).some(overlapsOwnRoot);
  for (const { task_id, pr_number } of listPendingAutoMerges(db)) {
    if (
      landingBlock(db, task_id) === null &&
      liveCatchUpWorkbench(db, task_id, protectedRef) === undefined &&
      stoppingPrPromotionQuestionIds(db, task_id).length === 0 &&
      rootOverlaps(task_id)
    ) yield { kind: "root", reason: "overlap_landing", task_id, pr_number };
  }
  for (const id of rootResolversAhead(db, resolver.id, protectedRef)) {
    if (rootOverlaps(getTask(db, id)!.parent_id!)) yield { kind: "root", reason: "overlap_resolver", task_id: id };
  }
}

/** question 自身の記録に残る観測(ADR 0265 決定1)。根から導く種類を除いた印の全部 —— 種類を足してここを足さないと typecheck が落ちる。 */
const QUESTION_RECORDED_SQL = Object.keys({
  auto_merge_requeued: true,
  pr_promotion_observed: true,
  landing_failure_over: true,
  landing_failure_replaced: true,
  closed_pr_nothing_left: true,
  root_pr_merged_observed: true,
  conflict_settled_outside_observed: true,
  task_branch_lost_observed: true,
  pair_retired_observed: true,
  workspace_deleted_observed: true,
  quarantine_released: true,
  quarantine_replaced: true,
  routing_proposal_stale: true,
  memory_proposal_stale: true,
} satisfies Record<Exclude<SettledByObservation, RootSettledByObservation>, true>)
  .map((kind) => `'${kind}'`)
  .join(", ");

/** 観測で閉じた question の印(ADR 0265 決定7): 回答なしで done の question の観測の種類、それ以外は null。question 自身の記録を先に引き、
 *  記録の無い merge question の決着は根に刻まれる(決定1)ので、question が問うた PR の、立った後の決着を根の決着の読みから引く —— 続けた根は複数の PR の
 *  決着を持ち、開き直された PR は前に閉じられた決着も持つ(ADR 0555 決定3)。 */
export function settledByObservation(db: Db, question: Pick<Task, "id" | "question_pending_merge_task_id" | "question_pending_merge_pr">): SettledByObservation | null {
  const row = db
    .prepare(
      `SELECT status = 'done' AND NOT EXISTS (SELECT 1 FROM events WHERE task_id = tasks.id AND kind = 'question_answered') AS observed,
         (SELECT kind FROM events WHERE task_id = tasks.id AND kind IN (${QUESTION_RECORDED_SQL}) ORDER BY id DESC LIMIT 1) AS kind
         FROM tasks WHERE id = ?`,
    )
    .get(question.id) as { observed: number; kind: SettledByObservation | null };
  if (!row.observed) return null;
  // ADR 0407 決定2: 失われた ref を諦める受理が閉じた merge question は、根の決着でなく question 自身の記録が理由を言う
  if (row.kind !== null || question.question_pending_merge_task_id === null) return row.kind;
  if (mergeQuestionWasReplaced(db, question)) return null;
  const since = latestEventOfTask(db, question.id, "task_registered")!.id;
  const outcome = rootPrOutcome(db, question.question_pending_merge_task_id, { prNumber: question.question_pending_merge_pr!, since });
  return outcome && (outcome.observed ? OBSERVED[outcome.state] : "pr_merged");
}

/** done の work の着地の状態(ADR 0265 決定7): 根の PR の merge → 打ち切り(ADR 0555 決定5)→ 閉じた PR → 無人 merge キュー → 開いた merge question → 内容で
 *  終わった(`landing_finished`)→ ブランチを失って死んだ(効いている失われた event、ADR 0407 帰結)→ 削除の扉が着地を終えた
 *  (`landing_ended_workspace_deleted`、ADR 0421 決定2)→ キューからの取り下げ、の順に記録から導く。内容で終わっても決裁は残る(決定3)ので、
 *  生きているキューの行と merge question を先に言う。done の work でない行と、どれも無い行(PR を開く前で止まっている根・
 *  根でない行)は null。キューに残る理由は `landingWait` が言う(ADR 0549 決定2)。 */
export function landingState(db: Db, task: Pick<Task, "id" | "type" | "workspace" | "parent_id" | "interview_target_id"> & { status: string }): LandingState | null {
  if (task.type !== "work" || task.status !== "done") return null;
  const outcome = rootPrOutcome(db, task.id);
  if (outcome?.state === "MERGED") return outcome.observed ? "merge_observed" : "merged";
  // ADR 0399 決定6: PR が在れば記録の repo に残る
  if (landingDropped(db, task.id)) return "dropped";
  if (outcome) return "close_observed";
  if (isQueuedForAutoMerge(db, task.id)) return "auto_merge_queue";
  if (db.prepare("SELECT 1 FROM tasks WHERE type = 'question' AND status = 'todo' AND question_pending_merge_task_id = ?").get(task.id)) return "merge_question";
  if (latestEventOfTask(db, task.id, "landing_finished")) return "landed";
  // ADR 0407 帰結: ブランチを失って終わった死んだ work —— 根かどうかを問わない。編集の無い(失われた sha = 作成時の sha)ものと透明は成果を失っていない(ADR 0265 Status 追記)
  if (lostWorkIsDead(db, task)) return "branch_lost";
  // ADR 0421 決定2: 削除の扉が着地を終えた task —— PR を持てば PR は GitHub に残る
  if (latestEventOfTask(db, task.id, "landing_ended_workspace_deleted")) return "workspace_deleted";
  return (latestEventOfTask(db, task.id, "auto_merge_withdrawn")?.id ?? 0) > landingContinuedAt(db, task.id) ? "withdrawn" : null;
}

/** ADR 0546 決定7: done の task の成果を運ぶ根 —— 自分と祖先のうち PR かローカルの merge question を持つ最も近い task(無人 merge の行は PR の根だけが
 *  持つ)、無ければ木のいちばん上。着地しないか、もう着地を待たなければ undefined: cancel された work が途中にある(ADR 0271 決定1)、根の着地が終わった、
 *  根の PR が決着した(閉じた PR か打ち切った根の仕事を問う question が開いている間は根を返す、ADR 0555 決定6・帰結)、自分も根も着地の対象でない(ブランチの無い人間の work)。記録だけを読み、git の系譜は解かない。 */
export function awaitedCarrier(db: Db, task: Task): Task | undefined {
  // ADR 0555 帰結: 残った仕事を問う question が開いている間は、人間の番である
  const asksLeftWork = (id: string) => leftWorkQuestionOpen(db, id);
  if (landingEnded(db, task.id) && !asksLeftWork(task.id)) return undefined;
  const asked = db.prepare("SELECT 1 FROM tasks WHERE question_pending_local_merge_task_id = ?");
  let carrier = task;
  while (carrier.pr_number === null && carrier.parent_id !== null && !asked.get(carrier.id) && !asksLeftWork(carrier.id)) {
    carrier = getTask(db, carrier.parent_id)!;
    if (carrier.type === "work" && carrier.status === "cancelled") return undefined;
  }
  if (asksLeftWork(carrier.id)) return carrier;
  if (landingOver(db, carrier.id) || rootPrOutcome(db, carrier.id) !== null) return undefined;
  return !isSettled(carrier.status) || yetToLand(db, carrier.id) || yetToLand(db, task.id) ? carrier : undefined;
}

/** 根 `rootId` が着地したなら、着地した内容が決まった event の id —— merge なら merge された head を盤面が知った時、ほかは着地の記録。着地していなければ undefined。
 *  記録だけを読む。 */
function contentLandedAt(db: Db, rootId: string): number | undefined {
  const outcome = rootPrOutcome(db, rootId);
  return (db
    .prepare(
      `SELECT COALESCE(
         (SELECT MIN(id) FROM events WHERE task_id = @rootId AND kind IN ('pr_opened', 'pr_branch_pushed') AND json_extract(payload, '$.sha') = @head),
         (SELECT MAX(id) FROM events WHERE task_id = @rootId AND kind IN ('pr_merged', 'pr_merge_observed', 'local_merge_executed', 'landing_finished', 'nothing_to_land')))`,
    )
    .pluck()
    .get({ rootId, head: outcome?.state === "MERGED" ? outcome.head : null }) as number | null) ?? undefined;
}

/** ADR 0552 決定3: done の task の成果が、まだこれから着地するか —— 運ぶ根が着地を待つか(`awaitedCarrier`)、最も近い着地した祖先に間に合わず、自分で根に
 *  なって運ぶ(ADR 0500 決定3)。根と一緒に着地したもの、帰り先の無いもの、人間が打ち切った根の下のものは、もう着地しない。閉じた PR の根の下のものは、残った仕事を問う
 *  question が開いている間だけ、まだ着地しうる(ADR 0555 帰結)。
 *  shortcut: 記録だけを読むので、閉じた根の内容が別の経路で保護ブランチに届いた後の子孫(ADR 0250 決定1)は、自分の PR を持つまで「着地しない」と読む。 */
export function stillToLand(db: Db, task: Task): boolean {
  if (awaitedCarrier(db, task)) return true;
  if (task.parent_id === null || !yetToLand(db, task.id) || whyNoReturnDestination(db, task.parent_id) !== undefined) return false;
  for (let up: string | null = task.parent_id; up !== null; ) {
    const ancestor: Task = getTask(db, up)!;
    const landed = contentLandedAt(db, up);
    if (landed !== undefined) return latestEventOfTask(db, task.id, "task_completed")!.id > landed;
    if (rootBlocking(db, ancestor)) return false;
    up = ancestor.parent_id;
  }
  return true;
}

/** ADR 0546 決定4: 開いた question が無くても、着地の終わっていない根 `root` の次の一手が人間の merge か —— 人間が保留か断念を選んだまま下に未決着の
 *  task が無い(`idle`)か、開いた PR が無人 merge のキューにも merge question にも載らず保留でもない(merge を盤面の外に任せた)。 */
export function mergeLeftToHuman(db: Db, root: Task, idle: boolean): boolean {
  const held = declineInForce(db, root.id, "pr_merge") !== undefined;
  const state = landingState(db, root);
  if (root.pr_number !== null && !held && (state === null || state === "withdrawn")) return true;
  return idle && (held || declineInForce(db, root.id, "local_merge") !== undefined ||
    // 問い直しが開いていれば、次の一手はその答え
    (promotionAbandoned(db, root.id) && openPrPromotionQuestionIds(db, root.id).length === 0));
}

/** 完了した task の成果がまだ着地していないか —— `landingState` の null は、着地を待つ task と、運ぶものが無いか親と一緒に着地して終わった
 *  task の両方なので、これで分ける。PR の決着(閉じたものも含む)を記録した根と、打ち切った根の下の task(ADR 0555 決定5)は待たない。 */
export function yetToLand(db: Db, taskId: string): boolean {
  return rootPrOutcome(db, taskId) === null && db.prepare(`SELECT 1 FROM tasks t WHERE t.id = ? AND ${awaitsLandingSql("t")}`).get(taskId) !== undefined;
}

/** 収束の根の候補の id を rowid の順(祖先が子孫より先)に返す —— SQL だけで、git は読まない。候補を SQL で先に絞り、
 *  lineage は候補にだけ解く(`landingRootOf`)ので、1回の git の呼び出しの数は着地の終わっていない木の大きさに比例し、
 *  盤面の歴史の長さには比例しない。候補は着地がまだ終わっていない完了 task(`landingUnendedSql` —— 削除の扉が終える集合と同じ述語)のうち、
 *  ローカル着地が人間の手にある根(未決着の local merge question、ADR 0289 決定1)を除いたもの。着地が終わった根(`landingEndedSql` —— merge の
 *  記録か内容で終わった PR の根の `landing_finished`(ADR 0265 決定3) / `nothing_to_land` / 打ち切り
 *  (ADR 0555 決定5) / 削除の扉が着地を終えた task の `landing_ended_workspace_deleted`(ADR 0421 決定2) / 効いている失われた event(ADR 0407
 *  決定1))は入らない。hold した根は候補に残り、撃つ側が hold の head と比べる(`landRoot`)。 */
function landingCandidateIds(db: Db): string[] {
  return db
    .prepare(
      `SELECT t.id FROM tasks t WHERE ${landingUnendedSql("t")} AND NOT ${localLandingOpenOrExecutedSql("t.id")} ORDER BY t.rowid`,
    )
    .pluck()
    .all() as string[];
}

/** ADR 0241 決定1 / ADR 0240 決定2: 候補が収束の根ならその根を返す。収束の回と着地を待つ完了タスクの数えはどちらもこれを通る。
 *  ADR 0378 決定7・8: convergence は repo を検査してから lineage を読み、件数の読み口は宣言の ref を使うだけ。盤面の外で閉じた PR の根は
 *  lineage の前に根の PR の決着の読み(`rootPrOutcome`)で外す。PR が開いている根の子孫も lineage の前に記録で外す
 *  (`openPrRootAbove`、ADR 0265 帰結 —— ADR 0250 決定3 を置き換えた): 根の内容が別の経路で保護ブランチに届けば根は
 *  内容で終わり(ADR 0265 決定3)、子孫は次に導くとき自分で根になる。今の記録を読むので、同じ回で先に終わった根の子孫は
 *  その回で自分で根になる。閉じた根と断念した根の子孫は記録で外さず、lineage に任せる(ADR 0250 決定1・2)—— 閉じた根には
 *  push せず、断念した根には撃たないので、どちらの根も子孫を運ばない。lineage が祖先のブランチへ帰る done の work は根では
 *  ない。workspace を解決できない候補と lineage が読めない候補は根かどうか分からないので根として返し、撃つ側がその根の
 *  失敗として人間に見せる —— lineage が読めない候補は、門を先に読み、開いていれば見せる(ADR 0241 決定3)。後始末が未了の木は、撃つ直前に根ごとに読む(`landRoot`)。 */
function landingRootOf(
  db: Db,
  resolve: WorkspaceResolver | undefined,
  id: string,
  readBase = declaredProtectedBranchRef,
  compareBeforeLineage?: (workspace: WorkspaceConfig) => void,
  recordMissingTipAt?: Date,
): LandingRoot | undefined {
  // ADR 0407 決定1: 候補は回の始めに読んだ一覧なので、回の途中で着地が終わった根(失われた ref の give-up を含む)を撃つ直前に読み直す
  if (landingEnded(db, id) || rootPrOutcome(db, id)?.state === "CLOSED" || openPrRootAbove(db, id)) return undefined;
  const task = getTask(db, id)!;
  const resolved = tryRead("landingRootWorkspace", () => resolve?.(task.workspace));
  const workspace = resolved.ok ? resolved.value : undefined;
  if (!workspace) return { task, outlivedForkSource: false };
  // ADR 0370 決定1: 収束だけが、lineage が ref を読む直前に比べる —— 表示と扉の読みは比べない
  const lineageRead = tryRead("landingRootLineage", () =>
    resolveTaskBranchLineage(db, workspace, task, readBase(workspace), { beforeRefRead: compareBeforeLineage && (() => compareBeforeLineage(workspace)) }),
  );
  if (!lineageRead.ok) {
    // 比較が根を止めた合図は、読めない lineage ではない(ADR 0522 決定8: 着地だけが見る型)
    if (lineageRead.reason instanceof RootStopped) throw lineageRead.reason;
    return { task, outlivedForkSource: false, lineageError: lineageRead.reason };
  }
  const lineage = lineageRead.value;
  // ADR 0508 決定4: 収束の読みは引けなかった着地した tip を刻む(着地を待つ task の数えは時刻を渡さず、何も書かない)—— 刻む失敗を読めない lineage と取り違えないよう読みの外で
  if (recordMissingTipAt) recordLandedTipsMissing(db, lineage.missingTips, recordMissingTipAt);
  // ADR 0380 決定3: 帰り先なしは「自分が根」と別の答え —— 着地の根に数えない。解き手は候補に入らない(`landingUnendedSql`、ADR 0500 決定8)
  if (lineage.branch || lineage.noReturn) return undefined;
  return { task, outlivedForkSource: lineage.outlivedForkSource, ...(lineage.landedTip !== undefined && { landedTip: lineage.landedTip }) };
}

/** `id` の祖先のうち、PR が開いていて子孫を記録で外している根を返す(ADR 0265 帰結)—— 着地が終わっておらず(失われた event も終わり、ADR 0407 決定1)、PR が決着も
 *  断念もしておらず、未回答の失敗 question で止まってもいない根。止まっている根は内容の確かめに届かず内容で終わらない
 *  (ADR 0240 決定2)ので、子孫を外さない —— 子孫は lineage に任せる。 */
function openPrRootAbove(db: Db, id: string): { id: string; prNumber: number } | undefined {
  const unfinishedPrAncestors = db
    .prepare(
      `${ancestorsSql("?")}
       SELECT t.id, t.pr_number AS prNumber FROM tasks t
        WHERE t.id IN (SELECT id FROM ancestors) AND t.pr_number IS NOT NULL AND NOT ${landingEndedSql("t.id")}`,
    )
    .all(id) as Array<{ id: string; prNumber: number }>;
  return unfinishedPrAncestors.find(
    (ancestor) =>
      rootPrOutcome(db, ancestor.id) === null &&
      !declineInForce(db, ancestor.id, "pr_promotion_retry") &&
      stoppingPrPromotionQuestionIds(db, ancestor.id).length === 0,
  );
}

const REGISTRY_STOPPED_REFUSAL = "the registry is unavailable, so landing is stopped; answer the registry question first, then answer this one again";

/** 回答が待つ根を回が候補にしなかった理由(ADR 0241 決定5 / ADR 0394 決定4)。error は回答の拒否文。 */
function exclusionOf(db: Db, taskId: string): Extract<LandingVerdict, { kind: "excluded" }> {
  const outcome = rootPrOutcome(db, taskId);
  if (outcome?.state === "CLOSED") {
    return {
      kind: "excluded",
      reason: "pull_request_closed",
      error: `PR #${outcome.prNumber} was closed outside the board, so ${taskBranch(taskId)} is not pushed to it`,
    };
  }
  const root = openPrRootAbove(db, taskId);
  if (root) {
    return {
      kind: "excluded",
      reason: "root_pull_request_open",
      error: `task ${taskId} waits for its root task ${root.id}'s PR #${root.prNumber} to finish landing; answer again once it has`,
    };
  }
  return { kind: "excluded", reason: "not_a_root", error: `task ${taskId} is no longer a landing root, so the board did not carry this answer` };
}

/** 収束を通る回答(retry と `merge`)が待つ根。 */
function answeredRootOf(db: Db, questionId: string): string | undefined {
  const question = getTask(db, questionId);
  return question?.question_pending_pr_promotion_task_id ?? question?.question_pending_merge_task_id ?? undefined;
}


export interface Landing {
  /** ADR 0241 決定1・2・5: 収束を突き、その回で扱った根ごとの verdict を返す。走っている回があれば、その後に
   *  ちょうど1回走る回の結果を返す。retry と、外の push が落とした内容の merge question への `merge`(ADR 0376 決定7)だけが
   *  `answering`(答えている question の id と、取り込みの event に残す回答者)を渡す —— その回はその question を開いていないと読み、
   *  引退の対象からも除く(ADR 0106 決定5)。CI の試した組が古い PR への `merge` 回答は `staleAnswer` を渡す(ADR 0529 決定5)—— その回は根の追いつきを
   *  撃ち、決定を根に刻む。回答は拒まれて question は開いたまま残るので、`answering` と違い、その question を開いていると読む。 */
  converge(options?: { answering?: { question: string; answerer: Answerer }; staleAnswer?: { root: string; pair: StalePair } }): Promise<RootVerdict[]>;
  /** 回答受理直前のバックストップ(ADR 0079 決定3)。merge 済み・閉じた PR を観測で決着させたら true、該当しない
   *  (merge question でない・GitHub・workspace が無い)か PR が開いている・印が付いていれば false。PR を読めなければ DomainError を
   *  投げる(ADR 0265 決定4)。 */
  observePullRequestOutcome(question: Task): Promise<boolean>;
  /** `merge` 回答が自分で読んだ、OPEN でない PR を、`observePullRequestOutcome` と同じ形で決着させる。印は見ない —— 別の経路が根の印を持って
   *  いないことは、呼び手が読みの後の同期区間で確かめる(ADR 0236 決定3)。 */
  settleReadOutcome(question: Task, read: PrStateRead): void;
  /** 続ける答え(`continuing`)か「打ち切る」を受ける直前の、根の PR の読み(ADR 0555 決定3)。merge されていれば、それを記録して昇格失敗の question `question` を回答なしで閉じ、true —— 呼び手は答えを
   *  実行しない。閉じた PR の question なら、読めなければ DomainError を投げる。受けてよければ false: 開いているか閉じている(続けるときは、閉じたことを先に記録する)、番号の無い根(続けた根と、出元 repo へ push して打ち切った根は除く —— PR を探して読む)、記録の repo が今の宣言と
   *  食い違って読む先が無い根、merge をもう記録した根(着地の終わらない根の出口、ADR 0500 決定9)、ほかの理由の question の読めない PR。印の付いた根も false で、呼び手が印を見て拒む。
   *  続けるときは食い違いも投げる —— 新しい PR を開けない(同 決定7)。 */
  observeMergeBeforeAnswer(question: Task, answer: { continuing: boolean }): Promise<boolean>;
  observeAutoMergeOutcomes(agentName: string): Promise<void>;
  /** Annotates a replacement question with the diff of the head it asks about. */
  reviewMergePaths(workspace: WorkspaceConfig, task: Task, pr: PrDiff | undefined): HumanMergePathReview | undefined;
  tick(kind: "auto_merge" | "outside_merge"): Promise<void>;
  /** ADR 0549 決定2: 最後の tick が根の PR を無人 merge のキューに残した理由。起動してから最初の tick までと、キューにいない根は undefined。 */
  queueReasonOf(rootId: string): QueueReason | undefined;
  /** ADR 0553 決定2・3: 根の着地が remote から答えを得られずに撃ち直している間の、いつからかと最新の原因。 */
  remoteWaitOf(rootId: string): { since: string; cause: string } | undefined;
  /** ADR 0553 決定4: 着地が remote から答えを得られなかった根の宛先へ、書き込まない到達確認を撃つ。通った根があれば収束を1回撃つ。前の呼び出しが終わるまで重ねない。
   *  投げない。 */
  recheckRemote(): Promise<void>;
  /** remote の側の失敗の question(ADR 0553 決定9)の確かめ直しのうち、PR の読み —— tick と走査が読む、宣言の repo が `repo` の PR を読み直す。workspace か dial を
   *  引けずに読めない PR も `fell` へ渡す。計測に足すのは GitHub の側の失敗だけ。 */
  recheckPrReads: RemoteRecheck;
  /** ADR 0535 決定4: cancel された保護ブランチの run `runId` に、盤面の再実行がもう残っていないか —— 着地の1回の再実行(ADR 0516 決定3)が済んで結果が
   *  出る猶予を過ぎたか、GitHub が断ったか、ほかの誰かが再実行した。後の2つは記録に無く、この盤面が起動してからの tick の答えだけを覚えるので、
   *  どれも知らなければ undefined —— 呼び手は run の attempt を読む。 */
  protectedBranchRerunSpent(runId: string): boolean | undefined;
  /** ADR 0482 決定4: pickup の head が保護ブランチとの conflict の解き手(`isRootResolver`)で根が PR を持てば、pickup の直前に根の PR を読み直し、
   *  外の push・merge・close なら解き手を盤面の名義で cancel する。拾わせないとき true —— cancel したとき、読めない・確かめられないとき(fail-closed、
   *  食い違いは根を止める)。解き手でない head・根の印が付いている(盤面自身の push の途中)・外の変化が無いなら false。ADR 0504 決定3: その前に、収束が
   *  解き手の (書く先, 運ばれる側) をもう導かなければ、PR を読まずに cancel して true(判じられなければ読み直しへ進む)。 */
  cancelResolverBeforePickup(head: Task): Promise<boolean>;
  /** ADR 0431 決定3: 根のタスクブランチの PR を、作る前の探索(ADR 0241 決定4)と同じ読みで探す —— 番号の無い根の断念を受ける前の確かめ。
   *  読めなければ投げる。 */
  findPrOf(rootId: string): Promise<FoundPr | null>;
  /** ADR 0236 決定2・3: 執行する経路が PR を開いた根に処理中の印を取り、印を放す関数を返す。既に印が付いていれば取らずに
   *  null を返す。印の鍵は PR を開いた根の id(ADR 0399 決定2)。 */
  takeInFlightMark(rootId: string): (() => void) | null;
  /** 根に印が付いているかを読むだけ —— 執行しない回答が印の付いた根の PR を拒むための口(ADR 0288 決定2)。 */
  isMarked(rootId: string): boolean;
  /** ADR 0225 の Status 追記: 印を持つ手が、昇格の断念を今受けても PR を push か merge しうるか —— そうなら断念の回答を拒む。無人 merge の tick は gh の
   *  merge を撃つ直前に断念を読み直すので、撃つまでは拒まない。 */
  refusesAbandon(rootId: string): boolean;
  /** ADR 0227 の Status 追記 / ADR 0549 決定4: merge question か昇格失敗の question への回答の処理の始まりを覚え、終わりを言う関数を返す —— 処理中の
   *  question を、tick と走査は観測で閉じない。処理中の印(`takeInFlightMark`)と違い、回答も執行も拒まない。 */
  beginAnswer(questionId: string): () => void;
  /** 収束がその workspace の根を着地させている間(根ごとの着地の入口から出口まで)、その根の id。読むだけ —— give-up の受理が拒むための口
   *  (ADR 0407 決定2 追記、#3732)。 */
  landingRootIn(workspace: string): string | undefined;
  /** 盤面の停止(issue #1851): 以後の `converge()` は回を始めず空を返し、走っている回と列に入った回の終わりで解ける。
   *  回の失敗では reject しない。 */
  stop(): Promise<void>;
}

export interface LandingDeps {
  db: Db;
  clock: Clock;
  /** ADR 0459 決定5: 解き手に写す担い手が通る assignee の門 —— 人間の登録と同じ registry の読み。 */
  assigneeDeps?: AssigneeDeps;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  github: GitHubClient | null;
  resolveAuthority?: (assignee: string | null, taskType: TaskType) => AuthorityProfile | undefined;
  defaultAgentName: string;
  /** PR 本文の帰属の段落(spec #4077 user story 14)が名指す根の assignee の icon を引く registry の候補。Absent → registry の無い盤面で、icon を名指さない。 */
  registryCandidates?: () => RegistryCandidates | undefined;
  isProtectedWorkspace?: (name: string) => boolean;
  /** merge された根の着地を終える前の、保護ブランチの写しと merge された head の fetch(ADR 0500 決定5)が使う盤面の GitHub 身元(ADR 0093)。 */
  githubAuth?: GitHubAuth;
  /** 作業台を開く基点(`resolveWorkspacesBaseDir` に渡す値、ADR 0371 決定7)—— 追いつきの conflict と、retry の取り込み。 */
  workspacesDir?: string;
  /** 盤面の状態の在り処 —— 基準の行が無い名前の最初の撮りが開く前の
   *  項で交差を拒み、名前の場所の git を読む前に所属の印を照らす(ADR 0399 決定7 / ADR 0436 決定3)。Absent → 着地は固定点も印も見ない。 */
  boardState?: BoardState;
  /** 走っている pickup の poll が終わると解ける。収束の回はこれを待ってから始まる —— 同じ checkout で pickup の
   *  fetch・checkout と着地の push が重ならない(GLOSSARY.md「収束」)。Absent → pickup を持たない盤面。 */
  pickupIdle?: () => Promise<void>;
  /** pickup の poll を今すぐ走らせる口 —— 無人 merge の tick で行が merge されてキューを外れたら突く(ADR 0482 決定7: その根を待つ解き手を次の契機まで待たせない)。
   *  Absent → pickup を持たない盤面。 */
  pollNow?: () => void;
  /** 走っている session を止める watchdog の口 —— 外の変化を観測した走っている解き手を止めて cancel する(ADR 0482 決定4)。Absent → 走っている
   *  解き手は止めず、観測は次の tick が読み直す。 */
  stopSession?: StopSession;
  /** 続く remote の側の失敗の計測と question。pickup と同じ1つを渡す —— 同じ repo の question が1枚にまとまる(ADR 0553 決定9)。Absent → pickup を持たない盤面。 */
  remoteFailures?: RemoteFailures;
}

type LandingFailureReason = Extract<LandingVerdict, { kind: "failed" }>["reason"];

const LANDING_NOTICE =
  "This PR was opened by the tidepool board after the task completed. The description above was written " +
  "before PR promotion, so it does not reflect landing state (push / PR / merge).";

/** ADR 0396 決定5: 作者が人間になる PR を、人間が手で開いた PR と見分ける手がかり。 */
const PR_OPENED_BY = "Opened by the tidepool board.";

/** ADR 0453 決定6・7: 根が書いた PR 本文か、根自身の作業記録から組んだ文 → 定型フッタ → `Closes #N` → 帰属の段落。末尾の PR_OPENED_BY も上限に数える(#4149)。 */
function composePrBody(db: Db, task: Task, author: VerbAuthor): string {
  const closes = task.github_issue_number == null ? [] : [`Closes #${task.github_issue_number}`];
  return composeGitHubBody({
    content: renderPrBody(db, task),
    trailer: [LANDING_NOTICE, ...closes, attribution(author, task.id), PR_OPENED_BY],
    taskId: task.id,
  });
}

/** #4152 / ADR 0453 決定7: PR 本文の後に根のブランチへ入った task のコメント —— task ごとに見出し・記録・帰属の段落。まとめて上限に収まれば
 *  1つに、収まらなければ task ごとに分ける —— 切れるのは長い task 自身だけで、印はその task を名指し、後の task の記録は欠けない。 */
function laterWorkComments(db: Db, entries: Array<{ task: Task; author: VerbAuthor }>): Array<{ taskIds: string[]; body: string }> {
  const comments = entries.map(({ task, author }) => ({
    taskIds: [task.id],
    body: composeGitHubBody({
      content: `# ${task.title} (task ${task.id})\n\n${renderPrTaskLog(db, task)}`,
      trailer: [attribution(author, task.id)],
      taskId: task.id,
    }),
  }));
  const joined = comments.map(({ body }) => body).join("\n\n");
  return joined.length <= GITHUB_BODY_MAX ? [{ taskIds: comments.flatMap(({ taskIds }) => taskIds), body: joined }] : comments;
}

/** PR が開いている根の verdict —— 収束はこの根にだけ後の task をコメントする(#4152)。 */
function openPrVerdict(verdict: LandingVerdict | undefined): verdict is { kind: "up_to_date"; prNumber: number } | { kind: "landed"; form: "pull_request_opened" | "open_pull_request_updated"; prNumber: number } {
  return verdict?.kind === "up_to_date" || (verdict?.kind === "landed" && (verdict.form === "pull_request_opened" || verdict.form === "open_pull_request_updated"));
}

/** #4152: 根の部分木(review の下の修理子も parent_id でたどる)で根より後に完了した done の work と統合レビュー(載るのは作業記録で、結論が先頭 ——
 *  見届けの結論を人間が PR で読む、ADR 0455 決定6)のうち、根の今の PR にまだ載せていないもの —— 完了の順。「後」は event id で比べる(時刻は同じでありうる)。RCA と人間向けの review は
 *  載せない。author は実行の事実(最新の完了を出した記録の主体、ADR 0466 決定5 —— review の空の assignee は Auditor、人間は human)。 */
function laterWorkToPost(db: Db, rootId: string): Array<{ id: string; author: string }> {
  return db
    .prepare(
      `${subtreeSql("@root")}
       SELECT t.id FROM tasks t
         JOIN events completed ON completed.id = (SELECT MAX(id) FROM events WHERE task_id = t.id AND kind = 'task_completed')
        WHERE t.id IN (SELECT id FROM subtree) AND t.id <> @root AND t.status = 'done'
          AND (t.type = 'work' OR ${integrationReviewSql("t.id")})
          AND completed.id > (SELECT MAX(id) FROM events WHERE task_id = @root AND kind = 'task_completed')
          AND t.id NOT IN (
            SELECT posted.value FROM events e, json_each(e.payload, '$.task_ids') posted WHERE e.task_id = @root AND e.kind = 'pr_comment_posted'
               AND json_extract(e.payload, '$.pr_number') = (SELECT pr_number FROM tasks WHERE id = @root)
          )
        ORDER BY completed.id`,
    )
    .all({ root: rootId })
    .map((row) => {
      const { id } = row as { id: string };
      return { id, author: executionEvent(db, id)!.actor_id };
    });
}

/** ADR 0073 / ADR 0105: the landing module owns the completed-root decision;
 *  workspace only supplies the generic content comparison shared with pickup. */
function taskHasContentToLand(workspace: WorkspaceConfig, taskId: string, base = protectedBranchRef(workspace)): boolean {
  return hasContentToLand(workspace, taskBranch(taskId), base);
}

/** 着地する中身があるか。完了の扉も PR 本文を求める前にこれで判じる(ADR 0453 決定6)—— `source` は記録する前の tip でもよい。 */
export function hasContentToLand(workspace: WorkspaceConfig, source: string, base: string): boolean {
  return branchMergeEffect(workspace, base, source).changesCandidate;
}

/** A PR promotion failure never rolls back completion or the tree rule (issue
 *  #19). It instead leaves a Tidepool-owned question whose retry points back
 *  to the completed task, where its branch and completion records still live. */
export function registerPrPromotionFailureQuestion(
  db: Db,
  task: Task,
  error: string,
  now: Date,
  // 失敗した操作(PR の作成・push・ローカル着地)を名指さない —— 根ごとの catch は操作を知る前に落ちる。本文は失敗の理由で終わる
  purpose = `Landing completed task "${task.title}" failed: ${error}`,
  tip: string | null = null,
  repoMismatch = false,
  protectedRef?: string,
  agreedHead?: string,
): void {
  db.transaction(() => {
    const question = registerPrPromotionQuestion(db, task, `PR promotion failed: ${task.title}`, purpose, now, tip, repoMismatch ? "repo_mismatch" : undefined);
    if (protectedRef) recordCatchUpFall(db, task.id, question.id, protectedRef, agreedHead, now);
  })();
}

/** 続く失敗を問う昇格失敗の question を立て、盤面が閉じてよい印を同じ transaction で根に刻む —— 無人 merge の tick か10分ごとの走査で GitHub の側でない失敗が
 *  続く PR の根(ADR 0549 決定3〜5)と、収束が remote から答えを得られない根(ADR 0553 決定7)。断念した根では、受理された `retry` が断念を終えて無人の merge に戻す(ADR 0225 の Status 追記)ので、そう言い、推奨しない。 */
function registerLandingFailureQuestion(db: Db, task: Task, purpose: string, now: Date, by: LandingFailureAsker): void {
  // 収束は、断念した根を merge の記録があるときだけ撃つ —— そのときの `retry` は push も merge もしない
  const abandoned = by === "auto_merge" && promotionAbandoned(db, task.id);
  const warning = "\n\nPromotion of this task was abandoned. `retry` ends that, so the board may push to the PR again, and merge it on its own if it is in the auto-merge queue.";
  db.transaction(() => {
    const { id } = registerPrPromotionQuestion(
      db, task, `PR promotion failed: ${task.title}`, abandoned ? purpose + warning : purpose, now, null, by === "convergence" ? "remote_unanswered" : "keeps_failing", abandoned ? DROP_OPTION : "retry",
    );
    appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_failure_asked", question_id: id, by }, at: now });
  })();
}

/** ADR 0503 決定2・3: 追いつきの作業台の question が (`task/<root>`, `protectedRef`) を名指し、`task/<root>` の専有を始める記録。 */
function recordCatchUpFall(db: Db, root: string, question: string, protectedRef: string, agreedHead: string | undefined, now: Date): void {
  appendEvent(db, {
    taskId: root, actorId: BOARD_ACTOR_ID, origin: "board", at: now,
    payload: { kind: "conflict_fell_to_workbench", question_id: question, protected_ref: protectedRef, ...(agreedHead && { agreed_head: agreedHead }) },
  });
}

/** ADR 0431 決定1: 根の PR —— 番号を記録した(`recorded`)、番号は無いが出元 repo へ push したので GitHub に在りうる(`possible`)、無い(`none`)。
 *  行は読み直す —— 同じ回に記録した根もある。 */
export function rootPrRecord(db: Db, rootId: string): "recorded" | "possible" | "none" {
  const { pr_number, head_repo } = db.prepare("SELECT pr_number, head_repo FROM tasks WHERE id = ?").get(rootId) as { pr_number: number | null; head_repo: string | null };
  return pr_number !== null ? "recorded" : head_repo !== null ? "possible" : "none";
}

/** ADR 0431 決定2・5: 昇格失敗の question の選択肢の組。question を立てる時点と、断念の回答を受ける時点の両方で読む。PR を持ちうる根にだけ打ち切る
 *  出口を足し、`withoutAbandon` なら断念を出さない —— 記録と宣言の食い違いで止まった根(ADR 0399 決定5: 断念はキューの行と merge question を残し、次の
 *  tick が同じ食い違いを問い直す)と、tick か走査の失敗が続く根(ADR 0549 決定5)。他の止まりは断念を残す(ADR 0241 決定3)。merge を記録した根の着地は
 *  断念に依らず収束が終えるので、断念を出さない(ADR 0500 決定9)。 */
export function promotionFailureOptions(db: Db, rootId: string, withoutAbandon: boolean): string[] {
  if (rootPrRecord(db, rootId) === "none") return [...PR_PROMOTION_FAILURE_OPTIONS];
  return withoutAbandon || rootPrOutcome(db, rootId)?.state === "MERGED"
    ? [PR_PROMOTION_FAILURE_OPTIONS[0], DROP_OPTION]
    : [...PR_PROMOTION_FAILURE_OPTIONS, DROP_OPTION];
}

function registerPrPromotionQuestion(
  db: Db,
  task: Task,
  title: string,
  purpose: string,
  now: Date,
  tip: string | null,
  /** 立った理由。question の列に残るのは、repo の食い違い(ADR 0456 決定3)と積み残し(ADR 0492 決定4)と、閉じた PR か打ち切った根の仕事(ADR 0555 決定1・6)だけ。 */
  cause?: "repo_mismatch" | "left_behind" | "pr_closed" | "keeps_failing" | "remote_unanswered",
  recommendation = "retry",
  /** 残った仕事を問う question の、続ける答え。盤面がその根を着地させられなければ無い(ADR 0555 決定7)。 */
  goOn?: string,
): Task {
  return registerTask(
    db,
    {
      type: "question",
      title,
      purpose,
      completion_criteria: cause === "pr_closed" ? "a human decides what becomes of the work left under this task" : "a human decides whether to retry PR promotion",
      question: [
        {
          title,
          // ADR 0553 決定7: 中身を理由に断られ続ける push は、まだ何も届いていない根でも起きる —— PR を持ちうるかに依らず、打ち切る手を出す
          options: cause === "pr_closed"
            ? [...(goOn === undefined ? [] : [goOn]), DROP_OPTION]
            : cause === "remote_unanswered"
            ? [PR_PROMOTION_FAILURE_OPTIONS[0], DROP_OPTION]
            : promotionFailureOptions(db, task.id, cause === "repo_mismatch" || cause === "keeps_failing"),
          // 続けるかは人間の意図だけで決まる(ADR 0555)
          ...(cause !== "pr_closed" && { recommendation }),
        },
      ],
      question_kind: { kind: "pr_promotion_retry", task_id: task.id, tip, ...(cause === "repo_mismatch" && { repo_mismatch: true as const }), ...(cause === "left_behind" && { left_behind: true as const }), ...(cause === "pr_closed" && { pr_closed: true as const }) },
      workspace: task.workspace ?? undefined,
    },
    now,
    BOARD_ACTOR_ID,
    "board",
  );
}

function noTip(taskId: string, reason: unknown): null {
  console.error(`[landing] could not read the tip of ${taskBranch(taskId)}:`, reason);
  return null;
}

/** ADR 0394 決定1 / ADR 0370 決定1: 問う内容は基準と比べずに読む。
 *  ADR 0403 決定1: 問いに写す tip の読みは(workspace の解決から始める `resolvedQuestionTip` も)これ1つで、投げない —— workspace を解決できない・
 *  `.git` が無い・git が ref を読めないときは理由をログに1行出して null(問いには特定の sha を見せていない記録になり、断る回答は効かない)。
 *  ブランチが無いと確かめられた(ADR 0526 決定2)のは読めた答え。transaction の最初の書き込みの後にも問うので catch を自分で持つ —— 何を畳むかは
 *  `FAILED_READS.questionTip` が言う。 */
export function questionTip(taskId: string, workspace: WorkspaceConfig | undefined): string | null {
  if (!workspace) return noTip(taskId, "no workspace is configured");
  try {
    if (lstatSync(join(workspace.path, ".git"), { throwIfNoEntry: false }) === undefined) return noTip(taskId, `${workspace.path} has no .git`);
    const ref = `refs/heads/${taskBranch(taskId)}`;
    return refsOrAbsent(workspace.path, [ref]).get(ref) || null;
  } catch (error) {
    return noTip(taskId, error);
  }
}

/** workspace をまだ解決していない読み手の `questionTip` —— 昇格失敗・断念の問い直しと、断った記録の tip との比較。 */
function resolvedQuestionTip(task: Task, resolve: WorkspaceResolver | undefined): string | null {
  const resolved = tryRead("questionTip", () => resolve?.(task.workspace));
  return resolved.ok ? questionTip(task.id, resolved.value) : noTip(task.id, resolved.reason);
}

/** ADR 0079 決定3/4 / ADR 0229 決定4: retires a merge question whose PR turned out to be
 *  already merged or closed outside the board — or merged under the board's own name with the answer's record lost
 *  (ADR 0265 決定5), `kind` then being `pr_merged`. Deliberately not `answerQuestion`:
 *  nobody decided anything, so there is no `question_answered` event, no
 *  recorded option, and no recommendation-acceptance statistic — a "hold"
 *  submitted against an already-merged PR must never read back as a hold
 *  decision. Settles only a still-open question — the merged check is an
 *  awaited network read, so another path can settle it in that window, and
 *  a second observation must not re-stamp an already-closed question. Returns the root it recorded the outcome on, if any. */
function settleMergeQuestionAsObserved(db: Db, question: Pick<OpenMergeQuestion, "id" | "root">, payload: PrOutcome, now: Date): string | null {
  // ADR 0265 決定1: 決着(観測、または盤面の名義の merge の執行)は PR を開いた根に1回だけ刻み(収束が先に刻んでいれば
  // 重ねない)、question は回答なしの done で閉じる。根は question が持つ id で辿る(ADR 0399 決定2)
  const { root } = question;
  const recordOn = rootPrOutcome(db, root) === null ? root : null;
  return settleQuestionAsObserved(db, question.id, payload, now, recordOn) ? root : null;
}

/** 収束が着地を成立させたら、同じタスクを指す PR 昇格失敗の question はもう誰にも訊く
 *  ことがない(issue #406)。開いたままにすると `retry` が既に開いている PR へ PR の作成
 *  を撃ち、`abandon promotion` は「PR は無い」と事実と逆の決定を記録する。引退は上と同じ
 *  観測決着 —— 収束は人間の決定ではない。失敗 question が積み上がっている場合もあるので、
 *  答えている question(ADR 0106 決定5)を除く todo の行はすべて引退させる。 */
function settlePrPromotionQuestionsAsObserved(
  db: Db,
  taskId: string,
  now: Date,
  answering: Pick<ReadonlySet<string>, "has">,
): void {
  for (const id of openPrPromotionQuestionIds(db, taskId)) {
    if (!answering.has(id)) settleQuestionAsObserved(db, id, { kind: "pr_promotion_observed" }, now);
  }
}

/** ADR 0053 decision 3: a purely-local root completion cannot be promoted to a PR, so
 *  the board asks whether to land its task branch on the protected branch (always a merge commit whose first parent is
 *  the old protected value — ADR 0418 決定1) or hold it there — a hold declines only the content of that moment, and
 *  the question is asked again once the content changes (ADR 0289 決定3). The task id names the root whose
 *  local branch waits; a PR merge question names its root in its own column (ADR 0399 決定2). */
export function registerLocalMergeQuestion(
  db: Db,
  task: Task,
  purpose: string,
  now: Date,
  tip: string | null = null,
): void {
  const title = `land completed task: ${task.title}`;
  registerTask(
    db,
    {
      type: "question",
      title,
      purpose,
      completion_criteria: "a human decides whether to land the completed task branch",
      question: [{ title, options: [...MERGE_QUESTION_OPTIONS], recommendation: "merge" }],
      question_kind: { kind: "local_merge", task_id: task.id, tip },
      workspace: task.workspace ?? undefined,
    },
    now,
    BOARD_ACTOR_ID,
    "board",
  );
}

/** ADR 0289 決定3: hold の後に内容が変わった根の立て直しの purpose —— hold の head に無く、今のタスクブランチには届いた
 *  子孫のブランチ(届いた修理)を名指す。head が無いか比べられなければ、届いたものは名指さない。 */
function reaskedLocalMergePurpose(db: Db, workspace: WorkspaceConfig, task: Task, head: string | null): string {
  const compared = tryRead("arrivedContent", () => {
    if (head === null) return [];
    const notYet = new Set(contentLeftBehindLocally(db, workspace, task.id, taskBranch(task.id), "board"));
    // hold の head は hold の時のローカルのタスクブランチ(盤面が書く値、ADR 0507 決定1)
    return contentLeftBehindLocally(db, workspace, task.id, head, "board").filter((id) => id !== task.id && !notYet.has(id));
  });
  const arrived = compared.ok ? compared.value : [];
  const root = taskBranch(task.id);
  return (
    `Landing of completed task "${task.title}" was held, but ${root} no longer matches (or could not be compared with) ` +
    "the content held then" +
    (arrived.length > 0 ? ` — the content of ${arrived.map(taskBranch).join(", ")} has reached it since` : "") +
    ". Land its task branch on the protected branch now?"
  );
}

interface PendingAutoMerge {
  task_id: string;
  pr_number: number;
}

/** キューに入った順 —— 走らせ直しの順番が空けば、一番長くいる古い PR が取る(ADR 0529 決定4)。 */
function listPendingAutoMerges(db: Db): PendingAutoMerge[] {
  return db
    .prepare("SELECT task_id, pr_number FROM pending_auto_merges ORDER BY rowid")
    .all() as PendingAutoMerge[];
}

/** ADR 0079 決定3: the slow scan settles the merge questions the board holds.
 *  The conflict scan records outcomes for `external` PRs (ADR 0482 決定9 / ADR 0502 決定2), and for the PRs of abandoned roots (ADR 0225).
 *  The outcome scan records them for every other PR `outcomeIsScanned` names. */
interface OpenMergeQuestion {
  id: string;
  pr_number: number;
  workspace: string | null;
  root: string;
}

/** ADR 0482 決定9: PR を記録して決着の無い根のうち、無人 merge のキューにも開いている merge question にも載らないもの —— `external` の PR の
 *  候補と、`hold` と答えた PR。dial と昇格の断念は読み手が引く。 */
function openPrRootsOffTheBoardSurfaces(db: Db): Array<{ id: string; pr_number: number }> {
  const onSurfaces = new Set([...listPendingAutoMerges(db).map(({ task_id }) => task_id), ...listOpenMergeQuestions(db).map(({ root }) => root)]);
  return unendedPrRoots(db).filter(({ id }) => !onSurfaces.has(id) && rootPrOutcome(db, id) === null);
}

/** PR を記録して着地の終わっていない根、登録順。 */
const unendedPrRoots = (db: Db) =>
  db.prepare(`SELECT t.id, t.pr_number FROM tasks t WHERE t.pr_number IS NOT NULL AND ${landingUnendedSql("t")} ORDER BY t.rowid`).all() as Array<{ id: string; pr_number: number }>;

/** 走査が根の PR の決着を読む間か —— 決着を記録していなければ、根の下に未決着の task が残る間(ADR 0265 決定6 の Status 追記)、閉じたと記録していれば、残った仕事を
 *  問う question が開いている間(ADR 0555 決定8)。打ち切った根も、question が開いている間だけ(同 決定6)。Merge ダイヤルにも着地の面にも依らない。 */
const outcomeIsScanned = (db: Db, rootId: string): boolean => {
  if (landingDropped(db, rootId)) return leftWorkQuestionOpen(db, rootId);
  const outcome = rootPrOutcome(db, rootId);
  return outcome === null ? hasUnsettledTaskUnder(db, rootId) : outcome.state === "CLOSED" && leftWorkQuestionOpen(db, rootId);
};
const prRootsWithScannedOutcome = (db: Db) => {
  const dropped = droppedRootIds(db).map((id) => getTask(db, id)!).filter((root): root is Task & { pr_number: number } => root.pr_number !== null);
  return [...unendedPrRoots(db), ...dropped].filter(({ id }) => outcomeIsScanned(db, id));
};

/** ADR 0535 決定4: 開いている PR の、盤面が最後に push した head が、赤でない(cancel か未報告の)保護ブランチの commit `base` を待っているもの、登録順。
 *  `since` は今の理由の待ちの記録の時刻。待ちの記録は PR の決着や hold では消えないので、記録の決着と hold も読む —— GitHub での決着は呼び手が読む。 */
export function protectedBranchWaits(db: Db): Array<{ root: string; prNumber: number; head: string; base: string; result: "cancelled" | "unreported"; since: Date }> {
  return unendedPrRoots(db).flatMap(({ id, pr_number }) => {
    if (rootPrOutcome(db, id) !== null || declineInForce(db, id, "pr_merge")) return [];
    const head = lastPushedHead(db, id);
    const stage = head === undefined ? undefined : ciRedRecordOf(db, id, pr_number).protectedBranchStage(head);
    if (head === undefined || typeof stage !== "object" || stage.result === "failure") return [];
    const since = new Date(latestEventOfTask(db, id, "ci_protected_branch_checked")!.created_at);
    return [{ root: id, prNumber: pr_number, head, base: stage.base, result: stage.result, since }];
  });
}

function listOpenMergeQuestions(db: Db): OpenMergeQuestion[] {
  return db
    .prepare(
      `SELECT id, question_pending_merge_pr AS pr_number, workspace, question_pending_merge_task_id AS root FROM tasks
       WHERE type = 'question' AND status = 'todo' AND question_pending_merge_task_id IS NOT NULL ORDER BY rowid`,
    )
    .all() as OpenMergeQuestion[];
}

function latestMergeQuestion(db: Db, rootId: string): Pick<Task, "id" | "status"> | undefined {
  return db.prepare(`SELECT id, status FROM tasks
    WHERE type = 'question' AND question_pending_merge_task_id = ? ORDER BY rowid DESC LIMIT 1`)
    .get(rootId) as Pick<Task, "id" | "status"> | undefined;
}

/** PR が決着した(盤面が merge した、または盤面の外での merge・閉じたことを観測した)ので、キューにいれば
 *  外し、その事実を残す。キューにいない PR の観測(収束が閉じた・merge 済みの PR を読んだとき)も同じ形で刻む。名義は既定で盤面、人間の
 *  merge 回答は人間の名義で、回答の transaction の中から呼ぶ(入れ子は savepoint)。決着の口(`createLanding` の `recordPrOutcome`)と人間の
 *  merge 回答が、根の決着を書くのはこれだけ(ADR 0500 決定5)。 */
export function writePrOutcome(
  db: Db,
  taskId: string,
  payload: PrOutcome,
  now: Date,
  by: { actorId: string; origin: EventOrigin } = { actorId: BOARD_ACTOR_ID, origin: "board" },
): void {
  // ADR 0405 決定1・2: 外すことと記録を1つにする —— 片方だけで無言で消える経路を残さない。merge で問うものの無くなった、閉じた PR の question も同じ transaction で閉じる
  db.transaction(() => {
    clearPendingAutoMerge(db, taskId);
    appendEvent(db, { taskId, ...by, payload, at: now });
    if (payload.kind !== OBSERVED.CLOSED && leftWorkQuestionOpen(db, taskId)) {
      for (const id of openPrPromotionQuestionIds(db, taskId)) settleQuestionAsObserved(db, id, { kind: "root_pr_merged_observed" }, now);
    }
  })();
}

function isQueuedForAutoMerge(db: Db, taskId: string): boolean {
  return db.prepare("SELECT 1 FROM pending_auto_merges WHERE task_id = ?").get(taskId) !== undefined;
}

/** issue #5355: 走らせ直しの順番の長さの上限。終わらない check や繰り返す失敗を持つ PR が、workspace の無人 merge を止め続けないため。盤面の PR の CI で
 *  観測した最長が105分なので、それより長くする。 */
const RETEST_TURN_LIMIT_MS = 2 * 60 * 60_000;

export const UNREPORTED_CI_GRACE_MS = 5 * 60_000;

/** 猶予を問い・拒否の本文に書くときの綴り —— 猶予の長さと本文がずれないように同じ定数から作る。 */
export const UNREPORTED_CI_GRACE_TEXT = `${UNREPORTED_CI_GRACE_MS / 60_000} minutes`;

/** 猶予の起点を問い・拒否の本文に書くときの綴り。 */
export const UNREPORTED_CI_GRACE_ORIGIN_TEXT = "the board first saw its current head";

/** その head を盤面が知った最初の event の時刻 —— 自分で push した `pr_opened` / `pr_branch_pushed` か、盤面の外の
 *  head を読んだ `pr_head_observed` のうち、sha が一致するもの。 */
function headKnownAt(db: Db, taskId: string, head: string): string | null {
  const { at } = db
    .prepare(
      `SELECT MIN(created_at) AS at FROM events WHERE task_id = ?
         AND kind IN ('pr_opened', 'pr_branch_pushed', 'pr_head_observed') AND json_extract(payload, '$.sha') = ?`,
    )
    .get(taskId, head) as { at: string | null };
  return at;
}

/** ADR 0231 決定4: 盤面が PR の head を読んだら、記録に無い head(盤面の外の push)だけを盤面名義で1件刻む。
 *  無人 merge の tick と人間の merge 回答の、head を返す読み取りの直後に呼ぶ。 */
export function observePrHead(db: Db, taskId: string, prNumber: number, head: string, now: Date): void {
  if (headKnownAt(db, taskId, head) !== null) return;
  appendEvent(db, {
    taskId,
    actorId: BOARD_ACTOR_ID,
    origin: "board",
    payload: { kind: "pr_head_observed", pr_number: prNumber, sha: head },
    at: now,
  });
}

/** 拒否文に列挙する commit の上限 —— 保護ブランチを merge した head は、その commit も全部並ぶ。 */
const LISTED_COMMITS = 10;

type MergeQuestionPrompt = {
  reason: PrMergeReason;
  detail: string;
  question: string;
  recommendation: (typeof MERGE_QUESTION_OPTIONS)[number];
};

type PrDiff = Pick<PrStateRead, "base" | "head" | "headRef">;
const COMMIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function protectedPrBaseSha(workspace: WorkspaceConfig, pr: PrDiff): string | undefined {
  return pr.base?.branch === protectedBranch(workspace) && COMMIT_OID.test(pr.base.sha) ? pr.base.sha : undefined;
}

function prepareProtectedPrBaseFetch(db: Db, workspace: WorkspaceConfig, pr: PrDiff, auth: GitHubAuth | undefined, now: () => Date) {
  const sha = protectedPrBaseSha(workspace, pr);
  return sha === undefined ? undefined : prepareFetchCommitIfMissing(db, workspace, sha, auth, now, "origin");
}

/** ADR 0462 決定3: 読めない base でも問う経路は残し、読む必要がある merge の検査で止める。 */
function prepareQuestionProtectedBaseFetch(db: Db, workspace: WorkspaceConfig, pr: PrDiff, auth: GitHubAuth | undefined, now: () => Date) {
  const preparing = prepareProtectedPrBaseFetch(db, workspace, pr, auth, now);
  return preparing && prepareQuestionCommitFetch(preparing);
}

/** merge question を判じる commit の fetch: token の await の後、呼び手が ref を比べた同期区間で撃つ(ADR 0370 決定1)。取れなくても問う ——
 *  何を「取れない」に数えるかは `FAILED_READS.questionCommitFetch` が言う。 */
async function prepareQuestionCommitFetch(preparing: Promise<() => void>): Promise<() => void> {
  const prepared = await tryReadAsync("questionCommitFetch", () => preparing);
  return () => {
    if (prepared.ok) tryRead("questionCommitFetch", prepared.value);
  };
}

export type MergeReferenceCheck = { head: string; base: string; warning?: MergeReferenceWarning };

/** ADR 0462 決定3: CI を読んで merge を固定する head から、着地済みの履歴を除いて検める。 */
function checkMergeReferences(workspace: WorkspaceConfig, pr: PrDiff, previous?: MergeReferenceCheck): MergeReferenceCheck {
  const { head } = pr;
  if (!COMMIT_OID.test(head)) throw new Error("the PR head is not a commit SHA");
  // ADR 0395 決定4: PR の保護ブランチの値は、改名直後など名前の場所の追跡 ref にまだ無いことがある。
  const protectedBase = protectedPrBaseSha(workspace, pr) ?? exactProtectedBranchRef(workspace);
  const base = requiredRef(workspace.path, `${protectedBase}^{commit}`, workerRepoGitWithoutHistoryOverrides, true);
  if (previous?.head === head && previous.base === base) return previous;
  // ADR 0471 決定2: 盤面の退避コミットも agent の題を件名に持つので、merge の直前は盤面の身元も数える
  const commits = commitsWithUnwrappedReferences(workspace.path, head, [base], ["agent", "board"]);
  if (commits.length === 0) return { head, base };
  const named = commits.map(({ sha, subject, references }) => ({ sha, subject, references: [...new Set(references)] }));
  const identity = named.map(({ sha, references }) => ({ sha, references: [...references].sort() }))
    .sort((a, b) => a.sha.localeCompare(b.sha));
  return {
    head, base,
    warning: {
      digest: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
      text: [
        "Merging could close or link GitHub issues or pull requests, or notify people, through unwrapped references in these commits.",
        ...named.map(({ sha, subject, references }) => `- ${sha} ${subject} — ${references.join(", ")}`),
      ].join("\n"),
    },
  };
}

/** transaction の最初の書き込みの後にも問うので catch を自分で持つ —— 何を畳むかは `FAILED_READS.questionReferences` が言う。 */
function tryCheckMergeReferences(workspace: WorkspaceConfig, pr: PrDiff): MergeReferenceCheck | undefined {
  try {
    return checkMergeReferences(workspace, pr);
  } catch {
    // ADR 0462 決定3: Existing question paths can proceed. An actual merge still requires a successful check.
    return undefined;
  }
}

/** ADR 0395 決定4: The PR's base commit may differ from the board's cached protected ref. */
function reviewHumanMergePaths(workspace: WorkspaceConfig, pr: PrDiff | undefined): HumanMergePathReview | undefined {
  if (!pr?.base) return { kind: "unreadable" };
  const expected = protectedBranch(workspace);
  if (pr.base.branch !== expected) return { kind: "retargeted", actual: pr.base.branch, expected };
  const baseSha = protectedPrBaseSha(workspace, pr);
  if (baseSha === undefined || !COMMIT_OID.test(pr.head)) return { kind: "unreadable" };
  const read = tryRead("humanMergePaths", () => {
    const { base, tip, delta } = judgedTip(workspace, baseSha, pr.head);
    // ADR 0448 決定3: 指示の file に触れる PR は書き手を問わず人間の merge を待つ。
    return [...new Set([
      ...humanMergePathChanges(delta, workspace.human_merge_paths ?? []),
      ...changedInstructionFiles(workspace, delta, [base, baseSha, tip]).map(({ path }) => path),
    ])];
  });
  if (!read.ok) return { kind: "unreadable" };
  return read.value.length > 0 ? { kind: "matches", paths: read.value } : undefined;
}
/** 書き換えの question の盤面の部分が名指す欠けたブランチ(ADR 0394 決定1)。無ければ null。 */
function missingBranchesOf({ droppedBranches, unpushedBranches }: OutsidePush): string[] | null {
  const missing = [...droppedBranches, ...unpushedBranches];
  return missing.length === 0 ? null : missing;
}

/** ADR 0217 決定2: キューの行を外して merge question を立てる。外すことと問うことは1つの transaction で(ADR 0405 決定1)。 */
function askMerge(
  db: Db,
  workspace: WorkspaceConfig,
  task: Task,
  pr: number,
  now: Date,
  observed: PrDiff,
  origin: ResolvedPrHeadOrigin,
  prompt?: MergeQuestionPrompt,
  mergePathReview?: HumanMergePathReview,
  referenceWarning = tryCheckMergeReferences(workspace, observed)?.warning,
  { replaceOpen = false }: { replaceOpen?: boolean } = {},
): string {
  const { head, headRef } = observed;
  const outsideBody = origin.kind === "rewritten" ? outsidePushQuestionBody(task, pr, origin.outside, headRef)
    : origin.kind === "not_pushed" ? unrecordedHeadQuestionBody(task, pr, observed, origin.lastPushed) : undefined;
  if (outsideBody === undefined && prompt === undefined) throw new Error("a merge question must say why it was raised");
  // ADR 0394 決定1: 外の head を先に言い、CI や面の変化は後ろに添える。ADR 0516 決定6: CI の赤には、盤面が merge しないことも添える
  const purpose = outsideBody === undefined ? `${prompt!.detail} ${prompt!.question}`
    : prompt === undefined ? outsideBody : `${outsideBody}\n\n${prompt.detail}${prompt.reason === "ci_red" ? ` ${prompt.question}` : ""}`;
  const tip = questionTip(task.id, workspace);
  const base = { pr, tip, reason: prompt?.reason ?? "outside_head" as const };
  const content: PrMergeQuestionContent = origin.kind === "rewritten"
    ? { ...base, outside: { kind: "rewritten", sha: head }, missingBranches: missingBranchesOf(origin.outside) }
    : { ...base, outside: origin.kind === "not_pushed" ? { kind: "not_pushed", sha: head } : null, missingBranches: null };
  return db.transaction(() => {
    clearPendingAutoMerge(db, task.id);
    return registerMergeQuestion(db, task, content, purpose, prompt?.recommendation ?? "hold", now, mergePathReview, referenceWarning, { replaceOpen });
  })();
}

const commitReferencesPrompt = (prNumber: number): MergeQuestionPrompt => ({
  detail: `PR #${prNumber} needs a human merge decision.`,
  question: "Merge, or hold?",
  reason: "commit_references",
  recommendation: "hold",
});

/** ADR 0462 決定3: 差し替える判断と警告は着地が持ち、回答の扉が拒否文を返す。 */
export function checkMergeReferenceApproval(
  db: Db,
  workspace: WorkspaceConfig,
  question: Task,
  { pr, origin, now, beforeReplacement, reviewPaths, previous }: {
    pr: PrDiff & { number: number }; origin: ResolvedPrHeadOrigin; now: () => Date; beforeReplacement: () => void;
    reviewPaths: (root: Task) => HumanMergePathReview | undefined; previous?: MergeReferenceCheck;
  },
): { kind: "approved"; inspected: MergeReferenceCheck } | { kind: "unreadable" } | { kind: "replacement"; id: string } {
  let inspected: MergeReferenceCheck;
  try {
    inspected = checkMergeReferences(workspace, pr, previous);
  } catch {
    return { kind: "unreadable" };
  }
  const { warning } = inspected;
  if (warning === undefined || namedMergeReferenceDigest(db, question.id) === warning.digest) return { kind: "approved", inspected };
  beforeReplacement();
  const root = getTask(db, question.question_pending_merge_task_id!)!;
  const id = askMerge(db, workspace, root, pr.number, now(), pr, origin, commitReferencesPrompt(pr.number), reviewPaths(root), warning);
  return { kind: "replacement", id };
}

/** ADR 0376 決定7 / spec #3273 "Refused once": 内容が落ちた head への `merge` を拒む文 —— 作業台を開いてその head に「1回拒んだ」印を付ける。 */
function refuseOutsidePushOnce(workspace: WorkspaceConfig, base: string, taskId: string, prNumber: number, outside: OutsidePush, headRef?: PrHeadRef, answerOn?: string): string {
  return outsidePushRefusal(workspace, base, taskId, {
    prNumber, head: outside.head, rewound: outside.rewound, lacks: lacksContentOf(outside), answerOn,
    headBranch: headRef && headBranchLabel(headRef),
  });
}

/** ADR 0516 決定6(issue #3568): `ci_red` の question が訊くこと —— 盤面は赤い PR を merge しないので「それでも merge」は訊かない。 */
const CI_RED_QUESTION = "The board does not merge while CI is red: if the failure is flaky, re-run it on GitHub and answer merge once CI is green; otherwise hold.";

const ciRedPrompt = (detail: string): MergeQuestionPrompt => ({ detail, question: CI_RED_QUESTION, reason: "ci_red", recommendation: "hold" });

/** ADR 0516 決定3: 保護ブランチを待つ head が待っている base と、待つ理由。 */
type ProtectedBranchWait = { base: string; result: ProtectedBranchWaitReason };

/** ADR 0516 決定3: head の保護ブランチの確認の段 —— 通った(再実行へ進む)、走らせ直しの push 待ち、base を待っている、まだ確かめていない(undefined)。 */
type ProtectedBranchStage = "passed" | "restarting" | ProtectedBranchWait | undefined;

/** ADR 0516 決定2〜4・6・8・9: 根の記録の PR `prNumber` から、赤の読みを刻んだ head、失敗したジョブを再実行させた head と run(`rerunKey`)、CI 修理子
 *  (代わりの担当の question を含む)を立てた head(立てた順)、人間へ倒した head(「CI の赤を追わない」で倒した head は `left`)、走らせ直しの push の
 *  head(1回の再実行を済ませた)、赤を追っている途中の head(`pursued`)と、head ごとの保護ブランチの確認の段。 */
function ciRedRecordOf(db: Db, rootId: string, prNumber: number) {
  const record = { read: new Set<string>(), rerun: new Set<string>(), repaired: [] as string[], fell: new Set<string>(), left: new Set<string>(), restarted: new Set<string>(), pursued: new Set<string>() };
  const stages = new Map<string, Exclude<ProtectedBranchStage, undefined>>();
  let pushed: string | undefined;
  for (const { payload } of listEvents(db, rootId)) {
    if (!("pr_number" in payload) || payload.pr_number !== prNumber) continue;
    if (payload.kind === "pr_opened" || payload.kind === "pr_branch_pushed") {
      // ADR 0516 決定3: 走らせ直すと決めた head の次の push を、その head の1回の再実行に数える。追いつきの push かどうかは記録に無いが、どの道の push
      // でも GitHub はその時の保護ブランチの tip —— 緑と読んだ commit 以後 —— の上に merge ref を作り直して PR の CI を走らせるので、同じ走らせ直しである
      if (pushed !== undefined && stages.get(pushed) === "restarting") {
        record.restarted.add(payload.sha);
        record.pursued.add(payload.sha);
      }
      pushed = payload.sha;
    } else if (payload.kind === "ci_protected_branch_checked") {
      record.pursued.add(payload.head);
      stages.set(payload.head, "base" in payload && payload.result !== "success" ? { base: payload.base, result: payload.result } : "passed");
    } else if (payload.kind === "ci_protected_branch_wait_ended") {
      if (payload.reason === "pr_green") {
        stages.delete(payload.head);
        record.pursued.delete(payload.head);
      } else stages.set(payload.head, payload.reason === "base_green" ? "passed" : "restarting");
    } else if (payload.kind === "ci_red_read") {
      record.read.add(payload.head);
      record.pursued.add(payload.head);
    } else if (payload.kind === "ci_failed_jobs_rerun") {
      for (const runId of payload.run_ids) record.rerun.add(rerunKey(payload.head, runId));
      record.pursued.add(payload.head);
    } else if (payload.kind === "ci_repair_registered") record.repaired.push(payload.head);
    else if (payload.kind === "ci_red_fell") {
      record[payload.reason === "leave_ci_red" ? "left" : "fell"].add(payload.head);
      record.pursued.delete(payload.head);
    } else if (payload.kind === "ci_pursuit_stopped") {
      // 保護ブランチを確かめ終えた段は残す —— 印が外れた後に確かめ直さない
      if (stages.get(payload.head) !== "passed") stages.delete(payload.head);
      record.pursued.delete(payload.head);
    }
  }
  return { ...record, protectedBranchStage: (head: string): ProtectedBranchStage => stages.get(head) };
}

/** ADR 0516 決定9: PR `prNumber` の CI の赤を追うのを、人間が止めたか、PR が盤面の外で閉じられて止める(ADR 0555 決定9)—— 決着していない CI 修理子を cancel し、待っている再実行と保護ブランチの待ちを捨てる。
 *  待ちは記録から導くので、止めた記録がそのまま捨てる。倒す CI 修理子が無く、追っている途中でもないか、人間が止めたのが PR の決着を刻んだ後なら、
 *  何も刻まない。人間が止めた行為とは同じ transaction で呼ぶ。`stoppedTaskId` は、呼び手が session を止める手の中で倒す走っている task(`runningInCiRepairOf`)。 */
export function stopCiPursuit(db: Db, rootId: string, prNumber: number, reason: CiPursuitStop, now: Date, stoppedTaskId?: string): void {
  const head = lastPushedHead(db, rootId);
  const repair = unsettledCiRepairOf(db, rootId);
  if (head === undefined || (repair === undefined && ((reason !== "pr_closed" && rootPrOutcome(db, rootId) !== null) || !ciRedRecordOf(db, rootId, prNumber).pursued.has(head)))) return;
  if (repair !== undefined) cancelCiRepairByBoard(db, repair, reason, now, stoppedTaskId);
  appendEvent(db, {
    taskId: rootId, actorId: BOARD_ACTOR_ID, origin: "board",
    payload: { kind: "ci_pursuit_stopped", pr_number: prNumber, head, reason, ...(repair !== undefined && { cancelled_task_id: repair }) }, at: now,
  });
}

const rerunKey = (head: string, runId: string) => `${head} ${runId}`;

/** ADR 0516 決定3: 保護ブランチに CI があるかを読む直近の commit の数(first parent を辿る)。push の path の条件で CI が走らない commit が数件
 *  続いても越え、読みは1回に収まる。 */
export const PROTECTED_BRANCH_CI_HISTORY = 10;

/** 保護ブランチの直近の commit を新しい順に名指す revision(ADR 0516 決定3)。 */
export const protectedBranchRevisions = (workspace: WorkspaceConfig): string[] =>
  Array.from({ length: PROTECTED_BRANCH_CI_HISTORY }, (_, i) => `refs/heads/${protectedBranch(workspace)}~${i}`);

/** The Actions runs (`runId`) or jobs (`jobId`) behind `checks`, once each —— a check without a run (a commit status from another CI) has none. */
export const idsOf = (checks: PrCheck[], key: "runId" | "jobId") => [...new Set(checks.flatMap((check) => check[key] ?? []))];

/** ADR 0482 決定9・0516 決定3・0529 決定3: conflict、保護ブランチの緑待ち明け、緑の組の古さで求める追いつき。 */
type CatchUpReason = "conflict" | "ci_restart" | "stale_pair";

type StalePair = Extract<TaskScopedPayload, { kind: "ci_pair_stale" }>;

/** ADR 0516 決定3・4: 失敗した・cancel されたジョブを持つ run と、そのジョブ —— base を読むログも、再実行もこの run のもの。 */
const pursuedIdsOf = (checks: PrCheck[]) => {
  const runIds = idsOf([...codeFailures(checks), ...cancelledChecks(checks)], "runId");
  return { runIds, jobIds: idsOf(checks.filter(({ runId }) => runId !== undefined && runIds.includes(runId)), "jobId") };
};

type ProtectedTipReader = {
  db: Db;
  github: GitHubClient;
  workspace: WorkspaceConfig;
  auth: GitHubAuth | undefined;
  now: () => Date;
  /** ADR 0370 決定1: fetch が交渉用の ref を読む前の比較。 */
  compareRefs: () => void;
};

/** 保護ブランチの今の先端(ADR 0529 決定1 / ADR 0482 決定9 の Status 追記)。判断ごとに GitHub のブランチから読む —— PR の `baseRefOid` は、保護ブランチが
 *  進んでも PR への push まで動かない(#5243 の実測)。先端の commit は手元に取り込んで返す。読みか取り込みの失敗は投げる。 */
async function readProtectedTip({ db, github, workspace, auth, now, compareRefs }: ProtectedTipReader): Promise<string> {
  const branch = protectedBranch(workspace);
  const [commit] = await github.readCommitChecks({ workspace }, [`refs/heads/${branch}`]);
  if (!commit) throw new RemoteSideError(`GitHub returned no commit for ${branch}`);
  const fetching = prepareFetchCommitIfMissing(db, workspace, commit.sha, auth, now, "origin");
  if (fetching) {
    const fetch = await fetching;
    compareRefs();
    fetch();
  }
  return commit.sha;
}

/** ADR 0529 決定1: PR の CI が試した組が古ければ、走らせ直す決定の記録(`ci_pair_stale`)になる読みを返す。新しければ undefined。先端
 *  (`readProtectedTip`)と祖先関係の読みの失敗は古いと読まずに投げる。試した base はジョブのログの checkout から run ごとに読む: checkout の無い run は
 *  PR の組を試していないので数えず、ログを読めない run は何を試したか分からないので古いと読む。`known` は同じ PR の前の読みで、head と先端が同じならログを読み直さない。
 *  ADR 0395 決定4 / ADR 0399 決定4: base が保護ブランチでない PR には、比べる先端が無い。 */
export async function staleCiPair(
  reader: ProtectedTipReader,
  pr: PrStateRead,
  { prNumber, trigger, known }: { prNumber: number; trigger: StalePair["trigger"]; known?: StalePair },
): Promise<StalePair | undefined> {
  const { github, workspace } = reader;
  if (pr.base && pr.base.branch !== protectedBranch(workspace)) return undefined;
  const tip = await readProtectedTip(reader);
  if (isAncestor(workspace, tip, pr.head)) return undefined;
  if (known?.head === pr.head && known.tip === tip) return known;

  const stale = (base: string | null): StalePair => ({ kind: "ci_pair_stale", pr_number: prNumber, head: pr.head, base, tip, trigger });
  const checks = pr.checks ?? [];
  let tested = false;
  for (const run of idsOf(checks, "runId")) {
    let unreadable = false;
    let base: string | undefined;
    // どのジョブも同じ merge ref を試すので、checkout を読めた最初のジョブで足りる
    for (const job of idsOf(checks.filter((check) => check.runId === run), "jobId")) {
      const log = await tryReadAsync("mergeCheckoutLog", () => github.readJobLog({ workspace }, job));
      base = log.ok ? checkoutMergeBase(log.value, pr.head) : undefined;
      if (base) break;
      unreadable ||= !log.ok;
    }
    if (base ? base !== tip : unreadable) return stale(base ?? null);
    tested ||= base !== undefined;
  }
  return tested ? undefined : stale(null);
}

/** `runIds` の失敗した・cancel されたジョブを run ごとに再実行させ、GitHub が受けた run を `record` に渡す(ADR 0405 決定3 (a))。受けなかった run は次の
 *  tick が撃ち直す。宣言の食い違いと版の門の拒否は、受けた run を刻んだ後に呼び手の停止へ投げる。GitHub が断った run(`refused`、ADR 0535 決定3)と、
 *  届かなかった呼び出しの原因(`unreached`、question の無い失敗は log に出した)を返す。`subject` は log が名指す、再実行を求めたもの。 */
async function rerunRuns(
  github: GitHubClient, workspace: WorkspaceConfig, runIds: string[], subject: string, record: (accepted: string[]) => void = () => {},
): Promise<{ refused: Map<string, RunRerunRefusedError>; unreached: unknown[] }> {
  const reruns = await Promise.allSettled(runIds.map((runId) => github.rerunFailedJobs({ workspace }, runId)));
  record(runIds.filter((_, i) => reruns[i]!.status === "fulfilled"));
  const refused = new Map<string, RunRerunRefusedError>();
  const unreached: unknown[] = [];
  reruns.forEach((rerun, i) => {
    if (rerun.status === "fulfilled") return;
    settleFailure("ciRerun", rerun.reason, {
      nextTick: ({ error }) => void unreached.push(error),
      logged: ({ error }) => {
        if (error instanceof RunRerunRefusedError) refused.set(runIds[i]!, error);
        else unreached.push(error);
        console.error(`[landing] GitHub did not rerun run ${runIds[i]}'s failed jobs for ${subject}; the next tick retries:`, error);
      },
    });
  });
  return { refused, unreached };
}

/** 保護ブランチの run `runIds` のうち、まだ誰も再実行していないもの(attempt 1)だけを `rerunRuns` で再実行させ、もう頼めない run(`spent`)—— 誰かが
 *  再実行したか、GitHub が断ったか —— と、届かなかった呼び出しの原因を返す(ADR 0535 決定3)。attempt を読めなかっただけの run は撃たずに、次の tick が読み直す。
 *  attempt を読む間に `withdrawn` になれば、1つも撃たない。 */
export async function rerunFreshRuns(
  github: GitHubClient, workspace: WorkspaceConfig, runIds: string[], subject: string, record?: (accepted: string[]) => void,
  withdrawn: () => boolean = () => false,
): Promise<{ spent: string[]; unreached: unknown[] }> {
  const attempts = await Promise.allSettled(runIds.map((runId) => github.readRunAttempt({ workspace }, runId)));
  const fresh: string[] = [];
  const spent: string[] = [];
  const unread: unknown[] = [];
  attempts.forEach((attempt, i) => {
    const runId = runIds[i]!;
    if (attempt.status === "fulfilled") return void (attempt.value === 1 ? fresh : spent).push(runId);
    settleFailure("ciRerun", attempt.reason, {
      nextTick: ({ error }) => void unread.push(error),
      logged: ({ error }) => {
        if (error instanceof RunRerunRefusedError) spent.push(runId);
        else unread.push(error);
        console.error(`[landing] could not read run ${runId}'s attempt for ${subject}; the next tick reads it again:`, error);
      },
    });
  });
  if (withdrawn()) return { spent, unreached: unread };
  const { refused, unreached } = await rerunRuns(github, workspace, fresh, subject, record);
  return { spent: [...spent, ...refused.keys()], unreached: [...unread, ...unreached] };
}

type CiRedFall = Omit<Extract<TaskScopedPayload, { kind: "ci_red_fell" }>, "kind">;
/** CI の赤を追う手が途中で退いた —— PR が呼び手の面を離れたか、残る理由(キューの tick だけが読む)か、head の内容の比較か run の再実行の依頼が落ちた
 *  (再実行の、question の無い失敗は log に出してある)。 */
type CiPursuitStopped = { kind: "left_surface" } | Kept | StepFailed;

/** ADR 0394 決定3: question が問うていない外の部分への `merge` の回答の拒否 —— 今の外の部分で question を立て直し(決定2)、足された commit
 *  (`lastPushed..head`、ADR 0387 決定2 と同じ範囲)と立て直した question を名指す文を返す。呼び手はそれを投げる(立て直しは残る)。
 *  内容が落ちた head では作業台を開いてその head に「1回拒んだ」印を付け(ADR 0376 決定7)、拒否を1回にまとめる。`ciRed` は回答が読んだ
 *  CI が赤のとき —— 本文の後ろに1行添える(ADR 0394 決定1)。 */
export function refuseUnaskedHead(
  db: Db,
  workspace: WorkspaceConfig,
  workbenchBase: string,
  root: Task,
  { pr, origin, answeredQuestion, ciRed = false, pathReview }: {
    pr: PrDiff & { number: number }; origin: Exclude<ResolvedPrHeadOrigin, { kind: "pushed" }>; answeredQuestion: string; ciRed?: boolean;
    pathReview?: HumanMergePathReview;
  },
  now: Date,
): string {
  const { number: prNumber, head, headRef } = pr;
  const prompt: MergeQuestionPrompt | undefined = ciRed
    ? ciRedPrompt(`"${root.title}"'s PR #${prNumber} has CI red.`)
    : undefined;
  const asked = askMerge(db, workspace, root, prNumber, now, pr, origin, prompt, pathReview);
  const replaced = asked !== answeredQuestion;
  const closing = replaced ? ` This question is closed — question ${asked} now asks about this head; answer \`merge\` there to merge it.` : "";
  const lastPushed = origin.kind === "rewritten" ? origin.outside.lastPushed : origin.lastPushed;
  const subject = unrecordedHeadText.subject(prNumber, head, headRef);
  // 最後に push した値か head が手元に無ければ、列挙できない
  const read = lastPushed === undefined ? undefined
    : tryRead("outsideCommits", () => git(workspace.path, "log", "--format=%H %s", `${lastPushed}..${head}`).split("\n").filter(Boolean));
  const commits = read?.ok ? read.value : undefined;
  const log = lastPushed === undefined ? "" : unrecordedHeadText.log(lastPushed, head);
  const more = commits !== undefined && commits.length > LISTED_COMMITS ? `; and ${commits.length - LISTED_COMMITS} more — see them with ${log}` : "";
  const listed = commits === undefined || commits.length === 0 ? "" : `${commits.slice(0, LISTED_COMMITS).join("; ")}${more}`;
  if (origin.kind === "rewritten") {
    // 作業台の手順が答える question を名指すので、閉じたことだけを添える
    // ADR 0376 決定7: 盤面は最後に push した値を欠く head には押さず、Status 追記(#3605): 押すときも判じた head の fast-forward だけ ——
    // 書き換えは記録の前に落ちた盤面自身の push ではないので、`ownPush` は添えない
    return `${refuseOutsidePushOnce(workspace, workbenchBase, root.id, prNumber, origin.outside, headRef, replaced ? asked : undefined)}` +
      `${listed === "" ? "" : ` These commits on it are not in the board's push record: ${listed}.`}` +
      `${replaced ? ` This question is closed — question ${asked} now asks about this head.` : ""}`;
  }
  if (lastPushed === undefined) {
    return `${subject}${unrecordedHeadText.noRecord(prNumber)}, so it cannot list them — ${unrecordedHeadText.onGitHub}.${unrecordedHeadText.ownPush}${closing}`;
  }
  if (listed === "") {
    return `${subject} (the board's last recorded push is ${lastPushed}), and it could not list them here — see them with ${log} in your own clone.${unrecordedHeadText.ownPush}${closing}`;
  }
  return `${subject} (the board's last recorded push is ${lastPushed}): ${listed}.${unrecordedHeadText.ownPush}${closing}`;
}

/** ADR 0227 決定2: check 未報告を pending と同じに待つ猶予。猶予は head ごとで、起点は盤面がその head を知った
 *  時点。無人 merge と人間の merge 回答が同じ起点を読む。起点の無い head は猶予の中とする(fail-closed)——
 *  読み取りの直後の `observePrHead` が起点を刻むので、通常は起こらない。 */
export function unreportedCiGraceElapsed(db: Db, taskId: string, head: string, now: Date): boolean {
  const at = headKnownAt(db, taskId, head);
  return at !== null && now.getTime() - Date.parse(at) >= UNREPORTED_CI_GRACE_MS;
}

/** 門で止まったことを board 名義で、着地1回につき1回だけ刻む(ADR 0092 決定1)。人間が続けると答えた根はもう一度着地する(ADR 0555 決定3)ので、
 *  「この着地で既に刻んだか」は「最新の `landing_continued` の後に landing_deferred があるか」で読む — 付帯子が決着するたびの再検査で重複させない。 */
function recordLandingDeferred(
  db: Db,
  taskId: string,
  block: LandingBlock,
  now: Date,
): void {
  if ((latestEventOfTask(db, taskId, "landing_deferred")?.id ?? 0) > landingContinuedAt(db, taskId)) return;
  appendEvent(db, {
    taskId,
    actorId: BOARD_ACTOR_ID,
    origin: "board",
    payload: { kind: "landing_deferred", reason: block.kind, count: block.count },
    at: now,
  });
}

/** ADR 0482 決定2・5・10: 根の `task/<root>` と保護ブランチの conflict(`conflicted` は conflict した path)を解き手に渡す —— 立てたら `resolver raised`。
 *  人間担当の根、人間しか書けない path か gitlink に当たる conflict、次の受け手が作業台の根(区切りの上限・倒れた解き手・作業台を開いた根の印)、
 *  担い手を写せない根(ADR 0459 決定5)には立てない(`workbench` —— 呼び手は今の作業台へ倒す)。ADR 0492 決定5: 同じ `task/<root>` への merge back の
 *  受け手が生きている間は、立ても倒れもせずに待つ(`held` —— 呼び手は書かない)。記録は conflict したときだけ読む。 */
export function raiseRootResolver(db: Db, root: Task, workspace: WorkspaceConfig, conflicted: ConflictedPath[], now: Date, assigneeDeps?: AssigneeDeps): RootConflictOutcome {
  const mark = { target: taskBranch(root.id), counterpart: exactProtectedBranchRef(workspace) };
  if (liveMergeBackReceiverOn(db, mark.target, mark.counterpart) !== undefined) return "held";
  if (humanReceivesConflict(db, root, conflicted) || nextCatchUpReceiver(db, root.id, mark.counterpart) === "workbench") return "workbench";
  return registerResolver(db, root, { mark, conflicted: conflicted.map(({ path }) => path), prNumber: root.pr_number }, now, assigneeDeps) !== undefined ? "resolver raised" : "workbench";
}

/** A root's place as the landing entrance returned it. */
type EnteredRoot = WorkspaceConfig & EnteredPlace;

export function createLanding(deps: LandingDeps): Landing {
  const now = () => deps.clock.now();
  const checked = (workspace: WorkspaceConfig) => withRememberedRepoCheck(deps.db, workspace, now, deps.resolveWorkspace);
  const enterRoot = (workspace: WorkspaceConfig, rootId: string) => landingEntrance(deps.db, workspace, rootId, now, deps.resolveWorkspace);
  const workbenchBase = resolveWorkspacesBaseDir(deps.workspacesDir);
  const mergePathReview = (workspace: WorkspaceConfig, pr: PrDiff | undefined, dial: MergeDial | undefined) => {
    if (dial === "external" || workspace.repo === undefined) return undefined;
    const review = tryRead("humanMergePathDeclaration", () => reviewHumanMergePaths(deps.resolveWorkspace?.(workspace.name) ?? workspace, pr));
    return review.ok ? review.value : ({ kind: "unreadable" } as const);
  };
  /** 根の今の merge の dial —— 人間の根には無い。引けなければ、その agent の Quarantine は着地の読み手(`readAuthority`)が立てる。 */
  const readMergeDial = (task: Task) =>
    tryRead("mergeDial", (): MergeDial | undefined => (isHumanAssigned(task) ? undefined : deps.resolveAuthority?.(task.assignee, task.type)?.merge));
  // The annotation must not block an already-required replacement question.
  const reviewMergePaths: Landing["reviewMergePaths"] = (workspace, task, pr) => {
    const dial = readMergeDial(task);
    if (!dial.ok) return undefined;
    const review = tryRead("questionPathReview", () => mergePathReview(workspace, pr, dial.value));
    return review.ok ? review.value : { kind: "unreadable" };
  };
  const readPrState = async (github: GitHubClient, workspace: WorkspaceConfig, number: number): Promise<PrStateRead> => {
    workspaceNetworkDestination(workspace);
    try {
      return await github.getPullRequestState({ workspace, number });
    } finally {
      // ADR 0399 決定3: 読みを待つ間に登録し直した根は、古い読みで決着させない。
      workspaceNetworkDestination(workspace);
    }
  };
  /** ADR 0217 決定3: 解決できない profile はダイヤルを推測せず、agent 名の quarantine に落として
   *  その名前を返す。registry の無い盤面(resolver 無し)は profile 無しで解決する。
   *  ADR 0374 決定13: 人間の根は `human` を agent として引かず、profile なしで解決する。 */
  const readAuthority = (
    task: Task,
    now: Date,
  ): { profile: AuthorityProfile | undefined } | { quarantinedAgent: string } => {
    if (isHumanAssigned(task)) return { profile: undefined };
    try {
      return { profile: deps.resolveAuthority?.(task.assignee, task.type) };
    } catch (error) {
      return settleFailure("landingAuthority", error, {
        agentQuarantine: ({ cause }) => {
          const { agentName } = cause as UnknownAgentError | InvalidAgentDefinitionError;
          quarantineAgent(deps.db, agentName, cause, now);
          return { quarantinedAgent: agentName };
        },
      });
    }
  };
  /** `changed` は変わった入力を言う文(人間が merge する path だけなら null)。 */
  type AskSurfaceQuestion = (changed: string | null, reason: MergeQuestionReason) => void;
  /** ADR 0217 決定1・2: いま着地しても無人 merge キューに入るかを読み直し、入らなければ
   *  キューから外して変わった先の面へ渡す。読み直しは PR をキューへ入れない。question 面へ
   *  渡すときに立てる question は呼び出し側が決める(CI 赤なら CI 赤の question — #1644)。 */
  const withdrawIfSurfaceChanged = (
    task: Task,
    authority: AuthorityProfile | undefined,
    prNumber: number,
    workspaceName: string,
    now: Date,
    askQuestion: AskSurfaceQuestion,
    humanMergeRequired: boolean,
  ) => {
    const landing = landingSurface(
      deps.isProtectedWorkspace?.(workspaceName),
      false,
      authority?.merge,
      task.risk_flag,
      humanMergeRequired,
      promotionAbandoned(deps.db, task.id),
      landingContinuedAt(deps.db, task.id) > 0,
    );
    if (landing.surface === "auto_merge_queue") return false;
    deps.db.transaction(() => {
      clearPendingAutoMerge(deps.db, task.id);
      if (landing.surface === "outside_board") {
        appendEvent(deps.db, {
          taskId: task.id,
          actorId: BOARD_ACTOR_ID,
          origin: "board",
          payload: {
            kind: "auto_merge_withdrawn",
            pr_number: prNumber,
            merge: authority?.merge === "external" ? "external" : null,
          },
          at: now,
        });
        return;
      }
      const changed = {
        protected: `workspace "${workspaceName}" is now protected, which always needs a human merge`,
        dial: "the merge dial is now escalate",
        abandoned: "promotion of the task was abandoned",
        risk: "the task now carries risk, and auto_if_ci_green never auto-merges a risky task",
        human_merge_paths: null,
        continued: "a human chose to go on with the task after its PR was closed or its work was dropped",
      }[landing.reason];
      askQuestion(changed, landing.reason);
    })();
    return true;
  };
  /** ADR 0376 決定7(Status 追記)/ ADR 0429 決定2: 外の push が落とした内容の question を立てるか立て直す直前に profile → 根の止まりの順に読み直し
   *  (ADR 0217 決定1・ADR 0232 決定3)、止まればその verdict を返す。着地の面は読まない。 */
  const writeOutsideQuestion = <T>(
    workspace: WorkspaceConfig,
    task: Task,
    prNumber: number,
    write: (now: Date, dial: MergeDial | undefined) => T,
  ): { written: T } | LandingVerdict => {
    // ADR 0288 決定2 / ADR 0394 決定2: 執行中の回答を閉じず、tick の読みを待つ間は収束が問い直せる。
    if (isMarked(task.id) && inFlight.get(task.id) !== "auto_merge_read") return failedAnswer(prInFlightRefusal(prNumber));
    const now = deps.clock.now();
    const resolved = readAuthority(task, now);
    if (!("profile" in resolved)) return quarantined("agent", resolved.quarantinedAgent);
    return writeUnlessStopped(task.id, workspace.name, () => write(now, resolved.profile?.merge));
  };
  /** 回答が根の verdict に添えるもの: 作業台を残したときの text C6・消せなかったと言う文・次に答える question を言う文(`kept`)と、取り込んだこと(`takenIn`、text A10)。 */
  type IntakeOutcome = { kept: string[]; takenIn: boolean; reraised?: true };
  /** 収束の回が答えている question と、その回答者。`since` は回答が収束に届いた時の最後の event —— 後の断念は、この回答より新しい。 */
  type AnsweringQuestions = Map<string, { answerer: Answerer; since: number }>;
  /** 収束の1回の、根ごとの文脈。`answering` は答えている question —— その根の PR 昇格失敗 question に retry が答えている途中なら
   *  (ADR 0106 決定5)失敗 question を立て直さず、答えている question を引退の対象から除く。`intake` はその回答の取り込みの束で、
   *  retry か、外の push が落とした内容の merge question への `merge`(entry `landing_merge`)が答えている途中であることを表す。 */
  type RootContext = {
    answering: AnsweringQuestions;
    intake?: IntakeContext;
    outcome: IntakeOutcome;
    /** 答えている question —— 無人の回には無い。 */
    question?: string;
    /** 人間の `merge` がその上に書くと答えた、書き換えられた PR の head(ADR 0376 決定7)—— 今答えている `merge` か、その中で倒れた追いつきの作業台の
     *  question が運ぶ(ADR 0503 決定4)。 */
    agreedHead?: string;
    /** 読みの await の後、効果の前に読む: この回が動き出した後に人間が打ち切ったか、収束の question に答え始めたなら、退く verdict。 */
    withdrawn: () => LandingVerdict | undefined;
    /** 根の workspace の名前 —— 解決済みならその名前、まだなら静かな解決。解決できない根は Quarantine の名前を持たない。 */
    workspaceName: () => string | undefined;
  };
  const readQuestionTip = (task: Task) => resolvedQuestionTip(task, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace));
  /** 着地が成立した根の昇格失敗の question を閉じる。`ended` は根の着地が終わったこと —— まだなら、無人 merge が立てたもの(push が通っても PR の処理が直った証拠に
   *  ならない、ADR 0553 決定7)と、人間が答えている途中のものを残す。 */
  const retireFailures = (taskId: string, ctx: RootContext, { ended = false } = {}) => {
    const byAutoMerge = new Set(ended ? [] : openAskedLandingFailures(deps.db, "auto_merge", taskId).map(({ id }) => id));
    const keeps = (id: string) => ctx.answering.has(id) || (!ended && (byAutoMerge.has(id) || isBeingAnswered(id)));
    settlePrPromotionQuestionsAsObserved(deps.db, taskId, deps.clock.now(), { has: keeps });
  };
  const failed = (task: Task, reason: LandingFailureReason, error: unknown, ctx: RootContext, repoMismatch = false): LandingVerdict => {
    const message = error instanceof Error ? error.message : String(error);
    const conflict = error instanceof CatchUpConflictStop;
    const attended = conflict
      ? liveCatchUpWorkbench(deps.db, task.id, error.protectedRef) !== undefined
      : ctx.intake !== undefined || stoppingPrPromotionQuestionIds(deps.db, task.id).length > 0;
    // 人間が見るべき失敗に変わった —— もう remote を待っていない
    remoteWaits.delete(task.id);
    const catchUpQuestion = () => conflict
      ? receiversAndPairQuestions(deps.db).find(({ resolver, target, carried }) => !resolver && target === taskBranch(task.id) && carried === error.protectedRef)?.id
      : undefined;
    // ADR 0503 決定3・4: 回答を拒んでも、追いつきの作業台は専用の昇格失敗 question が受ける。取り込みで専有が解けた question がまだ開いていれば、
    // その question がもう一度専有する —— (書く先, 運ばれる側) を名指す question は1つ(決定1)
    const stopped = stopOrAsk(task.id, ctx.workspaceName(), attended, () => {
      const open = catchUpQuestion();
      if (conflict && open) recordCatchUpFall(deps.db, task.id, open, error.protectedRef, ctx.agreedHead, deps.clock.now());
      else registerPrPromotionFailureQuestion(
        deps.db, task, message, deps.clock.now(), error instanceof PromotionStopError || repoMismatch ? message : undefined,
        readQuestionTip(task), repoMismatch, conflict ? error.protectedRef : undefined, ctx.agreedHead,
      );
    });
    if (stopped) return stopped;
    const receiving = ctx.question === undefined ? undefined : catchUpQuestion();
    // 答えた question とは別の question がその `retry` を受ける —— 名指さなければ、人間は答えた question に答え直す
    const elsewhere = receiving === undefined || receiving === ctx.question ? "" : ` The catch-up workbench question ${receiving} takes that \`retry\`.`;
    return { kind: "failed", reason, error: `${message}${elsewhere}` };
  };
  // 呼び手は、処理中の印がある根と、読む面(キュー・question)を離れた根の食い違いを log なしに落とす —— 印の持ち主の操作は行き先を読むたびに自分で
  // 比べて自分の止まりを書き、面を離れた根は決着したか、次の面の読みが入口で比べる
  // ADR 0399 決定5: 食い違った根だけに問う。ADR 0456 決定3: 食い違いの question が開いている間は、中身が変わっても tick は問い直さない
  const stopForRepoMismatch = (root: string, error: DeclaredRepoMismatchError, now: Date) => {
    try {
      const task = getTask(deps.db, root);
      // ADR 0555 決定7: 閉じた PR の根では、残った仕事を問う question が食い違いを本文で言う
      if (!task || prRecordedClosed(root) || openPrPromotionQuestionIds(deps.db, root).some((id) => getTask(deps.db, id)?.question_pr_promotion_repo_mismatch === 1)) return;
      // biome-ignore lint/plugin: the ticks do not stop on a workspace Quarantine alone (ADR 0429 決定4 / ADR 0399 決定5)
      registerPrPromotionFailureQuestion(deps.db, task, error.message, now, error.message, null, true);
    } catch (questionError) {
      settleFailure("repoMismatchQuestion", questionError, { logged: () => console.error(`[landing] could not ask about the repo mismatch for root ${root}:`, questionError) });
    }
  };
  /** The execution of the `convergenceHand` stage, shared by its catches: `failure` says which hand failed. */
  const loggedAs = (failure: string) => ({ logged: ({ error }: Failure) => console.error(`[landing] ${failure}:`, error) });
  /** ADR 0553 決定9: measured by PR root, because the other PRs of the repo that can be read would hide the one that cannot (ADR 0549 決定3). */
  const remoteFailures = deps.remoteFailures ??
    createRemoteFailures({ db: deps.db, clock: deps.clock, github: deps.github, rechecks: () => [(repo, fell) => landing.recheckPrReads(repo, fell)] });
  /** The declared repo of a root's PR, the key of the question: the root's record while its workspace does not resolve. */
  const repoOfRoot = (root: string): string | undefined => {
    const workspace = resolvedRoot(getTask(deps.db, root)!);
    return workspace.ok ? workspace.value && issueRepoOf(workspace.value) : recordedDeclaredRepo(deps.db, root) ?? undefined;
  };
  /** What a pass of a tick met on GitHub, by root: a call that failed on GitHub's side, a PR whose state was read, and a stop before the PR was tried.
   *  `scanned` keeps what the scans read of each PR, null for a read that failed. */
  type GitHubPass = Record<"failed" | "read" | "stopped", Set<string>> & { scanned: Map<string, PrStateRead | null> };
  const gitHubPass = (): GitHubPass => ({ failed: new Set(), read: new Set(), stopped: new Set(), scanned: new Map() });
  const gitHubFailed = (pass: GitHubPass, root: string, prNumber: number, cause: unknown) => {
    pass.failed.add(root);
    const repo = repoOfRoot(root);
    if (repo !== undefined) prReadFailed(root, prNumber, repo, cause);
  };
  const prReadFailed = (root: string, prNumber: number, repo: string, cause: unknown) =>
    quietly(() => remoteFailures.failed("prRead", root, repo, `The board's GitHub calls for PR #${prNumber} of ${repo} have failed`, cause), REMOTE_QUESTION);
  /** ADR 0549 決定3: judged once the pass is over, because a later call for the same PR can fail after its state was read. A failure outweighs a read, a
   *  read ends the streak, and a stop only starts its time again. */
  const settleGitHubPass = ({ failed, read, stopped }: GitHubPass) => {
    for (const root of stopped) if (!failed.has(root)) remoteFailures.reset("prRead", root);
    for (const root of read) if (!failed.has(root)) quietly(() => remoteFailures.over("prRead", root), REMOTE_QUESTION);
  };
  // ADR 0549 決定3: GitHub の側でない失敗の計測、根ごと。`since` は最初の失敗の時の最新の event —— その後に受理された `retry` は計測を戻す
  const landingFailures = new Map<string, FailureStreak & { since: number }>();
  /** 計測と question の手は投げない —— 落ちても tick を落とさない(ADR 0229 決定1)。 */
  const quietly = (hand: () => void, question = "a PR that keeps failing") => {
    try {
      hand();
    } catch (error) {
      settleFailure("convergenceHand", error, loggedAs(`could not raise or settle the question about ${question}`));
    }
  };
  const REMOTE_QUESTION = "failing GitHub calls";
  /** ADR 0549 決定3: 根 `root` の PR の処理が、GitHub の側でない失敗で落ちた。最初の失敗から10分以上で、その根に昇格失敗の question も、同じ原因を持ちうる
   *  registry か workspace の止まりの question も開いていなければ、question を立てる。着地の門は読まない —— 走査は門が閉じていても PR を読む。 */
  const countLandingFailure = (root: string, prNumber: number, cause: unknown) => quietly(() => {
    const known = landingFailures.get(root);
    const continued = known && !retryAcceptedSince(deps.db, root, known.since) ? known : undefined;
    const streak = { ...extendStreak(continued, cause, deps.clock.now()), since: continued?.since ?? latestEventId(deps.db) };
    landingFailures.set(root, streak);
    if (!isPastQuestionLine(streak) || openPrPromotionQuestionIds(deps.db, root).length > 0) return;
    const task = getTask(deps.db, root)!;
    if (registryUnreadableOpen(deps.db) || quarantinedRoot(quietlyResolved(task)?.name)) return;
    const purpose = `${describeStreak(`The board's handling of PR #${prNumber} of completed task "${task.title}" has failed`, streak)}\n\n` +
      "The board keeps trying, and closes this question without an answer once it succeeds.";
    registerLandingFailureQuestion(deps.db, task, purpose, streak.latest.at, "auto_merge");
  });
  /** 無人 merge が立てた question(`openAskedLandingFailures`)のうち、根が `over` のものを観測で閉じる(ADR 0549 決定4)。人間が答えている途中のものは閉じない。
   *  閉じたら、止まっていた push を撃つために収束を頼む。 */
  const closeLandingFailures = (requestConvergence: () => void, over: (root: string) => boolean, only?: string) => quietly(() => {
    for (const { id, root } of openAskedLandingFailures(deps.db, "auto_merge", only)) {
      if (!over(root) || isBeingAnswered(id)) continue;
      settleQuestionAsObserved(deps.db, id, { kind: "landing_failure_over" }, deps.clock.now());
      requestConvergence();
    }
  });
  /** 根 `root` の PR を、失敗せずに処理し終えた。 */
  const handled = (root: string, requestConvergence: () => void) => {
    landingFailures.delete(root);
    closeLandingFailures(requestConvergence, () => true, root);
  };
  /** ADR 0553 決定2〜4・7: 着地が remote から答えを得られず、盤面が撃ち直す根。`streak` は続く失敗 —— 到達確認が通ったのに盤面の都合で撃てなければ数え直すので無い。
   *  `remote` は最後に答えなかった宛先。`cleared` は、到達確認が通って次の本番を1回撃ってよいこと —— 無い間は、人間の操作のほかはどの契機でも撃たない。
   *  `heldUntil` までは、到達確認が通っても撃たない。DB には書かない(同 決定10)。 */
  type RemoteWait = { streak?: FailureStreak; remote: GitRemote; cleared?: true; heldUntil?: number };
  const remoteWaits = new Map<string, RemoteWait>();
  const remoteQuestionIds = (root: string) => openAskedLandingFailures(deps.db, "convergence", root).map(({ id }) => id);
  /** 失敗を1回数え、10分続いていれば問う(`askIfLasting`)。 */
  const countRemoteFailure = (root: string, cause: unknown, wait: Omit<RemoteWait, "streak">, attended = false): LandingVerdict | undefined => {
    const streak = extendStreak(remoteWaits.get(root)?.streak, cause, deps.clock.now());
    remoteWaits.set(root, { ...wait, streak });
    return askIfLasting(root, streak, streak.latest.at, attended);
  };
  /** 失敗が `at` で10分続いていて、根に昇格失敗の question が開いていなければ立てる。根の止まりがあれば立てずに、その verdict を返す。 */
  const askIfLasting = (root: string, streak: FailureStreak, at: Date, attended = false): LandingVerdict | undefined => {
    if (!isPastQuestionLine(streak, at) || openPrPromotionQuestionIds(deps.db, root).length > 0) return undefined;
    const task = getTask(deps.db, root)!;
    const purpose = `${describeStreak(`The board's tries to land completed task "${task.title}" have got no answer from its remote`, streak)}\n\n` +
      "The board keeps trying, and closes this question without an answer once the landing gets through.";
    return stopOrAsk(root, quietlyResolved(task)?.name, attended, () => registerLandingFailureQuestion(deps.db, task, purpose, at, "convergence"));
  };
  /** 根がもう remote を待っていない: 計測から外し、収束が立てた question を閉じる。人間が答えている途中のものは残す。 */
  const remoteWaitOver = (root: string, answering?: AnsweringQuestions) => quietly(() => {
    remoteWaits.delete(root);
    for (const id of remoteQuestionIds(root)) {
      if (!answering?.has(id) && !isBeingAnswered(id)) settleQuestionAsObserved(deps.db, id, { kind: "landing_failure_over" }, deps.clock.now());
    }
  });
  /** 根の着地が、要る通信を全部通して出した verdict か。 */
  const gotThrough = (verdict: LandingVerdict): boolean =>
    verdict.kind === "failed" ? verdict.reason === "pull_request_closed" || verdict.reason === "content_left_behind"
      : !["deferred", "excluded", "quarantined"].includes(verdict.kind);
  /** The execution of the `outsideScan` stage, shared by the scans' catches: `scan` names the one that failed, or is null for a failure that is not
   *  logged here, `open` says whether the record it scans is still open, and `asks` whether a failure that lasts asks on the root (ADR 0549 決定6). */
  const outsideScan = (pass: GitHubPass, root: string, prNumber: number, scan: string | null, { open, asks }: { open?: () => boolean; asks?: () => boolean } = {}) => {
    const logged = ({ error }: Failure) => {
      if (scan !== null) console.error(`[landing] ${scan}:`, error);
    };
    return {
      stopRoot: ({ cause }: Failure) => {
        pass.stopped.add(root);
        if (!isMarked(root) && open?.() !== false) stopForRepoMismatch(root, cause as DeclaredRepoMismatchError, deps.clock.now());
      },
      nextTick: () => void pass.stopped.add(root),
      gitHubFailure: (failure: Failure) => {
        gitHubFailed(pass, root, prNumber, failure.cause);
        logged(failure);
      },
      rootFailure: (failure: Failure) => {
        logged(failure);
        if (asks?.()) countLandingFailure(root, prNumber, failure.cause);
      },
    };
  };
  /** A scan's read of one PR. ADR 0229 決定3: one that fails is left to the next tick without a log line —— none for every blip of the network. */
  const scanPr = (pass: GitHubPass, root: string, prNumber: number, asks?: () => boolean) => async (reading: Promise<PrStateRead>): Promise<PrStateRead | null> => {
    const read = await tryReadAsync("openPrState", () => reading);
    pass.scanned.set(root, read.ok ? read.value : null);
    if (read.ok) {
      pass.read.add(root);
      return read.value;
    }
    settleFailure("outsideScan", read.reason, outsideScan(pass, root, prNumber, null, { asks }));
    return null;
  };
  /** 答えている回答だけを拒む止まり —— 昇格失敗 question を立てない。 */
  const failedAnswer = (error: string): LandingVerdict => ({ kind: "failed", reason: "promotion_failed", error });
  const quarantined = (quarantine: Extract<QuarantineKind, "workspace" | "agent">, name: string): Extract<LandingVerdict, { kind: "quarantined" }> => ({
    kind: "quarantined",
    error:
      quarantine === "workspace"
        ? workspaceQuarantinedMessage(name)
        : `agent "${name}" is quarantined: its authority profile cannot be resolved for landing; repair the registry and answer its quarantine question`,
  });
  /** 根の workspace の Quarantine を読む1つの所。開いていれば根はその Quarantine の verdict で止まる(ADR 0241 決定6)。 */
  const quarantinedRoot = (workspaceName: string | undefined) =>
    workspaceName !== undefined && workspaceNeedsHuman(deps.db, workspaceName) ? quarantined("workspace", workspaceName) : undefined;
  /** 門 → workspace の Quarantine の止まりを読む1つの所(ADR 0241 決定3 / GLOSSARY.md「収束」): 門が閉じていれば他の理由より先に待ち、`record` なら待った記録を
   *  刻む。門が開いていれば、`quarantine` なら `workspaceName` の Quarantine を読む(ADR 0241 決定6)。どちらでもなければ undefined。
   *  push の直前の同期区間と、根に question を書く直前(`writeUnlessStopped`)でも読むので await を挟まない(ADR 0370 決定1)。 */
  const rootStop = (
    taskId: string,
    workspaceName: string | undefined,
    { record, quarantine }: { record: boolean; quarantine: boolean },
  ): LandingVerdict | undefined => {
    const block = landingBlock(deps.db, taskId, true);
    if (block) {
      if (record) recordLandingDeferred(deps.db, taskId, block, deps.clock.now());
      return { kind: "deferred", reason: block.kind, count: block.count };
    }
    return quarantine ? quarantinedRoot(workspaceName) : undefined;
  };
  /** ADR 0399 決定6: 収束の await の間に、人間が根を打ち切ったか —— 打ち切っていれば、この回は push も記録も question も書かずに退く。 */
  const endedMeanwhile = (taskId: string): LandingVerdict | undefined =>
    landingEnded(deps.db, taskId) ? failedAnswer("the landing of this task was ended while the board was handling it, so the board did not go on with it") : undefined;
  /** ADR 0429 決定1: 収束が根に question を書く1つの口 —— 書く直前に根の終わりと止まりを読み、止まっていれば書かずにその verdict を返す(答えている回答は
   *  その verdict で拒まれる、ADR 0241 決定5)。 */
  const writeUnlessStopped = <T>(taskId: string, workspaceName: string | undefined, write: () => T): { written: T } | LandingVerdict =>
    endedMeanwhile(taskId) ?? rootStop(taskId, workspaceName, { record: true, quarantine: true }) ?? { written: write() };
  /** 昇格の question を立てる。registry の止まりがすでに信号を持っていれば重ねず、verdict は変えない(ADR 0403 決定5)。回答が答えている回(`attended`)も
   *  立てない —— 回答は拒否文で知る(ADR 0403 決定3)。根の止まりが無ければ undefined を返し、呼び手は自分の verdict を返す。
   *  収束が remote を待って立てた question は、新しい question が置き換える(ADR 0553)。人間がそれに答えている途中なら立てない —— 次の収束がまた当たる。 */
  const stopOrAsk = (taskId: string, workspaceName: string | undefined, attended: boolean, ask: () => void): LandingVerdict | undefined => {
    const asked = writeUnlessStopped(taskId, workspaceName, () => {
      const waiting = remoteQuestionIds(taskId);
      if (attended || registryUnreadableOpen(deps.db) || waiting.some(isBeingAnswered)) return;
      deps.db.transaction(() => {
        for (const id of waiting) settleQuestionAsObserved(deps.db, id, { kind: "landing_failure_replaced" }, deps.clock.now());
        ask();
      })();
    });
    return "written" in asked ? undefined : asked;
  };
  const resolvedRoot = (task: Task) => tryRead("landingRootWorkspace", () => buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)?.(task.workspace));
  /** 根の workspace を解決する。解決できなければ undefined —— 解決の失敗は主経路の解決が扱う。 */
  const quietlyResolved = (task: Task) => {
    const resolved = resolvedRoot(task);
    return resolved.ok ? resolved.value : undefined;
  };
  // ADR 0241 決定6: Quarantine が抱える根に着地の失敗 question を重ねない。
  const stopRootIfRefsMoved = (workspace: WorkspaceConfig, stage?: "rootlessRefCheck") => {
    try {
      assertLandingRefs(deps.db, workspace, deps.resolveWorkspace, deps.boardState, deps.clock.now(), stage);
    } catch (error) {
      if (error instanceof LandingRefsRefusedError) throw new RootStopped({ kind: "quarantined", error: error.message });
      throw error;
    }
  };
  const changedSince = (task: Task, declined: Declined, current?: DeclinedOutside) =>
    declinedContentChanged(buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace), task, declined, current);
  /** ADR 0500 決定5: PR の決着を根に書く1つの口 —— 決着の記録は事実なので必ず書く。`question` を渡せばその merge question を観測で閉じ(根に先に
   *  記録があれば重ねない)、渡さなければキューの行を外して刻む。merge の着地を終える記録
   *  (`landing_finished`)は、保護ブランチの写しを読み直し merge された head を取り込める収束だけが書く(`finishMerged`)—— 収束の外の書き手
   *  (`inPass` でない)は収束を突く(ADR 0482 決定7: merge された根を待つ解き手も次の契機まで待たせない)。 */
  const recordPrOutcome = (
    root: string,
    payload: PrOutcome,
    now: Date,
    { question, inPass = false, alongside }: { question?: Pick<OpenMergeQuestion, "id" | "root">; inPass?: boolean; alongside?: () => void } = {},
  ) => {
    // ADR 0405 決定1・2: `alongside` も同じ決着の読みが刻む記録(見つけた PR の番号など)なので、同じ transaction で書く。
    const recorded = deps.db.transaction(() => {
      alongside?.();
      // ADR 0555 決定3: 読みを待つ間に人間が続けると答えた根には、前の PR の決着を刻まない
      if (getTask(deps.db, root)!.pr_number !== payload.pr_number) return false;
      if (!question) {
        writePrOutcome(deps.db, root, payload, now);
        return true;
      }
      return settleMergeQuestionAsObserved(deps.db, question, payload, now) !== null;
    })();
    if (!recorded) return;
    if (payload.kind === OBSERVED.CLOSED) stopCiPursuitOfClosedPr(root, payload.pr_number);
    else if (!inPass) deps.pollNow?.();
  };
  /** ADR 0555 決定9: 閉じたと刻んだ PR の CI の赤を追うのをやめ、走っている CI 修理子はその session を止める手の中で cancel する。決着の記録は止められなくても
   *  真なので、別に書く(ADR 0405 決定3 (a))—— session を止められないか、間で盤面が落ちれば、次の走査が片づける(`stopCiPursuitsOfClosedPrs`)。 */
  const stopCiPursuitOfClosedPr = (root: string, prNumber: number) => {
    const now = deps.clock.now();
    const stop = (stopped?: string) => deps.db.transaction(() => stopCiPursuit(deps.db, root, prNumber, "pr_closed", now, stopped))();
    try {
      const running = runningInCiRepairOf(deps.db, root);
      if (running === undefined) stop();
      else stopRunningTaskByBoard(deps.db, deps.stopSession, running, now, () => stop(running));
    } catch (error) {
      settleFailure("convergenceHand", error, loggedAs(`could not stop the CI repair of closed PR #${prNumber} (task ${root})`));
    }
  };
  const stopCiPursuitsOfClosedPrs = () => {
    for (const { id } of unendedPrRoots(deps.db)) {
      const outcome = rootPrOutcome(deps.db, id);
      if (outcome?.state === "CLOSED") stopCiPursuitOfClosedPr(id, outcome.prNumber);
    }
    // 人間が続けると答えた根は、閉じたことをもう読まない(ADR 0555 決定3)。答えより前に立った CI 修理子は、閉じた PR のもの
    for (const { task_id: root } of listEventsOfKinds(deps.db, ["landing_continued"])) {
      const repair = latestEventOfTask(deps.db, root!, "ci_repair_registered");
      if (repair && repair.id < landingContinuedAt(deps.db, root!) && unsettledCiRepairOf(deps.db, root!)) stopCiPursuitOfClosedPr(root!, repair.payload.pr_number);
    }
  };
  /** ADR 0555 決定9: 閉じたと刻んだ PR の CI の赤は、どの面も追わない —— 収束は merge question を開いたまま閉じたことを刻むので、面ごとの `live` では分からない。
   *  merge の記録では止めない。 */
  const prRecordedClosed = (rootId: string) => rootPrOutcome(deps.db, rootId)?.state === "CLOSED";
  const recordBoardFact = (taskId: string, payload: TaskScopedPayload) =>
    appendEvent(deps.db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", payload, at: deps.clock.now() });
  /** 帰属の段落が名指す agent と icon(spec #4077 user story 14)。人間の task は agent でなく、registry を引かない(ADR 0374 決定13)。 */
  const authorOf = (task: Task, name: string): VerbAuthor => {
    const icons = (!isHumanAssigned(task) && deps.registryCandidates?.()?.icons) || {};
    return { name, ...(Object.hasOwn(icons, name) && { icon: icons[name] }) };
  };
  /** #4152 / ADR 0453 決定7: PR が開いている根に、まだ載せていない後の task をコメントで足す。載せるものが無ければ GitHub を呼ばない。
   *  投げない —— 失敗は着地も merge も止めず、記録して次の収束が撃ち直す。理由も集合も同じ失敗は回ごとに重ねて刻まない。 */
  const commentLaterWork = async (task: Task, prNumber: number): Promise<void> => {
    let unposted: string[] = [];
    try {
      const pending = laterWorkToPost(deps.db, task.id);
      if (pending.length === 0 || !deps.github) return;
      unposted = pending.map(({ id }) => id);
      const comments = laterWorkComments(
        deps.db,
        pending.map(({ id, author }) => {
          const later = getTask(deps.db, id)!;
          return { task: later, author: authorOf(later, author) };
        }),
      );
      const resolved = quietlyResolved(task);
      if (!resolved) throw new Error(`workspace ${task.workspace ?? "(default)"} is not resolvable`);
      // ADR 0399 決定3: 根の記録と今の宣言を比べた宣言の repo —— PR の base(`gh issue comment` は PR の番号にも書く)
      const workspace = enterRoot(resolved, task.id);
      for (const { taskIds, body } of comments) {
        // ADR 0405 決定3 (a): 外への書き込みの記録で transaction に包まない。GitHub が受けた後に刻む —— 間で落ちればコメントは重なりうるが、落ちはしない
        const posted = (commentId: number | null) =>
          recordBoardFact(task.id, { kind: "pr_comment_posted", pr_number: prNumber, task_ids: taskIds, comment_id: commentId });
        try {
          posted((await deps.github.addIssueComment({ workspace, number: prNumber, issueRepo: issueRepoOf(workspace)! }, body)).id);
        } catch (error) {
          // GitHubClient.addIssueComment の契約: id を読めなかっただけで、コメントは GitHub に載った
          if (!(error instanceof UnreadCommentIdError)) throw error;
          posted(null);
        }
        unposted = unposted.filter((id) => !taskIds.includes(id));
      }
    } catch (error) {
      settleFailure("laterWorkComment", error, {
        failureRecorded: () => {
          try {
            const reason = error instanceof Error ? error.message : String(error);
            const last = latestEventOfTask(deps.db, task.id, "pr_comment_failed");
            if (last?.payload.reason === reason && last.payload.task_ids.join() === unposted.join()) return;
            recordBoardFact(task.id, { kind: "pr_comment_failed", pr_number: prNumber, task_ids: unposted, reason });
          } catch (recordError) {
            settleFailure("convergenceHand", recordError, loggedAs(`could not record the failed PR comment of root ${task.id}`));
          }
        },
      });
    }
  };
  /** ADR 0516 決定2: 盤面が最後に push した head の、run が全部終わった後のコードの失敗か cancel だけ(1回の再実行だけをする)。外の head・
   *  conflict(追いつきが受け持つ)・実行中・承認待ちは追わない。印は await の後に見る —— 印の付いた PR は執行中の回答か tick が扱う。 */
  const ciRedOnBoardHead = (rootId: string, read: PrStateRead | null): read is PrStateRead =>
    read?.state === "OPEN" && !isMarked(rootId) && read.mergeable !== "CONFLICTING" && read.head === lastPushedHead(deps.db, rootId) &&
    isPursuedCiRed(ciRepairVerdict(read.checks ?? []));
  /** ADR 0516 決定7: 失敗したジョブのログ —— 盤面の身元で run ごとに1回読む。読めなかった run はその名を残し、読めた run の抜粋は使う。宣言の食い違いと
   *  版の門の拒否は読めなかったのでなく止まったので、呼び手の停止へ投げる。 */
  const readCiFailureLogs = async (github: GitHubClient, workspace: EnteredRoot, rootId: string, failed: PrCheck[]): Promise<CiFailureLogs> => {
    const runIds = idsOf(failed, "runId");
    const reads = await Promise.allSettled(runIds.map((runId) => tryReadAsync("ciFailureLogs", () => github.readFailedJobLogs({ workspace }, runId))));
    const logs: string[] = [];
    const unreadRunIds: string[] = [];
    reads.forEach((read, i) => {
      if (read.status === "rejected") throw read.reason;
      if (read.value.ok) return void logs.push(read.value.value);
      console.error(`[landing] could not read run ${runIds[i]}'s failed job logs for root ${rootId}'s CI repair:`, read.value.reason);
      unreadRunIds.push(runIds[i]!);
    });
    return { runIds, unreadRunIds, excerpts: ciFailureExcerpts(logs) };
  };
  // ADR 0516 決定3: GitHub の答えを待っている保護ブランチの run —— 重なった tick が別の PR から同じ run を撃たないため。撃ったことは記録が持つ
  const protectedBranchRerunsInFlight = new Set<string>();
  // ADR 0535 決定4: GitHub が再実行を断ったか、もう誰か(赤の見張り・人間)が再実行した保護ブランチの run
  const spentProtectedBranchReruns = new Set<string>();
  /** ADR 0516 決定3: cancel された base の run のうち、まだ誰も再実行していないものを再実行させる。run の id は GitHub 全体で一意なので、盤面全体の
   *  記録から導き、記録に無い再実行(赤の見張り、ADR 0535 決定3)は run の attempt が言う。再実行させたか、重なった tick が撃っている間は `wait`。もう済んでいる(また cancel された)か GitHub が1つも受けなければ
   *  届かなかった呼び出しの原因を返す(断られただけなら空)—— どちらも、呼び手は先に後の commit の結果を見る。 */
  const rerunProtectedBranchRuns = async (
    github: GitHubClient, root: Task, workspace: EnteredRoot, { prNumber, head, base, runIds }: { prNumber: number; head: string; base: string; runIds: string[] },
  ): Promise<"wait" | { unreached: unknown[] }> => {
    if (runIds.some((runId) => protectedBranchRerunsInFlight.has(runId))) return "wait";
    const done = new Set(listEventsOfKinds(deps.db, ["ci_protected_branch_rerun"]).flatMap(({ payload }) => payload.run_ids));
    const unrerun = runIds.filter((runId) => !done.has(runId));
    let accepted: string[] = [];
    let unreached: unknown[] = [];
    for (const runId of unrerun) protectedBranchRerunsInFlight.add(runId);
    try {
      const reruns = await rerunFreshRuns(github, workspace, unrerun, `root ${root.id}`, (runs) => {
        accepted = runs;
        if (runs.length > 0) recordBoardFact(root.id, { kind: "ci_protected_branch_rerun", pr_number: prNumber, head, base, run_ids: runs });
      }, () => prRecordedClosed(root.id));
      for (const runId of reruns.spent) spentProtectedBranchReruns.add(runId);
      unreached = reruns.unreached;
    } finally {
      for (const runId of unrerun) protectedBranchRerunsInFlight.delete(runId);
    }
    return accepted.length > 0 ? "wait" : { unreached };
  };
  /** ADR 0516 決定3: 保護ブランチの直近の commit の CI と、`jobIds` のジョブの run が試した base の CI の読み。記録しない。`waitedBase` は待ちの記録が持つ base。 */
  const readProtectedBranchCi = async (
    github: GitHubClient, workspace: EnteredRoot, { head, jobIds, waitedBase }: { head: string; jobIds: string[]; waitedBase: string | undefined },
  ): Promise<{ history: CommitChecks[]; located: { base: string; checks: PrCheck[] } | UncheckedProtectedBranch }> => {
    const ref = { workspace };
    const branch = protectedBranchRevisions(workspace);
    const read = await github.readCommitChecks(ref, waitedBase === undefined ? branch : [...branch, waitedBase]);
    const history = read.slice(0, PROTECTED_BRANCH_CI_HISTORY).filter((commit) => commit !== null);
    // 待つ間の base は記録から読む
    if (waitedBase !== undefined) return { history, located: { base: waitedBase, checks: read[PROTECTED_BRANCH_CI_HISTORY]?.checks ?? [] } };
    // 待っていなければ、CI のある repo でだけジョブのログの checkout から base を読む —— どの attempt・どのジョブも同じ merge ref を試す
    if (history.every(({ checks }) => checks.length === 0)) return { history, located: "no_ci" };
    for (const jobId of jobIds) {
      const base = checkoutMergeBase(await github.readJobLog(ref, jobId), head);
      if (base) return { history, located: { base, checks: (history.find(({ sha }) => sha === base) ?? (await github.readCommitChecks(ref, [base]))[0])?.checks ?? [] } };
    }
    return { history, located: "no_base" };
  };
  /** ADR 0516 決定3: 赤を読んだ head の再実行の前に、落ちた run が試した merge ref の base(保護ブランチの commit)の CI を確かめる。base が緑か、保護
   *  ブランチに CI が無い(直近の commit に check も status も無い)か、`jobIds` のどのログからも base が読めなければ `proceed` —— 呼び手は再実行へ進む。
   *  base が実行中ならこの tick は何もしない。赤・cancel・未報告なら待ち(cancel された run は1回だけ再実行させる)、base より後の commit が緑になれば `catchUp`(追いつき)で保護ブランチを取り込んで
   *  push し、PR の CI を走らせ直す —— 再実行は元の merge ref を試すので、直った保護ブランチを取り込まない(#4917 の実測)。確かめた結果・待ちの始まりと
   *  終わりを刻み、段は記録から導いて await の後に読み直す。GitHub の読みの失敗は呼び手へ投げる —— この tick は何もせず、次の tick が読み直す。 */
  const checkProtectedBranchCi = async ({ github, root, workspace, prNumber, head, jobIds, stopped, catchUp }: {
    github: GitHubClient; root: Task; workspace: EnteredRoot; prNumber: number; head: string; jobIds: string[]; stopped: () => CiPursuitStopped | undefined; catchUp: () => void;
  }): Promise<"proceed" | CiPursuitStopped> => {
    const stageNow = () => ciRedRecordOf(deps.db, root.id, prNumber).protectedBranchStage(head);
    const was = stageNow();
    if (was === "passed") return "proceed";
    // 走らせ直しの push がまだ届いていない —— 追いつきは取り込む内容が無ければ push しないので、突き直しても撃ち直さない
    if (was === "restarting") {
      catchUp();
      return catchUpWait(root.id, workspace.name, "catch_up");
    }
    const { history, located } = await readProtectedBranchCi(github, workspace, { head, jobIds, waitedBase: was?.base });
    // 読みを待つ間に面を離れたか、head が進んだか、重なった tick が同じ head の段を進めたかもしれない
    const stoppedByRead = stopped();
    if (stoppedByRead) return stoppedByRead;
    const stage = stageNow();
    if (typeof stage === "string" || Boolean(stage) !== Boolean(was)) return waiting("protected_branch_ci");
    const checked = (fact: { result: UncheckedProtectedBranch } | { base: string; result: "success" | ProtectedBranchWaitReason }) =>
      recordBoardFact(root.id, { kind: "ci_protected_branch_checked", pr_number: prNumber, head, ...fact });
    if (typeof located === "string") {
      checked({ result: located });
      return "proceed";
    }
    const { base } = located;
    const verdict = commitCiVerdict(located.checks);
    if (verdict === "running") return waiting("protected_branch_ci");
    const ended = (reason: { reason: "base_green" } | { reason: "later_green"; green: string }) =>
      recordBoardFact(root.id, { kind: "ci_protected_branch_wait_ended", pr_number: prNumber, head, ...reason });
    if (verdict === "success") {
      if (was) ended({ reason: "base_green" });
      else checked({ base, result: "success" });
      return "proceed";
    }
    if (stage?.result !== verdict) checked({ base, result: verdict });
    let unreached: unknown[] = [];
    if (verdict === "cancelled") {
      const rerun = await rerunProtectedBranchRuns(github, root, workspace, { prNumber, head, base, runIds: idsOf(cancelledChecks(located.checks), "runId") });
      if (rerun === "wait") return waiting("protected_branch_ci");
      unreached = rerun.unreached;
      // 再実行を待つ間に面を離れたか、重なった tick が待ちを終えたかもしれない
      const stoppedByRerun = stopped();
      if (stoppedByRerun) return stoppedByRerun;
      if (typeof stageNow() !== "object") return waiting("protected_branch_ci");
    }
    // base より後の commit —— base が直近に無ければ(古い base)直近の全部
    const at = history.findIndex(({ sha }) => sha === base);
    const green = (at < 0 ? history : history.slice(0, at)).find((commit) => commitCiVerdict(commit.checks) === "success");
    if (green) {
      // 走らせ直すと決めた事実を先に刻み、追いつきを突く —— push は収束が撃ち、自分の記録(`pr_branch_pushed`)を持つ
      ended({ reason: "later_green", green: green.sha });
      catchUp();
      return catchUpWait(root.id, workspace.name, "catch_up");
    }
    return unreached.length > 0 ? { kind: "failed", failure: "step_failed", cause: unreached[0] } : waiting("protected_branch_ci");
  };
  /** ADR 0516 決定3: 保護ブランチを待つ head の CI が緑になれば(人間が GitHub で再実行した)、待ちを終える —— 赤でない head は追わないので、終えなければ
   *  注釈に待ちが残り続ける。 */
  const endProtectedBranchWaitIfGreen = (rootId: string, prNumber: number, read: PrStateRead | null) => {
    if (read?.state !== "OPEN" || read.head !== lastPushedHead(deps.db, rootId) || commitCiVerdict(read.checks ?? []) !== "success") return;
    if (typeof ciRedRecordOf(deps.db, rootId, prNumber).protectedBranchStage(read.head) !== "object") return;
    recordBoardFact(rootId, { kind: "ci_protected_branch_wait_ended", pr_number: prNumber, head: read.head, reason: "pr_green" });
  };
  /** ADR 0516 決定4・5・6: コードの失敗か cancel だけを読んだ PR で、まずその head の失敗した・cancel されたジョブを run ごとに1回再実行させ、また赤なら CI 修理子を立てる。
   *  また cancel だけなら何もしない。門が閉じている(未決着の修理か、その宛先の question)・修理の commit がまだ push されていない・その head でもう倒した間は
   *  何もしない。その head の修理が赤を残して決着したか、PR に2つ立てた後なら、立てずに倒れる理由を返す —— 倒すのは面ごとの呼び手。倒れなければ、
   *  PR が残る理由を返す(ADR 0549 決定1)。
   *  `live` は PR がまだ呼び手の面にあるか(回答・決着・キューの外れ。閉じた記録はここで全部の面に効かせる)—— ログを待った後に読み直す。`catchUp` は根に追いつきの印を付ける(保護ブランチ待ちの
   *  後の走らせ直し)。 */
  const pursueCiRepair = async (
    github: GitHubClient, root: Task, workspace: EnteredRoot, prNumber: number, { head, checks }: Pick<PrStateRead, "head" | "checks">, live: () => boolean,
    catchUp: () => void,
  ): Promise<{ kind: "fell"; fall: CiRedFall } | CiPursuitStopped> => {
    const blocked = (): CiPursuitStopped | undefined =>
      live() && !prRecordedClosed(root.id) ? keptByGate(deps.db, root.id) ?? keptByContent(deps.db, workspace, root.id, head, "board") : { kind: "left_surface" };
    const fell = (reason: CiRedFall["reason"]) => ({ kind: "fell" as const, fall: { pr_number: prNumber, head, failed_checks: failedChecks, reason } });
    // PR の状態を読む間に人間が答えたかもしれない
    const blockedAtRead = blocked();
    if (blockedAtRead) return blockedAtRead;
    const seen = ciRedRecordOf(deps.db, root.id, prNumber);
    if (seen.fell.has(head)) return waiting("ci");
    const cancelledOnly = ciRepairVerdict(checks ?? []) === "cancelled";
    const failed = codeFailures(checks ?? []);
    const failedChecks = failed.map(({ name }) => name);
    // ADR 0516 決定8: 追わない根の赤は、再実行も修理もせずに倒す。cancel だけなら直すものが無いので(決定2)、何もせずに待つ
    const leavesCiRed = () => getTask(deps.db, root.id)!.leave_ci_red !== null;
    if (leavesCiRed()) {
      return cancelledOnly || seen.left.has(head) ? waiting("ci") : fell("leave_ci_red");
    }
    // 読んだ事実は登録か倒れる前に、head ごとに1回 —— 登録や question が落ちても読んだことは真なので、同じ transaction に入れない
    if (!cancelledOnly && !seen.read.has(head)) recordBoardFact(root.id, { kind: "ci_red_read", pr_number: prNumber, head, failed_checks: failedChecks });
    const { runIds: pursuedRuns, jobIds } = pursuedIdsOf(checks ?? []);
    const stopped = () => blocked() ?? (lastPushedHead(deps.db, root.id) !== head || leavesCiRed() ? waiting("ci") : undefined);
    const branchCi = await checkProtectedBranchCi({ github, root, workspace, prNumber, head, jobIds, stopped, catchUp });
    if (branchCi !== "proceed") return branchCi;
    const record = ciRedRecordOf(deps.db, root.id, prNumber);
    // ADR 0516 決定4: 修理か倒れる前に、失敗した・cancel されたジョブを持つ run を head ごとに1回ずつ再実行させ、その結果は後の tick が読む —— 別の run の
    // cancel を残すと、失敗が緑になった後に cancel だけが再実行されずに残る。run の無い check は再実行できないので飛ばす。保護ブランチ待ちの後の走らせ
    // 直しの head は、それを1回の再実行に数える(決定3)
    const unrerun = record.restarted.has(head) ? [] : pursuedRuns.filter((runId) => !record.rerun.has(rerunKey(head, runId)));
    if (unrerun.length > 0) {
      // 待つ間に重なった tick が刻んだ run は刻み直さない。受けた外の書き込みは、待つ間に PR が面を離れても head が進んでも真なので刻む
      // (ADR 0405 決定3 (a))
      let allAccepted = false;
      const { refused, unreached } = await rerunRuns(github, workspace, unrerun, `root ${root.id}`, (runs) => {
        allAccepted = runs.length === unrerun.length;
        const recorded = ciRedRecordOf(deps.db, root.id, prNumber).rerun;
        const accepted = runs.filter((runId) => !recorded.has(rerunKey(head, runId)));
        if (accepted.length > 0) recordBoardFact(root.id, { kind: "ci_failed_jobs_rerun", pr_number: prNumber, head, run_ids: accepted });
      });
      if (allAccepted) return waiting("ci_rerun");
      return { kind: "failed", failure: "step_failed", cause: [...unreached, ...refused.values()][0] };
    }
    // ADR 0516 決定2: 再実行でもまた cancel されたら、新しい head か GitHub での再実行で結果が変わるまで待つ —— 止めたのは人間か GitHub で、直すものが無い
    if (cancelledOnly) return waiting("ci");
    if (record.repaired.includes(head)) return fell("repaired_red");
    if (record.repaired.length >= 2) return fell("limit");
    const logs = await readCiFailureLogs(github, workspace, root.id, failed);
    // ログを待つ間に、人間が答えたか止めたか PR が決着したか、盤面が head を進めたか、重なった tick がこの head の修理を立てたかもしれない
    const stoppedByLogs = stopped();
    if (stoppedByLogs) return stoppedByLogs;
    if (ciRedRecordOf(deps.db, root.id, prNumber).repaired.includes(head)) return waiting("ci");
    // ADR 0119 決定2: 登録は pickup の契機 —— 宛先の question は拾うものが無いので突かない
    if (registerCiRepair(deps.db, root, { prNumber, head, failedChecks, logs }, deps.clock.now(), deps.assigneeDeps).type === "work") deps.pollNow?.();
    return waiting("ci_repair");
  };
  /** ADR 0516 決定6: `escalate` と保護の PR は、開いている merge question を `ci_red` の文で立て直して倒す —— 倒した記録と同じ transaction で。 */
  const fallToMergeQuestion = (root: Task, workspace: WorkspaceConfig, read: PrStateRead, fall: CiRedFall) =>
    deps.db.transaction(() => {
      // 印が外れても question は開いたまま残るので、立てた時のことを過去形で言う
      const why = fall.reason === "leave_ci_red"
        ? "had CI red while its root was marked to leave CI red, so the board raised this question instead of rerunning or repairing it."
        : "has CI red that the board's CI repairs did not fix.";
      const prompt = ciRedPrompt(`"${root.title}"'s PR #${fall.pr_number} ${why}`);
      // biome-ignore lint/plugin: the ticks do not stop on a workspace Quarantine alone (ADR 0429 決定4 / ADR 0370 決定1)
      askMerge(deps.db, workspace, root, fall.pr_number, deps.clock.now(), read, { kind: "pushed" }, prompt, reviewMergePaths(workspace, root, read), undefined, { replaceOpen: true });
      recordBoardFact(root.id, { kind: "ci_red_fell", ...fall });
    })();
  /** ADR 0516 決定6: `external` の PR には question が立たない —— 修理を止めたことを PR のコメントで GitHub に書き、GitHub が受けた後に刻む
   *  (ADR 0405 決定3 (a))。落ちれば刻まず、次の tick が撃ち直す。 */
  const commentCiRedFall = async (github: GitHubClient, root: Task, workspace: EnteredRoot, fall: CiRedFall) => {
    const why = {
      limit: "this PR has had the two CI repairs the board gives a PR",
      repaired_red: "the CI repair for this head settled with CI still red",
      leave_ci_red: "this PR's task is marked to leave CI red",
    }[fall.reason];
    const body =
      `The tidepool board stopped repairing this PR's red CI on ${fall.head}: ${why}. Failing checks: ${fall.failed_checks.join(", ")}. ` +
      "If the failure is flaky, re-run the failed jobs here.";
    try {
      await github.addIssueComment({ workspace, number: fall.pr_number, issueRepo: issueRepoOf(workspace)! }, body);
    } catch (error) {
      // GitHubClient.addIssueComment の契約: id を読めなかっただけで、コメントは GitHub に載った
      if (!(error instanceof UnreadCommentIdError)) throw gitHubSide(error);
    }
    recordBoardFact(root.id, { kind: "ci_red_fell", ...fall });
  };
  /** PR の根の着地は終わった —— 事実を根拠と着地した tip つきで1回刻み、以後この根は候補に入らない(ADR 0241 決定1 / ADR 0265 決定3 / ADR 0500 決定1)。 */
  const finishLanding = (
    task: Task,
    workspace: WorkspaceConfig,
    prNumber: number,
    basis: Extract<TaskScopedPayload, { kind: "landing_finished" }>["basis"],
    landedTip: string,
    ctx: RootContext,
  ): LandingVerdict => {
    // ADR 0405 決定5: 記録の後、根は候補から外れる —— 割れると閉じ直す機会の無い失敗 question が残るので、同じ transaction で
    deps.db.transaction(() => {
      recordBoardFact(task.id, { kind: "landing_finished", pr_number: prNumber, basis, landed_tip: landedTip });
      retireFailures(task.id, ctx, { ended: true });
    })();
    return { kind: "nothing_to_land", base: protectedBranchRef(workspace) };
  };
  /** ADR 0500 決定4・5: merge された PR の根は、内容を比べずに着地を終える —— 保護ブランチの写しを読み直し、GitHub が merge した head `head` の commit を
   *  手元に取り込めてから、それを着地した tip として刻む。以後の読み手は写しの鮮度を気にしない。読み直しか取り込みか keep-around の書き込み(ADR 0508 決定3)が
   *  落ちれば刻まずに投げ、根の失敗の出口(ADR 0403 決定2)が受け、次の回が書き直す。 */
  const finishMerged = async (task: Task, workspace: WorkspaceConfig, { prNumber, head }: Pick<RecordedMerge, "prNumber" | "head">, ctx: RootContext): Promise<LandingVerdict> => {
    await refreshProtectedBranch(deps.db, workspace, deps.githubAuth, now, task.id);
    const fetching = prepareFetchCommitIfMissing(deps.db, workspace, head, deps.githubAuth, now);
    const fetch = fetching && (await fetching);
    // token の await の後、fetch が交渉用の ref を読む前(ADR 0370 決定1)
    const withdrawn = ctx.withdrawn();
    if (withdrawn) return withdrawn;
    stopRootIfRefsMoved(workspace);
    fetch?.();
    // ADR 0508 決定1・3: 刻む前に盤面の ref の口で tip を持つ —— sha の fetch は `refs/` に書かず、どの ref も持たない head は gc で消えうる
    const kept = keepAroundRef(head);
    if (resolvedCommit(workspace, kept) !== head) {
      boardRefWriter(deps.db, workspace, { reason: "landed_tip_keep", taskId: task.id, at: deps.clock.now() })(kept, head, () => git(workspace.path, "update-ref", kept, head));
    }
    return finishLanding(task, workspace, prNumber, "merge", head, ctx);
  };
  // ADR 0236: 処理中の印。決着を書く経路はすべてこのプロセスの中にあるので、DB には持たない
  // `auto_merge_fire_wait` は無人 merge の tick が gh の merge を撃つ支度(token の待ち)の間 —— 昇格の断念をまだ受ける(ADR 0225 の Status 追記)ほかは
  // `write` と同じ
  const inFlight = new Map<string, "write" | "auto_merge_read" | "auto_merge_fire_wait">();
  // ADR 0482 決定9・0516 決定3・0529 決定3・5: 追いつきを求めた根とその理由。次の収束がその根に1回だけ追いつきを撃つ。tick は毎回読み直し、人間の `merge` 回答は
  // 答え直しで読み直すので、DB には持たない
  const catchUpRequested = new Map<string, CatchUpReason>();
  // ADR 0549 決定2: 最後の tick が PR を無人 merge のキューに残した理由、根ごと。GitHub を読まないと分からず、次の tick で埋まるので DB には持たない
  const queueReasons = new Map<string, QueueReason>();
  // ADR 0399 決定2: 鍵は PR を開いた根の id —— 登録し直した名前では、別の根が同じ番号の PR を持ちうる
  const isMarked = (rootId: string) => inFlight.has(rootId);
  const refusesAbandon = (rootId: string) => inFlight.get(rootId) === "write";
  // ADR 0407 決定2 追記(#3732): 収束が今着地させている根の id を、根の workspace の名前で。印(ADR 0236)とは別に持ち、印の読み手は読まない
  const landingIn = new Map<string, string>();
  const takeInFlightMark = (rootId: string, purpose: "write" | "auto_merge_read" = "write") => {
    if (inFlight.has(rootId)) return null;
    inFlight.set(rootId, purpose);
    return () => {
      inFlight.delete(rootId);
    };
  };
  // merge question か昇格失敗の question への処理中の回答 —— 同じ question への回答が重なりうるので、回答ごとに1つ
  const answers = new Set<{ questionId: string }>();
  const beginAnswer = (questionId: string) => {
    const answer = { questionId };
    answers.add(answer);
    return () => void answers.delete(answer);
  };
  const isBeingAnswered = (question: string) => [...answers].some(({ questionId }) => questionId === question);
  /** ADR 0482 決定4: 根の PR の読み `read` が言う外の変化 —— 外の merge・close、盤面の最後に push した値から外で動いた head。盤面自身の merge と、
   *  盤面の直近の push が置き換えた head(反映待ち、ADR 0387 の Status 追記(#3551))は外でない。
   *  ADR 0387 決定4 と Status 追記(2): 読みの await の後の同期区間で呼ぶ —— 印があるか、読む前の最後に push した値(`pushedBefore`)から変わって
   *  いれば盤面自身の push の途中か直後なので判じず、無ければ最後に push した値をその場で読む。 */
  const outsideChangeOf = (root: string, read: PrStateRead, pushedBefore: string | undefined): PrOutsideChange | undefined => {
    if (isMarked(root) || lastPushedHead(deps.db, root) !== pushedBefore) return undefined;
    if (read.state === "CLOSED") return "pr_close_observed";
    if (read.state === "MERGED") return prOutcomeKind(read.state, read.mergedBy) === "pr_merged" ? undefined : "pr_merge_observed";
    return prHeadOrigin(deps.db, root, read.head, pushedBefore, deps.clock.now()).kind === "outside" ? "pr_head_moved" : undefined;
  };
  /** ADR 0482 決定4 / ADR 0504 決定2: 解き手を盤面の名義で cancel する。走っている解き手は watchdog がその session を止める手の中で cancel する ——
   *  止められなければ次の走査が止め直す。 */
  const cancelResolverStoppingSession = (resolverId: string, reason: ResolverBoardCancel): void => {
    if (getTask(deps.db, resolverId)?.status !== "in_progress") {
      cancelResolverByBoard(deps.db, resolverId, reason, deps.clock.now());
      return;
    }
    stopRunningTaskByBoard(deps.db, deps.stopSession, resolverId, deps.clock.now(), () => cancelResolverByBoard(deps.db, resolverId, reason, deps.clock.now(), resolverId));
  };
  /** ADR 0482 決定4・5: 根の PR の読みが外の変化なら、根の解き手を盤面の名義で cancel する。外の merge・close か、head が外で動いて conflict が
   *  無くなった(MERGEABLE)ときは、`task/<root>` を専有する作業台の question も観測で閉じる(ADR 0503 決定2)。 */
  const settleOnOutsideChange = (root: string, protectedRef: string, observed: PrOutsideChange, mergeable?: PrStateRead["mergeable"]): void => {
    if (observed !== "pr_head_moved" || mergeable === "MERGEABLE") {
      // 食い違いの question(ADR 0399 決定5)は作業台の question でなく、外の観測では解けない —— 閉じない
      for (const id of openWorkbenchQuestionIds(deps.db, root, protectedRef)) settleQuestionAsObserved(deps.db, id, { kind: "conflict_settled_outside_observed", observed }, deps.clock.now());
    }
    const resolver = liveRootResolver(deps.db, root, protectedRef);
    if (resolver !== undefined) cancelResolverStoppingSession(resolver, { resolver_observed: observed });
  };
  // ADR 0502 決定2 / ADR 0482 決定4・5: 決着を刻んだ PR は、その記録で解き手と作業台を片づける。
  const settleConflictFromRecordedOutcome = (root: string, protectedRef: string): boolean => {
    const outcome = rootPrOutcome(deps.db, root);
    if (outcome?.observed) settleOnOutsideChange(root, protectedRef, OBSERVED[outcome.state]);
    return outcome !== null;
  };
  /** ADR 0387 決定4 と Status 追記(2): 読みの前に最後に push した値を読み、PR を読んで、await の後の同期区間で外の変化を判じる(`settleOnOutsideChange`)。
   *  読みの失敗をどう数えるかは `reading` が決める —— null なら判じず、投げれば呼び手へ届く。判じた後の失敗は投げる。 */
  const observeOutsideChange = async (
    github: GitHubClient,
    workspace: WorkspaceConfig,
    root: string,
    prNumber: number,
    protectedRef: string,
    reading: (state: Promise<PrStateRead>) => Promise<PrStateRead | null>,
  ): Promise<void> => {
    if (settleConflictFromRecordedOutcome(root, protectedRef)) return;
    const pushedBefore = lastPushedHead(deps.db, root);
    const read = await reading(readPrState(github, enterRoot(workspace, root), prNumber));
    if (!read || settleConflictFromRecordedOutcome(root, protectedRef)) return;
    const observed = outsideChangeOf(root, read, pushedBefore);
    if (observed !== undefined) settleOnOutsideChange(root, protectedRef, observed, read.mergeable);
  };
  /** 根の解き手か作業台が、PR の外の変化を待っているか。受け手のいる根の workspace を解決できなければ、分からない。 */
  const awaitsOutsideChange = (root: string): ReadResult<boolean> => {
    const workspace = resolvedRoot(getTask(deps.db, root)!);
    if (!workspace.ok) return countLiveReceivers(deps.db, root, false) === 0 ? { ok: true, value: false } : workspace;
    if (!workspace.value) return { ok: true, value: false };
    const protectedRef = exactProtectedBranchRef(workspace.value);
    return { ok: true, value: liveRootResolver(deps.db, root, protectedRef) !== undefined || liveCatchUpWorkbench(deps.db, root, protectedRef) !== undefined };
  };
  /** Whether the root's PR lands on GitHub's own surface. */
  const landsOutside = (root: string): ReadResult<boolean> => {
    const dial = readMergeDial(getTask(deps.db, root)!);
    return dial.ok ? { ok: true, value: dial.value === "external" } : dial;
  };
  const holds = (answer: ReadResult<boolean>) => answer.ok && answer.value;
  /** 無人 merge の tick と10分ごとの走査が読む PR。根ごとに1つ。走査が読むかを判じられない PR は、もう読まれないとは言えないので、判じられない原因
   *  (`undecided`)つきで含む。 */
  const watchedPrs = (): Map<string, { prNumber: number; undecided?: { cause: unknown } }> => {
    const watched = new Map<string, { prNumber: number; undecided?: { cause: unknown } }>();
    for (const { id, pr_number } of unendedPrRoots(deps.db)) {
      if (rootPrOutcome(deps.db, id) !== null) continue;
      const answers: ReadResult<boolean>[] = [{ ok: true, value: promotionAbandoned(deps.db, id) }, landsOutside(id), awaitsOutsideChange(id)];
      const unread = answers.find((answer) => !answer.ok);
      if (answers.some(holds)) watched.set(id, { prNumber: pr_number });
      else if (unread) watched.set(id, { prNumber: pr_number, undecided: { cause: unread.reason } });
    }
    for (const { id, pr_number } of prRootsWithScannedOutcome(deps.db)) watched.set(id, { prNumber: pr_number });
    for (const { root, pr_number } of listOpenMergeQuestions(deps.db)) watched.set(root, { prNumber: pr_number });
    for (const { task_id, pr_number } of listPendingAutoMerges(deps.db)) watched.set(task_id, { prNumber: pr_number });
    return watched;
  };
  /** 続く失敗を根に問う PR の根(ADR 0549 決定3・6): 無人 merge のキューと、走査が読む `external` の PR。dial を引けない根は、外れたとは言えないので含む。 */
  const rootsAskedOnFailure = (): Set<string> => new Set([
    ...listPendingAutoMerges(deps.db).map(({ task_id }) => task_id),
    ...openPrRootsOffTheBoardSurfaces(deps.db).filter(({ id }) => {
      const outside = landsOutside(id);
      return !outside.ok || outside.value;
    }).map(({ id }) => id),
  ]);
  /** tick の終わりに、もう読まれないか問わなくなった PR の計測を捨て、question を閉じる。 */
  const settleUnwatchedPrs = (requestConvergence: () => void) => {
    quietly(() => remoteFailures.dropUnwatched("prRead", () => new Set(watchedPrs().keys())), REMOTE_QUESTION);
    quietly(() => {
      if (landingFailures.size === 0 && openAskedLandingFailures(deps.db, "auto_merge").length === 0) return;
      const asks = rootsAskedOnFailure();
      for (const root of [...landingFailures.keys()]) if (!asks.has(root)) landingFailures.delete(root);
      closeLandingFailures(requestConvergence, (root) => !asks.has(root));
    });
  };
  /** ADR 0482 決定4・5: 生きている解き手と作業台は外の変化を観測して片づける。着地後も受け手が残れば決着の記録から止め直す(ADR 0502 決定2)。 */
  const observeOutsideChanges = async (resolve: WorkspaceResolver, github: GitHubClient, pass: GitHubPass) => {
    const roots = deps.db.prepare(`SELECT t.id, t.pr_number FROM tasks t WHERE t.pr_number IS NOT NULL AND (
      ${landingUnendedSql("t")} OR t.id IN (
        SELECT child.parent_id FROM tasks child WHERE ${unsettledSql("child.status")} AND (${resolverSql("child")} OR ${mergeBackWorkbenchSql("child")}))) ORDER BY t.rowid`).all() as Array<{ id: string; pr_number: number }>;
    for (const { id, pr_number } of roots) {
      try {
        if (landingEnded(deps.db, id) && rootPrOutcome(deps.db, id) === null) continue;
        const workspace = resolveOrQuarantine(deps.db, resolve, getTask(deps.db, id)!.workspace, deps.clock.now());
        if (!workspace) {
          pass.stopped.add(id);
          continue;
        }
        if (!holds(awaitsOutsideChange(id))) continue;
        await observeOutsideChange(github, workspace, id, pr_number, exactProtectedBranchRef(workspace), scanPr(pass, id, pr_number));
      } catch (error) {
        settleFailure("outsideScan", error, outsideScan(pass, id, pr_number, `outside-change scan of PR #${pr_number} (task ${id}) failed`));
      }
    }
  };
  /** 根ごとの手順(ADR 0241 決定1・3、spec #1839 A): 除外 → workspace の解決 → 運ぶ内容 → 門 → workspace の
   *  quarantine → ローカルか remote か → PR の有無と状態 → profile。解決より前に、断念の枝は 門 → workspace の quarantine
   *  → 内容の比較、hold の枝は 門 → 内容の比較 と読む(hold の Quarantine は主経路が読む)。lineage は導出(`landingRootOf`)が解いた ——
   *  読めなかった根は解決の後に 門 → workspace の quarantine → 失敗 と読む。門の読みと、それに続く Quarantine の読み(hold の枝は門だけ)は、断念・hold・主経路・push の直前・lineage の読めない根・
   *  根に question を書く直前(`writeUnlessStopped`、ADR 0429 決定1)のどれも `rootStop` を通る。
   *  撃たずに外した根は undefined を返す。 */
  const landRoot = async (
    { task, outlivedForkSource, lineageError, landedTip }: LandingRoot,
    answering: AnsweringQuestions,
    outcome: IntakeOutcome,
    humanAsked: boolean,
  ): Promise<LandingVerdict | undefined> => {
    // ADR 0553 決定4・7: 到達確認が通るまで、どの契機でも撃たない。人間が答えている途中の question の根も撃たない。この根への回答はその場で撃つ
    const answered = [...answering.keys()].some((id) => answeredRootOf(deps.db, id) === task.id);
    const beingAnswered = () => !answered && remoteQuestionIds(task.id).some(isBeingAnswered);
    const waited = remoteWaits.get(task.id);
    if ((!answered && !humanAsked && waited && !waited.cleared) || beingAnswered()) return undefined;
    const catchUpReason = catchUpRequested.get(task.id);
    catchUpRequested.delete(task.id);
    const open = openPrPromotionQuestionIds(deps.db, task.id);
    // ADR 0500 決定4・5: merge を記録して着地がまだ終わっていない根 —— 写しの読み直しか head の取り込みが前の回で落ちた。人間の答えを待たずに毎回書き直す
    const settled = rootPrOutcome(deps.db, task.id);
    const merged = settled?.state === "MERGED" ? settled : undefined;
    // ADR 0376 決定7・8: 外の push が落とした内容の merge question への `merge` は、取り込み → 追いつき → push をこの収束で通す
    const merging = [...answering.keys()].find((id) => {
      const answered = getTask(deps.db, id);
      return answered?.question_pending_merge_task_id === task.id;
    });
    const retrying = open.find((id) => answering.has(id));
    const question = retrying ?? merging;
    const entry = retrying === undefined ? "landing_merge" : "promotion_retry";
    let resolvedWorkspace: string | undefined;
    const outsideAsked = merging === undefined || retrying !== undefined ? undefined : getTask(deps.db, merging)!;
    const ctx: RootContext = {
      answering,
      question,
      agreedHead: (outsideAsked?.question_pr_merge_outside_kind === "rewritten" ? outsideAsked.question_pr_merge_outside_sha
        : retrying && catchUpPairOf(deps.db, retrying)?.agreedHead) || undefined,
      intake: question === undefined ? undefined : { workbenchBase, entry, answerer: answering.get(question)!.answerer, now },
      outcome,
      withdrawn: () => {
        const ended = endedMeanwhile(task.id);
        if (ended || !beingAnswered()) return ended;
        // 回答の後の回が、同じ追いつきを撃つ
        if (catchUpReason && !catchUpRequested.has(task.id)) catchUpRequested.set(task.id, catchUpReason);
        return failedAnswer("a human is answering this task's question, so the board did not go on with its landing");
      },
      workspaceName: () => resolvedWorkspace ?? quietlyResolved(task)?.name,
    };
    // ADR 0394 決定2: 収束の列で待つ間に取り替えられた回答では作業台に触れない。ADR 0225: 待つ間に断念が受けられて閉じた question への
    // retry は push しない。別の question への断念か、無人の回が GitHub を待つ間の断念も、この回より新しい答えなので push しない(ADR 0225 の Status 追記)——
    // 印を取った後の断念は拒まれる(`refusesAbandon`)
    const since = question === undefined ? latestEventId(deps.db) : answering.get(question)!.since;
    const supersededByAnswer = () => {
      if (question !== undefined && getTask(deps.db, question)?.status !== "todo") return failedAnswer(new QuestionClosedError().message);
      const abandoned = declineInForce(deps.db, task.id, "pr_promotion_retry");
      return abandoned && abandoned.id > since
        ? failedAnswer("promotion of this task was abandoned while the board was handling it, so the board did not push") : ctx.withdrawn();
    };
    const closed = supersededByAnswer();
    if (closed) return closed;
    /** ADR 0370 決定1: 断念・hold が写した tip を今のブランチと比べる前の比較。tip が無いか workspace を解決できなければ ref を読まない
     *  (`declinedContentChanged` は読まずに「変わった」と読む、ADR 0225 決定1 / ADR 0234 決定3)。比較そのものが落ちれば、比べていない
     *  ref で問い直さず根の失敗にする —— 落ちた比較は失敗の境界へ投げる(ADR 0403 決定2)。 */
    const compareBeforeChangedSince = (tip: string | null) => {
      if (tip === null) return;
      const workspace = quietlyResolved(task);
      if (workspace) stopRootIfRefsMoved(workspace);
    };
    // ADR 0240 決定2: 人間がまだ答えていない失敗 question を、盤面が先回りして潰さない
    if (stoppingPrPromotionQuestionIds(deps.db, task.id).length > 0 && !ctx.intake && !merged) return undefined;
    // 後始末が未了の木は、その merge back がまだ帰っていない(ADR 0240 決定2)。回の途中で後始末に入ることがあるので、撃つ直前に読む。merge を記録した根は
    // 待たない —— 着地した tip に無い子孫の内容は子孫が運ぶ(ADR 0500 決定3)
    if (!merged && teardownUnfinishedUnder(deps.db, task.id) !== undefined) {
      return ctx.intake
        ? {
            kind: "excluded",
            reason: "teardown_unfinished",
            error: `a task under ${taskBranch(task.id)} is still in its teardown; answer again once it has finished`,
          }
        : undefined;
    }
    /** ADR 0419 決定6: repo の食い違いで止める —— PR の hold が効き、盤面の持つ内容が hold した時のままなら、運ぶものが無いので問わない。PR の外の部分は
     *  今の宣言の repo からは読めないので比べない。ref を比べられなければ、hold した時のままとは言えないので、元の食い違いで止める。 */
    const stopUnlessHeld = (error: unknown): LandingVerdict | undefined => {
      const held = ctx.intake ? undefined : declineInForce(deps.db, task.id, "pr_merge")?.payload;
      if (held) {
        const compared = tryRead("heldRootRefs", () => compareBeforeChangedSince(held.tip));
        if (!compared.ok && compared.reason instanceof RootStopped) throw compared.reason;
        if (compared.ok && !changedSince(task, held, held)) return undefined;
      }
      return failed(task, "promotion_failed", error, ctx, true);
    };
    // ADR 0403 決定2: 断念・hold の枝も主経路と同じ失敗の境界の内側に置く —— 失敗の届き先は起きた位置で決まらない
    try {
      // ADR 0225 / ADR 0241 決定3: 断念した根には PR の有無によらず撃たない。門が開き、断念した内容から
      // 内容が変わっていれば、PR を開かず(profile も読まず)昇格の question を立て直す。retry はこの守りを外す
      // ADR 0500 決定9: merge を記録した根の着地は、昇格の断念が効いていても終える
      const abandoned = ctx.intake || merged ? undefined : declineInForce(deps.db, task.id, "pr_promotion_retry");
      if (abandoned) {
        // 待った記録は刻まない —— 立て直しは門が開いてから(ADR 0225 決定2)。内容の比較は Quarantine の後 —— Quarantine が抱える根に
        // 問い直しを重ねない(ADR 0241 決定6、#3695)
        const name = ctx.workspaceName();
        const stopped = rootStop(task.id, name, { record: false, quarantine: true });
        if (stopped) return stopped;
        compareBeforeChangedSince(abandoned.payload.tip);
        if (!changedSince(task, abandoned.payload)) return undefined;
        // ADR 0419 決定6: 運ぶ内容のある根になったので、問い直す前に入口を読む —— 食い違っていれば、その食い違いを問う(PR のある根にだけ断念を出さない、ADR 0399 決定5)
        const place = quietlyResolved(task);
        if (place) enterRoot(place, task.id);
        return stopOrAsk(task.id, name, ctx.intake !== undefined, () =>
          registerPrPromotionQuestion(
            deps.db,
            task,
            `PR promotion re-asked: ${task.title}`,
            `PR promotion for completed task "${task.title}" was abandoned, but ${taskBranch(task.id)} no longer matches ` +
              "(or could not be compared with) the content that question asked about. Promote the current content?",
            deps.clock.now(),
            readQuestionTip(task),
          ),
        ) ?? {
          kind: "failed",
          reason: "promotion_failed",
          error: `the content of ${taskBranch(task.id)} differs from the content PR promotion abandoned`,
        };
      }
      // ADR 0289 決定3: ローカル着地の hold は断念と同じ形で読む —— 門が閉じていれば待ち(記録は刻まない)、hold した内容のままなら
      // 撃たず、変わっていれば通常の経路を進んで local merge question を立て直す。merge を執行した根は候補に入らない
      const held = ctx.intake ? undefined : declineInForce(deps.db, task.id, "local_merge");
      if (held) {
        const stopped = rootStop(task.id, undefined, { record: false, quarantine: false });
        if (stopped) return stopped;
        compareBeforeChangedSince(held.payload.tip);
        if (!changedSince(task, held.payload)) return undefined;
      }
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      if (!resolve) {
        return failed(task, "workspace_unavailable", "no workspace is configured for landing", ctx);
      }
      const stops: ResourceStop[] = [];
      const named = resolveOrQuarantine(deps.db, resolve, task.workspace, deps.clock.now(), (stop) => stops.push(stop));
      if (!named) return quarantined("workspace", stops[0]!.value!);
      resolvedWorkspace = named.name;
      // ADR 0419 決定1・3・6: 入口の読み。することの無い根(回答済み・開いた昇格失敗の question・後始末の未了・断念かローカル着地の hold のまま)は上で返った。
      // PR の hold のままの根は、食い違ったときだけ `stopUnlessHeld` が問わずに返す。この根の push・PR の作成・PR の読みは、行き先を読むたびに比べ直す(ADR 0399 決定3)
      const workspace = enterRoot(named, task.id);
      const remoteBacked = isRemoteBacked(workspace);
      // ADR 0503 決定2: `task/<root>` を専有する作業台の question —— 追いつきの作業台か、根の解き手が託したもの
      const heldBy = remoteBacked ? liveCatchUpWorkbench(deps.db, task.id, exactProtectedBranchRef(workspace)) : undefined;
      const retryWorkbench = heldBy !== undefined && retrying === heldBy;
      // ADR 0241 決定7: push しても積み残しが消えなければ、着地したとは言わない —— quarantine が抱えていなければ失敗 question を1回立てる
      const afterPush = (landed: LandingVerdict, pushed: string): LandingVerdict => {
        stopRootIfRefsMoved(workspace);
        const left = contentLeftBehindLocally(deps.db, workspace, task.id, pushed, "board");
        if (left.length === 0) {
          // ADR 0405 決定3 (a) / ADR 0401 決定3: push の記録とは包まない —— 包むと後の throw で外への書き込みの記録が巻き戻り、
          // 盤面自身の push を記録に無い head と読む
          retireFailures(task.id, ctx);
          return landed;
        }
        const [root, branches] = [taskBranch(task.id), left.map(taskBranch).join(", ")];
        return stopOrAsk(task.id, workspace.name, ctx.intake !== undefined, () =>
          registerPrPromotionQuestion(
            deps.db,
            task,
            `PR promotion left content behind: ${task.title}`,
            `Pushing ${root} for completed task "${task.title}" left content behind: the content of ${branches} ` +
              `has not reached ${root}. Answer \`retry\` and the board runs those merge backs again; a merge back that conflicts is ` +
              "resolved separately and does not refuse this answer.",
            deps.clock.now(),
            questionTip(task.id, workspace),
            "left_behind",
          ),
        ) ?? { kind: "failed", reason: "content_left_behind", error: `pushed ${root}, but the content of ${branches} has not reached it` };
      };
      // lineage が読めなかった候補は、根かどうか分からないまま人間に見せる(根ごとの失敗)—— 門が閉じていれば、見せる前に待つ(ADR 0241 決定3)
      if (lineageError !== undefined) {
        const stopped = rootStop(task.id, workspace.name, { record: true, quarantine: true });
        if (stopped) return stopped;
        throw lineageError;
      }
      stopRootIfRefsMoved(workspace);
      // ADR 0500 決定4: merge を記録した根は、書く先の pass も内容の比較もせずに着地を終える。落ちた回の失敗は根の失敗の出口へ(`failed`)
      if (merged) return await finishMerged(task, workspace, merged, ctx);
      /** この根の分解ツリーの書く先の pass(比較は呼び手が済ませた)。運べなければ(内容を比べられない、資源の故障)workspace の Quarantine の verdict。 */
      const deliverTree = (answeredReceiver?: string): LandingVerdict | undefined => {
        try {
          deliverMergeBacks(deps.db, workspace, deps.workspace?.name, workbenchBase, now, () => true, { root: task.id, assigneeDeps: deps.assigneeDeps, answeredReceiver });
          return undefined;
        } catch (error) {
          settleFailure("writeTargetPass", error, stopWriteTargets(workspace.name));
          return quarantined("workspace", workspace.name);
        }
      };
      // ADR 0492 決定4: push の前に、この根の分解ツリーの書く先の pass をもう一度 —— 回の初めの pass の後(前の根の push を待つ間)に後始末を
      // 終えた子の内容を、根の push が追い越さない。積み残しの retry もこの pass を突くだけで、自分では merge back しない
      const undelivered = deliverTree();
      if (undelivered) return undelivered;
      /** 運ぶものの無い根の着地を終える。運ぶものがあれば undefined。 */
      const endWithNothingToLand = (): LandingVerdict | undefined => {
        // ADR 0500 決定2: 祖先の着地した tip に含まれる task は、内容を比べずに着地済み。それ以外は今の内容比較で読む
        const tip = taskBranchTip(workspace, task.id);
        if (!(landedTip !== undefined && isAncestor(workspace, tip, landedTip)) && taskHasContentToLand(workspace, task.id)) return undefined;
        // ADR 0265 決定3: merge の記録が無い PR の根は内容で終わる。キューの行と merge question は PR の状態の読み取りが閉じる
        if (task.pr_number !== null) return finishLanding(task, workspace, task.pr_number, "content", tip, ctx);
        const base = protectedBranchRef(workspace);
        // ADR 0405 決定5: 着地の終わりの記録と、それで閉じる失敗 question を1つの transaction で。ADR 0500 決定1: 着地した tip はそのときの根の tip
        deps.db.transaction(() => {
          recordBoardFact(task.id, { kind: "nothing_to_land", base, landed_tip: tip });
          retireFailures(task.id, ctx, { ended: true });
        })();
        return { kind: "nothing_to_land", base };
      };
      // 追いつきの作業台への retry は、人間の tip を取り込んで追いついた後に比べる(`catchUp`)
      // ADR 0555 決定3: 続けた根は、元の PR が merge されていないと探索が読んでから比べる —— 先に終えると、その merge が記録されない
      const awaitsNextPr = task.pr_number === null && landingContinuedAt(deps.db, task.id) > 0;
      const ended = retryWorkbench || awaitsNextPr ? undefined : endWithNothingToLand();
      if (ended) return ended;
      const stopped = rootStop(task.id, workspace.name, { record: true, quarantine: true });
      if (stopped) return stopped;
      if (heldBy && !retryWorkbench && ctx.intake) {
        return failedAnswer(heldByMergeBackRefusal(deps.db, taskBranch(task.id), `merge ${protectedBranch(workspace)} into it`, merging ? "merge" : "retry", heldBy));
      }
      if (!remoteBacked) {
        const resolved = readAuthority(task, deps.clock.now());
        if (!("profile" in resolved)) return quarantined("agent", resolved.quarantinedAgent);
        // 保護を先に読む(ADR 0374 決定13)—— purely-local の保護された workspace の人間の根は C5 でなく、profile を持たないので
        // dial の無い根と同じ汎用の本文になる
        const landing = landingSurface(deps.isProtectedWorkspace?.(workspace.name), isHumanAssigned(task), resolved.profile?.merge, task.risk_flag);
        const purpose = held
          ? reaskedLocalMergePurpose(deps.db, workspace, task, held.payload.tip)
          : landing.surface === "merge_question" && landing.reason === "human_root"
            ? `"${task.title}" was completed by a human. A human-completed root is merged only on your answer. ` +
              `Merge it into ${protectedBranch(workspace)}, or hold?`
            : resolved.profile?.merge === "auto_if_ci_green"
            ? `Workspace "${workspace.name}" is purely-local, so CI cannot be observed and ` +
              `auto_if_ci_green cannot auto-merge "${task.title}". Land its task branch on the ` +
              `protected branch now?`
            : `Workspace "${workspace.name}" is purely-local and has no GitHub merge surface ` +
              `for "${task.title}". Land its task branch on the protected branch now?`;
        // ADR 0405 決定5: 問うことと、それで閉じる失敗 question を1つの transaction で。tip は git を読むので transaction の前に
        const tip = questionTip(task.id, workspace);
        const asked = writeUnlessStopped(task.id, workspace.name, () => deps.db.transaction(() => {
          registerLocalMergeQuestion(deps.db, task, purpose, deps.clock.now(), tip);
          retireFailures(task.id, ctx);
        })());
        return "written" in asked ? { kind: "landed", form: "local_merge_question" } : asked;
      }
      // ADR 0241: 開いている PR の根は、積み残しがあるときだけ push する —— 無ければ GitHub を呼ばない
      // 外の push が落とした内容の `merge` は、最後に push した値と同じ tip でも head に戻す(ADR 0376 決定7)
      // 追いつきを撃つ回: tick が conflict と読んだ(ADR 0482 決定9)か保護ブランチ待ちの後に走らせ直す(ADR 0516 決定3)、tick か人間の `merge` 回答が
      // CI の試した組を古いと読んだ(ADR 0529 決定3・5)、区切りの解き手の後の push
      // (ADR 0482 決定5 —— conflict し直せば同じ区切りに数える)、追いつきの作業台を取り込む retry(ADR 0376 決定8)
      const catchUpDueAnyway = catchUpReason === "conflict" || catchUpReason === "stale_pair" ||
        resolverRaisedInPeriod(deps.db, task.id, exactProtectedBranchRef(workspace)) ||
        retryWorkbench;
      // ADR 0516 決定9: 走らせ直しは頼んだ後でも人間が止める —— 止めた記録が head の段を消すので、await の後に読み直す
      const catchUpDue = () => catchUpDueAnyway || (catchUpReason === "ci_restart" && task.pr_number !== null &&
        ciRedRecordOf(deps.db, task.id, task.pr_number).protectedBranchStage(lastPushedHead(deps.db, task.id) ?? "") === "restarting");
      // 追いつきのためだけに進んだ回(積み残しも回答も無い)は、追いつきだけを撃つ
      let catchUpOnly = false;
      if (task.pr_number !== null && ctx.intake?.entry !== "landing_merge" && !hasContentLeftBehind(deps.db, workspace, task.id, lastPushedHead(deps.db, task.id), "board")) {
        if (!catchUpDue()) {
          retireFailures(task.id, ctx);
          return { kind: "up_to_date", prNumber: task.pr_number };
        }
        catchUpOnly = !ctx.intake;
      }
      const headRepoLabel = repositoryLabel(landingHeadRepo(workspace).source);
      if (!deps.github) {
        return failed(task, "github_not_configured", "GitHub is not configured for PR promotion", ctx);
      }
      // 追いつきは PR の状態を読んだ後に置く —— 閉じた・merge 済みの PR の根のタスクブランチは動かさない。
      // ADR 0376 決定8: retry は人間の tip の取り込み → 追いつき → push の順。conflict は作業台を開く(text A2)
      // ADR 0482 決定2・9(ADR 0105 決定2 の上書き): fork 元に先立たれた根に加え、GitHub が conflict と言う PR の根にも撃つ
      const catchUp = (): LandingVerdict | undefined => {
        if (!outlivedForkSource && !catchUpDue()) return undefined;
        // ADR 0503 決定4: PR の読みを待つ間の止まりも、作業台を開く前に読む。
        const stopped = rootStop(task.id, workspace.name, { record: true, quarantine: true });
        if (stopped) return stopped;
        if (registryUnreadableOpen(deps.db)) return failedAnswer(REGISTRY_STOPPED_REFUSAL);
        const caughtUp = retryWorkbench && ctx.intake && takeInCatchUp(deps.db, workspace, task.id, ctx.intake);
        if (caughtUp) ctx.outcome.kept.push(caughtUp);
        // ADR 0492 決定5・6: 取り込みが追いつきの作業台の専有を解く —— その間待たせた配達を、追いつきと push の前に運ぶ(人間の tip を先に取り込む順)。
        // 取り込みが無ければ作業台はまだ専有していて、この pass は書かない
        const stillHeld = retryWorkbench && liveCatchUpWorkbench(deps.db, task.id, exactProtectedBranchRef(workspace)) === heldBy;
        const notDelivered = ctx.intake && !stillHeld && deliverTree();
        if (notDelivered) return notDelivered;
        // 専有に待たされた回答が答え直す回答
        const answer = ctx.intake?.entry === "landing_merge" ? "merge" : "retry";
        // ADR 0482 決定2・5: conflict は盤面が立てる解き手が受ける。今の作業台と question が受けるのは、人間担当の根、区切りの3本目・cancel された
        // 解き手の後、担い手を写せないとき(ADR 0459 決定5)、外の head への `merge` 回答(ADR 0482 決定4: 外の head の PR には解き手を立てない)
        const raiseResolver =
          answer === "retry" && !retryWorkbench ? (conflicted: ConflictedPath[]) => raiseRootResolver(deps.db, task, workspace, conflicted, deps.clock.now(), deps.assigneeDeps) : undefined;
        const caught = catchUpTaskBranch(deps.db, workspace, task.id, workbenchBase, deps.clock.now(), raiseResolver);
        // ADR 0503 決定2: 取り込む tip が無くても、clean な追いつきで待っていた子を同じ push に載せる。
        if (caught === "caught up") return (stillHeld ? deliverTree(heldBy) : undefined) ?? (retryWorkbench ? endWithNothingToLand() : undefined);
        // ADR 0492 決定5: merge back の受け手が task/<root> を専有している —— 盤面は書かず、回答はその決着の後に答え直させる
        if (caught === "held" && ctx.intake) return failedAnswer(heldByMergeBackRefusal(deps.db, taskBranch(task.id), `merge ${protectedBranch(workspace)} into it`, answer));
        // ADR 0482 決定10: 回答の中の conflict は回答を拒んで解き手を立て、拒否文がそれと答え直しを言う。ADR 0492 決定3: 昇格の失敗の question は
        // 立てない —— 根の着地は書く先の生きている受け手を待つ
        if (ctx.intake) {
          return failedAnswer(
            withDefinitions(
              `${protectedBranch(workspace)} does not merge cleanly into ${taskBranch(task.id)}, so the board raised a conflict resolver to resolve that merge; ` +
                "this answer is refused. Answer `retry` again once the conflict resolver has finished.",
              "conflictResolver",
            ),
          );
        }
        return rootStop(task.id, workspace.name, { record: true, quarantine: false });
      };
      /** ADR 0376 決定1〜6・8: push すると決めた後・追いつきと push の前に GitHub の head(`prHead` は PR の読みが返した head、PR が無ければ
       *  出元 repo のブランチを読む)を確かめる。出元 repo にブランチが無ければ今どおり押す。PR の記録が無い巻き戻しは、作業台を開かずに止まる
       *  (text D2)—— retry の取り込みより前に決めるので、前の text D1 の作業台に tip が残っていても印も event も足さない(決定6)。
       *  それ以外は retry が人間の tip を先に取り込み、head が push する sha の祖先でなければ、盤面は merge も push もせず作業台を開いて
       *  止まる(text D1)。PR が記録済みで head が最後に push した値を欠く(書き換え・巻き戻し)ときは
       *  決定7 が持つ(`outsidePushStep`)。決定7 で止まれば verdict を返し、押してよければ判断に使った head(「無い」なら `""`)を返す ——
       *  push はそれを lease に載せる(ADR 0376 Status 追記、#3605)。読めない head と text D1・D2 は今どおり投げる(昇格の失敗になる)。 */
      const judgeHeadBeforePush = async (
        pr: PrDiff | undefined,
        foundPr?: number,
        questionBeforeRead?: ReturnType<typeof latestMergeQuestion>,
      ): Promise<LandingVerdict | string> => {
        const branch = taskBranch(task.id);
        // ADR 0376 決定2: 読めなかった head には push を撃たない(text D4)
        const readable = <T>(read: ReadResult<T>): T => {
          if (read.ok) return read.value;
          throw retold(`could not read head repo ${headRepoLabel}'s ${branch} (${read.reason instanceof Error ? read.reason.message : String(read.reason)}), so the board did not push.`, read.reason);
        };
        const observed = pr?.head ?? readable(await tryReadAsync("headBeforePush", () => readTaskBranchHead(deps.db, workspace, deps.githubAuth, branch, now)));
        const lastPushed = lastPushedHead(deps.db, task.id);
        const origin = observed !== undefined && task.pr_number !== null
          ? prHeadOrigin(deps.db, task.id, observed, lastPushed, deps.clock.now()) : undefined;
        const head = origin?.kind === "lagging" ? lastPushed : observed;
        const fetchingHead = head === undefined ? undefined : readable(tryRead("headBeforePush", () => prepareFetchCommitIfMissing(deps.db, workspace, head, deps.githubAuth, now)));
        const fetchingBase = pr && prepareQuestionProtectedBaseFetch(deps.db, workspace, pr, deps.githubAuth, now);
        const [fetch, fetchBase] = fetchingHead || fetchingBase
          ? await Promise.all([fetchingHead && tryReadAsync("headBeforePush", () => fetchingHead).then(readable), fetchingBase]) : [];
        const closed = supersededByAnswer();
        if (closed) return closed;
        const settled = recordedPrVerdict();
        if (settled) return settled;
        // head の読みと token の await の後、fetch が交渉用の ref を読む前・取り込み・追いつき・tip の読みの前(ADR 0370 決定1)
        stopRootIfRefsMoved(workspace);
        if (fetch) readable(tryRead("headBeforePush", fetch));
        fetchBase?.();
        if (head === undefined) return "";
        const prNumber = task.pr_number;
        const outside = origin?.kind === "outside"
          ? outsidePushOf(workspace, task.id, head, leftBehindTargets(deps.db, workspace, task.id), lastPushed) : undefined;
        const answeringMerge = ctx.intake?.entry === "landing_merge";
        // ADR 0503 決定4: 倒れた `merge` がこの head の上に書くともう答えていれば、その追いつきの作業台への retry が push まで進む —— その merge question が
        // まだ開いている間だけ(後の `hold` が答えを替える、ADR 0394 決定6)
        const asking = latestMergeQuestion(deps.db, task.id);
        const retryingAgreed = !answeringMerge && ctx.agreedHead === head && asking?.status === "todo" && getTask(deps.db, asking.id)?.question_pr_merge_outside_sha === head;
        // ADR 0394 決定3: 寄り道の中で読んだ書き換えが答えている question の問うた head と違えば、立て直して拒む —— 回答の2回目の読みと
        // 同じ拒否で、拒否を1回にまとめる
        const answered = answeringMerge && outside ? getTask(deps.db, question!) : undefined;
        if (prNumber !== null && outside && answered && (answered.question_pr_merge_outside_kind !== "rewritten" || answered.question_pr_merge_outside_sha !== head)) {
          const refused = writeOutsideQuestion(workspace, task, prNumber, (now) => refuseUnaskedHead(
            deps.db, workspace, workbenchBase, task, {
              pr: { ...pr, number: prNumber, head }, origin: { kind: "rewritten", outside }, answeredQuestion: answered.id, pathReview: reviewMergePaths(workspace, task, pr),
            }, now,
          ));
          if (!("written" in refused)) return refused;
          ctx.outcome.reraised = true;
          return failedAnswer(refused.written);
        }
        if (prNumber !== null && outside && !answeringMerge && !retryingAgreed) {
          const current = latestMergeQuestion(deps.db, task.id);
          if (current?.id !== questionBeforeRead?.id || current?.status !== questionBeforeRead?.status) {
            if (current?.status !== "todo") return failedAnswer(`PR #${prNumber}'s merge question closed while the board was reading its head`);
            if (ctx.intake) return failedAnswer(`PR #${prNumber}'s merge question changed — answer question ${current.id} (\`merge\`)`);
            return { kind: "landed", form: "merge_question", prNumber };
          }
          // ADR 0394 決定6・7: PR の hold が効き内容が同じなら問い直さない。retry は hold を外して新しく立てる(決定6)
          const prHold = ctx.intake ? undefined : declineInForce(deps.db, task.id, "pr_merge");
          if (prHold && !changedSince(task, prHold.payload, { outside: { kind: "rewritten", sha: head }, missing_branches: missingBranchesOf(outside) })) {
            return { kind: "awaiting_held_question", prNumber, question: prHold.payload.question_id };
          }
          // この retry が答えられるのは追いつきまで —— 先に済ませて専有を解かなければ、merge question の `merge` が作業台を待って拒まれ、互いに塞ぐ
          return (retryWorkbench ? catchUp() : undefined) ?? outsidePushStep(prNumber, outside, pr);
        }
        const refuse = (pushed: OutsidePush) => failedAnswer(refuseOutsidePushOnce(workspace, workbenchBase, task.id, task.pr_number!, pushed, pr?.headRef));
        // spec #3273 "Refused once": 印がこの head でなければ、作業台を開いて拒む —— 作業台があるだけでは印でない
        if (outside && !retryingAgreed && refusedOnceHead(workspace, workbenchBase, task.id) !== head) return refuse(outside);
        const rewound = task.pr_number === null ? rewindStop(workspace, task.id, head, foundPr) : undefined;
        if (rewound) throw rewound;
        const source = pr?.headRef ? headBranchLabel(pr.headRef) : pr ? "the PR's observed head" : `${branch} on head repo ${headRepoLabel}`;
        const taken = ctx.intake && takeInOutsideHead(deps.db, workspace, task.id, head, source, ctx.intake);
        if (taken) {
          ctx.outcome.takenIn = true;
          if (taken.kept) ctx.outcome.kept.push(taken.kept);
        }
        // ADR 0376 決定4・7: 書き換えた head を人間が作業台で merge していなければ、盤面は押せない(外の commit を盤面は merge しない)——
        // retry を言う text D1 でなく、同じ拒否を言い直す
        if (outside && !isAncestor(workspace, head, `refs/heads/${taskBranch(task.id)}`)) return refuse(outside);
        const outsideStop = outsideCommitsStop(workspace, workbenchBase, task.id, head);
        if (outsideStop) throw outsideStop;
        return head;
      };
      /** ADR 0376 決定7 / ADR 0394 決定2: 収束はキューの行を外して外の部分を問い、別の失敗で開いていた昇格失敗
       *  question への retry はその question を id で名指して拒む(text D3b)。 */
      const outsidePushStep = (prNumber: number, outside: OutsidePush, pr: PrDiff | undefined): LandingVerdict => {
        const asked = writeOutsideQuestion(workspace, task, prNumber, (now, dial) => askMerge(
          deps.db, workspace, task, prNumber, now, { head: outside.head, headRef: pr?.headRef, base: pr?.base }, { kind: "rewritten", outside }, undefined, mergePathReview(workspace, pr, dial),
        ));
        if (!("written" in asked)) return asked;
        if (ctx.intake) {
          const next = `PR #${prNumber}'s head${headLocation(pr?.headRef)} was ${outside.rewound ? "moved back" : "rewritten"} outside the board — answer question ${asked.written} (\`merge\`); ` +
            "its first `merge` opens a workbench.";
          // 追いつきの作業台への retry は追いつきを済ませた —— 受理して question を閉じ、残りを merge question に渡す
          if (!retryWorkbench) return failedAnswer(next);
          ctx.outcome.kept.push(next);
        }
        // 開いていた question も同じ形 —— 根の着地はその question を待つ
        return { kind: "landed", form: "merge_question", prNumber };
      };
      const closedPr = (prNumber: number): LandingVerdict => ({
        kind: "failed",
        reason: "pull_request_closed",
        error: `PR #${prNumber} was closed outside the board, so ${taskBranch(task.id)} is not pushed to it`,
      });
      // ADR 0265 決定1 / ADR 0500 決定4: await の間に決着を刻んだ PR には、古い head から問いも push も撃たない。
      const recordedPrVerdict = () => {
        if (task.pr_number === null) return undefined;
        const settled = rootPrOutcome(deps.db, task.id);
        if (settled?.state === "MERGED") return finishMerged(task, workspace, settled, ctx);
        if (settled?.state === "CLOSED") return closedPr(settled.prNumber);
      };
      // 盤面の push は写しを動かすので、口を通す(ADR 0243)
      const { github } = deps;
      let authority: AuthorityProfile | undefined;
      /** `contentToPush` は、門の読みの後・push と同じ同期区間で押す sha を決める。押さないなら verdict を返す。 */
      const push = async (contentToPush: () => string | LandingVerdict, expected: string) => {
        let sha: string;
        const withheld = await forkPrCredentialRefusal(github, workspace, headRepoLabel);
        if (withheld) throw retold(`${withheld.message} Then retry.`, withheld);
        const pushBranch = await github.preparePush({ workspace, branch: taskBranch(task.id), expected });
        return actIfGateOpen<null, LandingVerdict>(() => {
          const closed = supersededByAnswer();
          if (closed) return closed;
          // ADR 0370 決定1: 準備の await の間に動いた ref があれば、確かめた sha も運ばない —— 比較と push を同じ同期区間に置く
          stopRootIfRefsMoved(workspace);
          const stopped = rootStop(task.id, workspace.name, { record: true, quarantine: true });
          if (stopped) return stopped;
          if (task.pr_number === null) {
            const resolved = readAuthority(task, deps.clock.now());
            if (!("profile" in resolved)) return quarantined("agent", resolved.quarantinedAgent);
            authority = resolved.profile;
          }
          const content = contentToPush();
          if (typeof content !== "string") return content;
          sha = content;
          return null;
        }, async () => {
          // ADR 0399 決定3 / ADR 0378 決定7: 行き先は比較と同じ同期区間で読み、await を挟まずに push する
          const declaredRepo = workspaceNetworkDestination(workspace);
          const headRepo = landingHeadRepo(workspace);
          let pushed = false;
          const written = tryRead("pushedRecord", () =>
            boardRefWriter(deps.db, workspace, { reason: "head_repo_push", taskId: task.id, at: deps.clock.now() })(headRepoRecordRef(headRepoId(workspace, headRepo), taskBranch(task.id)), sha, () => {
              if (declaredRepo) recordPublishedDeclaredRepo(deps.db, task.id, declaredRepo);
              pushBranch(sha);
              // ADR 0399 決定1(Status 追記): 記録は push が届いた後 —— 届かなかった push の出元 repo で根を止めない
              recordHeadRepo(deps.db, task.id, headRepo);
              pushed = true;
            }));
          // ADR 0427 決定2: 届いた push は記録を読み返せなくても先へ進み、後の ref の確認が場所を1つの止まりで止める
          if (!written.ok && !pushed) throw written.reason;
          return null;
        });
      };
      if (task.pr_number !== null) {
        const prNumber = task.pr_number;
        // ADR 0394 決定2: PR を読む間に開いた、または答えられた question を、古い head で取り替えない。
        const before = latestMergeQuestion(deps.db, task.id);
        const pr = await deps.github.getPullRequestState({ workspace, number: prNumber });
        // ADR 0399 決定3: merge 回答の寄り道でも、読みを待つ間に登録し直せば、その読みで決着させない。
        workspaceNetworkDestination(workspace);
        const withdrawn = ctx.withdrawn();
        if (withdrawn) return withdrawn;
        const { state } = pr;
        // 決着した PR は1回だけ刻み、キューからも外す —— tick が同じ観測を重ねない。盤面の外の決着は観測、落ちた盤面
        // 自身の merge は執行(ADR 0265 決定5)。
        // 印の付いた PR の決着は執行側が書く。印と根の決着は await の後に見る —— 読んでいる間に遅い走査が
        // 根へ刻んだ観測を重ねない(ADR 0236 決定3)
        // ADR 0502 決定2: 決着は dial に依らない事実なので、profile は読まない
        if (state !== "OPEN" && !isMarked(task.id) && rootPrOutcome(deps.db, task.id) === null) {
          recordPrOutcome(task.id, prOutcome(pr, prNumber), deps.clock.now(), { inPass: true });
          settleConflictFromRecordedOutcome(task.id, exactProtectedBranchRef(workspace));
        }
        const settled = recordedPrVerdict();
        if (settled) return await settled;
        if (state === "MERGED") {
          // ADR 0500 決定5: 着地を終える記録は決着の記録の後 —— 印の付いた PR は執行側が決着を書いて収束を突くので、この回は退く
          return ctx.intake ? failedAnswer(prInFlightRefusal(prNumber)) : undefined;
        }
        // ADR 0241 決定3: 盤面の外で閉じられた PR には push しない。人間の close を question で問い返さない
        if (state === "CLOSED") return closedPr(task.pr_number);
        // ADR 0482 決定4・9: 追いつきだけの回は、tick の読みの後に head が外で動いたなら退く
        if (catchUpOnly && prHeadOrigin(deps.db, task.id, pr.head, lastPushedHead(deps.db, task.id), deps.clock.now()).kind === "outside") return undefined;
        // 追いつきは保護ブランチの写しを merge する —— GitHub の保護ブランチは写しより進んでいうるので、先に読み直す
        if (catchUpDue()) {
          await refreshProtectedBranch(deps.db, workspace, deps.githubAuth, now, task.id);
          stopRootIfRefsMoved(workspace);
        }
        // ADR 0395 決定1: a recorded PR whose head is not on the declared fork is not pushed to. After a fork replacement the head repo
        // record already stops the root (ADR 0399 決定3); this stays as the second line, from the PR's own head.
        const branch = taskBranch(task.id);
        const matching = await github.findPullRequestByHead({ workspace, branch, number: prNumber });
        const settledWhileFinding = recordedPrVerdict();
        if (settledWhileFinding) return await settledWhileFinding;
        if (matching?.state !== "OPEN") throw new Error(`PR #${prNumber} does not have an open head at head repo ${headRepoLabel}'s ${branch}, so the board did not push.`);
        // ADR 0376 決定1: the fork identity, head and base must come from the same observation.
        const expected = await judgeHeadBeforePush(matching, undefined, before);
        if (typeof expected !== "string") return expected;
        const closed = supersededByAnswer();
        if (closed) return closed;
        const settledBeforePush = recordedPrVerdict();
        if (settledBeforePush) return await settledBeforePush;
        const upToDate: LandingVerdict = { kind: "up_to_date", prNumber };
        const caughtUpTip = (): string | LandingVerdict => {
          if (catchUpOnly && !catchUpDue()) return upToDate;
          const resolverWait = catchUp();
          if (resolverWait) return resolverWait;
          const tip = taskBranchTip(workspace, task.id);
          // 追いつきが何も変えなければ push しない —— 同じ head の push の記録は区切り(ADR 0482 決定5)を閉じ、tick ごとに積もる
          return catchUpOnly && tip === expected ? upToDate : tip;
        };
        // ADR 0516 決定9: 走らせ直しのためだけの追いつきは、push の準備の await の後、push と同じ同期区間で取り込む —— 先に取り込むと、準備の間に
        // 止められても、取り込んだ commit が積み残しに数えられ、次の収束が push する
        const restarting = catchUpReason === "ci_restart" && !catchUpDueAnyway && !ctx.intake;
        let sha: string | undefined;
        if (!restarting) {
          const tip = caughtUpTip();
          if (typeof tip !== "string") return tip;
          sha = tip;
        } else if (catchUpOnly && (!catchUpDue() || isAncestor(workspace, protectedBranchRef(workspace), `refs/heads/${branch}`))) {
          return upToDate;
        }
        // ADR 0387 決定4: push の前から最後に push した値を書くまで、tick と人間の merge 回答と同じ根の印を持つ —— その間に読まれた
        // 盤面自身の head を、盤面の push していない head と読ませない。取れなければ撃たず次の突きへ回す(回答の中の収束なら答え直させる)。
        // 決着の読み(上の `isMarked`)は印を取る前に読んだ
        const release = takeInFlightMark(task.id);
        if (!release) return ctx.intake ? failedAnswer(prInFlightRefusal(task.pr_number)) : undefined;
        try {
          const refusal = await push(() => {
            const content = sha ?? caughtUpTip();
            if (typeof content === "string") sha = content;
            return content;
          }, expected);
          if (refusal) return refusal;
          // push の直後に刻む —— 後段が throw しても、GitHub に載った head の猶予の起点は失わない(ADR 0227 決定2)
          recordBoardFact(task.id, { kind: "pr_branch_pushed", pr_number: task.pr_number, sha: sha!, replaced_head: expected });
        } catch (error) {
          // 転送の後に失敗と報告された push(ADR 0243 決定2 の形)も、出元 repo に載っていれば盤面の push —— 印を持ったまま1度だけ読んで刻む。
          // 刻まなければ、次の tick と回答は盤面自身の commit を盤面の push していない head と読む(ADR 0387 決定1)。読めなければ刻まない
          if (sha !== undefined && !(error instanceof RootStopped)) {
            const landed = await tryReadAsync("failedPushHead", () => readTaskBranchHead(deps.db, workspace, deps.githubAuth, taskBranch(task.id), now));
            if (landed.ok && landed.value === sha) recordBoardFact(task.id, { kind: "pr_branch_pushed", pr_number: task.pr_number, sha, replaced_head: expected });
          }
          throw error;
        } finally {
          release();
        }
        // 拒否が伝えた head は push で上書きされた —— 同じ head へまた動かされれば、新しい外の push としてもう一度拒む
        clearRefusedOnce(workspace, workbenchBase, task.id);
        return afterPush({ kind: "landed", form: "open_pull_request_updated", prNumber: task.pr_number }, sha!);
      }
      // ADR 0407 決定2 / ADR 0236: 探索から PR の作成・見つけた PR への push、記録まで処理中の印を持つ —— その間に根を失わせる give-up は、
      // キューの行と question の片づけがこの行為と競るので拒まれる。収束の回は盤面全体で1つなので、取れないのは PR の無い根に印を持つ
      // 別の経路(断念の回答の探索 —— ADR 0431 決定3)だけで、撃たずに次の突きへ回す(回答の中の収束なら答え直させる)
      const release = takeInFlightMark(task.id);
      if (!release) return ctx.intake ? failedAnswer(inFlightRefusalOf(deps.db, { isMarked }, [task.id])!) : undefined;
      try {
        // ADR 0241 決定4: 作る前に同じタスクブランチの PR を探す —— 作成の後・記録の前に落ちた盤面が2つ目を作らない
        const found = await deps.github.findPullRequestByHead({ workspace, branch: taskBranch(task.id), exceptClosed: closedPrNumbers(deps.db, task.id) });
        if (found && found.state !== "OPEN") {
          // 名義を見ない —— 盤面は記録した PR 番号にしか merge を撃たないので、番号の記録が無い PR は盤面の merge ではない
          const observed = prOutcome({ state: found.state, mergedBy: null, head: found.head }, found.number);
          // ADR 0399 決定1(Status 追記): 見つけた PR の出元 repo を記録する。読みは Quarantine を立てて投げうるので transaction の外で
          const headRepo = landingHeadRepo(workspace);
          const recordFound = () => {
            recordHeadRepo(deps.db, task.id, headRepo);
            recordPrNumber(deps.db, task.id, found.number);
          };
          recordPrOutcome(task.id, observed, deps.clock.now(), { inPass: true, alongside: recordFound });
          if (found.state === "MERGED") return await finishMerged(task, workspace, { prNumber: found.number, head: found.head }, ctx);
          return {
            kind: "failed",
            reason: "pull_request_closed",
            error: `PR #${found.number} on ${taskBranch(task.id)} was closed outside the board, so no PR is opened`,
          };
        }
        const expected = await judgeHeadBeforePush(found ?? undefined, found?.number);
        if (typeof expected !== "string") return expected;
        const nothingLeft = awaitsNextPr ? endWithNothingToLand() : undefined;
        if (nothingLeft) return nothingLeft;
        const resolverWait = catchUp();
        if (resolverWait) return resolverWait;
        // profile を読むのは面を開く時点だけ —— 開いている PR への push は読まない(ADR 0217 決定3)
        const resolved = readAuthority(task, deps.clock.now());
        if (!("profile" in resolved)) return quarantined("agent", resolved.quarantinedAgent);
        const sha = taskBranchTip(workspace, task.id);
        let prNumber: number;
        if (found) {
          // 見つけた開いている PR にも、作るときと同じく今のタスクブランチを押してから記録する —— 落ちた後に帰った修理も載る
          const refusal = await push(() => sha, expected);
          if (refusal) return refusal;
          prNumber = found.number;
        } else {
          const title = wrapReferencesInBackticks(prTitleOf(deps.db, task));
          // 帰属の段落は根の assignee(未指定は既定 agent のポインタ、readAuthority と同じ引き方)を名指す。icon は push の前に読む ——
          // registry の読みが落ちても、push 済みで PR の無いブランチを残さない。人間の根は agent でなく、registry を引かない(ADR 0374 決定13)
          const body = composePrBody(deps.db, task, authorOf(task, task.assignee ?? deps.defaultAgentName));
          // PR の作成は push 済みのブランチに作成の要求だけを撃つ —— その失敗や所要時間は予告の範囲に入らない
          const refusal = await push(() => sha, expected);
          if (refusal) return refusal;
          landingHeadRepo(workspace);
          const created = await deps.github.createPullRequest({
            workspace,
            branch: taskBranch(task.id),
            base: protectedBranch(workspace),
            // ADR 0462 決定1: 上限で包みを切ると参照が効きうるので、超えたときは盤面の定型文を送る。
            title: title.length <= GITHUB_PR_TITLE_MAX ? title : `Tidepool task ${task.id}`,
            body,
          });
          prNumber = created.number;
        }
        const dial = authority?.merge;
        const humanRoot = isHumanAssigned(task);
        let protectedWorkspace = deps.isProtectedWorkspace?.(workspace.name);
        const inspectPr = dial !== "external" && (dial !== undefined || protectedWorkspace || humanRoot);
        // ADR 0395 決定4: Check the actual PR diff, including when an earlier PR creation was recovered.
        // ADR 0402 決定3 / ADR 0444 決定4: 版の門の拒否と registry の失敗は、読めなかった PR に数えない(`FAILED_READS.openedPrState`)—— 根は待ち、
        // 次の回の探索が作った PR を見つける(ADR 0241 決定4)
        const reread = inspectPr ? await tryReadAsync("openedPrState", () => readPrState(github, workspace, prNumber)) : undefined;
        const openedPr = reread?.ok ? reread.value : undefined;
        if (inspectPr) {
          // ADR 0370 決定1 / ADR 0395 決定4: the new or recovered PR may already have a head absent from the checkout.
          const fetching = openedPr && protectedPrBaseSha(workspace, openedPr) !== undefined && COMMIT_OID.test(openedPr.head)
            ? prepareFetchCommitIfMissing(deps.db, workspace, openedPr.head, deps.githubAuth, now) : undefined;
          const fetchingBase = openedPr && prepareQuestionProtectedBaseFetch(deps.db, workspace, openedPr, deps.githubAuth, now);
          const [fetchHead, fetchBase] = fetching || fetchingBase ? await Promise.all([fetching && prepareQuestionCommitFetch(fetching), fetchingBase]) : [];
          stopRootIfRefsMoved(workspace);
          fetchHead?.();
          fetchBase?.();
          protectedWorkspace = deps.isProtectedWorkspace?.(workspace.name);
        }
        // ADR 0429 決定3: 止まっていれば question だけでなく記録ごと見送る —— 番号を記録した根には、飛ばした question が二度と立たない。次の収束が
        // 作る前の探索で同じ PR を見つけて記録する(ADR 0241 決定4)
        const recorded = writeUnlessStopped(task.id, workspace.name, () => recordPrOpened(
          deps.db,
          task,
          prNumber,
          sha,
          deps.clock.now(),
          authority,
          protectedWorkspace,
          inspectPr ? mergePathReview(workspace, openedPr, dial) : undefined,
          () => tryCheckMergeReferences(workspace, openedPr ?? { head: sha })?.warning,
          found ? expected : undefined,
        ));
        if (!("written" in recorded)) return recorded;
        return afterPush({ kind: "landed", form: "pull_request_opened", prNumber }, sha);
      } finally {
        release();
      }
    } catch (error) {
      if (error instanceof RootStopped) throw error;
      // 主経路の解決より前の断念・hold の枝で落ちた根も同じ失敗の出口を通る(ADR 0403 決定2)
      return settleFailure("rootLanding", error, {
        // ADR 0402 決定3: 版の門が止めた根は昇格失敗の question を立てずに待ち、次の収束が撃ち直す。答えている回答は版の不一致を名指して拒まれる
        rootWaits: ({ cause }) => {
          throw new RootStopped({ kind: "quarantined", error: (cause as Error).message });
        },
        remoteWaits: ({ cause }) => {
          const ended = endedMeanwhile(task.id);
          if (ended) return ended;
          const known = remoteWaits.get(task.id);
          // 根の止まりがあれば、それを名乗る(ADR 0241 決定6)
          const verdict: LandingVerdict = rootStop(task.id, ctx.workspaceName(), { record: true, quarantine: true }) ?? { kind: "failed", reason: "promotion_failed", error: causeMessage(cause) };
          // 撃ち直しで、同じ追いつきを撃つ
          if (catchUpReason && !catchUpRequested.has(task.id)) catchUpRequested.set(task.id, catchUpReason);
          // 待っていなかった根への回答は、拒否文が失敗を言う
          if (ctx.intake && !known) return verdict;
          const place = quietlyResolved(task);
          return countRemoteFailure(task.id, cause, {
            remote: place ? unansweredRemote(place, cause) : "origin",
            // 到達確認の直後の本番も落ちた —— 宛先は答えるのに通らない
            heldUntil: known?.cleared ? deps.clock.now().getTime() + FAILURE_QUESTION_AFTER : known?.heldUntil,
          }, ctx.intake !== undefined) ?? verdict;
        },
        repoMismatch: () => stopUnlessHeld(error),
        promotionFailure: () => failed(task, "promotion_failed", error, ctx),
      });
    }
  };
  /** ADR 0555 決定1: 閉じたと記録した PR の根の回 —— 仕事が残っていれば question を1つだけ開き、残りが変われば今の内容で立て直し、無くなれば閉じる。門は読まない ——
   *  門を閉じている task が、ここで問う仕事である。Quarantine が抱える workspace の根には重ねない(ADR 0241 決定6)。人間が答えている途中の question は動かさない。 */
  const settleClosedPr = async (id: string, answering: AnsweringQuestions): Promise<void> => {
    const task = getTask(deps.db, id)!;
    const open = () => openPrPromotionQuestionIds(deps.db, id);
    const beingAnswered = () => open().some((question) => answering.has(question) || isBeingAnswered(question));
    const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
    if (beingAnswered() || !resolve) return;
    const workspace = resolveOrQuarantine(deps.db, resolve, task.workspace, deps.clock.now());
    if (!workspace || workspaceNeedsHuman(deps.db, workspace.name)) return;
    stopRootIfRefsMoved(workspace);
    const left = workLeftUnderClosedPr(deps.db, workspace, id);
    const unreachable = declaredRepoDisagreement(deps.db, id, workspace);
    if (left === "landed" && open().length > 0 && deps.github && unreachable === undefined) {
      // 内容が届いたのは、開き直された PR の merge かもしれない。question を閉じると走査はもう読まないので、その前に読む
      const { github } = deps;
      const read = await tryReadAsync("openPrState", () => readPrState(github, enterRoot(workspace, id), task.pr_number!));
      if (!read.ok || beingAnswered() || !prRecordedClosed(id) || landingEnded(deps.db, id)) return;
      if (read.value.state === "MERGED") return recordPrOutcome(id, prOutcome(read.value, task.pr_number!), deps.clock.now());
    }
    if (left === "landed" || (left.unsettled.length === 0 && left.undelivered?.length === 0)) {
      for (const question of open()) settleQuestionAsObserved(deps.db, question, { kind: "closed_pr_nothing_left" }, deps.clock.now());
      return;
    }
    const purpose = closedPrPurpose(task, left, unreachable);
    const asked = open().map((question) => getTask(deps.db, question)!);
    if (asked.length === 1 && asked[0]!.question_pr_promotion_pr_closed === 1 && asked[0]!.purpose === purpose) return;
    const tip = questionTip(id, workspace);
    // 閉じることと立てることを1つにする —— 2つ並ぶことも、間で1つも無くなることも無い。開いている merge question も、閉じた PR には答えようが無い
    deps.db.transaction(() => {
      const now = deps.clock.now();
      for (const question of asked) settleQuestionAsObserved(deps.db, question.id, { kind: "landing_failure_replaced" }, now);
      retireLandingDecisions(deps.db, id, now, {});
      // biome-ignore lint/plugin: the tasks this asks about are what closes the gate, and the Quarantine was read above with no await since (ADR 0429 決定1)
      registerPrPromotionQuestion(deps.db, task, `Work left under closed PR #${task.pr_number}: ${task.title}`, purpose, now, tip, "pr_closed", undefined, unreachable === undefined ? CONTINUE_OPTION : undefined);
    })();
  };
  /** ADR 0555 決定6: 打ち切りが効いている根の回 —— 打ち切った後に仕事が現れていれば、続けるか打ち切るかをもう一度問い、無くなれば閉じる。立てる時と閉じる時に PR を1回読み、
   *  merge されていれば記録して問わない。開いている question の言うことが変わらない間は読まない(走査が読む)。PR を読めなかったと言う question だけは読み直し、言うことが変わった時だけ立て直す。 */
  const settleDroppedRoot = async (id: string, answering: AnsweringQuestions): Promise<void> => {
    const open = () => openPrPromotionQuestionIds(deps.db, id);
    const beingAnswered = () => open().some((question) => answering.has(question) || isBeingAnswered(question));
    const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
    if (beingAnswered() || !resolve) return;
    const task = getTask(deps.db, id)!;
    // 打ち切った根はもう着地を待たないので、下に何も登録されていなければ、解けない workspace を止めない
    const workspace = hasUnsettledTaskUnder(deps.db, id) ? resolveOrQuarantine(deps.db, resolve, task.workspace, deps.clock.now()) : quietlyResolved(task);
    if (!workspace || workspaceNeedsHuman(deps.db, workspace.name)) return;
    const work = workSinceDrop(deps.db, resolve, workspace, id);
    const asks = work.blocked.length > 0 || work.arrived.length > 0;
    const asked = open().map((question) => getTask(deps.db, question)!);
    if (!asks && work.registered.length === 0 && asked.length === 0) return;
    const merge = rootPrOutcome(deps.db, id);
    if (merge?.state === "MERGED") {
      // 打ち切る前に記録した merge(着地の終わらない根の出口、ADR 0500 決定9)も、問わずに残りを自分の PR へ帰す。打ち切りより新しい記録だけが打ち切りを終わらせるので、読み直さずに刻み直す
      recordPrOutcome(id, { kind: merge.observed ? OBSERVED.MERGED : "pr_merged", pr_number: merge.prNumber, head: merge.head }, deps.clock.now());
      return;
    }
    stopRootIfRefsMoved(workspace);
    const mismatch = declaredRepoDisagreement(deps.db, id, workspace);
    const unlandable = mismatch ?? (taskBranchExists(workspace, id) ? undefined : `${taskBranch(id)} is not in the checkout of workspace ${workspace.name}.`);
    const purposeOf = (pr: DroppedPrState) => droppedPurpose(getTask(deps.db, id)!, work, pr, unlandable);
    const closedSinceAsked = (question: Task) =>
      task.pr_number !== null && rootPrOutcome(deps.db, id, { prNumber: task.pr_number, since: latestEventOfTask(deps.db, question.id, "task_registered")!.id }) !== null;
    const alreadySays = (pr: DroppedPrState) => asks && asked.length === 1 && purposeOf(pr) === asked[0]!.purpose;
    if (asked.length === 1 && !closedSinceAsked(asked[0]!) && READ_PR_STATES.some(alreadySays)) return;
    let pr: DroppedPrState = rootPrRecord(deps.db, id) === "none" ? "none" : prRecordedClosed(id) ? "closed" : "unread";
    const { github } = deps;
    if (github && mismatch === undefined && pr !== "none") {
      const read = await tryReadAsync("openPrState", async () => {
        if (task.pr_number !== null) return { ...(await readPrState(github, enterRoot(workspace, id), task.pr_number)), number: task.pr_number };
        const found = await landing.findPrOf(id);
        // 番号の記録が無い PR は、盤面の merge ではない(`landRoot` の探索と同じ)
        return found && { ...found, mergedBy: null };
      });
      // 読みを待つ間に人間が答えたか、別の経路が根か question を動かしていれば、次の回が見直す
      if (beingAnswered() || isMarked(id) || !landingDropped(deps.db, id) || open().join() !== asked.map((question) => question.id).join()) return;
      if (!read.ok && !asks) return;
      if (!read.ok) pr = "unread";
      else if (!read.value) pr = "none";
      else {
        const { number, state } = read.value;
        const found = () => recordPrNumber(deps.db, id, number);
        if (state === "OPEN") found();
        else if (state === "MERGED" || !prRecordedClosed(id)) recordPrOutcome(id, prOutcome(read.value, number), deps.clock.now(), { alongside: found });
        if (state === "MERGED") return;
        pr = state === "OPEN" ? "open" : "closed";
      }
    }
    if (workspaceNeedsHuman(deps.db, workspace.name) || alreadySays(pr)) return;
    const tip = questionTip(id, workspace);
    deps.db.transaction(() => {
      const now = deps.clock.now();
      for (const question of asked) settleQuestionAsObserved(deps.db, question.id, { kind: asks ? "landing_failure_replaced" : "closed_pr_nothing_left" }, now);
      // biome-ignore lint/plugin: the tasks this asks about are what closes the gate, and the Quarantine was read above with no await since (ADR 0429 決定1)
      if (asks) registerPrPromotionQuestion(deps.db, task, `New work under dropped task: ${task.title}`, purposeOf(pr), now, tip, "pr_closed", undefined, unlandable === undefined ? goOnOption(pr) : undefined);
    })();
  };
  /** ADR 0504 決定1・2・4: 収束が (書く先, 運ばれる側) をもう届いていない内容として導かない受け手を退かせ(解き手は cancel)、その組を名指す question
   *  (作業台・配達を止めた question)を閉じる。workspace ごとに、ref を基準と比べてから読む —— 比べられない(動いていれば比較がその workspace を
   *  Quarantine に落とす)、Quarantine が開いている、workspace を解けない、判じられない受け手と question は残し、次の回が読み直す。 */
  const retireUnderivedPairs = (resolve: WorkspaceResolver) => {
    const byWorkspace = new Map<string | null, ReturnType<typeof receiversAndPairQuestions>>();
    for (const held of receiversAndPairQuestions(deps.db)) {
      const name = derivedWorkspace(deps.db, getTask(deps.db, taskIdOfBranch(held.target))!);
      byWorkspace.set(name, [...(byWorkspace.get(name) ?? []), held]);
    }
    for (const [name, held] of byWorkspace) {
      const resolved = tryRead("writeTargetWorkspace", () => resolve(name));
      if (!resolved.ok) continue;
      const workspace = resolved.value;
      if (workspaceNeedsHuman(deps.db, workspace.name) || !refsAsRecorded(workspace, "the pass that retires conflict receivers")) continue;
      for (const { id, resolver, ...pair } of held) {
        const retired = judgedPairRetirement(deps.db, workspace, pair, now);
        if (retired === undefined) continue;
        if (resolver) cancelResolverStoppingSession(id, { resolver_retired: retired });
        else settleQuestionAsObserved(deps.db, id, { kind: "pair_retired_observed", retired }, now());
      }
    }
  };
  /** ADR 0545 決定5: どの根の話かが決まる前の比較 —— 書く先の pass の前と、候補の lineage を読む前。 */
  const compareBeforeRootIsKnown = (workspace: WorkspaceConfig) => stopRootIfRefsMoved(workspace, "rootlessRefCheck");
  /** 書く先の pass の前の比較(ADR 0370 決定1)—— Quarantine に落とすものは比較自身が落とし、根ごとの食い違いは根の pass が名指す。比べられなければ false。 */
  const refsAsRecorded = (workspace: WorkspaceConfig, before: string) => {
    const compared = tryRead("writeTargetRefs", () => compareBeforeRootIsKnown(workspace));
    if (!compared.ok && !(compared.reason instanceof RootStopped)) console.error(`[landing] could not compare the refs of workspace ${workspace.name} before ${before}:`, compared.reason);
    return compared.ok;
  };
  /** The execution of the `writeTargetPass` stage, shared by its two catches. */
  const stopWriteTargets = (name: string) => ({ placeQuarantine: ({ error }: Failure) => quarantineWorkspace(deps.db, name, error, now()) });
  /** ADR 0492 決定4: 書く先の pass —— 根の pass より前に、根の止め(開いている PR、failure question、後始末中の根、registry)を当てずに走る。
   *  名前の場所の故障が人間に出ている workspace には書かない。ref が基準から動いていれば比較がその workspace を Quarantine に落とし、資源の故障で
   *  運べなければ workspace の Quarantine(決定1)。merge back の盤面のバグはその書く先への配達だけを止める question になる(決定9)。
   *  候補の読みで投げられた盤面のバグはここへ届き、workspace の Quarantine になる(#5458)。 */
  const deliverToWriteTargets = () => {
    const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
    if (!resolve) return;
    retireUnderivedPairs(resolve);
    for (const name of mergeBackWorkspaceNames(deps.db, deps.workspace?.name)) {
      const resolved = tryRead("writeTargetWorkspace", () => resolve(name));
      if (!resolved.ok) continue;
      const workspace = resolved.value;
      // 比べられなければこの回は書かない
      const compared = () => refsAsRecorded(workspace, "the write-target pass");
      try {
        deliverMergeBacks(deps.db, workspace, deps.workspace?.name, workbenchBase, now, compared, { assigneeDeps: deps.assigneeDeps });
      } catch (error) {
        settleFailure("writeTargetPass", error, stopWriteTargets(workspace.name));
      }
    }
  };
  /** 収束の1回(ADR 0241 決定1): 根を導き、根ごとに撃つ。根ごとの失敗はその根に閉じ込め、回は残りの根へ進む。
   *  候補の読み取りそのものの失敗はログに出して回を終え、次の突きで走り直す。 */
  const pass = async (answering: AnsweringQuestions, humanAsked: ReadonlySet<string>): Promise<RootVerdict[]> => {
    try {
      deliverToWriteTargets();
    } catch (error) {
      settleFailure("convergenceHand", error, loggedAs("the write-target pass failed; the next trigger runs it again"));
    }
    const candidates = tryRead("landingCandidates", () => ({ roots: landingCandidateIds(deps.db), dropped: droppedRootIds(deps.db) }));
    if (!candidates.ok) {
      console.error("[landing] reading the landing roots failed; the next trigger runs the convergence again:", candidates.reason);
      return [];
    }
    // ADR 0403 決定5: registry の止まりが開いていれば根を撃たずに終える —— どの根もどのみち registry を読めない。答えている回答は止まりを名指して拒む
    if (registryUnreadableOpen(deps.db)) {
      return [...answering.keys()].flatMap((question) => {
        const taskId = answeredRootOf(deps.db, question);
        return taskId ? [{ taskId, verdict: failedAnswer(REGISTRY_STOPPED_REFUSAL) }] : [];
      });
    }
    const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
    const verdicts: RootVerdict[] = [];
    // ここで merge を記録した根の着地は、その記録が突く次の回が終える(`recordPrOutcome`)
    for (const id of candidates.value.dropped) {
      try {
        await settleDroppedRoot(id, answering);
      } catch (error) {
        if (!(error instanceof RootStopped)) settleFailure("convergenceHand", error, loggedAs(`could not look for new work under dropped root ${id}`));
      }
    }
    // 候補ごとに、撃つ直前に根かを導く —— 同じ回で先に終わった根の子孫が、取り残されずにこの回で自分で根になる(ADR 0265 決定3・帰結)
    for (const id of candidates.value.roots) {
      const outcome: IntakeOutcome = { kept: [], takenIn: false };
      const record = (verdict: LandingVerdict) =>
        verdicts.push({
          taskId: id,
          verdict,
          ...(outcome.kept.length > 0 && { notice: outcome.kept.join("\n") }),
          ...(outcome.takenIn && { takenIn: true as const }),
          ...(outcome.reraised && { reraised: true as const }),
        });
      try {
        const root = landingRootOf(deps.db, resolve, id, (workspace) => protectedBranchRef(checked(workspace)), compareBeforeRootIsKnown, deps.clock.now());
        // ADR 0407 決定2 追記(#3732): 根ごとの着地の入口から出口まで、根の workspace を着地中と持つ —— 印の無い await の間の give-up を拒む
        const landingWorkspace = root && quietlyResolved(root.task)?.name;
        if (landingWorkspace) landingIn.set(landingWorkspace, id);
        let verdict: LandingVerdict | undefined;
        try {
          verdict = root && (await landRoot(root, answering, outcome, humanAsked.has(id)));
        } finally {
          if (landingWorkspace) landingIn.delete(landingWorkspace);
        }
        if (verdict && gotThrough(verdict)) remoteWaitOver(id, answering);
        // 閉じたと記録した PR の根は着地の根に入らない。この回が閉じたと読んだ根も、次の契機を待たずに問う
        const readClosed = verdict?.kind === "failed" && verdict.reason === "pull_request_closed";
        if ((!root || readClosed) && prRecordedClosed(id) && !landingEnded(deps.db, id)) await settleClosedPr(id, answering);
        // #4152: 開いている PR の根にだけ、印も着地中の印も放した後に —— コメントの await が人間の merge 回答を拒ませない
        if (root && openPrVerdict(verdict)) await commentLaterWork(root.task, verdict.prNumber);
        if (verdict) record(verdict);
      } catch (error) {
        if (error instanceof RootStopped) {
          record(error.verdict);
          continue;
        }
        settleFailure("rootPass", error, {
          promotionFailure: () => {
            console.error(`[landing] landing root ${id} failed; the pass goes on with the rest:`, error);
            // ADR 0394 決定4: 例外で verdict を落とすと、回答の拒否文が「根でなくなった」と事実と違うことを言う
            const message = error instanceof Error ? error.message : String(error);
            let verdict: LandingVerdict = { kind: "failed", reason: "landing_failed", error: `the board failed to land task ${id} (${message}); answer again` };
            // ADR 0403 決定3: 想定外の例外でも、無人の回なら tip 無しの昇格失敗 question を立てる —— 開いた question がある根は撃たれないので重ねず、
            // 答えている回答は拒否文で失敗を知る
            try {
              const task = getTask(deps.db, id);
              const attended = [...answering.keys()].some((question) => answeredRootOf(deps.db, question) === id);
              remoteWaits.delete(id);
              if (task && !prRecordedClosed(id) && stoppingPrPromotionQuestionIds(deps.db, id).length === 0) {
                verdict =
                  stopOrAsk(id, quietlyResolved(task)?.name, attended, () => registerPrPromotionFailureQuestion(deps.db, task, message, deps.clock.now())) ?? verdict;
              }
            } catch (questionError) {
              settleFailure("convergenceHand", questionError, loggedAs(`could not ask about the failed landing of root ${id}`));
            }
            // ADR 0394 決定4: question の段が落ちても verdict は刻む
            record(verdict);
          },
        });
      }
    }
    // ADR 0394 決定4: 回答が待つ根をこの回が飛ばしたなら、なぜかを verdict にする —— 回答はそれで拒まれる
    for (const questionId of answering.keys()) {
      const taskId = answeredRootOf(deps.db, questionId);
      if (!taskId || verdicts.some((root) => root.taskId === taskId)) continue;
      verdicts.push({ taskId, verdict: exclusionOf(deps.db, taskId) });
    }
    return verdicts;
  };
  // ADR 0241 決定2: 着地の書き込みの列。プロセス内の状態として持つ(ADR 0236 の印と同じ理由で DB には持たない)。
  // 走っている間の突きは捨てず、まだ始まっていない次の1回に束ねる —— 呼び手は自分の呼び出しより後に始まる回の結果を受け取る
  let tail: Promise<unknown> = Promise.resolve();
  // `humanAsked` は、人間の操作がその回に頼んだ根 —— 到達確認を待たずに撃つ(ADR 0553 決定4)
  let queued: { answering: AnsweringQuestions; humanAsked: Set<string>; run: Promise<RootVerdict[]> } | undefined;
  let stopped = false;
  /** ADR 0529 決定3・ADR 0482 決定9・ADR 0516 決定3: tick の1回が conflict と読んだ根と、保護ブランチ待ちの後に PR の CI を走らせ直す根に追いつきの印を付け(`mark`)、
   *  tick の終わりに収束を1回だけ突く(`run`)—— 印をすべて
   *  放した後に突くのは、収束の push が根の処理中の印を取るから(ADR 0387 決定4)。人間を待つ根(`catchUpWaitsForHuman`)には印を付けない —— 付ければ tick ごとに何もしない収束を回す。
   *  回の失敗は tick を落とさず、次の tick が読み直す。 */
  const tickCatchUps = () => {
    let marked = false;
    return {
      mark: (root: string, reason: CatchUpReason) => {
        if (catchUpWaitsForHuman(deps.db, root)) return false;
        // conflict の追いつきは CI の赤を追うのを止めても撃つので、走らせ直しの印で置き換えない
        if (catchUpRequested.get(root) !== "conflict") catchUpRequested.set(root, reason);
        // remote を待つ根は、到達確認が通ったときの収束が撃つ
        const waited = remoteWaits.get(root);
        if (!waited || waited.cleared) marked = true;
        return true;
      },
      /** 印を付けずに、tick の終わりの収束だけを頼む。 */
      request: () => {
        marked = true;
      },
      run: async () => {
        if (!marked) return;
        await landing.converge().catch((error: unknown) =>
          settleFailure("convergenceHand", error, loggedAs("the catch-up the tick asked for failed; the next tick reads the PRs again")));
      },
    };
  };
  /** ADR 0529 決定4: 根が無人 merge の走らせ直しの順番を持っていれば、その決定と、追いつきを push したか。順番は決定の記録から始まり、
   *  `ci_pair_wait_ended` か、走らせ直しの後の別の push か、決定とその push の遅い方から `RETEST_TURN_LIMIT_MS` で終わる(issue #5355)—— 記録と時計だけから
   *  導くので、再起動をまたいでも同じ答えになる。順番を持ったまま刻み直した決定(緑の後にまた古くなった)は、前の push を数えない。 */
  const retestTurn = (id: string): { pair: StalePair; pushed: boolean } | undefined => {
    const decided = latestEventOfTask(deps.db, id, "ci_pair_stale");
    if (decided?.payload.trigger !== "auto_merge" || (latestEventOfTask(deps.db, id, "ci_pair_wait_ended")?.id ?? 0) > decided.id) return undefined;
    const last = latestEventOfTask(deps.db, id, "pr_branch_pushed");
    const push = last && last.id > decided.id ? last : undefined;
    if (deps.clock.now().getTime() - Date.parse((push ?? decided).created_at) >= RETEST_TURN_LIMIT_MS) return undefined;
    const previous = push && latestEventOfTask(deps.db, id, "pr_branch_pushed", push.id);
    return previous && previous.id > decided.id ? undefined : { pair: decided.payload, pushed: push !== undefined };
  };
  /** ADR 0529 決定4: 根 `id` を待たせる順番 —— 同じ workspace の別の PR が持つもの。`id` 自身が持っていれば待たない。workspace を書かない根は既定の
   *  workspace なので、解決した名前で比べる。 */
  const turnOfAnother = (id: string) => {
    if (retestTurn(id)) return undefined;
    const workspaceOf = (root: string) => quietlyResolved(getTask(deps.db, root)!)?.name;
    for (const { task_id } of listPendingAutoMerges(deps.db)) {
      const turn = task_id === id ? undefined : retestTurn(task_id);
      if (turn && workspaceOf(task_id) === workspaceOf(id)) return turn;
    }
    return undefined;
  };
  /** 追いつきの push を Quarantine が止めているか —— tick は Quarantine だけでは止まらない(ADR 0429 決定4)。 */
  const pushQuarantined = (workspace: string) => workspaceNeedsHuman(deps.db, workspace) || registryUnreadableOpen(deps.db);
  /** 根の木の後始末が落ちて、その question が開いているか —— 答えるまで後始末は未了のままで、収束は push しない(`catchUpStopped`)。 */
  const teardownFailedUnder = (root: string) =>
    openQuarantineValues(deps.db, "failedTeardown").some((id) => {
      // question は行の無い task も名指しうる(`quarantineFailedTeardown`)
      const task = getTask(deps.db, id!);
      return task !== undefined && (id === root || ancestorsFromTop(deps.db, task).some((ancestor) => ancestor.id === root));
    });
  /** 追いつきを渡した PR がキューに残る理由 —— push を止めている question があればそれ、無ければ `wait`。昇格を断念した根の PR はキューに残らない。 */
  const catchUpWait = (root: string, workspace: string, wait: Extract<QueueWait, "catch_up" | "conflict">): Kept =>
    waiting(catchUpWaitsForAnswer(deps.db, root) || pushQuarantined(workspace) || teardownFailedUnder(root) ? "question" : wait);
  /** 盤面の記録が、根の追いつきの push を止めているか —— 着地の門と、`landRoot` が push の前に退く理由。 */
  const catchUpStopped = (id: string): boolean =>
    landingBlock(deps.db, id) !== null || stoppingPrPromotionQuestionIds(deps.db, id).length > 0 || teardownUnfinishedUnder(deps.db, id) !== undefined || promotionAbandoned(deps.db, id);
  // 無人 merge の tick が古いと読んだ組、根ごとに最新の1つ —— 追いつきを push できない間、ジョブのログを tick ごとに読み直さない。再起動の後は1度読み直す
  const staleRead = new Map<string, StalePair>();

  let rechecking = false;
  /** ADR 0553 決定4: 待っている根の宛先を1回ずつ確かめ、通った根があれば収束を1回撃つ。撃てる根を盤面の都合で撃たなかったら、続いた時間を数え直す。 */
  const recheckWaitingRoots = async () => {
    const candidates = new Set(landingCandidateIds(deps.db));
    // 同じ宛先を待つ根は、1回の到達確認を分け合う
    const probes = new Map<string, Promise<void>>();
    const cleared: string[] = [];
    await Promise.all([...remoteWaits].map(async ([root, wait]) => {
      // 着地が終わったか、盤面が着地させない根
      if (!candidates.has(root) || prRecordedClosed(root) || (promotionAbandoned(deps.db, root) && rootPrOutcome(deps.db, root)?.state !== "MERGED")) return remoteWaitOver(root);
      try {
        const workspace = resolvedRoot(getTask(deps.db, root)!);
        if (!workspace.ok) throw workspace.reason;
        if (!workspace.value) return;
        const place = checked(workspace.value);
        const destination = `${place.name} ${wait.remote}`;
        if (!probes.has(destination)) probes.set(destination, probeRemote(deps.githubAuth, place, wait.remote));
        await probes.get(destination);
      } catch (error) {
        const answered = settleFailure("landingRemoteRecheck", error, {
          remoteWaits: ({ cause }) => {
            // 確かめる間に収束が撃った根は、その結果が新しい
            if (!stopped && remoteWaits.get(root) === wait) quietly(() => void countRemoteFailure(root, cause, { remote: wait.remote, heldUntil: wait.heldUntil }));
            return false;
          },
          landAgain: () => true,
        });
        if (!answered) return;
      }
      if (stopped || remoteWaits.get(root) !== wait) return;
      const at = deps.clock.now();
      if (at.getTime() < (wait.heldUntil ?? 0)) {
        // 次の本番を待つのは盤面が選んだ間隔で、失敗はまだ続いている —— 知らせるのは遅らせない
        const { streak } = wait;
        if (streak) quietly(() => void askIfLasting(root, streak, at));
        return;
      }
      wait.cleared = true;
      cleared.push(root);
    }));
    if (cleared.length === 0 || stopped) return;
    try {
      await landing.converge();
    } finally {
      // 撃てなかった根: 許しは1回限りで、次の到達確認が取り直す
      for (const root of cleared) {
        const wait = remoteWaits.get(root);
        if (wait?.cleared) Object.assign(wait, { streak: undefined, cleared: undefined });
      }
    }
  };

  /** 回答の受理の直前の PR の読み(ADR 0265 決定4)—— 読めなければ回答を拒む。repo の食い違いは、そのまま呼び手へ投げる。 */
  const readPrForAnswer = async (workspaceName: string | null, root: string, prNumber: number): Promise<PrStateRead> => {
    try {
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      if (!resolve || !deps.github) throw new Error("no GitHub/workspace is configured");
      return await readPrState(deps.github, enterRoot(resolve(workspaceName), root), prNumber);
    } catch (error) {
      if (error instanceof WorkspaceRepoMismatchError || error instanceof DeclaredRepoMismatchError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new DomainError(`PR #${prNumber}'s state could not be read (${reason}), so the answer was not accepted`);
    }
  };

  const landing: Landing = {
    reviewMergePaths,
    converge(options) {
      if (options?.staleAnswer) {
        const { root, pair } = options.staleAnswer;
        const last = latestEventOfTask(deps.db, root, "ci_pair_stale")?.payload;
        const recorded = last?.trigger === pair.trigger && last.head === pair.head && last.tip === pair.tip;
        if (!catchUpStopped(root) && tickCatchUps().mark(root, "stale_pair") && !recorded) recordBoardFact(root, pair);
      }
      if (!queued) {
        if (stopped) return Promise.resolve([]);
        const answering: AnsweringQuestions = new Map();
        const humanAsked = new Set<string>();
        const run = tail.then(async () => {
          try {
            await deps.pickupIdle?.();
          } finally {
            queued = undefined;
          }
          return pass(answering, humanAsked);
        });
        queued = { answering, humanAsked, run };
        // 回の rejection はその回の呼び手だけが受け取る —— 列には持ち越さない(#2400)
        tail = run.catch(() => undefined);
      }
      if (options?.staleAnswer) queued.humanAsked.add(options.staleAnswer.root);
      if (options?.answering !== undefined) {
        queued.answering.set(options.answering.question, { answerer: options.answering.answerer, since: latestEventId(deps.db) });
      }
      return queued.run;
    },
    async stop() {
      stopped = true;
      await tail;
    },
    async observePullRequestOutcome(question) {
      const kind = questionKindOf(question);
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      if (kind.kind !== "pr_merge" || !resolve || !deps.github) return false;
      const { pr: prNumber, task_id: root } = kind;
      // ADR 0265 決定4: 読めなければ回答を拒む(「観測しなかった」に倒すと merge 済みの PR への hold が残る)。
      // 決着の書き込みの失敗も呼び手(回答)へ投げる
      const read = await readPrForAnswer(question.workspace, root, prNumber);
      // 印の付いた PR の決着は執行側が書く。印は await の後に見る(ADR 0236 決定3)
      if (read.state === "OPEN" || isMarked(root)) return false;
      landing.settleReadOutcome(question, read);
      return true;
    },
    settleReadOutcome(question, read) {
      const kind = questionKindOf(question);
      if (kind.kind !== "pr_merge") throw new Error(`question ${question.id} does not ask about merging a PR`);
      const { pr: prNumber, task_id: root } = kind;
      recordPrOutcome(root, prOutcome(read, prNumber), deps.clock.now(), { question: { id: question.id, root } });
    },
    async observeMergeBeforeAnswer(question, { continuing }) {
      const kind = questionKindOf(question);
      if (kind.kind !== "pr_promotion_retry") throw new Error(`question ${question.id} does not ask about a PR promotion`);
      const root = kind.task_id;
      const recorded = getTask(deps.db, root)!.pr_number;
      const mergeRecorded = () => rootPrOutcome(deps.db, root)?.state === "MERGED";
      const mayHavePr = landingContinuedAt(deps.db, root) > 0 || (landingDropped(deps.db, root) && rootPrRecord(deps.db, root) !== "none");
      if ((recorded === null && !mayHavePr) || mergeRecorded()) return false;
      // 続けた根は次の PR まで番号を持たず、打ち切った根は番号の無いまま PR を持ちうるので、元の PR を収束と同じ探索で読む。その間に収束が別の PR を作って記録しないように、印を持つ(ADR 0236 決定2)
      const release = recorded === null ? takeInFlightMark(root) : undefined;
      if (release === null) return false;
      try {
        let read: (Pick<PrStateRead, "state" | "mergedBy" | "head"> & { number: number }) | undefined;
        try {
          if (recorded === null) {
            const found = await landing.findPrOf(root);
            // 名義を見ないのは、収束が見つけた PR と同じ —— 盤面は記録した番号の PR にしか merge を撃たない
            if (found) read = { ...found, mergedBy: null };
          } else read = { ...(await readPrForAnswer(question.workspace, root, recorded)), number: recorded };
        } catch (error) {
          // ほかの理由の question は、PR を読めないことを問うものでもあり、そこでは「打ち切る」が出口である(ADR 0549 決定5)
          if (!continuing && (!kind.pr_closed || error instanceof DeclaredRepoMismatchError || error instanceof WorkspaceRepoMismatchError)) return false;
          throw error;
        }
        // 読みを待つ間に閉じた question と、ほかの経路の印が付いた根の merge の決着は、閉じた側・執行側が書いた(ADR 0236 決定3)
        if (!read || read.state === "OPEN" || (!release && isMarked(root)) || getTask(deps.db, question.id)!.status !== "todo") return false;
        const { number } = read;
        const outcome = prOutcome(read, number);
        const now = deps.clock.now();
        const found = () => {
          if (recorded === null) recordPrNumber(deps.db, root, number);
        };
        if (read.state === "CLOSED") {
          // ADR 0555 決定3: 続けた後の探索は、閉じたと記録した PR だけを除く —— 刻まずに受けると、この PR をまた見つけて新しい PR を開かない。答えが受けられなくても真の事実
          if (continuing && !closedPrNumbers(deps.db, root).includes(number)) recordPrOutcome(root, outcome, now, { alongside: found });
          return false;
        }
        const close = () => void settleQuestionAsObserved(deps.db, question.id, { kind: "root_pr_merged_observed" }, now);
        if (mergeRecorded()) close();
        else recordPrOutcome(root, outcome, now, {
          alongside: () => {
            found();
            close();
          },
        });
        return true;
      } finally {
        release?.();
      }
    },
    // ADR 0217 決定5: agent 名の quarantine に落ちた agent のキューの PR は、tick の観測
    // (ADR 0079 決定3)に届かない。merge された・閉じられたもの(ADR 0229 決定4)は回答の受理直前にここで決着を
    // 刻む —— 盤面の名義の merge(落ちた後)は執行、それ以外は観測(ADR 0265 決定5)。読めない PR は飛ばす —— キューに残り、着地待ちに数えられる。
    async observeAutoMergeOutcomes(agentName) {
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      const github = deps.github;
      if (!resolve || !github) return;
      for (const { task_id, pr_number } of listPendingAutoMerges(deps.db)) {
        const task = getTask(deps.db, task_id);
        if (task?.type !== "work" || (task.assignee ?? deps.defaultAgentName) !== agentName) continue;
        let read: PrStateRead;
        try {
          read = await readPrState(github, enterRoot(resolve(task.workspace), task_id), pr_number);
        } catch (error) {
          if (error instanceof DeclaredRepoMismatchError && !isMarked(task_id) && isQueuedForAutoMerge(deps.db, task_id)) {
            stopForRepoMismatch(task_id, error, deps.clock.now());
          }
          continue;
        }
        // 印は await の後に見る —— 前に見ると、await の間に執行側が印を取れる。印の付いた PR の決着は
        // 執行側が書く(ADR 0236 決定3)。キューの確認は、quarantine 回答が重なったときの観測同士の競合を防ぐ
        if (read.state === "OPEN" || isMarked(task_id) || !isQueuedForAutoMerge(deps.db, task_id)) continue;
        recordPrOutcome(task_id, prOutcome(read, pr_number), deps.clock.now());
      }
    },
    async cancelResolverBeforePickup(head) {
      // 解き手の親は書く先の持ち主 —— 保護ブランチとの解き手ならそれが根
      const owner = resolverMarkOf(deps.db, head.id) === undefined || head.parent_id === null ? undefined : getTask(deps.db, head.parent_id);
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      if (!owner || !resolve) return false;
      // ADR 0504 決定3: 収束が退かせる前の窓に拾われる解き手 —— (書く先, 運ばれる側) がもう導かれなければ、checkout を開かずに cancel する。workspace を
      // 解けなければ判じない(下の読み直しへ)
      const named = tryRead("resolverTarget", () => resolve(derivedWorkspace(deps.db, owner)));
      const retire = named.ok && resolverRetirement(deps.db, named.value, head, now);
      if (retire) {
        retire(deps.clock.now());
        return true;
      }
      if (owner.pr_number == null || !deps.github) return false;
      try {
        const workspace = resolve(owner.workspace);
        const protectedRef = exactProtectedBranchRef(workspace);
        if (!isRootResolver(deps.db, head.id, protectedRef)) return false;
        await observeOutsideChange(deps.github, workspace, owner.id, owner.pr_number, protectedRef, (state) => state);
        // 盤面が cancel しなかった解き手だけが拾われる
        return getTask(deps.db, head.id)?.status !== "todo";
      } catch (error) {
        // 確かめられなければ拾わない —— 解き手は todo のまま次の pickup か tick を待つ。食い違いは tick と同じく根を止める
        settleFailure("resolverReread", error, {
          stopRoot: ({ cause }) => {
            if (!isMarked(owner.id)) stopForRepoMismatch(owner.id, cause as DeclaredRepoMismatchError, deps.clock.now());
          },
          resolverWaits: () => console.error(`[landing] the pickup re-read of PR #${owner.pr_number} (task ${owner.id}) failed; resolver ${head.id} waits for a later pickup:`, error),
        });
        return true;
      }
    },
    async tick(kind) {
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      const github = deps.github;
      if (!resolve || !github) return;
      if (kind === "outside_merge") {
        const pass = gitHubPass();
        stopCiPursuitsOfClosedPrs();
        // 外の変化の走査は、根の最後の未決着の task だった解き手を cancel しうるので、その前に読む
        const scannedAtStart = prRootsWithScannedOutcome(deps.db);
        await observeOutsideChanges(resolve, github, pass);
        const catchUps = tickCatchUps();
        /** ADR 0482 決定9: 盤面が最後に push した head の、保護ブランチを base にした開いている PR が conflict していると読んだか。外の head は今の
         *  question の道のまま(決定4)、UNKNOWN は次の tick で読み直すので、どちらも当たらない。 */
        const conflicting = (root: string, workspace: WorkspaceConfig, read: PrStateRead | null): read is PrStateRead =>
          read?.state === "OPEN" && read.mergeable === "CONFLICTING" && read.base?.branch === protectedBranch(workspace) && read.head === lastPushedHead(deps.db, root);
        /** ADR 0482 決定9: conflict している PR を追いつきへ渡す。merge question の開いている PR は、`leavesConflict` が置かないものだけがここへ来る。 */
        const markIfConflicting = (root: string, workspace: WorkspaceConfig, read: PrStateRead | null) => {
          if (conflicting(root, workspace, read)) catchUps.mark(root, "conflict");
        };
        /** ADR 0482 の Status 追記(決定3・9): merge question の開いている PR の、CI が緑の head の conflict は、人間の `merge` の回答まで解かずに置く。もう
         *  `merge` と答えられた head と、区切りの解き手がもう立った conflict(決定5)は、今どおり追いつきへ渡す。 */
        const leavesConflict = ({ id, root }: OpenMergeQuestion, workspace: WorkspaceConfig, read: PrStateRead | null): read is PrStateRead =>
          conflicting(root, workspace, read) && ciStatusOf(read.checks ?? []) === "success" && getTask(deps.db, id)!.status === "todo" &&
          !mergeAnsweredOn(deps.db, root, read.head) && !resolverRaisedInPeriod(deps.db, root, exactProtectedBranchRef(workspace));
        /** 立った理由が無くなった merge question を閉じて、PR を無人 merge のキューに戻す。戻す理由は2つ: 未報告(ADR 0227 の Status 追記)は、盤面が最後に push した
         *  head に check が1つでも報告されれば、緑を待たずに戻す。昇格の断念(ADR 0225 の Status 追記)は、断念が効かなくなれば戻す。どちらも、外の head を問う
         *  question(ADR 0394 決定1)と、盤面が push しない昇格を断念した根は戻さない。印と question は PR を読んだ await の後に見る。 */
        const requeueIfMoot = ({ id, root, pr_number }: OpenMergeQuestion, read: PrStateRead | null): boolean => {
          const asked = getTask(deps.db, id)!;
          if (asked.status !== "todo" || asked.question_pr_merge_outside_sha !== null || read?.state !== "OPEN") return false;
          const reported = asked.question_pr_merge_reason === "ci_unreported" && Boolean(read.checks?.length) && read.head === lastPushedHead(deps.db, root);
          if (!reported && asked.question_pr_merge_reason !== "promotion_abandoned") return false;
          if (isMarked(root) || promotionAbandoned(deps.db, root)) return false;
          // 人間が答えている question を閉じると、`hold` が記録されずに PR が無人で merge されうる
          if (isBeingAnswered(id)) return false;
          deps.db.transaction(() => {
            settleQuestionAsObserved(deps.db, id, { kind: "auto_merge_requeued", pr_number, head: read.head }, deps.clock.now());
            queuePendingAutoMerge(deps.db, root, pr_number);
          })();
          return true;
        };
        // この回に、決着も刻む2つの走査が受け持った PR
        const covered = new Set<string>();
        for (const question of listOpenMergeQuestions(deps.db)) {
          covered.add(question.root);
          const { id, pr_number, workspace: taskWorkspace } = question;
          try {
            const resolved = resolveOrQuarantine(deps.db, resolve, taskWorkspace, deps.clock.now());
            if (!resolved) {
              pass.stopped.add(question.root);
              continue;
            }
            const workspace = enterRoot(resolved, question.root);
            const read = await scanPr(pass, question.root, pr_number)(readPrState(github, workspace, pr_number));
            // 印は await の後に見る —— merge 回答が merge 中の PR の決着は回答が書く(ADR 0236 決定3)
            if (read && read.state !== "OPEN" && !isMarked(question.root)) {
              recordPrOutcome(question.root, prOutcome(read, pr_number), deps.clock.now(), { question });
            }
            // キューに戻る PR は無人 merge の PR なので、conflict を置かない
            const requeued = requeueIfMoot(question, read);
            const left = conflictLeftOn(deps.db, question.root);
            if (!requeued && leavesConflict(question, workspace, read)) {
              if (left === undefined) recordBoardFact(question.root, { kind: "pr_conflict_left", pr_number, head: read.head });
            } else {
              markIfConflicting(question.root, workspace, read);
              // 計算中(UNKNOWN)の読みは、同じ head の conflict が無くなったとは言わない
              if (left !== undefined && read?.state === "OPEN" && (read.head !== left || read.mergeable === "MERGEABLE" || read.mergeable === "CONFLICTING")) {
                recordBoardFact(question.root, { kind: "pr_conflict_left_ended", pr_number, head: left });
              }
            }
            endProtectedBranchWaitIfGreen(question.root, pr_number, read);
            // ADR 0516 の Status 追記(#5523): 戻した PR の赤は、キューの tick が ADR 0516 の道で追う
            if (requeued) continue;
            // ADR 0516 決定1: merge question の開いている PR の CI を、ダイヤルに依らず読む
            if (ciRedOnBoardHead(question.root, read)) {
              const root = getTask(deps.db, question.root)!;
              const pursuit = await pursueCiRepair(github, root, workspace, pr_number, read, () => getTask(deps.db, id)?.status === "todo", () => catchUps.mark(question.root, "ci_restart"));
              if (pursuit.kind === "fell") fallToMergeQuestion(root, workspace, read, pursuit.fall);
              else if (pursuit.kind === "failed") settleFailure("outsideScan", pursuit.cause, outsideScan(pass, question.root, pr_number, null));
            }
          } catch (error) {
            // ADR 0229 決定1: 分類できない失敗はログに出し、その question は open のまま残して次へ進む
            settleFailure("outsideScan", error, outsideScan(pass, question.root, pr_number, `outside-merge scan of PR #${pr_number} (question ${id}) failed; it stays open`, { open: () => getTask(deps.db, id)?.status === "todo" }));
          }
        }
        // ADR 0482 決定9: `external` の開いている PR も conflict を読む。ADR 0502 決定2: この読みで見た決着も根へ刻む。
        // ADR 0225 の Status 追記: 昇格を断念した根は内容で着地が終わらないので、ダイヤルに依らず決着だけを観測する
        for (const { id, pr_number } of openPrRootsOffTheBoardSurfaces(deps.db)) {
          const task = getTask(deps.db, id)!;
          const outside = landsOutside(id);
          const external = holds(outside);
          if (!external && !promotionAbandoned(deps.db, id)) {
            // dial を引けない PR は、処理を試していない
            if (!outside.ok) pass.stopped.add(id);
            continue;
          }
          covered.add(id);
          const asks = () => external && !landingEnded(deps.db, id) && !holds(awaitsOutsideChange(id));
          try {
            const resolved = resolveOrQuarantine(deps.db, resolve, task.workspace, deps.clock.now());
            if (!resolved) {
              pass.stopped.add(id);
              continue;
            }
            const workspace = enterRoot(resolved, id);
            const read = await scanPr(pass, id, pr_number, asks)(readPrState(github, workspace, pr_number));
            // ADR 0502 決定3: 読みを待つ間に内容で終えた根に、後から閉じた観測を刻んで塞がない。
            if (landingEnded(deps.db, id)) continue;
            if (read && read.state !== "OPEN" && !isMarked(id) && rootPrOutcome(deps.db, id) === null) {
              recordPrOutcome(id, prOutcome(read, pr_number), deps.clock.now());
              settleConflictFromRecordedOutcome(id, exactProtectedBranchRef(workspace));
            }
            if (!external) continue;
            markIfConflicting(id, workspace, read);
            endProtectedBranchWaitIfGreen(id, pr_number, read);
            // ADR 0516 決定1: hold で断った PR は追わない —— ダイヤルが `external` でも、保護 workspace の PR は merge question を持つ
            if (ciRedOnBoardHead(id, read)) {
              const live = () => !landingEnded(deps.db, id) && !declineInForce(deps.db, id, "pr_merge");
              const pursuit = await pursueCiRepair(github, task, workspace, pr_number, read, live, () => catchUps.mark(id, "ci_restart"));
              if (pursuit.kind === "fell") await commentCiRedFall(github, task, workspace, pursuit.fall);
              else if (pursuit.kind === "failed") {
                settleFailure("outsideScan", pursuit.cause, outsideScan(pass, id, pr_number, null, { asks }));
                continue;
              } else if (pursuit.kind === "kept" && pursuit.stopped) {
                landingFailures.delete(id);
                continue;
              }
            }
            if (read) handled(id, catchUps.request);
          } catch (error) {
            settleFailure("outsideScan", error, outsideScan(pass, id, pr_number, `${external ? "conflict scan of external" : "outcome scan of"} PR #${pr_number} (task ${id}) failed`, { asks }));
          }
        }
        // ADR 0265 決定6 の Status 追記: 上の2つが受け持たない PR は、決着だけを刻む。この回に外の変化の走査が読んだ PR は、その読みを使う
        for (const { id, pr_number } of scannedAtStart) {
          // この回にまだ読んでいない PR は、読む理由が今も残るときだけ読む
          if (covered.has(id) || (!pass.scanned.has(id) && !outcomeIsScanned(deps.db, id))) continue;
          try {
            const resolved = resolveOrQuarantine(deps.db, resolve, getTask(deps.db, id)!.workspace, deps.clock.now());
            if (!resolved) {
              pass.stopped.add(id);
              continue;
            }
            const read = pass.scanned.has(id) ? pass.scanned.get(id) : await scanPr(pass, id, pr_number)(readPrState(github, enterRoot(resolved, id), pr_number));
            // 印は await の後に見る —— 盤面が merge 中の PR の決着は執行側が書く(ADR 0236 決定3)
            if (!read || read.state === "OPEN" || isMarked(id) || (landingEnded(deps.db, id) && !outcomeIsScanned(deps.db, id))) continue;
            const recorded = rootPrOutcome(deps.db, id)?.state;
            if (recorded === "MERGED" || recorded === read.state) continue;
            recordPrOutcome(id, prOutcome(read, pr_number), deps.clock.now());
          } catch (error) {
            settleFailure("outsideScan", error, outsideScan(pass, id, pr_number, `outcome scan of PR #${pr_number} (task ${id}) failed`));
          }
        }
        // 走査の中の2つが同じ PR を見ることがあるので、全部の後に
        settleGitHubPass(pass);
        for (const root of pass.stopped) landingFailures.delete(root);
        settleUnwatchedPrs(catchUps.request);
        await catchUps.run();
        return;
      }
      // ADR 0229 決定1: 失敗は PR ごとに閉じ込める —— 分類できない失敗はログに出し、その行はキューに残る
      const catchUps = tickCatchUps();
      const queued: Array<PendingAutoMerge & { takesTurn?: true }> = listPendingAutoMerges(deps.db);
      // ADR 0529 決定4: 順番を持つ PR を先に読む —— merge へ進めなくなっていれば自分の回で順番を空け、同じ tick で待っていた PR が進む。空いた
      // 順番を取る古い PR は、組の新しい PR が merge された後に読み直す(issue #5355)—— 列の後ろに `takesTurn` で足した分
      const holders = new Set(queued.filter(({ task_id }) => retestTurn(task_id)).map(({ task_id }) => task_id));
      queued.sort((a, b) => Number(holders.has(b.task_id)) - Number(holders.has(a.task_id)));
      /** PR 1件の処理(ADR 0549 決定1)。`later` は、呼び手が同じ tick の列の後ろに足して必ずもう一度処理する —— その回(`takesTurn`)は返さない。
       *  `pass` には、読めた PR の状態と、GitHub の側の失敗を刻む。 */
      const processQueued = async (
        { task_id, pr_number, takesTurn }: (typeof queued)[number], pass: GitHubPass,
      ): Promise<QueuedPrResult | { kind: "later" }> => {
        /** 待つ間に収束・人間・重なった tick がキューから外した PR。 */
        const offQueue = (): QueuedPrResult => ({ kind: rootPrOutcome(deps.db, task_id) ? "settled" : "handed_over" });
        /** GitHub の側でないと段が決めた失敗を、根の計測に数える。 */
        const failedOnRoot = (cause: unknown, failure: QueueFailure = "step_failed"): QueuedPrResult => {
          // 待つ間にキューを外れた PR には問わない(ADR 0394 決定2)
          if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
          countLandingFailure(task_id, pr_number, cause);
          return failing(failure);
        };
        /** 失敗を段 `autoMergeTick` の行き先へ送る。`logged` は log に出すもので、null なら出さない。 */
        const failedOn = (error: unknown, failure: QueueFailure = "step_failed", logged = error): QueuedPrResult => {
          const log = () => {
            if (logged !== null) console.error(`[landing] auto-merge of PR #${pr_number} (task ${task_id}) failed; it stays queued:`, logged);
          };
          return settleFailure<"autoMergeTick", QueuedPrResult>("autoMergeTick", error, {
            stopRoot: ({ cause }) => {
              if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
              stopForRepoMismatch(task_id, cause as DeclaredRepoMismatchError, deps.clock.now());
              // question を立てられなければ、答えるものが無い
              return stoppingPrPromotionQuestionIds(deps.db, task_id).length > 0 ? stoppedAt("question") : failing("step_failed");
            },
            nextTick: () => stoppedAt("question"),
            gitHubFailure: ({ cause }) => {
              log();
              gitHubFailed(pass, task_id, pr_number, cause);
              return failing(failure);
            },
            rootFailure: ({ cause }) => {
              log();
              return failedOnRoot(cause, failure);
            },
          });
        };
        try {
          const task = getTask(deps.db, task_id)!;
          // 一覧は tick の始めに読んだものなので、重なった tick が決着させて外した行もここに来る —— 印を取った後にまだ
          // キューにあるかを確かめる
          if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
          if (takesTurn && turnOfAnother(task_id)) return waiting("retest_turn");
          const endRetestTurn = () => {
            const head = retestTurn(task_id) && lastPushedHead(deps.db, task_id);
            if (head) recordBoardFact(task_id, { kind: "ci_pair_wait_ended", pr_number, head });
          };
          // repo の食い違いで止まった根は下の入口の読みで投げるので、その前に
          if (catchUpStopped(task_id)) endRetestTurn();
          const resolved = resolveOrQuarantine(deps.db, resolve, task.workspace, deps.clock.now());
          if (!resolved) return stoppedAt("question");
          const workspace = enterRoot(resolved, task_id);
          // 盤面の名義の行為(merge / merge question)の直前に profile → 門 → 着地の面の順で読み直す(ADR 0217 決定1・
          // ADR 0232)。CI を読む前は profile と門だけを読み、面は PR の状態の後で読む —— 閉じた PR は面に依らず観測になり、
          // CI 赤の PR に立つのは CI 赤の question になる(ADR 0238 決定1)。門に当たった PR はキューに残り、面が変わった
          // PR はキューを外れる。profile が読めなければ agent を quarantine に落とし、キューに残してこの回は飛ばす(ADR 0217 決定3)
          const authorityIfGateOpen = () => {
            const resolved = readAuthority(task, deps.clock.now());
            return "profile" in resolved ? keptByGate(deps.db, task_id) ?? resolved : stoppedAt("question");
          };
          const entry = authorityIfGateOpen();
          if ("kind" in entry) {
            endRetestTurn();
            return entry;
          }
          const ref = { workspace, number: pr_number };
          // 状態は CI と同じ読み取りで、行為の前に読む(ADR 0229 決定2)。閉じた PR は CI の色に依らず観測になる
          const pr = await github.readPullRequest(ref);
          if (pr.state !== "unreadable") pass.read.add(task_id);
          workspaceNetworkDestination(workspace);
          if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
          if (pr.state === "MERGED" || pr.state === "CLOSED") {
            recordPrOutcome(task_id, prOutcome(pr, pr_number), deps.clock.now());
            return { kind: "settled" };
          }
          // 状態が読めなければ、面が変わっていてもキューに残す(ADR 0238 決定3)
          if (pr.state === "unreadable") return failedOn(pr.reason, "pr_unreadable", null);
          // ADR 0387 の Status 追記(#3551): tick は印を持って読むが、push の記録後も GitHub が古い head を返す間は CI を判じない。
          const lastPushed = lastPushedHead(deps.db, task_id);
          const readOrigin = prHeadOrigin(deps.db, task_id, pr.head, lastPushed, deps.clock.now());
          if (readOrigin.kind === "lagging") return waiting("ci");
          observePrHead(deps.db, task_id, pr_number, pr.head, deps.clock.now());
          endProtectedBranchWaitIfGreen(task_id, pr_number, pr);
          const { ci, head } = pr;
          let pathReview: HumanMergePathReview | undefined;
          const stop = (askQuestion: AskSurfaceQuestion, observedPr: PrDiff = pr): QueuedPrResult | null => {
            // ADR 0394 決定2: GitHub を待つ間に収束がキューを外して問うたら、古い読みで立て直さない。
            if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
            workspaceNetworkDestination(workspace);
            const resolved = authorityIfGateOpen();
            if ("kind" in resolved) return resolved;
            // ADR 0395 決定4: decide on the same head CI read and merge would pin, with the current declaration.
            pathReview = mergePathReview(workspace, observedPr, resolved.profile?.merge);
            return withdrawIfSurfaceChanged(task, resolved.profile, pr_number, workspace.name, deps.clock.now(), askQuestion, pathReview !== undefined)
              ? { kind: "handed_over" } : null;
          };
          const red = ci === "failure" || (ci === "unreported" && unreportedCiGraceElapsed(deps.db, task_id, head, deps.clock.now()));
          // ADR 0529 決定4: 順番を持ち続けるのは、CI の結果を待つ間と、緑の PR が merge されるか merge できない理由が決まるまで。conflict は理由だが、
          // 緑の head の追いつきをまだ push できていなければ、その追いつきが conflict を読む
          const running = ci === "unreported" ? !red : ciRepairVerdict(pr.checks ?? []) === "running";
          const awaitsPush = ci === "success" && retestTurn(task_id)?.pushed === false;
          if (head !== lastPushed || !(awaitsPush || ((running || ci === "success") && pr.mergeable !== "CONFLICTING"))) endRetestTurn();
          const ciPrompt: MergeQuestionPrompt | undefined = !red
            ? undefined
            : ci === "failure"
              ? ciRedPrompt(`"${task.title}"'s auto_if_ci_green auto-merge found CI red on PR #${pr_number}.`)
              : {
                  detail: `"${task.title}"'s auto_if_ci_green auto-merge found no CI check reported on PR #${pr_number} in the ` +
                    `${UNREPORTED_CI_GRACE_TEXT} since ${UNREPORTED_CI_GRACE_ORIGIN_TEXT}, so its CI-green condition cannot be observed.`,
                  // ADR 0227 決定3: 猶予後の未報告は人間の merge が通るので、merge を選べる文のまま
                  question: "Merge anyway, or hold?",
                  reason: "ci_unreported",
                  recommendation: "hold",
                };
          const compareRefs = () => assertLandingRefs(deps.db, workspace, deps.resolveWorkspace, deps.boardState, deps.clock.now());
          // 積み残しは門と同じくキューに残す(ADR 0231 決定3)。CI を読んだ head と比べ、手元に無ければ sha で取る
          // (ADR 0242 決定1)。比べられなければ null(積み残し)。fetch を待つので面の読み直しより前に読む。
          // 最後に push した値と違う head は CI の色に依らず出所を読む(ADR 0387 決定1)
          const compared =
            ci === "success" || head !== lastPushed
              ? await tryReadAsync("queuedPrContent", () => checkPrMergeContent(deps.db, workspace, task_id, { ...pr, number: pr_number, lastPushed }, {
                auth: deps.githubAuth,
                now,
                compareRefs,
              }))
              : undefined;
          // ref の比較の止まりは「比べられない」ではない(ADR 0370 決定1)
          if (compared?.ok === false && compared.reason instanceof LandingRefCheckError) throw compared.reason;
          const content = compared?.ok ? compared.value : null;
          // ADR 0529 決定4: 積み残しは緑でも merge できない理由で、行はキューに残る
          if (content && content.left.length > 0) endRetestTurn();
          const fetchingBase = prepareQuestionProtectedBaseFetch(deps.db, workspace, pr, deps.githubAuth, now);
          if (fetchingBase) {
            const fetch = await fetchingBase;
            if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
            assertLandingRefs(deps.db, workspace, deps.resolveWorkspace, deps.boardState, deps.clock.now());
            fetch?.();
          }
          const tipReader: ProtectedTipReader = { db: deps.db, github, workspace, auth: deps.githubAuth, now, compareRefs };
          /** 追いつきが head へ運ぶ保護ブランチの今の先端。head に入っていれば undefined —— 追いつきは何も運ばないので今の道へ進み、古い CONFLICTING の
           *  読みでキューを黙って止めない。base が保護ブランチでない PR(ADR 0395 決定4)と、盤面が push しない昇格を断念した根(ADR 0225)も undefined。
           *  先端か祖先関係を読めなければ投げ、行はキューに残って次の tick を待つ。 */
          const tipToCarry = async (observed: PrDiff): Promise<string | undefined> => {
            if (observed.base?.branch !== protectedBranch(workspace) || promotionAbandoned(deps.db, task_id)) return undefined;
            const tip = await readProtectedTip(tipReader);
            // 読みを待つ間に断念が届きうる
            return promotionAbandoned(deps.db, task_id) || isAncestor(workspace, tip, observed.head) ? undefined : tip;
          };
          // ADR 0482 決定9: 保護ブランチとの conflict は追いつきへ渡し、この回は merge も question もしない。外の head は今の question の道のまま(決定4)。
          // ADR 0227 の Status 追記: 猶予の後も未報告の head は、GitHub が conflict と言う前でも手元で merge を試す —— conflict している PR では CI が始まらない
          const unreportedPastGrace = ci === "unreported" && red;
          if (head === lastPushed && (pr.mergeable === "CONFLICTING" || unreportedPastGrace)) {
            const tip = await tipToCarry(pr);
            if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
            if (tip !== undefined && (pr.mergeable === "CONFLICTING" || writeMergeTree(workspace, head, tip) === undefined)) {
              // 印を断られた根は、昇格の失敗か作業台の question が開いていて人間がもう知っている
              catchUps.mark(task_id, "conflict");
              return catchUpWait(task_id, workspace.name, "conflict");
            }
          }
          // ADR 0516 決定2・4・5: 盤面が push した head の赤は、キューに残したまま再実行と修理を追う —— 承認待ちと、修理が倒れたときだけ今の CI 赤の question。
          // 実行中が残る間は待ち、cancel だけは1回の再実行の後も待つ。追いつきに渡らなかった CONFLICTING の読みは修理せず、今の道(question)へ
          // 昇格を断念した根の PR は追わず、断念が追う間に届けばそこで止めて、下の question へ進む(ADR 0225 の Status 追記)
          let fall: CiRedFall | undefined;
          const pursued = () => isQueuedForAutoMerge(deps.db, task_id) && !promotionAbandoned(deps.db, task_id);
          if (ci === "failure" && head === lastPushed && pr.mergeable !== "CONFLICTING" && pursued()) {
            const verdict = ciRepairVerdict(pr.checks ?? []);
            if (verdict === "running") return waiting("ci");
            if (isPursuedCiRed(verdict)) {
              const pursuit = await pursueCiRepair(github, task, workspace, pr_number, pr, pursued, () => catchUps.mark(task_id, "ci_restart"));
              if (pursuit.kind === "kept") return pursuit;
              if (pursuit.kind === "failed") return failedOn(pursuit.cause, pursuit.failure, null);
              if (pursuit.kind === "fell") fall = pursuit.fall;
              else if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
            }
          }
          // 比べられなかった head は、最後に push した値と違えば祖先関係を確かめられない head と読む(ADR 0387 決定1)
          const origin: ResolvedPrHeadOrigin = content?.head ?? (readOrigin.kind === "pushed" ? readOrigin : { kind: "not_pushed", lastPushed });
          const ask = (prompt?: MergeQuestionPrompt, referenceWarning?: MergeReferenceWarning) =>
            deps.db.transaction(() => {
              // biome-ignore lint/plugin: the ticks do not stop on a workspace Quarantine alone (ADR 0429 決定4 / ADR 0370 決定1)
              const asked = askMerge(deps.db, workspace, task, pr_number, deps.clock.now(), pr, origin, prompt, pathReview, referenceWarning);
              // ADR 0516 決定6: 倒した記録は、倒した question と同じ transaction で
              if (fall && prompt === ciPrompt) recordBoardFact(task_id, { kind: "ci_red_fell", ...fall });
              return asked;
            })();
          const askSurface: AskSurfaceQuestion = (changed, reason) => {
            if (changed === null && origin.kind !== "pushed") {
              ask(ciPrompt);
              return;
            }
            // 載っていない内容があれば `merge` の回答は拒まれる(ADR 0231 決定3)ので、通ると読ませない
            const leftAsItIs = "the board neither pushes to the PR nor merges it on its own. If the PR lacks any of the task's finished work, " +
              "the board refuses `merge` too, and the PR can be merged only on GitHub.";
            ask(ciPrompt ?? (reason === "abandoned" ? {
              detail: `"${task.title}"'s PR #${pr_number} was queued for auto_if_ci_green auto-merge, but ${changed}: ${leftAsItIs}`,
              question: "Merge it, or hold?",
              reason: "promotion_abandoned",
              recommendation: "hold",
            } : {
              detail: `"${task.title}"'s PR #${pr_number} was queued for auto_if_ci_green auto-merge` +
                (changed === null ? "." : `, but its landing surface changed after it was queued: ${changed}.`) +
                (promotionAbandoned(deps.db, task_id) ? ` Promotion of the task was also abandoned: ${leftAsItIs}` : ""),
              question: changed === null ? "Merge it now, or hold?" : "Merge it now?",
              reason: "surface_changed",
              recommendation: "merge",
            }));
          };
          // ADR 0529 決定1・ADR 0330 決定4: ログを読む前に着地の面を確かめ、待った後は追いつきと merge それぞれの直前に読み直す。
          return await actIfGateOpen<QueuedPrResult | { kind: "later" }, QueuedPrResult>(() => stop(askSurface), async () => {
            // ADR 0394 決定1 / ADR 0387 決定1: 外の head は CI の色を待たずに問う。
            if (origin.kind !== "pushed" || ciPrompt !== undefined) {
              ask(ciPrompt);
              return { kind: "handed_over" };
            }
            // 盤面が最後に push した head は、CI が緑のときだけ比べてある
            if (ci !== "success" || compared === undefined) return waiting("ci");
            if (!compared.ok) return failedOn(compared.reason, "head_uncomparable", null);
            if (compared.value.left.length > 0) return waiting("content_left_behind");
            // ADR 0529 決定4: 別の PR が順番を持つ間は、組が古くても新しくても待つ —— ログも読まない。読みを待つ間に取られた順番は、追いつきと merge の直前に読む
            const waits = () => {
              const turn = turnOfAnother(task_id);
              // issue #5355: 追いつきの push を Quarantine が止めている順番は、人間が答えるまで進まない。tick は Quarantine だけでは止まらない
              // (ADR 0429 決定4)ので、その順番にも merge を待たせない
              return turn !== undefined && (turn.pushed || !pushQuarantined(workspace.name));
            };
            if (waits()) return waiting("retest_turn");
            const stale = await staleCiPair(
              tipReader, pr, { prNumber: pr_number, trigger: "auto_merge", known: staleRead.get(task_id) },
            );
            if (stale) {
              staleRead.set(task_id, stale);
              assertLandingRefs(deps.db, workspace, deps.resolveWorkspace, deps.boardState, deps.clock.now());
              const stopped = stop(askSurface);
              if (stopped) return stopped;
              const turn = retestTurn(task_id);
              if (turnOfAnother(task_id)) return waiting("retest_turn");
              if (catchUpStopped(task_id)) return catchUpWait(task_id, workspace.name, "catch_up");
              if (!turn && !takesTurn) return { kind: "later" };
              // 追いつきがまだ push できていない同じ決定は刻み直さない
              if (catchUps.mark(task_id, "stale_pair") && (turn?.pair.head !== stale.head || turn.pair.tip !== stale.tip)) recordBoardFact(task_id, stale);
              return catchUpWait(task_id, workspace.name, "catch_up");
            }
            staleRead.delete(task_id);
            // ADR 0394 決定2 / ADR 0288 決定2: 読みの間と違い、merge の執行中は収束が question を立てない。
            inFlight.set(task_id, "auto_merge_fire_wait");
            // merge は CI を読んだ head に固定する(ADR 0231 決定1)
            const inspected = tryCheckMergeReferences(workspace, pr);
            const gate = (): QueuedPrResult | null => {
              // ADR 0330 決定1・4: token と版を待つ間の変化は、gh の起動と同じ同期区間のこの1箇所で読む
              assertLandingRefs(deps.db, workspace, deps.resolveWorkspace, deps.boardState, deps.clock.now());
              const stopped = stop(askSurface) ?? (waits() ? waiting("retest_turn") : keptByContent(deps.db, workspace, task_id, head, "outside"));
              if (stopped?.kind === "failed") return failedOn(stopped.cause, stopped.failure, null);
              if (stopped) return stopped;
              let warning: MergeReferenceWarning | undefined;
              try {
                ({ warning } = checkMergeReferences(workspace, pr, inspected));
              } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                return settleFailure<"mergeReferenceCheck", QueuedPrResult>("mergeReferenceCheck", error, {
                  rootFailure: () => failedOnRoot(`Could not inspect PR #${pr_number}'s head ${head} for unwrapped GitHub references in its commits: ${reason}`),
                });
              }
              if (warning === undefined) return null;
              ask(commitReferencesPrompt(pr_number), warning);
              return { kind: "handed_over" };
            };
            const refused = inspected?.warning === undefined ? null : gate();
            if (refused) return refused;
            const failure = await github.prepareMerge({ ...ref, issueNumber: task.github_issue_number }).then(
              (merge) => actIfGateOpen<null, QueuedPrResult>(gate, () => {
                inFlight.set(task_id, "write");
                return merge(head).then(() => null);
              }),
            ).catch((error: unknown) => {
              if (error instanceof LandingRefCheckError) throw error;
              // ADR 0545 決定4: gh の merge そのものの失敗。族ではない(ADR 0522 決定8: 着地だけが見る型)
              if (error instanceof GhProcessError) return error.message;
              return settleFailure<"autoMergeFire", QueuedPrResult>("autoMergeFire", error, { rootFailure: ({ cause }) => failedOnRoot(cause) });
            });
            if (failure !== null && typeof failure !== "string") return failure;
            if (failure === null) {
              // ADR 0500 決定5: 盤面の merge が merge した head は CI を読んで固定した head(ADR 0231 決定1)
              recordPrOutcome(task_id, { kind: "pr_merged", pr_number, head }, deps.clock.now());
              return { kind: "settled" };
            }
            // merge の失敗の後に状態と head を読み直す
            workspaceNetworkDestination(workspace);
            const after = await github.readPullRequest(ref);
            workspaceNetworkDestination(workspace);
            if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
            if (after.state === "unreadable") {
              return failedOn(after.reason, "step_failed", new Error(`merge failed (${failure}) and PR #${pr_number} could not be re-read`, { cause: after.reason }));
            }
            if (after.state !== "OPEN") {
              recordPrOutcome(task_id, prOutcome(after, pr_number), deps.clock.now());
              return { kind: "settled" };
            }
            if (prHeadOrigin(deps.db, task_id, after.head, lastPushed, deps.clock.now()).kind === "lagging") return waiting("ci");
            observePrHead(deps.db, task_id, pr_number, after.head, deps.clock.now());
            // head が動いただけなら、次の tick で新しい head の CI を読む(ADR 0231 決定1)。gh の文面では見分けない
            if (after.head !== head) return waiting("ci");
            // ADR 0482 決定9: merge の失敗も追いつきを試し、question は立てない。変わるものが無ければ今どおり hold の question(ADR 0229)。
            // 失敗の後に読み直した先端で判じる —— merge の間に進んだかもしれない
            const fetchingAfterBase = prepareQuestionProtectedBaseFetch(deps.db, workspace, after, deps.githubAuth, now);
            if (fetchingAfterBase) {
              const fetch = await fetchingAfterBase;
              if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
              assertLandingRefs(deps.db, workspace, deps.resolveWorkspace, deps.boardState, deps.clock.now());
              fetch?.();
            }
            const tip = await tipToCarry(after);
            if (!isQueuedForAutoMerge(deps.db, task_id)) return offQueue();
            if (tip !== undefined && catchUps.mark(task_id, "conflict")) {
              // ADR 0529 決定4: 緑の PR は、merge の間に進んだ保護ブランチへの追いつきも順番を持ったまま走らせ直す
              if (retestTurn(task_id)) {
                recordBoardFact(task_id, { kind: "ci_pair_stale", pr_number, head, base: null, tip, trigger: "auto_merge" });
              }
              return catchUpWait(task_id, workspace.name, "conflict");
            }
            const askFailure = () => ask({
              detail: `"${task.title}"'s auto_if_ci_green auto-merge could not merge PR #${pr_number}: ${failure}.`,
              question: `Merge once it is fixed, or hold?${conflictedPrRoute(pr_number, workspace, after.headRef ?? pr.headRef)}`,
              reason: "merge_failed",
              recommendation: "hold",
            });
            // merge を待つ間に変わりうるので、question の前に読み直す。撃った後の断念は拒まれる(`refusesAbandon`)ので、変わるのは残りの入力だけ
            const stopped = stop(askFailure, after);
            if (stopped) return stopped;
            askFailure();
            return { kind: "handed_over" };
          });
        } catch (error) {
          // 止めた workspace の question が信号を持つ
          if (error instanceof LandingRefsRefusedError) return stoppedAt("question");
          return failedOn(error);
        }
      };
      for (const row of queued) {
        // 印は await の前に同期で取り、どの抜け方でも finally で放す。重なった tick は印の付いた PR を飛ばす(ADR 0236)—— 処理していないので、
        // 前の理由を残す
        const release = takeInFlightMark(row.task_id, "auto_merge_read");
        if (!release) continue;
        try {
          const pass = gitHubPass();
          const result = await processQueued(row, pass);
          // ADR 0549 決定6: 解き手か作業台が外の変化を待つ PR は、着地の門が閉じている間も走査が読んで計測するので、門の待ちで戻さない
          if (result.kind === "kept" && "waiting" in result.reason && !holds(awaitsOutsideChange(row.task_id))) pass.stopped.add(row.task_id);
          settleGitHubPass(pass);
          if (result.kind === "kept" && result.stopped) landingFailures.delete(row.task_id);
          else if (result.kind !== "later" && !(result.kind === "kept" && "failing" in result.reason)) handled(row.task_id, catchUps.request);
          if (result.kind === "later") queued.push({ ...row, takesTurn: true });
          else if (result.kind === "kept" && isQueuedForAutoMerge(deps.db, row.task_id)) queueReasons.set(row.task_id, result.reason);
          else queueReasons.delete(row.task_id);
        } finally {
          release();
        }
      }
      settleUnwatchedPrs(catchUps.request);
      // conflict した PR は他の PR の merge を待たせない —— 収束はすべての PR の後に1回。merge された根の突きは決着の口が撃つ(ADR 0482 決定7)
      await catchUps.run();
    },
    async recheckPrReads(repo, fell) {
      const { github } = deps;
      if (!github) return;
      for (const [root, { prNumber, undecided }] of watchedPrs()) {
        const resolved = resolvedRoot(getTask(deps.db, root)!);
        const declared = repoOfRoot(root);
        // workspace を解決できず記録も無ければ、どの repo の PR か分からない —— 通さない
        if (declared !== repo && (resolved.ok || declared !== undefined)) continue;
        try {
          if (!resolved.ok) throw resolved.reason;
          if (undecided) throw undecided.cause;
          const workspace = enterRoot(resolved.value!, root);
          const pr = await readPrState(github, workspace, prNumber);
          const checks = pr.checks ?? [];
          // 落ちたのは PR の状態の後の読みかもしれない: tick と走査が GitHub の側の失敗に数える読みをやり直す。
          // shortcut: 再実行の依頼は書き込みなので撃たず、run の読みで代える。修理を止めたと告げるコメントも撃たない。書き込みだけが落ち続ければ、受理の10分後にまた問う
          const compareRefs = () => assertLandingRefs(deps.db, workspace, deps.resolveWorkspace, deps.boardState, deps.clock.now());
          const lastPushed = lastPushedHead(deps.db, root);
          if (isQueuedForAutoMerge(deps.db, root) && pr.head === lastPushed) {
            await checkPrMergeContent(deps.db, workspace, root, { ...pr, number: prNumber, lastPushed }, { auth: deps.githubAuth, now, compareRefs });
          }
          await readProtectedTip({ db: deps.db, github, workspace, auth: deps.githubAuth, now, compareRefs });
          const runIds = idsOf(checks, "runId").slice(0, 1);
          const stage = ciRedRecordOf(deps.db, root, prNumber).protectedBranchStage(pr.head);
          if (ciRedOnBoardHead(root, pr) && typeof stage !== "string") {
            const { located } = await readProtectedBranchCi(github, workspace, { head: pr.head, jobIds: pursuedIdsOf(checks).jobIds, waitedBase: stage?.base });
            if (typeof located === "object") runIds.push(...idsOf(cancelledChecks(located.checks), "runId"));
          }
          for (const runId of runIds) await github.readRunAttempt({ workspace }, runId);
        } catch (error) {
          // repo の食い違いは自分の question を持ち、直るまでその PR は読まれない(ADR 0399 決定5 / ADR 0378 決定8)
          if (error instanceof DeclaredRepoMismatchError || error instanceof WorkspaceRepoMismatchError) continue;
          // 断られたのは GitHub が答えたこと
          if (!(error instanceof RunRerunRefusedError)) {
            // tick と走査と同じ列で、GitHub の側の失敗だけを数える(ADR 0549 決定3)
            const uncounted = () => {};
            settleFailure(isQueuedForAutoMerge(deps.db, root) ? "autoMergeTick" : "outsideScan", error, {
              gitHubFailure: ({ cause }) => prReadFailed(root, prNumber, repo, cause),
              stopRoot: uncounted,
              nextTick: uncounted,
              rootFailure: uncounted,
            });
            fell(new Error(`the board still cannot read PR #${prNumber} of ${repo}: ${error instanceof Error ? error.message : String(error)}`));
            continue;
          }
        }
        quietly(() => remoteFailures.over("prRead", root), REMOTE_QUESTION);
      }
    },
    remoteWaitOf(rootId) {
      const streak = remoteWaits.get(rootId)?.streak;
      return streak && { since: streak.first.at.toISOString(), cause: streak.latest.message };
    },
    async recheckRemote() {
      if (rechecking || stopped) return;
      rechecking = true;
      try {
        await recheckWaitingRoots();
      } catch (error) {
        settleFailure("convergenceHand", error, loggedAs("could not check again the remotes that landings wait for"));
      } finally {
        rechecking = false;
      }
    },
    queueReasonOf: (rootId) => (isQueuedForAutoMerge(deps.db, rootId) ? queueReasons.get(rootId) : undefined),
    protectedBranchRerunSpent(runId) {
      const rerun = listEventsOfKinds(deps.db, ["ci_protected_branch_rerun"]).find(({ payload }) => payload.run_ids.includes(runId));
      if (rerun) return deps.clock.now().getTime() - Date.parse(rerun.created_at) >= UNREPORTED_CI_GRACE_MS;
      return spentProtectedBranchReruns.has(runId) || undefined;
    },
    async findPrOf(rootId) {
      const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
      if (!deps.github || !resolve) throw new Error("no GitHub or workspace is configured for landing");
      return deps.github.findPullRequestByHead({ workspace: enterRoot(resolve(getTask(deps.db, rootId)!.workspace), rootId), branch: taskBranch(rootId), exceptClosed: closedPrNumbers(deps.db, rootId) });
    },
    isMarked,
    refusesAbandon,
    takeInFlightMark,
    beginAnswer,
    landingRootIn: (workspace) => landingIn.get(workspace),
  };
  return landing;
}
