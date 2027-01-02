import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "./actor-id.js";
import { showAmount } from "./allotments.js";
import type { AssigneeDeps } from "./assignee.js";
import { claimBelongingMark } from "./belonging-mark.js";
import {
  type BeyondBranchItem,
  type BoardRef,
  beyondBranch,
  beyondBranchWording,
  type CheckoutOrigins,
  describeBeyondBranch,
  type GitDirOrigins,
  unreachedOrigins,
} from "./beyond-branch.js";
import { type BoardState, BoardStateOverlapError, type BoardStatePath, boardStateOverlap } from "./board-state.js";
import { withDefinitions } from "./board-terms.js";
import { commitMsgHook, commitsWithUnwrappedReferences } from "./commit-references.js";
import type { ContainmentCapability } from "./containment.js";
import type { Db } from "./db.js";
import { type Declaration, declaredSight, mayCarry, releaseMayCarry, standingCommit } from "./declarations.js";
import { type DiffStartInput, MARKED_MERGE_CONFIG, type MergedStart, markedMergeTree, writeMergedStart } from "./diff-start.js";
import { DomainError } from "./domain-error.js";
import {
  appendEvent,
  type ConflictPair,
  type EventOrigin,
  type EventRowOf,
  type HeldCause,
  type HeldExit,
  type HiddenGitignoreObservation,
  hideTaskCheckoutLocations,
  type IntakeEntry,
  type KeptRef,
  type KeptRefKind,
  type KeptValue,
  keptNestedWorktreeRef,
  keptRefKind,
  keptRefStage,
  keptWorkRefPrefix,
  keptWorktreeNestedRef,
  keptWorktreeRef,
  latestEventOfTask,
  latestPickupBoardRefs,
  listEvents,
  listEventsOfKinds,
  type PairRetired,
  PROTECTED_BRANCH_REF,
  pickupSpawn,
  RESOLVER_COUNTERPART_REF,
  RESOLVER_OURS_LABEL,
  type ReadCheckout,
  type RefWriteReason,
  type ResolverValues,
  type ResourceStop,
  TASK_DIFF_START_REF,
  type TaskCheckoutWriteObservation,
  type TaskDiffRecord,
  type UnreadWorktree,
} from "./events.js";
import { sessionHaltQuestion } from "./failed-teardown.js";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import {
  applyInstructionReplacement,
  asThrown,
  type BaseWorktree,
  boardHiddenGitignores,
  boardReadTree,
  boardViewNestedRepos,
  boardViewStatus,
  boardWriteNestedTrees,
  boardWriteTree,
  boardWriteWorktree,
  CheckoutHostError,
  CheckoutUnreadableError,
  type ComparisonBases,
  type ComparisonInput,
  type ConflictedPath,
  CopyBudget,
  CopyOverLimitError,
  type CopyStep,
  conflictedEntries,
  containingWorktree,
  diffTreeEntries,
  displayWorktreePath,
  emptyTree,
  entryAt,
  everyRef,
  fetchRefsUnder,
  GitOutOfSpaceError,
  GitToolError,
  git,
  gitAnswers,
  gitlinkChanges,
  gitReporting,
  gitTextWithoutHistoryOverrides,
  gitWithInput,
  gitWithoutHistoryOverrides,
  isAncestor,
  keepAroundRef,
  markSkipWorktree,
  outOfSpace,
  ownWorktreeStatus,
  REF_SNAPSHOT_FORMAT,
  readCheckoutRemote,
  readingRefs,
  refSnapshotValue,
  refsOrAbsent,
  refsUnder,
  refsWithObjectsUnder,
  refValues,
  requiredRef,
  resolvedCommit,
  restoreRecordedWorktreeEntries,
  runMergeTree,
  type SparsePolicy,
  shortRef,
  stagedGitlinkChanges,
  stagingHostStep,
  stashEntries,
  symrefTargetOf,
  throwIfDangling,
  UnreadableRefError,
  unreadableRefIn,
  type WorktreeChange,
  WorktreeStatusError,
  withBoardGit,
  workerRepoGit,
  workerRepoGitUntil,
  workerRepoTextWithoutHistoryOverrides,
  worktreeHoldsBlob,
  worktreePathsOverlap,
  writeTreeWithInstructionVersions,
} from "./git.js";
import type { GitHubClient, RepoSlug } from "./github.js";
import {
  citedCommitObject,
  comparedRepo,
  type GitHubAuth,
  type GitRemote,
  HEAD_REPO_RECORDS,
  HEAD_REPO_REMOTE,
  headRepoId,
  headRepoRecordRef,
  isRelativeLocalPath,
  landingHeadRepo,
  networkDestination,
  noRememberedHeadRepoId,
  RemoteLacksObjectError,
  recordedForm,
  remoteTrackingRef,
  workspaceHeadRepoDestination,
  workspaceNetworkDestination,
} from "./github-auth.js";
import { wrapReferencesInBackticks } from "./github-body.js";
import { countHeldCheckout } from "./held-checkout.js";
import { type InstructionVersion, type InstructionWrite, WORKER_INSTRUCTIONS_PATH } from "./instruction-files.js";
import { branchCutShaOf, type JudgedTip, judgedTip, judgeIntakeInstructions, pathsWrittenByTask, recordBoardMerge, recordInstructionRevert, recordInstructionTrust, reviewInstructionVersions } from "./instruction-stop.js";
import type { MetDependency } from "./issue-dependencies.js";
import { NamedPlaceSideError } from "./named-place-side-error.js";
import {
  assertHeadRemoteMatchesDeclaration,
  assertNotShallow,
  assertOwnGitDirectory,
  assertRemoteDeclarationMatchesClone,
  checkoutPickupPredicates,
  claimEmptyRoomDirectory,
  conventionCheckoutPath,
  discardUncommitted,
  exactProtectedBranchRef,
  gonePlaceReason,
  isRemoteBacked,
  namedPlaceDiskStep,
  type PickupPredicate,
  type PlaceFire,
  protectedBranch,
  protectedBranchRef,
  providedRev,
  RemoteRepositoryMismatchError,
  roomForkSource,
  roomPickupPredicates,
  roomPlace,
  roomPredicatesInOrder,
  roomProvisionOf,
  ShallowRepositoryError,
  safeRealpath,
  taskBranch,
  taskBranchExists,
  taskIdOfBranch,
  taskRoomPickupPredicates,
} from "./pickup-predicates.js";
import {
  endSentence,
  GIVE_UP_THE_LOST_REFS,
  openQuarantineQuestion,
  openQuarantineQuestions,
  parseWorkspaceContainmentValue,
  RESTORE_THE_BASELINE,
  registerAllotmentStop,
  registerResourceStop,
  skillInjectionRepair,
  workspaceContainmentValue,
} from "./quarantine.js";
import { placeHasRepository, recordedPlace } from "./recorded-place.js";
import { describeRefusal, type Refusal, type RefusedEntry, type RefusedWork, refusals, refusalWording, refusedWorkFacts, type StartSides, type UnhideableEntry, violationText } from "./refused-entries.js";
import { type AgentDefinition,
  fetchBranchCopy,
  fetchCommit,
  type Harness,
  ownEntry,
  type RefWriter,
  type Registry,
  type RegistrySource,
  registryRef,
  remoteBranchSha,
  type WorkspaceEntry,
} from "./registry.js";
import { REGISTRY_DOOR_REFUSAL, type RegistryDoorRefusalKind } from "./registry-door-refusal.js";
import { RegistryUnreadableError } from "./registry-unreadable-error.js";
import { removeTree } from "./remove-tree.js";
import { repairRepoAccess, repositoryLabel, sameRepository } from "./repo-access.js";
import { hasResolverConflictMarkers, pathsNeedingReview } from "./resolution-review.js";
import { EXPECT_FILES_OUTSIDE_OF_PATTERNS, humanOnlyPathChanges, isHumanOnlyPath, PROJECT_SETTINGS_PATHS, recordedSettingsDisposition, SANDBOX_STUB_DIRS, SANDBOX_STUB_PATHS } from "./sandbox.js";
import { skillReferenceNames } from "./skill-allowlist.js";
import { assertCheckoutInjectionSkills, checkoutSkillInjection, deliveredSkillNames, MissingInjectionSkillsError, ownSkillKeyViolations, ownSkillNameOverlaps, permittedSkillKeyViolations, SKILL_NAME_PLACES, type SkillColumns, SkillNameOverlapError } from "./skill-injection.js";
import { isSettled, unsettledSql } from "./task-status.js";
import {
  ancestorsFromTop,
  ancestorsSql,
  type CommitSubjects,
  cancelResolverByBoard,
  carriesReadOnly,
  checkoutPickup,
  contentGivenUp,
  countedAncestors,
  deliveryStopOn,
  derivedWorkspace,
  derivedWorkspaceSql,
  fellLostBranchAttachments,
  fillEmptyWorkspace,
  getTask,
  HELD_CHECKOUT_ANSWERS,
  hasStartedWork,
  hasTaskBranch,
  hasTaskBranchInForce,
  heldExit,
  holdsCheckout,
  holdsFirstCaptures,
  interviewRole,
  interviewRoomPath,
  interviewRootIdOf,
  isHumanAssigned,
  isRootResolver,
  issueRepoOf,
  landedTipForLineage,
  landingDropped,
  landingOver,
  lineageCarrier,
  liveCatchUpWorkbench,
  liveMergeBackReceiverOn,
  liveResolverOn,
  mergeBackNeedsWorkbench,
  mergeBackQuestionsOn,
  type NoReturnAncestor,
  nearestFilledAncestor,
  nextCatchUpReceiver,
  noReturnAncestors,
  noReturnCause,
  openLocalMergeQuestionIds,
  openMergeBackWorkbenchesOn,
  raiseKeptWorkQuestion,
  readableInterviewRooms,
  recordResolverHandoff,
  recordResolverInclusion,
  registerFailureQuestion,
  registerResolver,
  registerTask,
  releaseOwedBy,
  releasePickup,
  resolverInTeardownOn,
  resolverMarkOf,
  resolversOnLostBranches,
  retireLandingDecisions,
  reviewOtherThanRcaOrProbeAudit,
  reviewRepairHistory,
  rewriteKeptWorkQuestion,
  sessionReadCheckouts,
  sessionRealEnvironmentCheckout,
  settledNoReturnAncestorOfReview,
  settleQuestionAsObserved,
  subtreeSql,
  type Task,
  type TaskType,
  taskBranchLostInForce,
  taskCheckoutPath,
  taskCheckoutWasReleased,
  tasksOwingReleaseOn,
  tasksReleasedOn,
  teardownUnfinishedUnder,
  treeRootId,
  wasOverCopyLimit,
  workbenchLabel,
} from "./tasks.js";
import { type Failure, failureFamilyOf, loggedAs, PickupGateError, QUIETLY, type ReadResult, settleFailure, tryRead } from "./unattended-failure.js";
import { assertBeforeDeadline, asUntrustedFailure, copyHostError, findUntrustedLine, OID, readCheckoutOrigins, readUntrustedFile, type UntrustedRead, type UntrustedSubject, unreadable, untrustedEntry, untrustedRead, utf8, WORKER_FILE_CHUNK } from "./untrusted-checkout.js";
import type { WaitedFor } from "./wire-contract.js";
import { ownWithheldSectionsMismatch, SpawnWithheldSectionsMismatchError, WithheldSectionsMismatchError, withheldSectionsMismatchAt, withheldSectionsPlan } from "./withheld-sections.js";
import { assertWorkbenchRefsRead, BOARD_BRANCHES, foreignTaskBranches, HANDOFF_SEED_REF, humanWorkLeft, INCOMING_REFS, REFUSED_ONCE, WorkbenchGitError, type WorkbenchOwner, type WorkbenchRead, workbenchCommands, workbenchHeadBranch, workbenchOwner, workbenchPath, workbenchRef } from "./workbench.js";
import { WORKER_TREE_GIT_TIMEOUT_MS, WorkerTreeGitTimeoutError } from "./worker-tree-git-timeout.js";

export { PickupGateError } from "./unattended-failure.js";

/** The board's workspace: registry name + path of a real git checkout. The
 *  branch discipline and the slot-release tree rule (issue #8) act on it —
 *  enforced by tidepool itself, never entrusted to the worker. */
export interface WorkspaceConfig {
  name: string;
  path: string;
  /** The protected branch (issue #27 / ADR 0023): lineage bottom, PR base,
   *  and direct-write-ban target, all one field. Absent → "main" —
   *  the pre-#27 shape for a `WorkspaceConfig` built outside the registry
   *  (test fixtures). */
  branch?: string;
  /** ADR 0378 決定1: the registry declares the network destination in `repo`. An absent value declares a purely-local workspace. */
  repo?: string;
  /** ADR 0395 決定2: the declared PR head repo (a fork of `repo`). */
  head_repo?: string;
  /** ADR 0378 決定7・8: board operations recheck the live declaration before using its destination. */
  checkRememberedRepo?: (place: WorkspaceConfig) => Pick<WorkspaceConfig, "path" | "repo" | "head_repo"> & { head_repo_id?: string };
  /** ADR 0399 決定3: a destination read also checks the declared repo and the head repo recorded for the task it carries against the
   *  rechecked declaration —— only destination reads, never the pickup predicate that rechecks the remembered repo. */
  checkDeclaredRepo?: (current: Pick<WorkspaceConfig, "name" | "path" | "repo" | "head_repo">) => void;
  /** Command prefixes a review session may run despite the `manual` write
   *  floor (issue #144 / ADR 0035), passed through from the registry entry the
   *  same way `branch` is. Absent → none: a `WorkspaceConfig` built outside the
   *  registry widens nothing. */
  review_allowed_commands?: string[];
  /** Workspace-scoped sandbox egress domains (ADR 0072). Absent opens none. */
  allowed_domains?: string[];
  /** ADR 0559 決定3: whether WebFetch may open any site here. Absent accepts only `allowed_domains`. */
  web_fetch_any_site?: boolean;
  /** The third-party proxied servers this workspace accepts (ADR 0327 決定3). Absent accepts none. */
  accepted_third_party_servers?: string[];
  human_merge_paths?: string[];
  /** ADR 0448 決定2: this workspace's declared instruction paths (repository-relative globs). */
  instruction_paths?: string[];
  /** ADR 0546 決定8: whether the board puts state labels on this workspace's delegated issues. */
  issue_state_labels?: boolean;
  /** ADR 0551 決定4: the entry's items to answer as written, and the declaration they replaced —— read them through `declaredItemsToAnswer`. */
  items_to_answer?: unknown;
  tree_context?: unknown;
  /** ADR 0453 決定5: the form of the entry's PR bodies as written —— read it through `prBodyFormFor`. */
  pr_body?: unknown;
  /** The registry commit this entry was read from (ADR 0453 決定4). Absent → built outside the registry. */
  registry_commit?: string;
}

/** Where a task runs: its task checkout (ADR 0356 決定1) — the spawn view (`taskRunPlace`) or the view the board's gates and
 *  teardown act on (`taskRunPlaceForBoard`).
 *  `reads` are the places outside it opened for reading only, in their real spelling — the rooms an Interview root may open
 *  (plus its real environment, in the spawn view only — the sandbox reads it, the gates and teardown do not: ADR 0363 決定1〜3 の
 *  Status 追記), or the rooms a review under an Interview root reads. Empty for every other task.
 *  They are places, not paths, so the pickup can bring a remote-backed one to its rest position the same way as the run place
 *  (issue #2223).
 *  `namedPlace` is the named place the task checkout was made from and is released into (ADR 0356 決定1・2) — the
 *  workspace, or the interview room for an Interview root and its examinees: `path` is the task checkout and `name` the
 *  named place's. */
export type RunPlace = (WorkspaceConfig & { reads: WorkspaceConfig[]; namedPlace?: never }) | TaskCheckoutPlace;

/** task の checkout で走る場所(ADR 0356 決定1)。どの type でも閉包を全部持つ複製で、名前の場所の objects を借りない(ADR 0411 決定1)。 */
export type TaskCheckoutPlace = WorkspaceConfig & { reads: WorkspaceConfig[]; namedPlace: WorkspaceConfig };

function isTaskCheckout(place: WorkspaceConfig): place is TaskCheckoutPlace {
  return (place as Partial<TaskCheckoutPlace>).namedPlace !== undefined;
}

/** worker の形で走る process は全部 task の checkout で走る(ADR 0356 決定1)—— 名前の場所に当てる門・解放・写しは無い。 */
function assertTaskCheckout(place: WorkspaceConfig, taskId: string): asserts place is TaskCheckoutPlace {
  if (!isTaskCheckout(place)) throw new Error(`task ${taskId} does not run in a task checkout (${place.path})`);
}

/** 盤面が repo の間で撃つ fetch の共通の旗: FETCH_HEAD に在り処を残さず、submodule を辿らず、auto-gc を撃たない(ADR 0276 決定1 / ADR 0356 決定5)。 */
const FETCH_FLAGS = ["--quiet", "--no-auto-gc", "--no-write-fetch-head", "--no-recurse-submodules"] as const;

export { protectedBranch, protectedBranchRef, taskBranch, taskBranchExists } from "./pickup-predicates.js";

/** ADR 0018: the base directory a workspace entry's path derives from when
 *  the entry omits `path`. `configured` is `TIDEPOOL_WORKSPACES_DIR` as read
 *  by the caller (env access stays at the board's config edge, not here) —
 *  absent → `~/tidepool-workspaces`, the development machine's default. A
 *  production host sets it (see the deploy-pi skill); ADR 0082 決定4 keeps the
 *  value that host uses out of here, since a source comment asserting a
 *  deployment fact goes silently false the moment the deployment changes. */
export function resolveWorkspacesBaseDir(configured: string | undefined): string {
  return configured ?? join(homedir(), "tidepool-workspaces");
}

/** ADR 0082 決定2: where the base dir above came from. The path alone cannot
 *  tell "a host that meant this" from "a host that set nothing" — the
 *  registration gate shows both, so the same env value answers both questions
 *  here rather than growing a second spelling of `??` at the display end. */
export type WorkspacesBaseDirSource = "configured" | "default";

export function workspacesBaseDirSource(configured: string | undefined): WorkspacesBaseDirSource {
  return configured === undefined ? "default" : "configured";
}

/** A task's `workspace` (or the board's default) names a workspace absent
 *  from the registry — registry drift (issue #26). */
export class UnknownWorkspaceError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "notFound";
  static readonly [FAILURE_FAMILY]: FailureFamily = "drift";
  /** `registry`: 名前を引いた registry —— B9 の文が削除の扉の commit を探す先(ADR 0401 決定5)。 */
  constructor(public readonly workspaceName: string, public readonly registry?: Pick<RegistrySource, "dir" | "mode">) {
    super(`unknown workspace: ${workspaceName}`);
  }
}

/** An Interview task's place (its room, or an examinee's own checkout) has no opened event: the board never got as far as making it. */
export class PlaceNotOpenError extends Error {}

/** ADR 0009: the workspace name is resolved fresh against the registry.
 *  ADR 0372 決定1: callers pass the column or the name derived from an ancestor.
 *  Null means both are empty, so the board's default applies. `workspacesBaseDir`
 *  is `resolveWorkspacesBaseDir`'s output, threaded in rather than read from
 *  env here (ADR 0018) — this stays a pure function of its arguments. */
export function resolveExecutionWorkspace(
  registry: Registry,
  defaultWorkspaceName: string,
  taskWorkspace: string | null,
  workspacesBaseDir: string,
): WorkspaceConfig {
  const name = taskWorkspace ?? defaultWorkspaceName;
  const entry = ownEntry(registry.workspaces, name);
  if (!entry) throw new UnknownWorkspaceError(name, registry.source);
  // the "main" default lives solely in protectedBranch — entry.branch passes
  // through as-is (possibly absent) rather than getting normalized here too
  const path = entryCheckoutPath(entry, name, workspacesBaseDir);
  return {
    name,
    path,
    branch: entry.branch,
    repo: entry.repo,
    head_repo: entry.head_repo,
    review_allowed_commands: entry.review_allowed_commands,
    allowed_domains: entry.allowed_domains,
    web_fetch_any_site: entry.web_fetch_any_site,
    accepted_third_party_servers: entry.accepted_third_party_servers,
    human_merge_paths: entry.human_merge_paths,
    instruction_paths: entry.instruction_paths,
    issue_state_labels: entry.issue_state_labels,
    items_to_answer: entry.items_to_answer,
    tree_context: entry.tree_context,
    pr_body: entry.pr_body,
    registry_commit: registry.commit,
  };
}

/** ADR 0329: repo を作ってから開いた event を残す。event の無い番地に何か在れば採用しない(`claimEmptyRoomDirectory`)。記録済みの面接室は作り直さない —— 作り直すのは `run with an empty room` だけ(ADR 0373 決定11)。 */
export function openInterviewRoom(db: Db, root: Task, workspacesBaseDir: string, now: Date): void {
  const recorded = recordedPlace(db, root.id);
  if (recorded && !recorded.hasRepository) throw new NamedPlaceSideError(gonePlaceReason(root.id, recorded.path));
  let path = recorded?.path;
  if (path === undefined) {
    const at = conventionCheckoutPath(root.id, workspacesBaseDir);
    path = namedPlaceDiskStep(at, () => {
      claimEmptyRoomDirectory(root.id, at);
      return realpathSync(at);
    });
    initRoom(path);
    appendEvent(db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "interview_room_opened", path }, at: now });
  }
}

/** 面接室の repo を作る —— 最初の開きと `run with an empty room` が同じ形で作る。branch は明示する(素の `git init` は VM と Pi で `master`)。 */
function initRoom(path: string): void {
  git(path, "init", "--quiet", "--initial-branch=main");
  // 受験者の履歴に載るので、盤面の語を持たない件名(ADR 0273 決定1)
  git(path, "commit", "--quiet", "--allow-empty", "-m", "Initial commit");
}

/** ADR 0373 決定11: `run with an empty room` —— 面接室の基準の行と sparse の pin を消してから、最初の開きと同じに作り直す。行が無いので
 *  作り直しは口を通らず、次の pickup が最初の撮りをする(ADR 0351 決定2)。開いた event は元のまま在り処を指す。 */
export function recreateEmptyRoom(db: Db, room: WorkspaceConfig): void {
  dropWorkspaceState(db, room.name);
  // ADR 0329 決定2 の Status 追記: 開いた event の無い面接室は次の pickup が開く —— ここで作った repo は記録が無く、その pickup が採用せずに止まる
  if (!recordedPlace(db, room.name)) return;
  mkdirSync(room.path, { recursive: true });
  initRoom(room.path);
}

/** 在り処が残った面接室を走る場所として(ADR 0273 決定1・8)。名前は root の id で、quarantine・封じ込めの組・ref の基準はこの名前で立つ。 */
export function recordedInterviewRoom(db: Db, rootId: string): WorkspaceConfig | undefined {
  const path = interviewRoomPath(db, rootId);
  return path === undefined ? undefined : { name: rootId, path };
}

/** ADR 0433 決定5: host の失敗(disk が満ちた git を含む)は段の型(名前の場所の側)に包み直さず、そのまま段ごとの host の線へ
 *  届ける —— 包む手は `hostFailure(cause) ?? 包んだ型` と書く(pickup の門の包みは表に訊く、`PickupGateError.of`)。 */
const hostFailure = (cause: unknown): CheckoutHostError | undefined => (cause instanceof CheckoutHostError ? cause : undefined);

/** pickup の門(ADR 0329 追記 決定7・8): task が開く場所すべてを、走る場所を開く**前**に種類付きで列挙し、種類ごとの一覧を撃つ。
 *  集合は停止の門(tasks.ts の `openedPlaceNamesSql`)が数える名前に含まれる(停止の門は受験者の `workspace` 列の実環境も数える、
 *  ADR 0368 決定3)—— 受験者は面接室(fetch 元、ADR 0356 決定1)、root は
 *  `workspace` 列の実環境と読む面接室と自分の面接室、root 配下の review は実環境と読む面接室、他は実環境。番地は記録があれば event の綴り、
 *  無ければ規約の番地。面接室には場所の項とこの task の (task, 面接室) の項を撃つ(ADR 0329 決定4 の Status 追記)。
 *  読む面接室は記録されたものだけなので、面接室の一覧は記録分岐だけを通る。root 自身の面接室は最後に撃つ —— 未記録なら
 *  作る分岐の `mkdir -p` が走るので、読む場所が落ちた root は自分の面接室を作らずに止まる。一覧の組み立ても撃つのと同じ場所の失敗として、
 *  最初に落ちた場所で `PickupGateError` を投げる(根の記録と宣言の食い違いは素の `DeclaredRepoMismatchError`、ADR 0399 決定5)。 */
export async function pickupGate(db: Db, workspace: WorkspaceConfig, task: Task, workspacesBaseDir: string, now: () => Date, boardState?: BoardState, live?: () => boolean) {
  workspace = withRememberedRepoCheck(db, workspace, now);
  // ADR 0386 決定4: 面接室の項は解除の門・本文と同じ並び —— 受験者の (task, 面接室) の項だけは場所の項より先
  const room = (rootId: string) => ({
    ...roomPlace(db, rootId, workspacesBaseDir),
    predicates: () => roomPredicatesInOrder(db, rootId, [task], workspacesBaseDir, boardState),
  });
  const real = { ...workspace, predicates: () => checkoutPickupPredicates(workspace, boardState) };
  const reads = roomsReadBy(db, task).map((read) => room(read.name));
  const rootId = interviewRootIdOf(db, task);
  const places =
    rootId === undefined
      ? [real, ...reads]
      : task.type === "interview"
        ? [real, ...reads, room(rootId)]
        : [room(rootId)];
  const checks = [];
  for (const { predicates, ...place } of places) {
    if (live?.() === false) return checks;
    try {
      const list = predicates();
      fireBeforeOpenPredicates(place, list, live);
      checks.push({ place, predicates: list });
    } catch (err) {
      if (err instanceof PickupGateError) throw err;
      throw PickupGateError.of(place, err);
    }
  }
  return checks;
}

/** spec #3273 の受理の順の前半(ADR 0329 決定14): 名前に掛かる前半の項 → 名前の場所の clean(`clean` のとき)。workspace の Quarantine の
 *  受理が掛ける。 */
export async function checkAcceptanceFirstHalf(db: Db, place: WorkspaceConfig, predicates: PickupPredicate[], clean: boolean): Promise<void> {
  fireBeforeOpenPredicates(place, predicates);
  if (clean) verifyWorkspaceClean(db, place);
}

/** 開く前の項は同期で撃てる —— 同期の呼び手(着地の最初の撮り、ADR 0399 決定7)も await を挟まずに pickup と同じ項を撃つ。 */
export function fireBeforeOpenPredicates(place: WorkspaceConfig, predicates: PickupPredicate[], live?: () => boolean): void {
  for (const predicate of predicates) {
    if (live?.() === false) return;
    if (predicate.phase !== "before-open") continue;
    try {
      predicate.check();
    } catch (err) {
      throw PickupGateError.of(place, err, predicate.describe);
    }
  }
}

/** ADR 0329 決定10・14: 同じ項を pickup と解除で撃ち、token の鮮度だけは呼び手が決める。後半の書き込みは口(ADR 0351 決定3)で、
 *  鍵は項の場所の名前。 */
export async function firePickupPredicates(
  db: Db,
  place: WorkspaceConfig,
  predicates: PickupPredicate[],
  phase: PickupPredicate["phase"],
  board: PickupPrep & { fresh?: boolean; now: () => Date },
): Promise<void> {
  if (phase === "before-open") return fireBeforeOpenPredicates(place, predicates, board.live);
  const fire: PlaceFire = {
    fetch: async (target) => {
      target = withRememberedRepoCheck(db, target, board.now);
      await ensureWorkspaceToken(target, board.githubAuth, { fresh: board.fresh });
      if (board.live?.() === false) return;
      if (isRemoteBacked(target)) fetchProtectedCopy(db, target, board.githubAuth, { taskId: null, at: board.now() });
    },
    park: (target) => parkOnProtectedBranch(db, withRememberedRepoCheck(db, target, board.now), { taskId: null, at: board.now() }),
  };
  for (const predicate of predicates) {
    if (board.live?.() === false) return;
    if (predicate.phase !== "after-open") continue;
    try {
      await predicate.check(fire);
    } catch (err) {
      throw PickupGateError.of(predicate.place, err, predicate.describe);
    }
  }
}

/** task が読みだけ開く面接室(ADR 0273 決定4・9): root は開ける面接室、review の親を review の鎖で辿って Interview の root に着く
 *  review(監査、root や監査の行への異議の RCA、人間登録の review 子)は root の面接室と開ける面接室。どれも記録された在り処。 */
function roomsReadBy(db: Db, task: Pick<Task, "id" | "type" | "interview_target_id" | "parent_id">): WorkspaceConfig[] {
  const rootId = interviewRootIdOf(db, task);
  if (rootId !== undefined) return task.type === "interview" ? readableInterviewRooms(db, rootId) : [];
  let parent = task.type === "review" && task.parent_id !== null ? getTask(db, task.parent_id) : undefined;
  while (parent?.type === "review" && parent.parent_id !== null) parent = getTask(db, parent.parent_id);
  if (parent?.type !== "interview") return [];
  const room = recordedInterviewRoom(db, parent.id);
  return [...(room ? [room] : []), ...readableInterviewRooms(db, parent.id)];
}

/** task が走る場所(ADR 0356 決定1): この session の task の checkout。名前の場所は task の workspace、interview の root と受験者は
 *  面接室(名前は root id —— quarantine と封じ込めの組の単位、ADR 0273 決定8 / ADR 0276 決定3)。許可ドメインと層は呼び手が
 *  実環境の `workspace` から読み、root は実環境と開ける面接室を読みだけ開く。付帯子の review は親の読みの面を継ぐ(ADR 0273 決定4)
 *  —— root 配下の review は実環境で走り root の面接室と開ける面接室を読みだけ開く。読む面接室は面接室の path でなく、pickup が開いた
 *  event に記録したこの session の読み専用の checkout(ADR 0361 決定1)で、名前は面接室の root id のまま。開く前の対(開く場所の列挙)は
 *  `pickupGate`、それが通った後に走る場所が開くので、ここは開いた後しか返せない。 */
export function taskRunPlace(db: Db, task: Pick<Task, "id" | "type" | "interview_target_id" | "parent_id" | "workspace">, workspace: WorkspaceConfig): TaskCheckoutPlace {
  const place = taskRunPlaceForBoard(db, task, () => workspace);
  // ADR 0426 決定2: root の sandbox は実環境の読み専用の checkout を開く。
  const real = task.type === "interview" && sessionRealEnvironmentCheckout(db, task.id);
  return real ? { ...place, reads: [real, ...place.reads] } : place;
}

/** 盤面の門(完了の門・`pose_probe`)と後始末が当たる走る場所(ADR 0363 決定1〜3 の Status 追記): 実環境を解くのは名前の場所が
 *  task の workspace の task だけで、`resolve` はそのときだけ呼ぶ(drift の `UnknownWorkspaceError` は呼び手へ)。spawn の sandbox
 *  の読み(root の実環境)は足さない —— それは `taskRunPlace`。Interview の root と受験者の名前の場所は記録にある面接室なので
 *  `resolve` に依らず、undefined を返さない(面接室か task の checkout が開いていなければ `PlaceNotOpenError`)。それ以外で
 *  `resolve` が無ければ undefined(ADR 0084 決定2)。 */
export function taskRunPlaceForBoard(db: Db, task: Pick<Task, "id" | "type" | "interview_target_id" | "parent_id" | "workspace">, resolve: WorkspaceResolver): TaskCheckoutPlace;
export function taskRunPlaceForBoard(
  db: Db,
  task: Pick<Task, "id" | "type" | "interview_target_id" | "parent_id" | "workspace">,
  resolve: WorkspaceResolver | undefined,
): TaskCheckoutPlace | undefined;
export function taskRunPlaceForBoard(
  db: Db,
  task: Pick<Task, "id" | "type" | "interview_target_id" | "parent_id" | "workspace">,
  resolve: WorkspaceResolver | undefined,
): TaskCheckoutPlace | undefined {
  const room = interviewRoomOf(db, task);
  const named = room ?? resolve?.(task.workspace);
  if (!named) return undefined;
  const path = taskCheckoutPath(db, task.id);
  if (path === undefined) throw new PlaceNotOpenError(`the task checkout of ${task.id} is not open`);
  return { ...named, path, reads: sessionReadCheckouts(db, task.id).map(inRealSpelling), namedPlace: named };
}

/** task の checkout を作り、解放で着ける名前の場所(ADR 0356 決定1): task の workspace、interview の root と受験者は面接室。 */
export function taskNamedPlace(db: Db, task: Pick<Task, "id" | "type" | "interview_target_id">, workspace: WorkspaceConfig): WorkspaceConfig {
  return interviewRoomOf(db, task) ?? workspace;
}

/** Interview の root と受験者の名前の場所 —— 記録された面接室。他の task は undefined。 */
function interviewRoomOf(db: Db, task: Pick<Task, "id" | "type" | "interview_target_id">): WorkspaceConfig | undefined {
  const rootId = interviewRootIdOf(db, task);
  if (rootId === undefined) return undefined;
  const room = recordedInterviewRoom(db, rootId);
  if (!room) throw new PlaceNotOpenError(`the interview room of ${rootId} is not open`);
  return room;
}

/** 読む場所を実体の綴りで —— sandbox の読みの path と cwd・root に渡す在り処が同じ綴りになる(issue #1954)。 */
const inRealSpelling = (place: WorkspaceConfig): WorkspaceConfig => ({ ...place, path: safeRealpath(place.path) });

/** 名前の場所の objects の実体の綴り。借りる先は盤面所有の写しだけ —— 作業台の tip の検証後の写し(ADR 0411 決定2)、運んだ後の確かめの
 *  使い捨ての repo、出題の写しの検証後の写しと、ref が tip より先にある解放の WIP の検証後の写し(どちらも stage の後、ADR 0412 決定2)。symlink を解くのは、alternates と確かめが張る loose の dir への
 *  symlink を登録の綴りの link に依らせないため —— sandbox の読みの path と綴りを揃える理由(ADR 0356 決定2)は ADR 0411 決定1 で無くなった。
 *  引けなければ git の道具の失敗か名前の場所の側の失敗、disk が満ちていれば host の失敗になる。 */
function namedObjects(named: WorkspaceConfig, readGit = git): string {
  const objects = readGit(named.path, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  return namedPlaceDiskStep(named.path, () => realpathSync(objects));
}

/** ADR 0411 決定1: sandbox は名前の場所の objects を開かない —— task の checkout は閉包を全部持つ。 */
export function runPlaceReadPaths(place: RunPlace): string[] {
  return place.reads.map((read) => read.path);
}

/** 盤面が作る checkout の番地(ADR 0356 決定2 / ADR 0361 決定1): 番地と、解放が消す空になった親の段数を1か所で持つ。基点は2つ —— worker の形の
 *  process が使うもの(task・read・realEnvironment・containmentCheck)は worker の区画の家の領域 `area`(ADR 0477 決定4)、人間の作業台は workspaces の
 *  基点 `base`(ADR 0018)。 */
const CHECKOUT_LAYOUT = {
  /** 家の領域 / 鍵(task id、root は `<id>.checkout`)/ pickup の event id */
  task: { at: (area: string, key: string, pickup: number) => join(area, key, String(pickup)), parents: 1 },
  /** 家の領域 / `<task id>.reads` / pickup の event id / 読む面接室の名前(root id) */
  read: { at: (area: string, taskId: string, pickup: number, rootId: string) => join(area, `${taskId}.reads`, String(pickup), rootId), parents: 2 },
  /** ADR 0426 決定2: 実環境の名前は面接室の root id と別の名前空間。 */
  realEnvironment: { at: (area: string, taskId: string, pickup: number) => join(area, `${taskId}.real-environment`, String(pickup)), parents: 1 },
  /** 基点 / `@workbench` / (書く先, 運ばれる側) の葉(ADR 0382 決定1、番地の不変条件は `workbenchPath`)。保護ブランチの葉は workspace を持つ。
   *  運ばれる側の無い鍵は人間自身の内容の作業台(ADR 0382 決定4) */
  workbench: {
    at: (base: string, named: WorkspaceConfig, target: string, carried?: string) =>
      workbenchPath(base, target === protectedBranch(named) ? { workspace: named.name } : { task: taskIdOfBranch(target) }, carried),
    parents: 1,
  },
  /** 家の領域 / `@containment-check` / 検査ごとの id(ADR 0379 決定2)。`@` は workspace の名前にも task id にも無いので、workspace・面接室・task の
   *  checkout・読み専用の checkout・作業台のどの番地にもならず、どの worker の sandbox も開かない。spawn の2段目は in-flight の鍵の外で走るので検査ごとに別の番地 */
  containmentCheck: { at: (area: string) => join(area, "@containment-check", randomUUID()), parents: 1 },
} as const;

export { CheckoutHostError } from "./git.js";
export { NamedPlaceSideError };

type CreatedCheckout = { at: string; parents: number };

/** pickup が作る checkout の番地を新しく作り、作れた番地だけを後始末の一覧 `created` に積む(ADR 0361 決定1 / ADR 0426 決定2)—— 既に在る番地は
 *  開かず、消さない。番地の鍵の event id は1つの db の歴史の中でしか一意でなく、db を戻すと残った checkout と重なりうる。基点の symlink は解き、
 *  盤面が足した `parents` 段は directory であることを確かめる(symlink の先の別の場所を開かない)。返すのは実体の綴り。 */
function createCheckoutAddress(at: string, parents: number, description: string, created: CreatedCheckout[]): string {
  try {
    const steps = at.split("/");
    const added = steps.splice(-1 - parents);
    const base = steps.join("/");
    mkdirSync(base, { recursive: true });
    let path = realpathSync(base);
    for (const step of added.slice(0, -1)) {
      path = join(path, step);
      mkdirSync(path, { recursive: true });
      if (!lstatSync(path).isDirectory()) throw new Error(`${path} must be a directory and may not be a symbolic link`);
    }
    path = join(path, basename(at));
    mkdirSync(path);
    created.push({ at: path, parents });
    return path;
  } catch (cause) {
    throw new CheckoutHostError(`${description} cannot be created: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** ADR 0356 決定2: 番地 `at` に自分の git directory を空の template から作り、`from`(既定は名前の場所)の `source`(ref の名前か sha)を
 *  ローカルの `branch` へ fetch して checkout する。ADR 0481 決定6 の取り置きは `refspecs` で一緒に引く。
 *  名前の場所の objects は借りない複製で、引いたものの閉包を全部持つ(ADR 0411 決定1・2・7)。`config` は init の直後に置く git config(作業台の `receive.denyCurrentBranch=updateInstead`、
 *  ADR 0371 決定9)。番地を作れないのは host 側の失敗(`description` が文の主語)。fetch の失敗は `fetchFailure` が包み(無ければ素のまま)、
 *  tree の展開の失敗は `treeFailure` が包む(無ければ素のまま)。返すのは実体の綴りの在り処。 */
function makeCheckout({ at, named, from = named.path, source, branch, refspecs = [], description, config = {}, fetchFailure, treeFailure }: {
  at: string;
  named: WorkspaceConfig;
  from?: string;
  source: string;
  branch: string;
  refspecs?: readonly string[];
  description: string;
  config?: Record<string, string>;
  fetchFailure?: (cause: unknown) => unknown;
  treeFailure?: (cause: unknown) => unknown;
}): string {
  let path: string;
  try {
    mkdirSync(at, { recursive: true });
    path = realpathSync(at);
    git(path, "init", "--quiet", "--template=", "--initial-branch=main");
    for (const [key, value] of Object.entries(config)) git(path, "config", key, value);
  } catch (cause) {
    throw new CheckoutHostError(`${description} cannot be created: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  // reflog にも名前の場所の在り処を残さない —— 受験者に面接室の在り処(root id)を運ばない(ADR 0276 決定1)。
  // `branch` が未生の main(init の current branch)でも fetch できるよう --update-head-ok
  // ADR 0364 決定2・3: 盤面所有の写しから読む人間の byte は `fetchFromBoardCopy` と同じく有界
  const boundedOnBoardCopy = from === named.path ? git : workerRepoGit;
  // ADR 0411 決定1・5: 複製は閉包の全部を受け取る —— 完了の門と同じ strict な fsck(warning も拒む)を受け取るときに当て、門で checkout の故障に
  // なる object を名前の場所の側で止める
  // ADR 0481 決定10: tag を追わない —— 注釈付き tag の object は tip から辿れず、ブランチ外の作業として当たる
  try {
    boundedOnBoardCopy(path, "-c", "core.logAllRefUpdates=false", ...STRICT_FETCH, "fetch", ...FETCH_FLAGS, "--no-tags", "--update-head-ok", from, `${source}:refs/heads/${branch}`, ...refspecs);
  } catch (cause) {
    throw fetchFailure ? fetchFailure(cause) : cause;
  }
  try {
    git(path, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
    boundedOnBoardCopy(path, "read-tree", "-u", "--reset", "HEAD");
  } catch (cause) {
    throw treeFailure ? treeFailure(cause) : cause;
  }
  return path;
}

/** ADR 0411 決定1・5 と追記: 名前の場所から閉包を受け取る fetch の strict な検査(fsck の warning も拒む)—— 完了の門と同じ検査を受け取るときに当てる。 */
const STRICT_FETCH = ["-c", "fetch.fsckObjects=true"] as const;

/** ADR 0411 決定3・5: 名前の場所の `what`(branch の名前)の閉包を受け取れない —— 名前の場所の側の拒否。`made` は作れなかったもの。shallow は
 *  その文のまま(`git fetch --unshallow` を言う)。 */
const namedClosureUnreadable = (named: WorkspaceConfig, what: string, made: string, cause: unknown) =>
  hostFailure(cause) ??
  new NamedPlaceFetchError(
    `workspace ${named.name}: ${cause instanceof ShallowRepositoryError ? cause.message : `${what} in the named workspace does not read whole, so the board cannot make ${made} from it: ${gitFailureText(cause)}`}`,
    { cause },
  );

/** 検査の間だけ disk にある checkout。`remove` は検査のどの出口でも呼ぶ。 */
export type ThrowawayCheckout = { path: string; remove: () => void };

/** ADR 0379 決定2: 封じ込めの検査が列挙させる使い捨ての checkout —— task の checkout と同じ作り手で、同じ区画の下に、閉包を全部持つ複製で
 *  作る(ADR 0411 決定7)。名前の場所には何も書かない。`from` は `source` を引く repo(既定は名前の場所)。作れなければ作りかけを残さず投げる ——
 *  名前の場所にある `source` の閉包を受け取れない fetch は名前の場所の側(ADR 0411 追記、pickup と同じ)。名前の場所に無い `source` は型を持たない ——
 *  呼び手の段を今どおり spawn の失敗にする。読めない `source` は「無い」と読まず、名指して投げる(ADR 0427 決定1)。この checkout に撃つ git の失敗は写しの host の失敗(ADR 0433 決定3)。 */
function openThrowawayCheckout(named: WorkspaceConfig, area: string, source: string, from?: string): ThrowawayCheckout {
  const at = CHECKOUT_LAYOUT.containmentCheck.at(area);
  const remove = () => removeBoardCheckout(at, CHECKOUT_LAYOUT.containmentCheck.parents);
  const branch = protectedBranch(named);
  const description = `the throwaway checkout of ${branch}`;
  try {
    const untyped = (cause: unknown) => (cause instanceof GitToolError ? new Error(cause.message, { cause }) : cause);
    const fetchFailure = (cause: unknown) =>
      refsOrAbsent(named.path, [source]).get(source) !== "" ? namedClosureUnreadable(named, branch, description, cause) : untyped(cause);
    const treeFailure = (cause: unknown) =>
      cause instanceof GitToolError ? new CheckoutHostError(`${description} cannot be created: ${cause.message}`, { cause }) : cause;
    return { path: makeCheckout({ at, named, from, source, branch, description, treeFailure, ...(from === undefined && { fetchFailure }) }), remove };
  } catch (err) {
    try {
      remove();
    } catch (left) {
      settleFailure("quietHand", left, QUIETLY); // 作れなかった理由を消さない
    }
    throw err;
  }
}

/** ADR 0521 決定2: task の無い検査(版上げの適合試験)の worker の形の走行の checkout になる空の dir —— task の checkout と同じ番地に作り、path の形と長さで
 *  床の答えを変えない。鍵は task id と同じ形の使い捨ての id で、盤面の記録には載らない。pickup の event id は5桁に置く(番地の長さを左右するのはその桁数だけ)。 */
export function openPlaceholderTaskCheckout(area: string): ThrowawayCheckout {
  const at = CHECKOUT_LAYOUT.task.at(area, randomUUID(), 10_000);
  mkdirSync(at, { recursive: true });
  return { path: realpathSync(at), remove: () => removeBoardCheckout(at, CHECKOUT_LAYOUT.task.parents) };
}

/** 開いた使い捨ての checkout を `use` に渡し、どの出口でも消す。 */
async function inThrowawayCheckout<T>({ path, remove }: ThrowawayCheckout, use: (path: string) => Promise<T>): Promise<T> {
  try {
    return await use(path);
  } finally {
    remove();
  }
}

/** ADR 0379 決定1〜3: 保護ブランチの tip の使い捨ての checkout で `use` を走らせる。 */
export const withProtectedTipCheckout = <T>(named: WorkspaceConfig, area: string, use: (path: string) => Promise<T>): Promise<T> =>
  inThrowawayCheckout(openThrowawayCheckout(named, area, exactProtectedBranchRef(named)), use);

/** この文は受験者の history にも載るので、Interview の task だとは言わない(ADR 0263 決定2)。 */
function assertNoPermittedSkillKeyViolation(db: Db, room: WorkspaceConfig, task: Task, harness: Harness, definition: SkillColumns & Pick<AgentDefinition, "skills">): void {
  if (definition.skills.length === 0) return;
  const violations = permittedSkillKeyViolations(room.path, roomForkSource(db, room, task), harness, definition);
  if (violations.length === 0) return;
  throw new Error(
    "the version of the files this task starts from has skills that the agent's `skills` allows, but their frontmatter has keys the board does not allow or cannot be read, so the board would not deliver them. " +
      `That version does not change: to run the task, narrow the agent's \`skills\` so that it does not allow them, then retry.${violations.map((violation) => `\n- ${violationText(violation)}`).join("")}`,
  );
}

/** ADR 0448 決定8: 再実行で受験者自身の branch が進んでも、注入は出題の head から読む。
 *  ADR 0536 決定1: 解き手の merge で conflict した skill は、書く先の側の版から届ける。
 *  ADR 0472 決定6: 受験者の agent が許した skill が出題の head で鍵に違反していれば投げ、その task の spawn の失敗になる。 */
export function spawnSkillInjection(
  db: Db,
  place: RunPlace,
  task: Task,
  area: string,
  harness: Harness,
  definition: Parameters<typeof checkoutSkillInjection>[2] & Pick<AgentDefinition, "skills">,
  makeCopyDir?: () => string,
) {
  if (task.interview_target_id !== null) assertNoPermittedSkillKeyViolation(db, place.namedPlace!, task, harness, definition);
  const side = deliveredSkillNames(definition).length > 0 ? conflictedWriteTarget(db, place, task.id) : undefined;
  if (side?.conflicted.some((path) => SKILL_NAME_PLACES.some((dir) => path.startsWith(`${dir}/`)))) {
    return inspectSkillCheckout(place.namedPlace!, area, side.head, (checkout) =>
      checkoutSkillInjection(place.path, harness, definition, makeCopyDir, { checkout, conflicted: side.conflicted }));
  }
  const inject = (checkout: string) => checkoutSkillInjection(checkout, harness, definition, makeCopyDir);
  if (task.interview_target_id === null || (deliveredSkillNames(definition).length === 0 && !skillReferenceNames(definition.systemPrompt).length)) {
    return inject(place.path);
  }
  const room = place.namedPlace!;
  const head = roomForkSource(db, room, task);
  if (requiredRef(place.path, "HEAD", gitWithoutHistoryOverrides) === head) return inject(place.path);
  // 解錠の列の写しも、使い捨ての checkout が消える前にこの中で作る
  return inspectSkillCheckout(room, area, head, inject);
}

function inspectSkillCheckout<T>(workspace: WorkspaceConfig, area: string, source: string, check: (checkout: string) => T): T {
  const checkout = openThrowawayCheckout(workspace, area, source);
  try {
    return check(checkout.path);
  } finally {
    checkout.remove();
  }
}

/** ADR 0448 決定7: 再検査は次の pickup が読む版に当てる。既存のタスクブランチと fork 元は動かさない。 */
export function recheckSkillInjection(
  db: Db,
  workspace: WorkspaceConfig,
  area: string,
  { definition, harnesses }: { definition: SkillColumns; harnesses: readonly Harness[] },
  stopped: Task | undefined,
  now: () => Date,
): void {
  // ADR 0497 決定4: 修理後の検査は解錠の列の名前も読む
  if (deliveredSkillNames(definition).length === 0) return;
  const source = stopped && copySourceBeforeFixing(db, workspace, stopped, now, workspace.name);
  for (const harness of harnesses) {
    try {
      inspectSkillCheckout(workspace, area, source?.source ?? exactProtectedBranchRef(workspace), (checkout) => {
        if (stopped?.type === "review") {
          const plan = reviewInstructionPlan(db, workspace, stopped, checkout, harness);
          if (plan.versions.length > 0) applyInstructionReplacement(checkout, workspace.path, plan);
        }
        assertCheckoutInjectionSkills(checkout, harness, definition);
      });
    } catch (error) {
      if (!(error instanceof MissingInjectionSkillsError)) throw error;
      throw new DomainError(`${error.message} ${skillInjectionRepair(workspace, source?.branch ?? protectedBranch(workspace), error.missing)}`);
    }
  }
}

/** ADR 0356 決定2: pickup ごとに task の checkout を作る。番地は worker の区画の家の領域 + task id + pickup の event id(ADR 0353 と同じ鍵)なので、
 *  前の session が残した checkout は動かさず再利用もしない。どの type でもタスクブランチとその task の取り置き、面接室の外では保護ブランチも引いた複製で、閉包を全部持つ(ADR 0411 決定1 / ADR 0481 決定6 / ADR 0560 決定1・2)
 *  —— Interview の役は兄弟の答案を見ない。閉包が読めない名前の場所では fetch が落ち、呼び手の quarantine へ(ADR 0411 決定5)。root の番地は面接室
 *  (基点 + root id)の外 —— 面接室の内側に checkout を置かない(ADR 0276 決定1)。開いた event は repo ができた後に書く(ADR 0329)。
 *  ADR 0414 決定1・2・6: どの役でも task の checkout と読み専用の checkout を全部作ってから固定(`fixing.fix`)を書き、作れないか固定が
 *  落ちればこの呼び出しが作った checkout を全部消す。 */
function openTaskCheckout(
  db: Db,
  named: WorkspaceConfig,
  task: Task,
  { area, workspacesBaseDir }: { area: string; workspacesBaseDir: string },
  now: Date,
  fixing: { fix: (forkSource: string | undefined) => void; defaultWorkspaceName: string | undefined; realEnvironment: WorkspaceConfig | undefined; checkBeforeFixing?: (checkout: string) => void },
): void {
  const pickup = latestEventOfTask(db, task.id, "task_picked_up");
  if (!pickup) throw new Error(`task ${task.id} has no pickup to key its task checkout`);
  const role = interviewRole(db, task);
  const at = CHECKOUT_LAYOUT.task.at(area, taskCheckoutKey(db, task), pickup.id);
  const branch = taskBranch(task.id);
  const description = `the task checkout of ${task.id}`;
  // 面接室が提供するものの閉包は pickup の門の (task, 面接室) の項が先に確かめている。門の後に面接室から fetch する・tree を展開するのに
  // 落ちたら、この checkout でも下の読み専用の checkout でも、fetch 元の面接室の性質としてその task の項の文で面接室の名前で止まる
  // (ADR 0386 決定3 / ADR 0276 決定3)
  const itemOf = (room: WorkspaceConfig) => taskRoomPickupPredicates(db, [task], room.name, workspacesBaseDir)[0]?.describe;
  // ADR 0414 決定1・2・6: 複製(task の checkout と読み専用の checkout 全部)を先に作り、通ってから固定を書く —— 固定が書く `task/<id>` は
  // checkout が受け取った commit。解けない切る元は番地を作る前に `roomForkSource` の文のまま投げる(決定7)
  const copySource = readBeforeFixing(db, named, task, fixing.defaultWorkspaceName, "before the copy was made", () =>
    role === undefined ? copySourceBeforeFixing(db, named, task, () => now, fixing.defaultWorkspaceName) : roomCopySource(db, named, task));
  const { source, forkSource } = copySource;
  const real = fixing.realEnvironment && restingReadSource(db, fixing.realEnvironment, now);
  const readRooms = roomsReadBy(db, task);
  const created: CreatedCheckout[] = [];
  let path: string;
  let reads: ReadCheckout[];
  let realEnvironment: ReadCheckout | undefined;
  let diff: TaskDiffRecord | undefined;
  let boardRefs: BoardRef[];
  // ADR 0482 決定6: 解き手の pickup は、その時点の書く先と相手側の値を記録し、相手側の閉包も checkout に入れる
  const resolver = resolverMarkOf(db, task.id);
  const resolverValues = resolver && { target: resolverTargetAtPickup(db, named, task, resolver.target), counterpart: requiredRef(named.path, `${resolver.counterpart}^{commit}`) };
  try {
    try {
      // ADR 0481 決定6: 名前の場所にいまある ref だけを fetch する —— 面接室の作り直しでは ref だけが消える。
      boardRefs = listKeptRefs(named, keptWorkRefPrefix(task.id));
      // ADR 0560 決定1・2: 面接室で走る task(root と受験者)には持たせない
      if (role === undefined) boardRefs.push({ ref: PROTECTED_BRANCH_REF, value: requiredRef(named.path, `${exactProtectedBranchRef(named)}^{commit}`) });
      if (resolverValues) boardRefs.push({ ref: RESOLVER_COUNTERPART_REF, value: resolverValues.counterpart });
      const fresh = createCheckoutAddress(at, CHECKOUT_LAYOUT.task.parents, description, created);
      path = makeCheckout({ at: fresh, named, source, branch, description, refspecs: boardRefs.map(({ ref, value }) => `${value}:${ref}`) });
      // ADR 0462 決定2: `.git` は makeCheckout が init したこの checkout だけの dir —— 人間の clone や作業台には届かない。盤面の git は
      // `localGitEnv`(src/git.ts)の `core.hooksPath=/dev/null` で hooks を切ったままなので、盤面の commit には効かない
      try {
        mkdirSync(join(path, ".git", "hooks"), { recursive: true });
        writeFileSync(join(path, ".git", "hooks", "commit-msg"), commitMsgHook(process.execPath), { mode: 0o755 });
        // #4460: sandbox が置く stub(runtime#139 の shadow と settingsDenyWrite の bind、ADR 0360 Status 追記)を worker 自身の
        // git status / add -A から外す。checkout に無い path だけを書く —— 在る path まで外すとそこに足した本物の file が add -A から漏れ、
        // `/` で固定しないと深い同名も隠れる。盤面の検査は盤面の view で読むのでこの exclude は効かない(ADR 0356 決定3)
        const stubs = SANDBOX_STUB_PATHS.filter((stub) => !existsSync(join(path, stub))).map((stub) => `/${stub}\n`).join("");
        mkdirSync(join(path, ".git", "info"), { recursive: true });
        writeFileSync(join(path, ".git", "info", "exclude"), `# tidepool: sandbox stubs (sandbox-runtime#139); a real file here needs git add -f\n${stubs}`);
      } catch (cause) {
        throw new CheckoutHostError(`${description} cannot be created: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
    } catch (err) {
      // 番地を作れないのは host 側の失敗のまま(ADR 0356 決定2)。面接室の外の fetch の失敗は名前の場所の側で、呼び手が今までどおり
      // 名前の場所の Quarantine にする(ADR 0411 決定5 / ADR 0414 決定5)
      throw role === undefined ? err : PickupGateError.of(named, err, itemOf(named));
    }
    // 読み手の出題の head も面接室が提供する答え(ADR 0386 決定1)—— 出題前は無い
    reads = readRooms.map((room) => {
      const read = roomProvisionOf(db, task, room.name);
      const readAt = CHECKOUT_LAYOUT.read.at(area, task.id, pickup.id, room.name);
      return openReadCheckout("read", readAt, room, read && providedRev(room, read), task.id, created, itemOf(room));
    });
    if (real) {
      const realAt = CHECKOUT_LAYOUT.realEnvironment.at(area, task.id, pickup.id);
      realEnvironment = openReadCheckout("realEnvironment", realAt, real.place, real.head, task.id, created, real.describe);
    }
    // ADR 0448 決定1・7: 先に存在を調べるのは保護ブランチから切るときだけ。祖先の変更は spawn の線が先に判じる。
    if (fixing.checkBeforeFixing && forkSource !== undefined && "branch" in copySource && copySource.branch === protectedBranch(named)) {
      fixing.checkBeforeFixing(path);
    }
    diff = resolverValues
      ? writeMergedDiffStart(task, path, [{ value: resolverValues.target, label: RESOLVER_OURS_LABEL }, { value: resolverValues.counterpart, label: RESOLVER_COUNTERPART_REF }])
      : writeTaskDiffStart(db, named, task, path, now, copySource, protectedValueIn(boardRefs));
    if (diff && "start" in diff) boardRefs.push({ ref: TASK_DIFF_START_REF, value: diff.start });
    fixing.fix(forkSource);
    if (resolverValues) startResolverMerge(path);
  } catch (err) {
    // 作りかけも番地で消す(どの checkout も fetch の前に番地を作る)
    for (const copy of created) {
      try {
        removeBoardCheckout(copy.at, copy.parents);
      } catch (left) {
        settleFailure("quietHand", left, QUIETLY); // 作れなかった理由を消さない
      }
    }
    // 複製は元を ref の名前で fetch する —— 照らした後に無くなった ref が、落ちた理由より先に止める
    compareReliedRefs(db, named, task, fixing.defaultWorkspaceName, "before the task branch was fixed");
    throw err;
  }
  appendEvent(db, {
    taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: now,
    payload: {
      kind: "task_checkout_opened", path,
      ...(reads.length > 0 && { reads }),
      ...(realEnvironment && { real_environment: realEnvironment }),
      ...(diff && { task_diff: diff }),
      ...(boardRefs.length > 0 && { board_refs: boardRefs }),
      ...(resolverValues && { resolver_values: resolverValues }),
    },
  });
  // ADR 0508 決定4: 固定の前の読みは書かない(ADR 0414 決定2)—— 固定が通った後に、その読みが引けなかった着地した tip を刻む。固定の
  // transaction に入れないのは、tip が名前の場所で引けないことが固定の成否に依らず真の事実だから(ADR 0405 の外に置く1つ目の種類)
  recordLandedTipsMissing(db, copySource.missingTips, now);
}

/** ADR 0482 決定6: 解き手の pickup が記録する書く先の値 —— 今の値。ただし拾い直しで自分のブランチが今の値を含まなければ、前の pickup が記録した値のまま
 *  (checkout にはその閉包しか無い)。作業中に書く先が進んだ分は完了後の通常の追いつきが受ける(決定6 の終わりの文)—— ADR 0492 決定5 ではそもそも起きない。 */
function resolverTargetAtPickup(db: Db, named: WorkspaceConfig, task: Task, target: string): string {
  const current = requiredRef(named.path, `refs/heads/${target}^{commit}`);
  const previous = latestEventOfTask(db, task.id, "task_checkout_opened")?.payload.resolver_values?.target;
  return previous === undefined || isAncestor(named, current, `refs/heads/${taskBranch(task.id)}`) ? current : previous;
}

/** ADR 0482 決定6 / ADR 0561 決定2: 合わせた始点を、門と同じ定義(`writeMergedStart`)で checkout の objects にも書き、名前で持たせる —— 名前の場所に
 *  書いた commit は checkout に無い。入力は HEAD の祖先か、解き手の checkout に閉包ごと入れた相手側なので、fetch は要らない。 */
function writeMergedDiffStart(task: Task, checkout: string, inputs: readonly DiffStartInput[]): TaskDiffRecord {
  const { start } = writeMergedStart(checkout, inputs);
  git(checkout, "update-ref", TASK_DIFF_START_REF, start);
  return { task: task.id, start, merge: true };
}

/** ADR 0482 決定4・6: 解き手の pickup の入口で、その時点の書く先と相手側の値の merge が clean なら、盤面がその merge で書く先を進め(次の収束が今の道で
 *  push する)、解き手を盤面の名義で cancel して true を返す —— worker の session は始まらない。書く先がすでに相手側を含めば進めずに cancel する。
 *  自分のブランチを持つ解き手(拾い直し)は対象外 —— 途中の解決を門を通さずに書く先へ運ばない。根の解き手は相手側(保護ブランチ)を読む前に引き直す。
 *  ADR 0492 決定2: merge back の解き手の相手側は名前の場所のタスクブランチなので引かず、書く先を進める merge は運ばれる側の merge back として記録する。 */
export async function settleCleanResolverAtPickup(db: Db, named: WorkspaceConfig, task: Task, auth: GitHubAuth | undefined, now: () => Date): Promise<boolean> {
  const mark = resolverMarkOf(db, task.id);
  if (!mark || hasTaskBranch(db, task.id)) return false;
  const root = isRootResolver(db, task.id, exactProtectedBranchRef(named));
  if (root) await refreshProtectedBranch(db, named, auth, now, task.id);
  const ref = `refs/heads/${mark.target}`;
  // ADR 0359 決定2 / ADR 0370 決定1: merge back の解き手の書く先と運ばれる側は、merge back と同じく盤面が比べた値で運ぶ —— 比べた後に動いていれば動いた ref として投げる
  const target = root ? requiredRef(named.path, `${ref}^{commit}`) : comparedValue(db, named, ref, `merge ${shortRef(mark.counterpart)} into it`);
  const counterpart = root
    ? requiredRef(named.path, `${mark.counterpart}^{commit}`)
    : comparedValue(db, named, mark.counterpart, `carry it into ${mark.target}`);
  const merged = isAncestor(named, counterpart, target) ? target : mergeCommit(db, named, target, counterpart, `Merge ${mark.counterpart} into ${mark.target}`);
  if (merged === undefined) return false;
  const cause = root ? { reason: "catch_up" as const, taskId: task.parent_id } : { reason: "merge_back" as const, taskId: taskIdOfBranch(shortRef(mark.counterpart)) };
  if (merged !== target) advanceBranch(db, named, ref, target, merged, { ...cause, at: now() });
  cancelResolverByBoard(db, task.id, { resolver_merged_cleanly: merged }, now());
  return true;
}

/** ADR 0482 決定6: tip がまだ相手側の値を含まなければ、checkout で merge を始めて conflict の印を残す —— 解き手の仕事は進行中の merge を解いて
 *  commit すること。 */
function startResolverMerge(checkout: string): void {
  if (isAncestor({ path: checkout }, RESOLVER_COUNTERPART_REF, "HEAD")) return;
  try {
    git(checkout, ...MARKED_MERGE_CONFIG, "merge", "--quiet", "--no-ff", "--no-commit", RESOLVER_COUNTERPART_REF);
  } catch (err) {
    // 終了 1 は conflict —— 印を残した進行中の merge が、解き手に渡すもの
    if ((err as { status?: number }).status !== 1) throw err;
  }
}

/** ADR 0427 決定1・2・6: 読めなかった ref を取り置きが無いと扱わない。fetch の広告で隠れた ref も名前の場所で列挙する。 */
function listKeptRefs(named: WorkspaceConfig, prefix: string): BoardRef[] {
  return [...refsUnder(named.path, prefix)].map(([ref, value]) => ({ ref, value }));
}

/** checkout が差分を読む task(`read`)。ADR 0457 決定1: work は自分、親を持つ review は修理子がまだ無ければ親。ADR 0468 決定2: RCA と
 *  出題の監査以外の review は、親の無い独立監査も、分解した修理子が完了していればそれを読み、修理子が完了せずに決着していれば読む task は無く、
 *  その修理子だけを返す。親の無い review の初回とほかの役は undefined。 */
function taskReadForDiff(db: Db, task: Task): { read: Task } | { notCompleted: Task } | undefined {
  if (task.type === "work") return { read: task };
  if (!reviewOtherThanRcaOrProbeAudit(db, task)) return undefined;
  // ADR 0468 決定2: 段階と同じ導出 —— 帰り先は問わない(帰り先を失った系譜でも今の読みのまま)。初回・破綻の判断待ちは親を読む
  const { lastRepair: repair, stage } = reviewRepairHistory(db, task.id);
  if (stage === "inspection") return { read: getTask(db, repair!.id)! };
  if (stage === "settled_without_completing") return { notCompleted: getTask(db, repair!.id)! };
  return task.parent_id === null ? undefined : { read: getTask(db, task.parent_id)! };
}

/** 見届けの review が読む、完了した修理子(ADR 0457 決定3)。記録だけで読み、git を当てない。 */
function repairToInspect(db: Db, task: Task): Task | undefined {
  if (task.type !== "review") return undefined;
  const reading = taskReadForDiff(db, task);
  return reading && "read" in reading && reading.read.parent_id === task.id ? reading.read : undefined;
}

/** ADR 0457 決定3: `repairToInspect` のうちブランチを持つもの —— checkout の HEAD はその tip。 */
function inspectedRepair(db: Db, named: WorkspaceConfig, task: Task): Task | undefined {
  const repair = repairToInspect(db, task);
  return repair && taskBranchExists(named, repair.id) ? repair : undefined;
}

/** ADR 0457 決定3: 読む task を持つ checkout に、HEAD に対して取った差分の始点を ref で書き、開いた event の記録を返す。checkout は今作った
 *  盤面の複製で、始点は HEAD の祖先か祖先を合わせたものなので fetch は要らない(ADR 0411 / ADR 0561 決定2)。`landed` はこの pickup が checkout に
 *  持たせた保護ブランチの値で、記録は後に書く。`copy` は checkout を作った元 —— 固定が切る fork 元(`forkSource`)と、
 *  見届けで立った修理子(`inspects`)。 */
function writeTaskDiffStart(db: Db, named: WorkspaceConfig, task: Task, checkout: string, now: Date, copy: Pick<CopySource, "forkSource" | "inspects">, landed: string | undefined): TaskDiffRecord | undefined {
  const reading = taskReadForDiff(db, task);
  if (!reading) return undefined;
  if ("notCompleted" in reading) return { task: reading.notCompleted.id, none: "repair_not_completed" };
  const { read } = reading;
  const head = requiredRef(checkout, "HEAD");
  const repairTip = copy.inspects && { repair_tip: head };
  let start: string | undefined;
  // ADR 0414 決定1: 固定より前に書く —— 初回の pickup の checkout は固定が切る fork 元そのものに立つので、始点は HEAD
  if (read.id === task.id && copy.forkSource !== undefined) start = copy.forkSource;
  else if (!taskBranchExists(named, read.id)) return { task: read.id, none: "no_branch" };
  else {
    const diff = taskDiff(db, named, read, () => now, head, read.id === task.id ? landed : undefined);
    // ADR 0482 決定6: 解き手を読む review も同じ始点 —— 門を通った tip は2つの値を祖先に持つので、checkout に閉包がある
    if (diff.merged) return { ...writeMergedDiffStart(read, checkout, diff.merged.inputs), ...repairTip };
    start = diff.start;
  }
  if (start === undefined) return { task: read.id, ...repairTip, none: "no_shared_history" };
  git(checkout, "update-ref", TASK_DIFF_START_REF, start);
  return { task: read.id, ...repairTip, start };
}

/** ADR 0479 決定3: task の差分の fork 元 —— 完了していれば完了の記録の凍った値、していなければその場で解く。 */
export function diffForkSource(db: Db, named: WorkspaceConfig, task: Task, now: () => Date): string {
  const frozen = task.status === "done" ? latestEventOfTask(db, task.id, "task_completed")?.payload.fork_source : undefined;
  return frozen ?? taskForkSource(db, named, task, now);
}

/** ADR 0561 決定2: task の差分 —— 始点は、盤面が保証した値それぞれと `head` の merge-base を機械的に合わせたもの。値はタスクブランチを切った commit、
 *  fork 元、pickup が記録した保護ブランチの値(`landedValues`)で、履歴を共有しない候補は外し、どれとも共有しなければ undefined。一列に並べばいちばん
 *  新しい1つ、並ばなければ合わせた commit で、`merged` がその入力と conflict を持つ。保護ブランチの値が切った commit の先に無い task では、fork 元と
 *  切った commit が並ばなくても fork 元との merge-base。`ownLanded` は、この task の pickup が今記録しようとしている保護ブランチの値。
 *  返す `forkSource` は `diffForkSource`(完了の記録が凍らせる値)。完了の門・checkout が同じこれを読む(ADR 0479 決定4)。 */
export function taskDiff(
  db: Db, named: WorkspaceConfig, task: Task, now: () => Date, head: string, ownLanded = recordedProtectedValue(db, task.id),
): { forkSource: string; start: string | undefined; merged?: MergedStart } {
  const forkSource = diffForkSource(db, named, task, now);
  const values = resolverInputs(db, named, task.id);
  if (values) return { forkSource, ...writeMergedStart(named.path, values) };
  const read = (cwd: string, ...args: string[]) => git(cwd, "--no-replace-objects", ...args);
  const within = (ancestor: string, descendant: string) => isAncestor(named, ancestor, descendant, read);
  const mergeBase = (candidate: string | undefined) => {
    let base: string | undefined;
    if (candidate !== undefined) gitAnswers(() => (base = read(named.path, "merge-base", candidate, head)));
    return base;
  };
  const fromForkSource = mergeBase(forkSource);
  const fromCut = mergeBase(branchCutShaOf(db, task.id));
  const landed = new Set(landedValues(db, named, task, head, { own: ownLanded, mergeBase, within, ownBases: [fromForkSource, fromCut] }));
  const candidates = [...new Set([fromForkSource, fromCut, ...landed])].filter((value) => value !== undefined);
  const newest = candidates.filter((value) => !candidates.some((other) => other !== value && within(value, other)));
  if (newest.length <= 1) return { forkSource, start: newest[0] };
  // 保護ブランチを取り込んでいない task の始点は今までのまま(#5897 の受け入れ条件)—— ADR 0561 決定2 を素直に読めば fork 元と切った commit を合わせるが、合わせない
  if ([...landed].every((value) => fromCut !== undefined && within(value, fromCut))) return { forkSource, start: fromForkSource };
  const inputs = newest.map((value, i): DiffStartInput => ({
    value,
    label: i === 0 ? RESOLVER_OURS_LABEL : landed.has(value) ? PROTECTED_BRANCH_REF : value,
    ...(landed.has(value) && { protected: true }),
  }));
  return { forkSource, ...writeMergedStart(named.path, inputs) };
}

/** 最新の pickup が checkout に持たせた保護ブランチの値(ADR 0560 決定1)。 */
const recordedProtectedValue = (db: Db, taskId: string): string | undefined => protectedValueIn(latestPickupBoardRefs(db, taskId));
const protectedValueIn = (refs: readonly BoardRef[] | undefined): string | undefined => refs?.find(({ ref }) => ref === PROTECTED_BRANCH_REF)?.value;

/** ADR 0561 決定3・4: 始点に入る保護ブランチの値 —— 自分の pickup が記録した値と `head` の merge-base と、子孫の pickup が記録した値のうち `head` が丸ごと
 *  含むもの。object が名前の場所に無い値は外す。完了した task 自身の commit を含む値(自分が着地した後の保護ブランチ)は、入れると差分が空になるので外す。 */
function landedValues(
  db: Db, named: WorkspaceConfig, task: Task, head: string,
  { own, mergeBase, within, ownBases }: { own: string | undefined; mergeBase: (value: string) => string | undefined; within: (ancestor: string, descendant: string) => boolean; ownBases: Array<string | undefined> },
): string[] {
  const held = (value: string | undefined): value is string => value !== undefined && resolvedCommit(named, value, gitWithoutHistoryOverrides) !== undefined;
  const fromOwn = held(own) ? mergeBase(own) : undefined;
  const done = latestEventOfTask(db, task.id, "task_completed")?.payload.recorded_tip;
  const wrote = held(done) && ![...ownBases, fromOwn].some((base) => base !== undefined && within(done, base));
  const descendants = new Set(
    (db.prepare(`${subtreeSql("@id")} SELECT payload FROM events WHERE kind = 'task_checkout_opened' AND task_id <> @id AND task_id IN (SELECT id FROM subtree) ORDER BY id`)
      .pluck().all({ id: task.id }) as string[]).map((payload) => protectedValueIn((JSON.parse(payload) as { board_refs?: BoardRef[] }).board_refs)),
  );
  return [fromOwn, ...[...descendants].filter((value) => held(value) && within(value, head) && !(wrote && within(done, value)))].filter((value) => value !== undefined);
}

/** ADR 0561 決定3: 解き手の始点の入力 —— 記録した書く先の値と相手側の値だけで、並んでいても合わせる。解き手でなければ undefined。 */
function resolverInputs(db: Db, named: WorkspaceConfig, taskId: string): DiffStartInput[] | undefined {
  const values = resolverValuesOf(db, taskId);
  if (!values) return undefined;
  const landed = isRootResolver(db, taskId, exactProtectedBranchRef(named));
  return [{ value: values.target, label: RESOLVER_OURS_LABEL }, { value: values.counterpart, label: RESOLVER_COUNTERPART_REF, ...(landed && { protected: true }) }];
}

/** 解き手の pickup が記録した書く先と相手側の値(ADR 0482 決定6)—— 解き手でないか、まだ pickup していなければ undefined。 */
export function resolverValuesOf(db: Db, taskId: string): ResolverValues | undefined {
  return resolverMarkOf(db, taskId) && latestEventOfTask(db, taskId, "task_checkout_opened")?.payload.resolver_values;
}

/** 記録した2つの値の機械的な merge の tree と conflict した path。印のラベルは checkout で盤面が打つ `git merge` と同じ名前。`config` は設定の上書き。 */
function resolverMergeTree(repo: string, { target, counterpart }: ResolverValues, config: string[] = []): { tree: string; conflicted: string[] } {
  const { tree, entries } = markedMergeTree(repo, target, { value: counterpart, label: RESOLVER_COUNTERPART_REF }, config);
  return { tree, conflicted: conflictedEntries(entries).map(({ path }) => path) };
}

/** ADR 0531 決定1・2: 起動前の判定が「worker の前にある内容」として読む、盤面が task の checkout に開いた tree の1つの出所。普段は checkout の HEAD の
 *  commit `head`、`head` が相手側を含まない解き手の checkout では、`head` と pickup が記録した相手側の値の merge の結果と、conflict した path。
 *  始点の ref(`TASK_DIFF_START_REF`)は書く先と相手側の merge で、HEAD が進んだ拾い直しでは checkout と違うので使わない。 */
export function openedCheckoutTree(db: Db, named: WorkspaceConfig, taskId: string, head: string): { tree: string; conflicted: string[] } {
  const values = resolverValuesOf(db, taskId);
  if (!values || isAncestor(named, values.counterpart, head)) return { tree: head, conflicted: [] };
  return resolverMergeTree(named.path, { target: head, counterpart: values.counterpart });
}

/** ADR 0536 決定1: 盤面が始めた merge が conflict している解き手の checkout の、書く先の側の版(HEAD の commit)と conflict した path。ほかは undefined。 */
export function conflictedWriteTarget(db: Db, place: RunPlace, taskId: string): { head: string; conflicted: string[] } | undefined {
  if (!resolverValuesOf(db, taskId)) return undefined;
  const head = requiredRef(place.path, "HEAD^{commit}", gitWithoutHistoryOverrides);
  const { conflicted } = openedCheckoutTree(db, place.namedPlace!, taskId, head);
  return conflicted.length > 0 ? { head, conflicted } : undefined;
}

/** 完了の門が拒む entry の判定(`refusedEntries`)の答え: 判じた fork 元と判定、門の順の最初の当たり。当たりが無ければ始点が取れていて、
 *  門の①が読む差分 `judged` を持つ。 */
type EntryJudgement = { forkSource: string; refused: RefusedWork } & ({ refusal: Refusal; judged?: undefined } | { refusal?: undefined; judged: JudgedTip });

const noSharedHistoryWork = (forkSource: string, entries: UnhideableEntry[]) =>
  ({ kind: "no_shared_history" as const, fork_source: forkSource, entries });

/** ADR 0491 決定3: 完了の門が拒む entry の判定 —— 完了の門と門の無い解放が呼ぶ1つ。名前の場所に着いた `tip` を盤面の git で記録だけ読む
 *  (ADR 0357 決定1 / ADR 0360 決定1)。`.claude` の形は tip の tree だけを読み(ADR 0360 決定4 —— 受け継いだ形でも当たる、#4576)、
 *  人間しか書けない path と gitlink は task の差分の始点からの差分で判じる(ADR 0362 決定2 / ADR 0365 決定2 / ADR 0479 決定4)。始点が取れなければ
 *  差分は読まない。fork 元を解けなければ(帰り先の無い系譜)解く手の失敗をそのまま投げる。ADR 0494 決定1 の入れ子の repo は worktree の読みなので
 *  ここでは判じない —— 門が記録の判定の後に読み、解放は取り置きの別の項目として読む(ADR 0494 決定3)。 */
function refusedEntries(db: Db, named: WorkspaceConfig, task: Task, now: () => Date, tip: string): EntryJudgement {
  const shapes = unhideableEntries(named, tip);
  const { forkSource, start, merged } = taskDiff(db, named, task, now, tip);
  if (start === undefined) {
    const refused = noSharedHistoryWork(forkSource, shapes);
    return { forkSource, refused, refusal: refusals(refused)[0] };
  }
  // ADR 0561: 合わせた始点は tip の祖先でない —— merge-base を取らずに始点から tip までを読む
  const judged: JudgedTip = merged ? { base: start, tip, delta: diffTreeEntries(named.path, start, tip), merged } : judgedTip(named, start, tip);
  // 解き手の判定は変えない —— conflict した path を差が無くても数えると、印を残した解決を人間へ託せない(ADR 0482 決定11)
  const taskMerge = merged && !resolverValuesOf(db, task.id) ? merged : undefined;
  const conflicts = new Map(taskMerge?.conflicts.map((conflict) => [conflict.path, conflict]));
  // ADR 0561 決定6: 片側の削除やバイナリの conflict は印が付かず、片側の版が始点に残る
  const differing = new Set(judged.delta.map(({ path }) => path));
  judged.delta = [...judged.delta, ...[...conflicts.keys()].filter((path) => !differing.has(path)).map((path) => ({ path, dstMode: entryAt(named.path, tip, path)?.mode ?? "000000" }))];
  // 印の入った始点は宣言としても skill としても壊れて読める —— 元から壊れていたかは、合わせた値で比べる
  const compared = { ...judged, ...(taskMerge && { before: taskMerge.inputs.map(({ value }) => value) }) };
  const conflicted = (path: string) => (conflicts.has(path) ? { conflict: true as const } : {});
  const gitlinks = new Set([...gitlinkChanges(judged.delta), ...[...conflicts.values()].filter(({ gitlink }) => gitlink).map(({ path }) => path)]);
  const writtenByTask = (paths: string[]) => pathsWrittenByTask(db, named, task, tip, paths);
  const entries: RefusedEntry[] = [
    ...shapes,
    ...humanOnlyPathChanges(judged.delta).map((path) => ({ axis: "human_only" as const, path, ...conflicted(path) })),
    ...[...gitlinks].map((path) => ({ axis: "gitlink" as const, path, ...conflicted(path) })),
    ...ownSkillNameOverlaps(named.path, compared, writtenByTask).map((path) => ({ axis: "skill_name_overlap" as const, path })),
  ];
  // ADR 0498 決定2・3: 節の宣言の壊れは書き手の task に返す —— Interview の root の面接室は出題の時点の検査が受け持つ
  const sections = task.type === "interview" ? undefined : ownWithheldSectionsMismatch(named, compared, writtenByTask);
  if (sections !== undefined) entries.push({ axis: "withheld_sections", path: WORKER_INSTRUCTIONS_PATH, reason: sections });
  const refused: RefusedWork = { kind: "diff", start, ...(taskMerge && { merge: startSides(taskMerge, recordedProtectedValue(db, task.id)) }), entries };
  const [refusal] = refusals(refused);
  return refusal ? { forkSource, refused, refusal } : { forkSource, refused, judged };
}

/** 合わせた始点を worker の checkout の中で解ける名前で言う —— 始点の commit そのものは、その session の checkout に無い。入力は tip の祖先なので、ある。 */
function startSides({ inputs }: MergedStart, ownLanded: string | undefined): StartSides {
  const landed = inputs.filter((input) => input.protected).at(-1)?.value;
  return {
    sides: inputs.map(({ value }) => value),
    lineage: (inputs.find((input) => !input.protected) ?? inputs[0]!).value,
    landed: landed === undefined || landed === ownLanded ? PROTECTED_BRANCH_REF : landed,
  };
}

/** ADR 0482 決定6: 完了の門は、解き手の tip が pickup で記録した2つの値を祖先に持つことを要求する —— 片側を捨てた tip を返させない。門の無い
 *  解放は掛けない(進行中の merge の WIP は相手側を親に持たない)。解き手でなければ undefined。 */
function resolverTipRefusal(db: Db, named: WorkspaceConfig, taskId: string, tip: string): Refusal | undefined {
  const values = resolverValuesOf(db, taskId);
  const missing = values ? [values.target, values.counterpart].filter((value) => !isAncestor(named, value, tip)) : [];
  return missing.length > 0 ? { axis: "lacks_recorded_values", missing } : undefined;
}

/** ADR 0482 決定8: 門が判じた解き手の解決(`judged` —— 始点は記録した2つの値の機械的な merge)に review が要るか。読むのは、機械的な merge が
 *  conflict した path(手を付けずに印を残した path も)と始点から変わった path。同じ merge を diff3 の印でも書き、zdiff3 が外へ出した共通の行を
 *  述語に渡す。内容を null にする規則は述語の入力(`pathsNeedingReview`)が言う。解き手でなければ false。 */
export function resolutionNeedsReview(db: Db, named: WorkspaceConfig, taskId: string, { base: start, tip, delta }: JudgedTip): boolean {
  const values = resolverValuesOf(db, taskId);
  if (!values) return false;
  const untrimmed = resolverMergeTree(named.path, values, ["-c", "merge.conflictStyle=diff3"]);
  const conflicted = new Set(untrimmed.conflicted);
  const paths = new Set([...conflicted, ...delta.map(({ path }) => path)]);
  const text = (entry: ReturnType<typeof entryAt>) => {
    if (entry?.type !== "blob" || !["100644", "100755"].includes(entry.mode)) return null;
    const content = gitTextWithoutHistoryOverrides(named.path, "cat-file", "blob", entry.sha);
    return /[\0\uFFFD]/.test(content) ? null : content;
  };
  return pathsNeedingReview([...paths].map((path) => {
    const [from, to] = [entryAt(named.path, start, path), entryAt(named.path, tip, path)];
    const modeChanged = from !== undefined && to !== undefined && from.mode !== to.mode;
    return {
      path,
      conflicted: conflicted.has(path),
      start: modeChanged ? null : text(from),
      tip: modeChanged ? null : text(to),
      untrimmed: conflicted.has(path) ? text(entryAt(named.path, untrimmed.tree, path)) : null,
    };
  })).length > 0;
}

/** ADR 0360 決定4: `tip` の tree の、盤面が settings を隠せない `.claude` の形。 */
const unhideableEntries = (named: WorkspaceConfig, tip: string): UnhideableEntry[] => {
  const { unhideable } = recordedSettingsDisposition(named.path, tip);
  return unhideable ? [{ axis: "unhideable_claude", ...unhideable }] : [];
};

/** ADR 0426 決定1: 追従後の基準で休止位置の値を確かめ、ref が後から動いても同じ commit を fetch する。 */
function restingReadSource(db: Db, place: WorkspaceConfig, now: Date): { place: WorkspaceConfig; head: string; describe: string } {
  const describe = `the protected branch \`${protectedBranch(place)}\` and its whole history can be fetched and checked out from the resting workspace.`;
  try {
    assertNotShallow(place.path);
    const ref = exactProtectedBranchRef(place);
    let revision = ref;
    if (holdsBaseline(db, place.name)) {
      const refs = compareAndFoldBaseline(db, place, "after parking for the Interview checkout", now);
      const value = refs.get(ref) ?? "";
      const target = symrefTarget(value);
      revision = target === undefined ? value : (refs.get(target) ?? "");
      if (!revision) throw new NamedPlaceSideError(`workspace ${place.name}: ${ref} does not resolve at the resting position`);
    }
    const head = requiredRef(place.path, `${revision}^{commit}`, gitWithoutHistoryOverrides);
    return { place, head, describe };
  } catch (err) {
    throw PickupGateError.of(place, err, describe);
  }
}

/** 読み専用の checkout —— 面接室の出題の head(ADR 0361 決定1)か、実環境の休止位置の head(ADR 0426 決定1・2)だけを fetch した複製。
 *  番地を作れないのは host 側の失敗。fetch・展開の失敗は fetch 元の性質として項の文 `describe` で包む(ADR 0386 決定3)。 */
function openReadCheckout(
  kind: "read" | "realEnvironment", at: string, place: WorkspaceConfig, head: string | undefined, taskId: string,
  created: CreatedCheckout[], describe: string | undefined,
): ReadCheckout {
  const real = kind === "realEnvironment";
  const description = `the read checkout of the ${real ? "real environment" : "interview room"} ${place.name} for ${taskId}`;
  const path = createCheckoutAddress(at, CHECKOUT_LAYOUT[kind].parents, description, created);
  try {
    git(path, "init", "--quiet", "--template=", "--initial-branch=main");
  } catch (cause) {
    throw new CheckoutHostError(`${description} cannot be created: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  if (head !== undefined) {
    try {
      // 未生の main へ直接 fetch するので --update-head-ok。reflog にも面接室の在り処を残さない(ADR 0276 決定1 と同じ)
      // ADR 0426 決定1: 実環境の休止位置と閉包だけを運び、tag は追従しない。
      git(path, "-c", "core.logAllRefUpdates=false", ...(real ? STRICT_FETCH : []), "fetch", ...FETCH_FLAGS, ...(real ? ["--no-tags"] : []), "--update-head-ok", place.path, `${head}:refs/heads/main`);
      git(path, "read-tree", "-u", "--reset", "HEAD");
    } catch (err) {
      throw PickupGateError.of(place, err, describe);
    }
  }
  return { name: place.name, path };
}

/** ADR 0365 決定2: 出題の写しの tree が面接室の保護ブランチの head から gitlink を足す・進める —— 文は verb の側で書く。 */
export class RoomCopyGitlinkError extends Error {
  constructor(readonly paths: string[]) {
    super(`the probe's environment adds or advances a submodule (gitlink): ${paths.join(", ")}`);
  }
}

/** ADR 0481 決定4 の Status 追記(#4497): 出題の写しが面接室へ運ぶ前の厳しい検査に落ちた —— `reason` は git の文、文は verb の側で書く。 */
export class RoomCopyStrictError extends Error {
  constructor(readonly reason: string, options?: ErrorOptions) {
    super(`the probe's environment fails the board's strict check: ${reason}`, options);
  }
}

/** ADR 0498 決定3: 出題の写しの tree で worker に届けない節の宣言が合わない —— 直し方の文は verb の側で書く。 */
export class RoomCopyDeclarationError extends Error {
  constructor(reason: string) {
    super(`the probe's environment does not match its declaration in ${WORKER_INSTRUCTIONS_PATH} of the sections withheld from workers: ${reason}`);
  }
}

/** ADR 0492 決定1: merge back の conflict —— 内容の状態で、名前の場所の故障ではない。止めるのは書く先だけで、workspace の Quarantine にしない。
 *  `carried` は運ばれる側の `task/<id>`(ADR 0382 決定1)。 */
class MergeBackConflictError extends Error {
  constructor(readonly carried: string, readonly target: string) {
    super(`${carried} does not merge cleanly into '${target}'.`);
  }
}

/** ADR 0492 決定7: 解き手 `carried` の解決が人間しか書けないものに当たり、盤面が merge back しなかった —— 受け手は作業台と question。 */
class ResolutionForHumanError extends MergeBackConflictError {
  constructor(carried: string, target: string) {
    super(carried, target);
    this.message = `${carried} holds a conflict resolver's merge that only a human writes into '${target}'.`;
  }
}

/** ADR 0364 決定2 / ADR 0411 決定3: 盤面所有の写しから名前の場所へ tip を fetch する段と、検証済みの写しで名前の場所の値と比べる段の失敗 ——
 *  名前の場所の側(解放なら quarantine、verb は資源の停止を登録せず回収する、ADR 0424 決定2・3)。 */
export class NamedPlaceFetchError extends NamedPlaceSideError {}

/** ADR 0411 決定2・3: 作業台の tip の検証を通った写し(名前の場所の objects を借りる、`judgeWorkbench`)で名前の場所の値と比べる手 `compare` を
 *  撃つ —— 終了コードのある git の道具の失敗と読めない ref(ADR 0526 決定1)は名前の場所の側、ほか(上限超過・host の失敗・起動できない git・
 *  型のある失敗)はそのまま。 */
function comparedWithNamedPlace<T>(named: WorkspaceConfig, compare: () => T): T {
  try {
    return compare();
  } catch (cause) {
    // 起動できなかった・cwd が無い git(終了コードが無い)は包まない
    if (!(cause instanceof UnreadableRefError) && !(cause instanceof GitToolError && typeof cause.status === "number")) throw cause;
    throw new NamedPlaceFetchError(`workspace ${named.name}: the board cannot compare the workbench's tip with the named workspace: ${cause.message}`, { cause });
  }
}

/** 読んだ checkout に branch が無い —— 作業台では作りかけ(ADR 0382 決定6)。 */
class BranchMissingError extends CheckoutUnreadableError {}

class BrokenTipError extends CheckoutUnreadableError {
  constructor(read: UntrustedRead, ref: string) {
    super(`${read.noun} at ${read.checkout} cannot be read: ${ref} is not a direct ref`);
  }
}

/** ADR 0243 決定1: 書く前に値を知る。ADR 0364 決定1: tip は `refs/heads/task/<id>`(作業台なら書く先と同じ名前の branch、ADR 0371 決定1・4)の
 *  file、無ければ `packed-refs` の行(worker の `gc` は正当に pack する)—— git に worker の `.git` を開かせない。symref は worker の
 *  repo の故障。読んだ ref も返す —— 呼び手が同じ綴りを作り直さない。 */
function readUntrustedTip(read: UntrustedRead, branch: string): { sha: string; ref: string } {
  const { checkout } = read;
  const ref = `refs/heads/${branch}`;
  let sha: string | undefined;
  try {
    const dotGit = lstatSync(join(checkout, ".git"), { throwIfNoEntry: false });
    if (!dotGit) throw new CheckoutUnreadableError(`${read.noun} at ${checkout} has no git repository`);
    if (!dotGit.isDirectory()) throw unreadable(read, ".git is not a directory");
    // ADR 0364 決定1: packed-refs もリポジトリ定義の一部 —— loose の ref があっても種類を確かめる
    const packed = untrustedEntry(read, ".git/packed-refs", "regular file");
    const parents = ref.split("/").slice(0, -1).map((_, i, parts) => `.git/${parts.slice(0, i + 1).join("/")}`);
    if (parents.every((dir) => untrustedEntry(read, dir, "directory")) && untrustedEntry(read, `.git/${ref}`, "regular file")) {
      sha = findUntrustedLine(read, `.git/${ref}`, (line) => line);
      if (!OID.test(sha ?? "")) throw new BrokenTipError(read, ref);
    } else if (packed) {
      sha = findUntrustedLine(read, ".git/packed-refs", (line) => {
        const [oid, name] = line.split(" ");
        if (name !== ref) return undefined;
        if (OID.test(oid ?? "")) return oid;
        if (read.ofSession) return undefined;
        throw new BrokenTipError(read, ref);
      });
    }
  } catch (cause) {
    throw asUntrustedFailure(read, cause);
  }
  if (!sha) throw new BranchMissingError(`${read.noun} at ${checkout} has no branch ${branch}`);
  return { sha, ref };
}

/** ADR 0481 決定1・2・9: checkout の作業が tip で表せるかを判じる。object が在るかは名前の場所の objects を借りていない自前の写し `own` で
 *  確かめ(借りた写しでは「無い」と「辿れない」が分からない)、無い object を指す起点は読めない(#3826)。到達は tip の閉包だけを持つ検証済みの
 *  写し `verified` が答える —— どちらも refs/replace も grafts も持たないので、replace と grafts は効かない。`verified` が名前の場所を借りる前に撃つ。 */
function judgeBeyondBranch(read: UntrustedRead, { tip, own, verified }: VerifiedTip, boardRefs: readonly BoardRef[], origins?: CheckoutOrigins): { origins: CheckoutOrigins; beyondBranch: BeyondBranchItem[] } {
  try {
    origins ??= readCheckoutOrigins(read, boardRefs);
    const dirShas = ({ head, refs, operations }: GitDirOrigins) => [...(head.sha ? [head.sha] : []), ...refs.values(), ...operations.flatMap(({ shas }) => shas)];
    const shas = [...new Set([...dirShas(origins), ...origins.stash, ...origins.worktrees.flatMap(dirShas)])];
    const [absent] = missingIn(own, shas, read.deadline);
    if (absent !== undefined) throw unreadable(read, `it names the object ${absent}, which its object store does not have`);
    const unreached = missingIn(verified, shas, read.deadline);
    // task の checkout の HEAD の条件: HEAD の commit が tip そのもの —— 同じ commit の別のブランチ名も、tip ちょうどの detached も通る
    return { origins, beyondBranch: beyondBranch(origins, (sha) => !unreached.has(sha), { boardRefs, headOn: (head) => head.sha === tip }) };
  } catch (cause) {
    throw asUntrustedFailure(read, cause);
  }
}

function hostStep<T>(noun: string, step: () => T): T {
  try {
    return step();
  } catch (cause) {
    throw copyHostError(noun, cause);
  }
}

const ZERO_CHUNK = Buffer.alloc(WORKER_FILE_CHUNK);

/** checkout の `rel` の byte を写しの `to` へ。hardlink は inode を worker と共有するので使わない(ADR 0364 決定1)。0 だけの chunk は
 *  書かずに穴にする —— byte は同じで、sparse file が tmp を実体で埋めない(`core.compression=0` の pack は正当に 0 の連なりを持つ)。 */
function copyUntrustedFile(read: UntrustedRead, rel: string, to: string, budget: CopyBudget | undefined): void {
  const out = hostStep(read.noun, () => openSync(to, "wx"));
  try {
    let position = 0;
    readUntrustedFile(read, rel, (chunk) => {
      if (!chunk.equals(ZERO_CHUNK.subarray(0, chunk.length))) {
        budget?.wrote(chunk.length);
        hostStep(read.noun, () => writeSync(out, chunk, 0, chunk.length, position));
      }
      position += chunk.length;
    });
    hostStep(read.noun, () => ftruncateSync(out, position));
  } finally {
    closeSync(out);
  }
}

/** `from` の `objects`(行ごとの object)を `to` の objects/pack に1つの pack にして `to` で `index-pack --strict` し、pack の path(拡張子なし)を返す。 */
function packAndIndex(deadline: number, from: string, to: string, objects: string): string {
  const packBase = join(to, "objects", "pack", "pack");
  const pack = `${packBase}-${workerRepoGitUntil(deadline, from, ["pack-objects", "--quiet", packBase], objects && `${objects}\n`)}`;
  // pack-objects の idx は `from` の loose の名前(worker が付けたもの)を信じる —— 捨てて中身から作り直す
  for (const derived of [".idx", ".rev"]) rmSync(`${pack}${derived}`, { force: true });
  workerRepoGitUntil(deadline, to, ["index-pack", "--strict", `${pack}.pack`]);
  return pack;
}

/** ADR 0481 決定4 と Status 追記(#4497): 盤面が組んで名前の場所へ入れるもの(取り置きの起点と WIP、運ぶ枝の WIP、出題の写しの tree)の1つの
 *  厳しい検査 —— `repo` で `tips` から辿れ `parents` から辿れない object を pack にし、`parents` の閉包を持つ `verified` で `index-pack --strict`
 *  する。空の repo では撃たない: 親の blob を `.gitmodules` へ rename した形が fsck でなく欠けで落ちる。上限は `read` の段のもの、落第と上限超過は
 *  `read` の checkout の故障。 */
function indexStrictly(read: UntrustedRead, repo: string, verified: string, tips: string[], parents: string[]): void {
  const { deadline } = read;
  try {
    packAndIndex(deadline, repo, verified, workerRepoGitUntil(deadline, repo, ["rev-list", "--objects", ...tips, ...(parents.length > 0 ? ["--not", ...parents] : [])]));
  } catch (cause) {
    throw asUntrustedFailure(read, cause);
  }
}

/** 写しに入れる object の file —— loose と `.pack`(`.git/objects` からの相対、ADR 0364 決定1)。 */
function untrustedObjectFiles(read: UntrustedRead, format: string): string[] {
  const looseName = new RegExp(`^[0-9a-f]{${format === "sha256" ? 62 : 38}}$`);
  const at = (dir: string) => join(read.checkout, ".git", "objects", dir);
  if (!untrustedEntry(read, ".git/objects", "directory")) return [];
  const loose = readdirSync(at("")).filter((name) => /^[0-9a-f]{2}$/.test(name)).flatMap((dir) => {
    untrustedEntry(read, `.git/objects/${dir}`, "directory");
    return readdirSync(at(dir)).filter((name) => looseName.test(name)).map((name) => `${dir}/${name}`);
  });
  if (!untrustedEntry(read, ".git/objects/pack", "directory")) return loose;
  return [...loose, ...readdirSync(at("pack")).filter((name) => name.endsWith(".pack")).map((name) => `pack/${name}`)];
}

/** 写して検証する段(ADR 0364 決定1): checkout の loose と `.pack` だけを `raw` へ写し(`.idx` は作り直す、`info/alternates` は辿らない)、
 *  tip の閉包を1つの pack にして `verified` で `index-pack --strict` する —— 欠けは rev-list / pack-objects が、zlib の破損は
 *  pack-objects が、中身と名前の不一致は worker の byte を持たない `verified` の検査が落とす。ref は `verified` にだけ書く。git も file の写しも段の1つの上限の中(決定3)。 */
function copyAndVerifyUntrustedTip(read: UntrustedRead, files: string[], raw: string, verified: string, sha: string, ref: string, budget: CopyBudget | undefined): void {
  const { deadline } = read;
  try {
    for (const file of files) {
      const to = join(raw, "objects", file);
      hostStep(read.noun, () => mkdirSync(dirname(to), { recursive: true }));
      copyUntrustedFile(read, `.git/objects/${file}`, to, budget);
      if (file.endsWith(".pack")) workerRepoGitUntil(deadline, raw, ["index-pack", to]);
    }
    // ADR 0411 決定1・2: task の checkout も作業台も閉包が全部写しの中で解けること —— 受験者が sha を言い当てても兄弟の答案は記録に入らない
    const objects = workerRepoGitUntil(deadline, raw, ["rev-list", "--objects", sha]);
    packAndIndex(deadline, raw, verified, objects);
    workerRepoGitUntil(deadline, verified, ["update-ref", ref, sha]);
  } catch (cause) {
    const failure = asUntrustedFailure(read, cause);
    throw failure !== cause && outOfSpace(raw, cause) ? copyHostError(read.noun, cause) : failure;
  }
}

/** 盤面が git を撃たずに tip を読む checkout —— task の checkout(ADR 0364 決定1)と作業台(ADR 0371 決定4)。在り処、作った元の
 *  名前の場所、文の主語。どちらも名前の場所の objects を借りない(ADR 0411 決定1・2)。`ofSession` は session が書いた checkout で、写しに取り込みの
 *  上限を掛ける(ADR 0477 決定3)—— 作業台は人間が書くので掛けない。 */
type UntrustedCheckout = { path: string; namedPlace: WorkspaceConfig; noun: string; ofSession?: true };

const TASK_CHECKOUT = "the task checkout";

/** task の checkout を、主語を添えて信じない checkout として。 */
const untrustedTaskCheckout = (place: TaskCheckoutPlace): UntrustedCheckout => ({ ...place, noun: TASK_CHECKOUT, ofSession: true });

/** 盤面所有の使い捨ての bare repo を `repo` に作り、objects を `borrowed` の順に借りる。 */
function initBoardCopy(repo: string, format: string, borrowed: string[] = []): void {
  git(dirname(repo), "init", "--bare", "--quiet", "--template=", `--object-format=${format}`, repo);
  if (borrowed.length > 0) borrowObjects(repo, borrowed);
}

/** 盤面所有の bare repo `repo` に objects を `borrowed` の順に借りさせる。 */
const borrowObjects = (repo: string, borrowed: string[]) => writeFileSync(join(repo, "objects", "info", "alternates"), `${borrowed.join("\n")}\n`);

/** ADR 0412 決定2 / ADR 0423 決定4: stage と commit の後、親を辿る fetch のために検証済みの写し `verified` に
 *  名前の場所の objects を借りさせる。objects を引けなければ git の道具か名前の場所の側か host の失敗(`namedObjects`)、alternates を書けなければ host の失敗。 */
function borrowNamedAfterStage(verified: string, named: WorkspaceConfig, readGit = git): void {
  const objects = namedObjects(named, readGit);
  stagingHostStep(() => borrowObjects(verified, [objects]));
}

/** 信じない checkout の tip を検証済みの写しに読んだもの: tip、写し(`verified`)、写しの ref、checkout の自前の object の写し(`own` ——
 *  運んだ後の確かめが数え、入れ直しがそこから組む、ADR 0388 決定1・2)。`budget` は写しが使った残りで、worktree を stage する段が分け合う。 */
type VerifiedTip = { tip: string; verified: string; tipRef: string; own: string; budget: CopyBudget; beyondBranch?: BeyondBranchItem[]; origins?: CheckoutOrigins };

/** ADR 0364 決定1・2 / ADR 0481 決定4: checkout のブランチの tip か HEAD を検証済みの盤面所有の repo として開く。ADR 0481 決定2: `boardRefs` を渡す呼び手には、
 *  同じ有界の段で判じたブランチ外の作業(`beyondBranch`)も渡す —— 使うかは呼び手が決める。 */
function withVerifiedUntrustedTip<T>(place: UntrustedCheckout, source: string | { headForBranch: string }, use: (read: VerifiedTip) => T, boardRefs?: readonly BoardRef[]): T {
  const { namedPlace } = place;
  // 名前の場所の側の故障を worker の repo のせいにしない —— ここで落ちれば git の道具の失敗のまま(呼び手の quarantine)
  const format = git(namedPlace.path, "rev-parse", "--show-object-format");
  // ADR 0364 決定3: tip の読みから閉包の検証までが1つの有界の段
  const read = untrustedRead(place);
  let origins: CheckoutOrigins | undefined;
  let workerBranch: { ref: string; tip: string } | undefined;
  try {
    if (typeof source !== "string") {
      origins = readCheckoutOrigins(read, boardRefs);
      const ref = `refs/heads/${source.headForBranch}`;
      const tip = origins.refs.get(ref);
      if (!tip) throw new BranchMissingError(`${read.noun} at ${read.checkout} has no branch ${source.headForBranch}`);
      workerBranch = { ref, tip };
    }
  } catch (cause) {
    throw asUntrustedFailure(read, cause);
  }
  // ADR 0481 決定9: commit の無い HEAD(orphan)は読めないのではない —— 書く先のブランチの閉包を読み、HEAD の無いことは `origins` が言う
  const { sha, ref } = typeof source === "string" ? readUntrustedTip(read, source) : { sha: origins!.head.sha ?? workerBranch!.tip, ref: "HEAD" };
  // ADR 0477 決定3: 写す前に見積もる —— 超えれば何も写さない
  const budget = hostStep(place.noun, () => new CopyBudget());
  let files: string[];
  try {
    files = untrustedObjectFiles(read, format);
    if (place.ofSession) budget.takeFiles(join(read.checkout, ".git", "objects"), files);
  } catch (cause) {
    throw asUntrustedFailure(read, cause);
  }
  // ADR 0364 決定1: 写しは盤面 process の tmp —— worker は書けない(task temp でも checkout の中でもない)
  const dir = hostStep(place.noun, () => mkdtempSync(join(tmpdir(), "tidepool-untrusted-tip-")));
  try {
    const [raw, verified] = [join(dir, "raw"), join(dir, "verified")];
    for (const repo of [raw, verified]) hostStep(place.noun, () => initBoardCopy(repo, format));
    copyAndVerifyUntrustedTip(read, files, raw, verified, sha, ref, place.ofSession && budget);
    if (workerBranch && workerBranch.tip !== sha) {
      try {
        if (workerRepoGitUntil(read.deadline, raw, ["cat-file", "-t", workerBranch.tip]) !== "commit") {
          throw unreadable(read, `${workerBranch.ref} does not point to a commit`);
        }
      } catch (cause) {
        throw asUntrustedFailure(read, cause);
      }
    }
    const verifiedTip: VerifiedTip = { tip: sha, verified, tipRef: ref, own: raw, budget, origins };
    return use(boardRefs ? { ...verifiedTip, ...judgeBeyondBranch(read, verifiedTip, boardRefs, origins) } : verifiedTip);
  } finally {
    removeTree(dir);
  }
}

/** ADR 0364 決定1・3: attest a citation against a bounded, verified copy of the task branch's closure. */
export function taskCheckoutCommit(place: TaskCheckoutPlace, taskId: string, prefix: string): string | undefined {
  return withVerifiedUntrustedTip(untrustedTaskCheckout(place), taskBranch(taskId), ({ verified }) => {
    const deadline = Date.now() + WORKER_TREE_GIT_TIMEOUT_MS;
    return citedCommitObject(verified, prefix, (cwd, ...args) => workerRepoGitUntil(deadline, cwd, args)) ?? undefined;
  });
}

/** ADR 0448 決定4 ④: `task` の子が受け継ぐ系譜の tip。work は checkout のタスクブランチの tip で、object だけを名前の場所へ運ぶ(ref を書くのは分解の後の
 *  解放)。解放が運ばない tip(読めない checkout・他の task の commit を持つ tip)なら、子が受け継ぐのは記録の `task/<id>`。ブランチを持たない type
 *  (review)の子は、その子の帰り先から切られる。
 *  shortcut: 未 commit の変更は見ない —— 解放の WIP commit は子の spawn の線が判じる。④で先に見せるなら、解放の後で判じる形に替える。 */
export function lineageTipForChildren(db: Db, place: TaskCheckoutPlace, task: Task): string | undefined {
  const { namedPlace } = place;
  if (transparentToLineage(task.type)) {
    const lineage = tryRead("returnBranchValue", () => lineageTaskBranch(db, namedPlace, { type: "work", parent_id: task.id }, exactProtectedBranchRef(namedPlace)));
    return lineage.ok && lineage.value ? taskBranchTip(namedPlace, taskIdOfBranch(lineage.value)) : undefined;
  }
  const recorded = taskBranchTip(namedPlace, task.id);
  const refuse = (branches: string[]): never => {
    throw new UncarryableCheckoutError(`the task branch tip contains commits of ${branches.join(", ")}`);
  };
  const tip = tryRead("decomposedTip", () =>
    withVerifiedUntrustedTip(untrustedTaskCheckout(place), taskBranch(task.id), (read) => {
      receiveWorkerTip(db, place, task, recorded, { range: "every task", refuse }, read);
      return read.tip;
    }),
  );
  return tip.ok && !isAncestor(namedPlace, tip.value, recorded) ? tip.value : recorded;
}

/** 信じない checkout を確かめの文の主語として。 */
const subjectOf = ({ path, noun }: Pick<UntrustedCheckout, "path" | "noun">): UntrustedSubject => ({ checkout: path, noun });

/** ADR 0417 決定1: worker の tip の他の task の検査 —— 作業台の入口の `EntryChecks.otherTasks` と同じく省略できない。拒否文でなく、当たったときの
 *  扱い `refuse`(他の task のブランチと tip を受けて投げる)と、数える task の範囲を持つ。 */
type WorkerTipOtherTasks = { range: TaskRange; refuse: (branches: string[], tip: string) => never };

/** worker の tip を受ける唯一の口: 検証済みの tip を ref を書かずに名前の場所の objects へ引き、他の task のブランチの commit を持てば
 *  `otherTasks.refuse` で投げる。ADR 0417 決定2: 数えないのは `current`
 *  (`task/<id>` の今の値)と、保護ブランチ・帰り先の今の値・解き手の記録された merge の入力にある commit。数える場所は運び終えた名前の場所 —— 検証済みの写しに名前の場所の
 *  objects を借りさせない(ADR 0412 決定2)。数える手の失敗は、上限超過を除いて名前の場所の側。 */
function receiveWorkerTip(db: Db, place: TaskCheckoutPlace, task: Task, current: string, otherTasks: WorkerTipOtherTasks, { tip, verified, tipRef, own }: VerifiedTip): void {
  const checkout = untrustedTaskCheckout(place);
  const { namedPlace } = place;
  const description = tipRef === "HEAD" ? "the task checkout HEAD" : "the task branch tip";
  carryIntoNamed(namedPlace, subjectOf(checkout), { source: verified, ref: tipRef, own, tip, description });
  // #3824 の spec: 帰り先は系譜の解決(`lineageTaskBranch`)が答えるブランチの値。無い・読めなければ足さない —— 数える側に倒れる
  const returnValue = () => {
    const value = tryRead("returnBranchValue", () => {
      const lineage = lineageTaskBranch(db, namedPlace, task, exactProtectedBranchRef(namedPlace));
      return lineage && requiredRef(namedPlace.path, `refs/heads/${lineage}`);
    });
    return value.ok ? value.value : undefined;
  };
  let branches: string[];
  try {
    // ADR 0482 決定6 / ADR 0492 決定2: the verified recorded parents are merge inputs, even when the counterpart is another task.
    const values = resolverValuesOf(db, task.id);
    const excluded = [current, ...taskWriteExcluded(namedPlace, returnValue), ...(values ? [values.target, values.counterpart] : [])].filter(Boolean);
    branches = otherTaskBranches(db, namedPlace, namedPlace.path, tip, excluded, otherTasks.range);
  } catch (cause) {
    // ADR 0357 決定2: worker の tip を辿る有界の rev-list の上限超過は worker の repo の故障
    if (cause instanceof WorkerTreeGitTimeoutError) throw cause;
    const why = cause instanceof Error ? cause.message : String(cause);
    throw hostFailure(cause) ?? new NamedPlaceFetchError(`workspace ${namedPlace.name}: the board cannot count other tasks' commits in ${description} ${tip}: ${why}`, { cause });
  }
  if (branches.length > 0) otherTasks.refuse(branches, tip);
}

/** 運んだ場所の自前の object の盤面所有の写し `own`、運んだ `tip`、文の名前。`borrowing` は名前の場所の objects を借りる写し(`own` か、その
 *  借りる先)で、確かめはその借りを外して数える —— 写しは使い捨てで、`own` の dir には書いてよい。`staged` は staging repo が書いた commit
 *  (退避の WIP と出題の写し)で、集合はその commit と tree の閉包 —— 運ぶ commit が名前の場所に既にあっても数え、親の履歴は辿らない(ADR 0425 決定2)。
 *  staging repo は commit を名前の場所を借りる前に自分で書く(`commitStagedTree` → `borrowNamedAfterStage`)ので、commit は自前にある。 */
type CarriedCopy = { own: string; tip: string; description: string; borrowing?: string; staged?: boolean };

/** 名前の場所へ運ぶ1つの段の入力: 引く元の盤面所有の repo `source` とその `ref`、確かめる写し。`anyObjectType` は commit でない tip も受ける(取り置き、ADR 0481 決定4)。 */
type Carry = CarriedCopy & { source: string; ref: string; anyObjectType?: boolean };

/** ADR 0425 決定1〜4: 名前の場所へ運ぶ唯一の段 —— 門の取り込み、退避の tip と WIP、作業台の取り込み、出題の写しがここを通る。fetch が名前の場所の
 *  側で落ちれば(上限超過は worker の故障、ADR 0357 決定2 / ADR 0423 決定4。host の失敗は段ごとの host の線、ADR 0433 決定5 / ADR 0441 決定1 ——
 *  どちらも入れ直さない)、集合のうち名前の場所で読めない写しを入れ直してから1度だけ撃ち
 *  直す —— 運ぶ手が読む tree・commit の損傷で入れ直しの前に落ちない。撃ち直しも落ちれば今どおり運ぶ段の失敗。運んだ後の確かめは今どおり1回。 */
function carryIntoNamed(named: WorkspaceConfig, from: UntrustedSubject, { source, ref, anyObjectType, ...copy }: Carry): void {
  const fetch = () => fetchFromBoardCopy(named, source, ref, copy.tip, copy.description, anyObjectType);
  try {
    fetch();
  } catch (err) {
    // `fetchFromBoardCopy` throws no other type of the named place's side
    const first: NamedPlaceFetchError = settleFailure("carriedFetch", err, { reinsert: ({ error }) => error as NamedPlaceFetchError });
    if (!reinsertDamaged(named, from, copy, first)) throw first;
    try {
      fetch();
    } catch (second) {
      if (!(second instanceof NamedPlaceFetchError)) throw second;
      throw new NamedPlaceFetchError(`${endSentence(second.message)} Before the board reinserted what did not read whole there: ${first.message}`, { cause: second });
    }
  }
  ensureCarriedWhole(named, from, copy);
}

/** 運ぶ段の失敗 —— `tip` が名前の場所で読めない。 */
const notWhole = (named: WorkspaceConfig, { tip, description }: CarriedCopy, why: string, cause?: unknown) =>
  hostFailure(cause) ?? new NamedPlaceFetchError(`workspace ${named.name}: ${description} ${tip} does not read whole in the named workspace: ${why}`, cause === undefined ? undefined : { cause });

/** 名前の場所で集合を読む用意: 集合の id、名前の場所の objects、pack を先に読む repo(`reader`)と loose の dir だけを見せる repo(`probe`)、
 *  その repo で `asked` を pack に組み中身が名前と合わない id を返す手。 */
type CarriedReading = { ids: string[]; objects: string; format: string; reader: string; probe: string; misnamedIn: (repo: string, asked: string[]) => string[] };

/** ADR 0388 決定1 / ADR 0398 決定1: `borrowing` の借りを外して `own` の集合を数え、名前の場所を読む使い捨ての repo を組む。repo は呼ぶたびに
 *  新しい dir に組む —— 1つの運びで2回読む(fetch が落ちた後と運んだ後)。段ごとに帰責する(ADR 0364 決定2): 写しを数える手の失敗は `from`
 *  の故障、写しの tmp の失敗は host の失敗。集合が空なら undefined。 */
function readCarried(named: WorkspaceConfig, from: UntrustedSubject, copy: CarriedCopy): CarriedReading | undefined {
  const { own, tip, borrowing = own, staged } = copy;
  hostStep(from.noun, () => rmSync(join(borrowing, "objects", "info", "alternates"), { force: true }));
  let listed: string;
  try {
    listed = workerRepoGit(own, "rev-list", "--objects", "--missing=print", ...(staged ? ["--no-walk", tip] : [tip]));
  } catch (cause) {
    // `own` は worker が書いた byte の写し —— 辿れなければ worker の repo の故障(上限超過も、ADR 0357 決定2)
    throw asUntrustedFailure(from, cause);
  }
  const ids = listed.split("\n").filter((line) => line && !line.startsWith("?")).map((line) => line.split(" ")[0]!);
  if (ids.length === 0) return undefined;
  let objects: string;
  let format: string;
  try {
    objects = namedObjects(named);
    format = git(named.path, "rev-parse", "--show-object-format");
  } catch (cause) {
    throw notWhole(named, copy, cause instanceof Error ? cause.message : String(cause), cause);
  }
  const dir = hostStep(from.noun, () => mkdtempSync(join(own, "named-")));
  // pack-objects は一時 file を撃った repo の objects/pack に書く —— 名前の場所には書かず、その objects だけを借りる使い捨ての repo で読む
  const reader = join(dir, "carried");
  // 名前の場所の loose の dir だけを見せる使い捨ての repo —— 確かめと退避が使い回す。dir への symlink なので、退避で移した loose は次の読みに見えない
  const probe = join(dir, "loose");
  // index-pack は同じ id の object を持つ repo では照合のために読み直す —— 何も持たない repo で撃つ
  const blank = join(dir, "blank");
  hostStep(from.noun, () => {
    initBoardCopy(reader, format, [objects]);
    initBoardCopy(blank, format);
    initBoardCopy(probe, format);
    for (const fanout of new Set(looseIds(objects, ids).map((id) => id.slice(0, 2)))) symlinkSync(join(objects, fanout), join(probe, "objects", fanout));
  });
  // 上限を持つ読み —— 運んだ後の確かめでは ADR 0423 決定5、fetch が落ちた後の判定では決定4(記録の byte と確かめていない集合を1度に辿る)。
  // どちらも上限超過は worker の故障で、損傷を見つけたことにはならず入れ直しに進まない
  const misnamedIn = (repo: string, asked: string[]) => misnamedObjects(Date.now() + WORKER_TREE_GIT_TIMEOUT_MS, repo, join(repo, "read"), asked, blank);
  return { ids, objects, format, reader, probe, misnamedIn };
}

/** ADR 0425 決定1 / ADR 0408 決定1: fetch が落ちた後、集合のうち名前の場所で読めない id だけ(壊れた loose、読めない pack の写し、`first` が
 *  名指す欠け)を `own` から入れ直し、その壊れた loose を退ける —— 閉包の全部の pack にはしない。fetch が落ちた後は運ぶはずの新しい object も
 *  欠けているので、欠けは fetch が名指したものだけ数える(閉包の中の欠けた祖先の commit で fetch は落ちる、作業台の取り込みで実測)—— 損傷と
 *  関係の無い失敗で worker の object を名前の場所に書かない。入れ直した id があれば true。撃ち直す fetch のために `borrowing` の借りは戻す。 */
function reinsertDamaged(named: WorkspaceConfig, from: UntrustedSubject, copy: CarriedCopy, first: NamedPlaceFetchError): boolean {
  const alternates = join(copy.borrowing ?? copy.own, "objects", "info", "alternates");
  const borrowed = hostStep(from.noun, () => (existsSync(alternates) ? readFileSync(alternates) : undefined));
  try {
    const reading = readCarried(named, from, copy);
    if (!reading) return false;
    const { ids, objects, reader, probe, misnamedIn } = reading;
    // ADR 0423 決定4: 上限超過は worker の故障 —— 読みが投げ、入れ直しに進まない
    const damaged = tryRead("carriedObjects", () => {
      const loose = unreadableBy((asked) => misnamedIn(probe, asked), looseIds(objects, ids));
      const missing = missingIn(reader, ids);
      const fetchStderr = stderrOf(first.cause);
      const held = ids.filter((id) => !loose.includes(id) && !missing.has(id));
      return [...loose, ...ids.filter((id) => !loose.includes(id) && missing.has(id) && fetchStderr.includes(id)), ...unreadableBy((asked) => misnamedIn(reader, asked), held)];
    });
    if (!damaged.ok && outOfSpace(reader, damaged.reason)) throw copyHostError(from.noun, damaged.reason);
    // 読めない id を名指せなければ入れ直すものが無い —— 最初の失敗のまま
    if (!damaged.ok || damaged.value.length === 0) return false;
    verifyOwnObjects(from, copy.own, damaged.value);
    const failure = reinsertAndMoveAside(from, copy.own, reading, damaged.value);
    if (failure !== undefined) {
      throw hostFailure(failure) ?? new NamedPlaceFetchError(`${endSentence(first.message)} Reinserting what did not read whole there failed: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
    }
    return true;
  } finally {
    if (borrowed !== undefined) hostStep(from.noun, () => writeFileSync(alternates, borrowed));
  }
}

/** ADR 0388 決定1・2 / ADR 0398 決定1 / ADR 0408 決定1: 名前の場所へ運んだ直後に、`tip` から自前の object だけをたどって届く、運んだ場所の自前の object
 *  —— `own` を名前の場所の objects を借りずに辿り、`?` の付かないもの —— が名前の場所で読めることを、名前の場所の loose を全部と git が選ぶ
 *  pack 側の写しを pack に組み、object ごとに中身の名前を照合して確かめる(`rev-list` は zlib の破損を、pack-objects は別の中身の loose を素通しする)。task の checkout も作業台も借りないので
 *  集合は tip の閉包の全部(ADR 0411 決定2・4)、staging repo の commit では commit と tree の閉包(ADR 0425 決定2)。読めなければ `own` から入れ直して確かめ直す —— fetch は commit を
 *  既に持つ場所へ何も送らない。揃わなければ運ぶ段の失敗で、読めない object を名指す。 */
function ensureCarriedWhole(named: WorkspaceConfig, from: UntrustedSubject, copy: CarriedCopy): void {
  const reading = readCarried(named, from, copy);
  if (!reading) return;
  const { ids, objects, reader, probe, misnamedIn } = reading;
  // ADR 0408 決定1: 最初の確かめと確かめ直しの1つの判定 —— 名前の場所に loose を持つ集合の id はその loose を全部、loose だけを見せる repo で
  // 読み(git 2.53 以降の blob の stream の読み手は loose を pack より先に開く)、集合の全部を pack を先に読む repo で読む。
  const unreadable = (): unknown => {
    const read = tryRead("carriedObjects", () => {
      // 退避で移した loose は数え直しで落ちる
      const loose = looseIds(objects, ids);
      const misnamed = loose.length === 0 ? [] : misnamedIn(probe, loose);
      return misnamed.length === 0 ? misnamedIn(reader, ids) : misnamed;
    });
    if (read.ok) return read.value.length === 0 ? undefined : new MisnamedObjects(read.value);
    if (outOfSpace(reader, read.reason)) throw copyHostError(from.noun, read.reason);
    return read.reason;
  };
  const first = unreadable();
  if (first === undefined) return;
  verifyOwnObjects(from, copy.own, ids);
  const reinsertFailure = reinsertAndMoveAside(from, copy.own, reading, ids);
  const last = reinsertFailure === undefined ? unreadable() : first;
  if (last === undefined) return;
  const why = reinsertFailure === undefined ? "" : `, and reinserting it failed: ${reinsertFailure instanceof Error ? reinsertFailure.message : String(reinsertFailure)}`;
  const bad = last instanceof MisnamedObjects ? last.ids : unreadableIds(reader, ids, last);
  throw notWhole(named, copy, `${bad.join(", ") || "an object it holds"} is missing or corrupt there${why}`, reinsertFailure ?? last);
}

/** ADR 0388 決定2: `ids` を `own` から名前の場所へ入れ直し、その loose のうち読めないものを退ける。落ちた手の失敗を返す(上限超過と容量切れは投げる)。 */
function reinsertAndMoveAside(from: UntrustedSubject, own: string, { objects, format, probe, misnamedIn }: CarriedReading, ids: string[]): unknown {
  // ADR 0357 決定2: 入れ直しの pack は worker の byte の写しから組む —— 上限超過は worker の repo の故障で、読みが投げる
  const reinserted = tryRead("carriedReinsertion", () => reinsertOwnObjects(objects, format, own, ids.join("\n")));
  if (!reinserted.ok) return reinserted.reason;
  const movedAside = tryRead("carriedReinsertion", () => moveAsideDamagedLoose(objects, (asked) => misnamedIn(probe, asked), ids));
  if (movedAside.ok) return undefined;
  if (outOfSpace(own, movedAside.reason)) throw copyHostError(from.noun, movedAside.reason);
  return movedAside.reason;
}

/** ADR 0388 決定2 / ADR 0364 決定2: 入れ直しに要る object は運んだ場所の byte の写し `own` から組む —— `own` は ADR 0364 の `index-pack --strict` を通った写しではなく、
 *  入れ直しの手は写しと名前の場所の両方を読むので、どちらの byte で落ちたかを言えない。先に写しの中だけで pack に組み(読めない byte で
 *  落ちる)、object ごとに中身の名前を照合する(別の中身を置いた名前が落ちる)。どちらも `from` の故障で、この後の入れ直しの
 *  失敗は名前の場所の側。写しの tmp の容量切れは host の失敗。 */
function verifyOwnObjects(from: UntrustedSubject, own: string, ids: string[]): void {
  let misnamed: string[];
  try {
    misnamed = misnamedObjects(Date.now() + WORKER_TREE_GIT_TIMEOUT_MS, own, join(own, "own"), ids);
  } catch (cause) {
    if (!(cause instanceof WorkerTreeGitTimeoutError) && outOfSpace(own, cause)) throw copyHostError(from.noun, cause);
    throw asUntrustedFailure(from, cause);
  }
  if (misnamed.length > 0) throw unreadable(from, new MisnamedObjects(misnamed).message);
}

/** 中身が名前と合わない object(ADR 0398 決定1)。 */
class MisnamedObjects extends Error {
  constructor(readonly ids: string[]) {
    super(`objects ${ids.join(", ")} hold contents that do not hash to their names`);
  }
}

/** `ids` を `repo` で `base` の pack に組み、中身から index し直して、中身が名前と合わない id を返す。pack-objects の idx は読んだ loose の
 *  名前を信じるので、同じ offset の頼んだ名前と中身の名前を object ごとに比べる —— 名前の集合では、入れ替わった loose も名前が揃う。index-pack は
 *  `at` で撃つ。`--strict` は付けない(繋がりは借りている object に届く。入れ替わった loose では同じ中身の entry が2つある)。 */
function misnamedObjects(deadline: number, repo: string, base: string, ids: string[], at = repo): string[] {
  const pack = `${base}-${workerRepoGitUntil(deadline, repo, ["pack-objects", "--quiet", base], `${ids.join("\n")}\n`)}`;
  try {
    renameSync(`${pack}.idx`, `${pack}.asked`);
    rmSync(`${pack}.rev`, { force: true });
    workerRepoGitUntil(deadline, at, ["index-pack", `${pack}.pack`]);
    const byOffset = (idx: string) =>
      new Map(workerRepoGitUntil(deadline, at, ["show-index"], readFileSync(idx)).split("\n").map((line) => line.split(" ", 2) as [string, string]));
    const contents = byOffset(`${pack}.idx`);
    return [...byOffset(`${pack}.asked`)].filter(([offset, id]) => contents.get(offset) !== id).map(([, id]) => id);
  } finally {
    // 同じ中身の pack は同じ名前になる —— 残った中身の idx を、次の照合が頼んだ名前として読まない
    for (const ext of [".pack", ".idx", ".asked", ".rev"]) rmSync(`${pack}${ext}`, { force: true });
  }
}

const DAMAGED_PREFIX = "tidepool-damaged-";

/** 名前の場所の `objects` での `id` の loose の path。 */
const looseOf = (objects: string, id: string) => join(objects, id.slice(0, 2), id.slice(2));

/** `ids` のうち、名前の場所の `objects` に今 loose の file を持つもの。 */
const looseIds = (objects: string, ids: string[]) => ids.filter((id) => existsSync(looseOf(objects, id)));

/** ADR 0388 決定2 / ADR 0398 決定1: 入れ直しの後、集合の id の名前の場所の loose のうち、loose として読めないものと中身が名前と合わない
 *  ものを、objects の下の残す dir へ移す(消さない —— 人間が調べられる。入れ直しの残りの掃除は触らない)。読み手には loose を pack より先に開くものがある —— git 2.56 の `cat-file -p` は小さい
 *  object の pack の stream を断り、header の読める loose の stream を開くので、body を切り詰めた loose が入れ直した pack を覆う(source の
 *  `odb/streaming.c` / `packfile.c` / `odb/source-loose.c` を読んだ。git 2.53.0 でも観測した、ADR 0408)。`readLoose` —— 名前の場所の loose の
 *  dir だけを見せる確かめの repo で pack に組み、中身が名前と合わない id を返す —— で読めない loose を移す。 */
function moveAsideDamagedLoose(objects: string, readLoose: (asked: string[]) => string[], ids: string[]): void {
  const bad = unreadableBy(readLoose, looseIds(objects, ids));
  if (bad.length === 0) return;
  const damaged = mkdtempSync(join(objects, DAMAGED_PREFIX));
  for (const id of bad) renameSync(looseOf(objects, id), join(damaged, id));
}

/** `read`(`asked` を pack に組み、中身が名前と合わない id を返す)で読めない `ids` —— `read` が落ちれば、落ちた object を stderr の id で外して
 *  組み直す(外すたびに1つ以上減るので終わる)。stderr が `ids` を名指さなければ落ちたまま投げる。 */
function unreadableBy(read: (asked: string[]) => string[], ids: string[]): string[] {
  const bad: string[] = [];
  let pending = ids;
  while (pending.length > 0) {
    const misnamed = tryRead("carriedObjects", () => read(pending));
    if (misnamed.ok) return [...bad, ...misnamed.value];
    const stderr = stderrOf(misnamed.reason);
    const named = pending.filter((id) => stderr.includes(id));
    if (named.length === 0) throw misnamed.reason;
    bad.push(...named);
    pending = pending.filter((id) => !named.includes(id));
  }
  return bad;
}

/** `ids` のうち `reader` で `cat-file --batch-check` が missing と言うもの(欠けと zlib の破損)。 */
function missingIn(reader: string, ids: string[], deadline = Date.now() + WORKER_TREE_GIT_TIMEOUT_MS): Set<string> {
  const checked = workerRepoGitUntil(deadline, reader, ["cat-file", "--batch-check"], `${ids.join("\n")}\n`);
  return new Set(checked.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]!));
}

/** 名前の場所で読めない object: `cat-file --batch-check` が missing と言うもの(欠けと zlib の破損)と、中身を読んで落ちた手の stderr が
 *  名指すもの(body を切り詰めた loose は header が読めて batch-check を通る)。どちらも集合の id に限る。 */
function unreadableIds(reader: string, ids: string[], failure: unknown): string[] {
  const stderr = stderrOf(failure);
  // 名指せなくても拒む理由は変わらない —— stderr の id で言う
  const missing = tryRead("missingCarriedObjects", () => missingIn(reader, ids));
  return ids.filter((id) => (missing.ok && missing.value.has(id)) || stderr.includes(id));
}

const REINSERT_PREFIX = "tidepool-reinsert-";

/** ADR 0388 決定2: 入れ直し —— `own` の object を pack にして名前の場所の objects に置く。pack-objects と `index-pack --strict` は名前の場所の
 *  objects の下の使い捨ての repo(借りる先は `own`、次に名前の場所)で撃つ: pack-objects の一時 file は撃った repo の objects/pack にでき
 *  (実測、git 2.47)、tmp の fs では名前の場所へ rename できない。名前の場所で index-pack を撃つと、同じ id の壊れた loose との照合が読めずに
 *  落ちる(実測)。`.idx` を最後に置く(git は `.idx` のある pack だけを読む)。 */
function reinsertOwnObjects(objects: string, format: string, own: string, ids: string): void {
  // 盤面が入れ直しの途中で落ちて残った repo を消す —— 生きている入れ直しは上限の内に終わる
  for (const name of readdirSync(objects).filter((entry) => entry.startsWith(REINSERT_PREFIX))) {
    const stale = join(objects, name);
    if (Date.now() - lstatSync(stale).mtimeMs > WORKER_TREE_GIT_TIMEOUT_MS) removeTree(stale);
  }
  const incoming = mkdtempSync(join(objects, REINSERT_PREFIX));
  try {
    initBoardCopy(incoming, format, [join(own, "objects"), objects]);
    const pack = packAndIndex(Date.now() + WORKER_TREE_GIT_TIMEOUT_MS, incoming, incoming, ids);
    for (const ext of [".pack", ".rev", ".idx"]) {
      if (existsSync(`${pack}${ext}`)) renameSync(`${pack}${ext}`, join(objects, "pack", `${basename(pack)}${ext}`));
    }
  } finally {
    removeTree(incoming);
  }
}

/** ADR 0364 決定2・3 / ADR 0367 決定5: worker の byte を読む fetch は、盤面所有の repo からでも有界。 */
function fetchFromBoardCopy(namedPlace: WorkspaceConfig, repo: string, ref: string, sha: string, description: string, anyObjectType = false): void {
  try {
    workerRepoGit(namedPlace.path, "fetch", ...FETCH_FLAGS, repo, ref);
    // ADR 0481 決定4: 取り置きは commit への peel を確かめず、型を問わず在ることだけを確かめる
    git(namedPlace.path, "cat-file", "-e", anyObjectType ? sha : `${sha}^{commit}`);
  } catch (cause) {
    // ADR 0357 決定2: 上限超過は worker の repo の故障。ADR 0433 決定5: disk が満ちた失敗は段ごとの host の線
    if (cause instanceof WorkerTreeGitTimeoutError) throw cause;
    throw hostFailure(cause) ?? new NamedPlaceFetchError(`workspace ${namedPlace.name}: ${description} ${sha} cannot be fetched into the named workspace: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** ADR 0423 決定3: 親に書く正確な object の型を名前の場所で確かめる。ls-tree や ^{tree} はタグを剥がして読む。 */
function assertRecordedParentCommit(named: WorkspaceConfig, parent: string, readGit = git): void {
  if (readGit(named.path, "--no-replace-objects", "cat-file", "-t", parent) !== "commit") {
    throw new NamedPlaceSideError(`workspace ${named.name}: recorded parent ${parent} is not a commit`);
  }
}

/** ADR 0423 決定3: 親は呼び手が名前の場所で確かめた値。commit-tree -p は親を開くので、staging repo では親を開かず commit を書く。
 *  ADR 0481 決定9: 親の無い(orphan の HEAD の)WIP は親の行を持たない。 */
/** `deadline` は段の1つの上限(ADR 0364 決定3)—— 渡さなければこの commit だけの上限。 */
function commitStagedTree(repo: string, tree: string, parent: string | undefined, subject: string, deadline = Date.now() + WORKER_TREE_GIT_TIMEOUT_MS): string {
  return stagingHostStep(() => {
    // ADR 0071: 盤面の author と committer は localGitEnv が同じ名義にする。
    const ident = git(repo, "var", "GIT_AUTHOR_IDENT");
    const message = subject.endsWith("\n") ? subject : `${subject}\n`;
    const content = `tree ${tree}\n${parent === undefined ? "" : `parent ${parent}\n`}author ${ident}\ncommitter ${ident}\n\n${message}`;
    const commit = workerRepoGitUntil(deadline, repo, ["hash-object", "-t", "commit", "-w", "--stdin"], content);
    workerRepoGitUntil(deadline, repo, ["update-ref", "--no-deref", "HEAD", commit]);
    return commit;
  });
}

/** worker の tip を `task/<id>` に書く理由 —— 完了か、conflict の引き渡しか。拒否文は、その手の verb の呼び直しを言う。 */
type WorkerTipReason = "completion_gate" | "conflict_handoff";
const WORKER_TIP_VERB = { completion_gate: "complete_task", conflict_handoff: "hand_conflict_to_human" } as const satisfies Record<WorkerTipReason, string>;

/** 完了の門が受理した tip: 判じた fork 元と差分、書く前に読んだ未 commit の path(拒むのは、受理した tip を書いた後の呼び手)。 */
type AcceptedCompletionTip = { tip: string; forkSource: string; judged: JudgedTip; uncommitted: string[] };

/** ADR 0539 決定1: worker の tip を判じ、通った tip だけを `task/<id>` に書く口。何をどの順に判じるかと、完了と引き渡しの差は、全部ここにある。
 *  worker に直せる当たりは DomainError で拒み、何も書かない。ブランチ外の作業は、最新の pickup が checkout に書いた盤面の ref を外して数える
 *  (ADR 0481 決定6)。ADR 0359 決定1: tip が名前の場所のタスクブランチになるまで完了の門を通さない。 */
export function acceptWorkerTip(db: Db, place: RunPlace, taskId: string, now: Date, reason: "completion_gate"): AcceptedCompletionTip;
export function acceptWorkerTip(db: Db, place: RunPlace, taskId: string, now: Date, reason: "conflict_handoff"): string;
export function acceptWorkerTip(db: Db, place: RunPlace, taskId: string, now: Date, reason: WorkerTipReason): AcceptedCompletionTip | string {
  assertTaskCheckout(place, taskId);
  const { namedPlace } = place;
  const branch = taskBranch(taskId);
  const verb = WORKER_TIP_VERB[reason];
  const pickupRefs = latestPickupBoardRefs(db, taskId);
  const ref = `refs/heads/${branch}`;
  // ADR 0243 決定2 / ADR 0359 決定4: この書き込みの旧値だけを確かめ、帯域外の値を基準に取り込まない
  const old = taskRefAsRecorded(db, namedPlace, ref, "during the session");
  // ADR 0417 決定3: 他の task の commit を持つ tip は ref を書く前に拒む。`base` は書く先の今の値と tip の merge-base(session の間に
  // `task/<id>` が進んでいれば、今の値は worker の checkout に無い)
  const refuse = (branches: string[], tip: string): never => {
    const base = git(namedPlace.path, "merge-base", old, tip);
    const resolver = resolverMarkOf(db, taskId);
    throw new DomainError(
      branches.map((other) => `the task branch tip contains commits of ${otherTaskClause(db, other)}`).join(" ") +
        (resolver
          ? ` Rebuild the merge with its recorded parents and only your own resolution commits, then call ${verb} again.`
          : ` Rebuild the task branch with only your own commits — note their shas, \`git reset --hard ${base}\`, then \`git cherry-pick\` each of them — and call complete_task again. If your work needs that task's changes, escalate instead of copying them.`),
    );
  };
  // 比べてから worker の repo を読む —— 動いた ref を worker の repo の故障の陰に隠さない
  const accepted = withVerifiedUntrustedTip(untrustedTaskCheckout(place), branch, (read) => {
    receiveWorkerTip(db, place, getTask(db, taskId)!, old, { range: "every task", refuse }, read);
    return judgeAndWriteWorkerTip(db, namedPlace, ref, old, { reason, taskId, at: now }, "during the session", () => {
      const { tip } = read;
      if (reason === "completion_gate") {
        // ADR 0462 決定3: 引き渡しには掛けていない(#5369)
        if (old !== tip) refuseUnwrappedReferences(namedPlace, tip, old);
        refuseWorkBeyondTaskBranch(place, read, branch, WORKER_TIP_VERB[reason]);
      } else if (read.beyondBranch!.length > 0) {
        throw new DomainError(`Put all work on ${branch} and close the merge before calling ${verb} again.\n${read.beyondBranch!.map((item) => `- ${describeBeyondBranch(item, branch)}`).join("\n")}`);
      }
      // ADR 0482 決定6: 解き手の tip は記録した2つの値を祖先に持つ —— 差分の判定より先に掛ける(相手側を捨てた tip は、始点にある相手側の path を
      // 消したと読まれ、人間しか書けない path の誤った拒否になる)
      const lacking = resolverTipRefusal(db, namedPlace, taskId, tip);
      if (lacking) throw new DomainError(describeRefusal(lacking, verb));
      const { refusal, judged, forkSource } = refusedEntries(db, namedPlace, getTask(db, taskId)!, () => now, tip);
      if (refusal?.axis === "no_shared_history") {
        // ADR 0424 決定1・2 / ADR 0411 決定1: 今の fork 元は checkout に無いことがある —— 最新の pickup が checkout に書いた始点へ積み直させ、
        // 始点が無ければ worker に直す手が無いので回収へ落とす(DomainError でない throw)。解き手の始点は記録した2つの値から作るので、引き渡しは来ない
        const start = pickupRefs.find(({ ref }) => ref === TASK_DIFF_START_REF)?.value;
        if (start === undefined) throw new Error(`${refusalWording(refusal).fact}, and the latest pickup wrote no start of the task's changes into the task checkout to rebase onto`);
        throw new DomainError(describeRefusal({ ...refusal, start }, verb));
      }
      if (refusal) throw new DomainError(describeRefusal(refusal, verb));
      if (reason === "completion_gate") {
        // ADR 0472 決定5: 保守役かどうかに依らず、指示の承認 question(ADR 0448 決定4 ①)より前に拒む
        const violations = ownSkillKeyViolations(namedPlace.path, judged, (paths) => pathsWrittenByTask(db, namedPlace, getTask(db, taskId)!, tip, paths));
        if (violations.length > 0) throw new DomainError(describeRefusal({ axis: "skill_keys", violations }, verb));
      }
      // ADR 0494 決定1: 入れ子の repo は、記録の軸が当たらなかったときだけ読み、門の status の読みより先に拒む —— 数えた path を status は読まない
      const nested = unrecordableNestedRepos(place, read);
      if (nested.length > 0) throw new DomainError(describeRefusal({ axis: "nested_repo", paths: nested }, verb));
      if (reason === "conflict_handoff") {
        const { untrusted } = judgeIntakeInstructions(db, namedPlace, namedPlace.path, tip, [judged.base], judged.delta, false);
        if (untrusted.length > 0) {
          throw new DomainError(`Revert untrusted instruction changes before calling ${verb} again: ${untrusted.map(displayWorktreePath).join(", ")}.`);
        }
      }
      // view は tip の記録と同じ写し `read` を読み、検証は1回(ADR 0412 決定4)。どちらも書く前に読む。引き渡しはここで拒み(ADR 0482 決定11)、
      // 完了は受理した tip を書いた後に呼び手が拒む(ADR 0539 決定2)
      const uncommitted = taskCheckoutChanges(db, place, taskId, read).map(({ path }) => path);
      if (reason === "conflict_handoff" && uncommitted.length > 0) {
        throw new DomainError(`The task checkout has uncommitted changes. Commit them on ${branch}, even if some conflict markers remain, then call ${verb} again.\n${uncommitted.map((path) => `- ${displayWorktreePath(path)}`).join("\n")}`);
      }
      return { tip, forkSource, judged, uncommitted };
    });
  }, pickupRefs);
  return reason === "completion_gate" ? accepted : accepted.tip;
}

/** ADR 0462 決定3 / ADR 0471 決定2: 盤面の退避コミットは記録済みで worker が書き直せないので、agent の身元だけを数える。 */
function refuseUnwrappedReferences(named: WorkspaceConfig, tip: string, recorded: string): void {
  const commits = commitsWithUnwrappedReferences(named.path, tip, [recorded, exactProtectedBranchRef(named)], ["agent"]);
  if (commits.length > 0) {
    throw new DomainError(
      "The following commits contain unwrapped GitHub references. Rewrite the commit messages to wrap the references in backticks or remove them, then call complete_task again.\n" +
        commits.map(({ sha, subject }) => `- ${sha} ${subject}`).join("\n"),
    );
  }
}

/** ADR 0491 決定3 の Status 追記: worker の内容を書く口。門は拒否を投げ、解放は取り置いて旧値を返す。 */
function judgeAndWriteWorkerTip<T extends { tip: string }>(db: Db, named: WorkspaceConfig, ref: string, old: string, cause: RefWriteCause, when: string, judge: () => T): T {
  const accepted = judge();
  const { tip } = accepted;
  if (old !== tip) {
    const current = refSnapshotValue(named.path, ref);
    if (current !== old) throw taskRefMoved(named, ref, when, old, current);
    boardRefWriter(db, named, cause)(ref, tip, () => git(named.path, "update-ref", "--no-deref", ref, tip, old));
  }
  return accepted;
}

function refuseWorkBeyondTaskBranch(place: TaskCheckoutPlace, read: VerifiedTip, branch: string, verb: "complete_task" | "pose_probe"): void {
  // ADR 0481 決定3: ブランチ外の作業は未 commit より先に判じて名指す
  const beyondBranch = read.beyondBranch!;
  if (beyondBranch.length > 0) {
    const linked = beyondBranch.some(({ kind }) => kind === "linked_worktree") ? linkedWorktreeRepairDetails(place, read) : undefined;
    const nested = linked?.nestedRepos.length ? `${describeRefusal({ axis: "nested_repo", paths: linked.nestedRepos }, undefined, { retry: false })}\n\n` : "";
    // Removing a parent with --force also deletes any child worktree in its directory.
    const depth = (item: BeyondBranchItem) => item.kind === "linked_worktree" ? linked?.paths.get(item.name)?.split("/").length ?? 0 : Number.MAX_SAFE_INTEGER;
    const items = linked ? [...beyondBranch].sort((a, b) => depth(b) - depth(a)) : beyondBranch;
    const preserve = linked ? `Before removing any worktree or pruning any registration, bring the commits and uncommitted work from all the linked worktrees onto ${branch}. Then run the removal steps from the task checkout in the order shown.\n\n` : "";
    throw new DomainError(
      `your work is not all on your task branch ${branch}, and the board records only that branch — fix each of these, then call ${verb} again\n` +
        preserve + nested + items.map((item) => `- ${describeBeyondBranch(item, branch, item.kind === "linked_worktree" ? linked?.paths.get(item.name) ?? null : undefined)}`).join("\n"),
    );
  }
}

/** ADR 0494 決定1: only the linked checkout itself is exempt from the nested-repo check. */
function linkedWorktreeRepairDetails(place: TaskCheckoutPlace, { origins, own }: VerifiedTip): { paths: Map<string, string>; nestedRepos: string[] } {
  const read = untrustedRead(untrustedTaskCheckout(place));
  try {
    const { inside } = linkedWorktrees(place, origins!, read, completeGitPath);
    const paths = new Map<string, string>();
    const checkout = safeRealpath(place.path);
    const worktrees = inside.flatMap(({ name, dir, gitdir, head }) => {
      const cwd = safeRealpath(dir);
      const path = relative(checkout, cwd);
      if (!cwd.startsWith(`${checkout}${sep}`) || basename(gitdir) !== ".git") return [];
      const identity = worktreePathIdentity(checkout, path);
      if (identity === undefined || !hasLinkedWorktreeBacklink(place, read, path, name, completeGitPath)) return [];
      paths.set(name, path);
      const requireSamePath = () => {
        try {
          if (
            worktreePathIdentity(checkout, path) === identity &&
            registeredWorktreeGitdir(read, name, completeGitPath) === gitdir &&
            hasLinkedWorktreeBacklink(place, read, path, name, completeGitPath)
          ) return;
        } catch (cause) {
          if (cause instanceof WorkerTreeGitTimeoutError) throw cause;
        }
        throw unreadable(read, "a linked worktree changed while the board was checking it");
      };
      return [{ path, head, requireSamePath }];
    });
    const linkedPaths = new Set(paths.values());
    const nestedRepos = new Set<string>();
    // ADR 0481 決定1: the linked HEAD can be outside the task tip's verified closure.
    const bases: ComparisonBases = { worktrees, objectsFrom: own };
    for (const [n, { path, requireSamePath }] of worktrees.entries()) {
      requireSamePath();
      try {
        for (const repo of boardViewNestedRepos(checkout, bases, read.deadline, n)) {
          const full = `${path}/${repo}`;
          if (!linkedPaths.has(full)) nestedRepos.add(full);
        }
      } finally {
        requireSamePath();
      }
    }
    for (const { requireSamePath } of worktrees) requireSamePath();
    return { paths, nestedRepos: [...nestedRepos].sort() };
  } catch (cause) {
    throw asUntrustedFailure(read, cause);
  }
}

/** Check each ancestor: a swap can leave the worktree inode in place under a different pathname. */
function worktreePathIdentity(checkout: string, path: string): string | undefined {
  let at = checkout;
  const entries: string[] = [];
  for (const part of ["", ...path.split(sep)]) {
    at = join(at, part);
    const stat = lstatSync(at, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory()) return undefined;
    entries.push(`${stat.dev}:${stat.ino}:${stat.ctimeNs}`);
  }
  return entries.join("/");
}

/** ADR 0540 決定3: worker の `.git` を読む作り手 —— 比較の入力(GLOSSARY.md)のうち、除く path より先に決まる部分を検証済みの写しから作る。本体の
 *  base は写した tip で、違うもの(差し替えた指示の tree、1段目の取り置きの各 worktree)と比べる経路は `worktrees` を渡す。 */
const verifiedTipBases = ({ tip, verified }: Pick<VerifiedTip, "tip" | "verified">, worktrees: BaseWorktree[] = [{ path: "", head: tip }]): ComparisonBases => ({ worktrees, objectsFrom: verified });

/** ADR 0540 決定2: 除く path を読んで `bases` を比較の入力にする —— 比べる直前に、値ごとに1回だけ呼ぶ。base が tip と違っても、除く path は写した
 *  tip から導く。 */
const withBoardViewExcludes = (db: Db, place: TaskCheckoutPlace, taskId: string, { tip, verified }: VerifiedTip, bases: ComparisonBases, onCopy = asThrown): ComparisonInput =>
  ({ ...bases, exclude: boardViewExcludes(db, place, taskId, tip, verified, onCopy) });

/** ADR 0540 決定3 / ADR 0509 決定1・2: worker の `.git` を使わずに記録の親 `parent` で代用する作り手 —— 比較の入力のうち、stage する空の repo と除く
 *  path より先に決まる部分。親の entry は名前の場所で先に読む。linked worktree は gitfile の文面で見分け、読むのは path ごとに1度だけ。 */
function recordedParentBases(named: WorkspaceConfig, read: UntrustedRead, parent: string, readRecorded: typeof git) {
  assertRecordedParentCommit(named, parent, readRecorded);
  const entries = readRecorded(named.path, "--no-replace-objects", "ls-tree", "-r", "-z", parent).split("\0").filter(Boolean);
  const found = new Map<string, (BaseWorktree & { name: string }) | undefined>();
  const linkedWorktreeAt = (path: string) => {
    if (!found.has(path)) {
      const name = fallbackLinkedWorktree(read, path);
      found.set(path, name === undefined ? undefined : { path, head: parent, name });
    }
    return found.get(path);
  };
  return { worktrees: [{ path: "", head: parent }], recorded: { parent, entries }, linkedWorktreeAt };
}

/** ADR 0494 決定1: 記録が持てない入れ子の repo —— checkout の根の見え方の候補から linked worktree を除いたもの(`withoutLinkedWorktrees`)。 */
function unrecordableNestedRepos(place: TaskCheckoutPlace, read: VerifiedTip, onCopy = asThrown): string[] {
  return withoutLinkedWorktrees(place, onCopy(() => boardViewNestedRepos(place.path, verifiedTipBases(read))));
}

/** ADR 0494 決定1: 入れ子の repo の候補 `candidates`(checkout からの相対)のうち、checkout 自身の repo の linked worktree で実体が checkout の中に
 *  あるものは数えない(ADR 0481 のブランチ外の作業が扱う)。登録は dir より長く残るので、`.git` が gitfile でその worktree の git dir を指すときだけ
 *  外す。linked worktree の指し先は候補があるときだけ、盤面の git を使わず有界に読む。 */
function withoutLinkedWorktrees(place: TaskCheckoutPlace, candidates: string[]): string[] {
  if (candidates.length === 0) return [];
  const read = untrustedRead(untrustedTaskCheckout(place));
  try {
    const names = new Map(linkedWorktrees(place, readCheckoutOrigins(read)).inside.map(({ name, dir }) => [safeRealpath(dir), name]));
    return candidates.filter((path) => {
      const name = names.get(safeRealpath(join(place.path, path)));
      return name === undefined || !hasLinkedWorktreeBacklink(place, read, path, name);
    });
  } catch (cause) {
    throw asUntrustedFailure(read, cause);
  }
}

/** checkout 自身の repo の linked worktree `name` の git dir の実体。 */
const linkedWorktreeGitDir = (place: TaskCheckoutPlace, name: string) => safeRealpath(join(place.path, ".git", "worktrees", name));

type ReadGitPath = (read: UntrustedRead, rel: string) => string | undefined;
const firstGitPath: ReadGitPath = (read, rel) => findUntrustedLine(read, rel, (line) => line);

/** Git path files can contain a literal newline within the path. */
function completeGitPath(read: UntrustedRead, rel: string): string | undefined {
  let content = "";
  readUntrustedFile(read, rel, (chunk) => {
    content += chunk.toString("latin1");
    if (content.length > WORKER_FILE_CHUNK) throw unreadable(read, `${rel} exceeds ${WORKER_FILE_CHUNK} bytes`);
  });
  return content.includes("\0") ? undefined : content.replace(/[\r\n]+$/, "");
}

const hasLinkedWorktreeBacklink = (place: TaskCheckoutPlace, read: UntrustedRead, path: string, name: string, readPath?: ReadGitPath) =>
  gitfileTarget(place, read, path, readPath) === linkedWorktreeGitDir(place, name);

const lexicalGitfileTarget = (checkout: string, path: string, content: string | undefined) =>
  content?.startsWith("gitdir: ") ? resolve(checkout, path, utf8(content.slice("gitdir: ".length))) : undefined;

/** checkout の中の dir `path` の `.git` が gitfile なら、その指し先の実体 —— 盤面の git は使わず有界に読む。 */
function gitfileTarget(place: TaskCheckoutPlace, read: UntrustedRead, path: string, readPath = firstGitPath): string | undefined {
  if (!lstatSync(join(place.path, path, ".git"), { throwIfNoEntry: false })?.isFile()) return undefined;
  const target = lexicalGitfileTarget(place.path, path, readPath(read, `${path}/.git`));
  return target === undefined ? undefined : safeRealpath(target);
}

/** ADR 0509 決定2: 読めない worker の git の代わりに gitfile の文面だけを使う。 */
function fallbackLinkedWorktree(read: UntrustedRead, path: string): string | undefined {
  const gitfile = `${path}/.git`;
  const stat = checkoutPathStat(read.checkout, gitfile);
  if (stat === "obstructed" || !stat?.isFile() || stat.size > WORKER_FILE_CHUNK) return undefined;
  const target = lexicalGitfileTarget(read.checkout, path, completeGitPath(read, gitfile));
  return target !== undefined && dirname(target) === resolve(read.checkout, ".git", "worktrees") ? basename(target) : undefined;
}

/** 作業台を開く(ADR 0371 決定7・9 / ADR 0382 決定5): 鍵の作業台に人間の作業が残っていなければ(作りかけを含む)消して
 *  書く先の ref から作り直し、残っていればそのまま使う —— 開いた question は数えない。読めない作業台は消さずに `WorkbenchUnreadableError`
 *  を、ほかの失敗(上限超過を含む)は消さずにそのまま投げる。task の checkout と同じ作り手で作るので hook は無く、`updateInstead` だけを足して人間の clone からの push を受ける。
 *  人間の branch は書く先と同じ名前で checkout され、全部を展開する(sparse にしない)。開くたびに `board/*` を引き直す。`carried` が無いのは
 *  人間自身の内容の作業台。返すのは実体の綴りの在り処と、使い続ける作業台の持ち主の判定。 */
function openWorkbench(named: WorkspaceConfig, base: string, target: string, carried?: Carried, seed?: string): { path: string; owner: WorkbenchOwner } {
  const at = workbenchAt(named, base, target, carried);
  // 開くのは盤面の手 —— 作りかけは作り直す(ADR 0382 決定5・6)
  const owner: WorkbenchOwner = workbenchHasRepository(at) ? judgeOnDisk(named, at, target, carried, true, seed) : { kind: "nothing" };
  if (owner.kind === "nothing") removeTree(at, { maxRetries: 3 });
  const made = !existsSync(at);
  const path = made ? makeWorkbench(named, at, target, undefined, seed) : realpathSync(at);
  repointOpened(named, path, made, carried);
  return { path, owner };
}

/** disk にある作業台を盤面の手のある入口として判定する(帰責は `readingWorkbench`)。 */
function judgeOnDisk(named: WorkspaceConfig, at: string, target: string, carried?: Carried, inKey = true, seed?: string): WorkbenchOwner {
  const place = workbenchPlace(named, realpathSync(at));
  return readingWorkbench(at, () => {
    // ADR 0427 決定4: tip の持ち主が人間なら `humanWorkLeft` は ref を読まない —— 読めない ref を言わずに作業台の扱いを勧めない
    assertWorkbenchRefsRead(place.path);
    return judgeWorkbench(named, place, target, { carried, boardMove: true, inKey }, (owner, _read, judged) => {
      // ADR 0401: a retry can find a seed from an attempt with no question. Replace only a checkout still at that board seed without human work.
      if (seed && judged?.tip && judged.tip !== seed && judged.tip === workbenchRef(at, HANDOFF_SEED_REF) && humanWorkLeft(judged).length === 0) {
        const origins = readCheckoutOrigins(untrustedRead(place));
        const boardOnly = [...origins.refs.keys()].every((ref) => ref === HANDOFF_SEED_REF || ref === `refs/heads/${target}` || ref.startsWith(`refs/heads/${BOARD_BRANCHES}/`));
        if (boardOnly) return { kind: "nothing" };
      }
      return owner;
    });
  });
}

/** 盤面の手のある入口が disk の作業台を読む手の帰責 —— 作業台そのものの読みの失敗だけを `WorkbenchUnreadableError` にする。上限超過・
 *  host・名前の場所の側の失敗は、開き直しで直りうるので素のまま。 */
function readingWorkbench<T>(at: string, read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof CheckoutUnreadableError || cause instanceof WorktreeStatusError) throw new WorkbenchUnreadableError(at, cause);
    throw cause;
  }
}

/** 開く手が既にある作業台を読めない —— 盤面は消さないので、人間が直すまで開き直しても同じ(作り直しの失敗とは直し方が違う)。拒否文は修理を
 *  勧め、作業台を消せとは言わない: 消せば、読めなかった commit と stash を作業台ごと失う(ADR 0427 決定4)。 */
class WorkbenchUnreadableError extends Error {
  constructor(readonly at: string, cause: unknown) {
    super(cause instanceof WorkbenchGitError ? cause.gitMessage : cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const workbenchPlace = (named: WorkspaceConfig, path: string): UntrustedCheckout => ({ path, namedPlace: named, noun: "the workbench" });

/** 「無ければ消す」入口の repo の有無 —— 見えないことを無いことと読まない(ADR 0486 決定2 の削除の手は mode を戻して消し切る)。`.git` が
 *  ENOENT / ENOTDIR のときだけ無く、ほかの失敗は `WorkbenchUnreadableError`。 */
function workbenchHasRepository(at: string): boolean {
  try {
    statSync(join(at, ".git"));
    return true;
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return false;
    throw new WorkbenchUnreadableError(at, err);
  }
}

/** `at` の作業台が disk にあれば、実体の綴りで読む入口。無ければ undefined。 */
const workbenchOnDisk = (named: WorkspaceConfig, at: string): UntrustedCheckout | undefined => (placeHasRepository(at) ? workbenchPlace(named, realpathSync(at)) : undefined);

/** ADR 0382 決定2・6: 入口の鍵の作業台を読み、持ち主を判定する(`workbenchOwner`)。tip は ADR 0364 と同じ手で検証済みの写しに読み、
 *  `use` は判定と写しを受ける。書く先の branch が無い作業台(作りかけ)は写しを作らずに判定する —— 盤面の手のある入口(`boardMove`)では
 *  人間の作業が残っていなければ取り込むものは無く、無い入口では拒む。`carried` が無いのは人間自身の内容の作業台。 */
function judgeWorkbench<T>(
  named: WorkspaceConfig,
  place: UntrustedCheckout,
  target: string,
  { carried, boardMove, inKey = true, again }: { carried?: Carried; boardMove: boolean; inKey?: boolean; again?: string },
  use: (owner: WorkbenchOwner, read?: VerifiedTip, judged?: WorkbenchRead) => T,
): T {
  const targetSha = requiredRef(named.path, `refs/heads/${target}`);
  const sha = carried && carriedSha(named, carried);
  const judge = (workbench: WorkbenchRead) => workbenchOwner(workbench, sha ? { sha, inKey } : undefined, { boardMove, again });
  try {
    return withVerifiedUntrustedTip(place, target, (read) => {
      const workbench = { at: place.path, target, targetSha, tip: read.tip, verified: read.verified, own: read.own };
      // ADR 0411 決定2: 検証を通った盤面所有の写しにだけ名前の場所の objects を借りさせる —— 人間の作業台は借りない
      const owner = comparedWithNamedPlace(named, () => {
        borrowObjects(read.verified, [namedObjects(named)]);
        return judge(workbench);
      });
      return use(owner, read, workbench);
    });
  } catch (err) {
    if (!(err instanceof BranchMissingError)) throw err;
    const workbench = { at: place.path, target, targetSha, tip: undefined, verified: named.path };
    return use(judge(workbench), undefined, workbench);
  }
}

/** ADR 0411 決定2・5: 作業台は書く先の閉包を全部持つ複製 —— 閉包を受け取れない名前の場所(shallow を含む)からは作らず、名前の場所の側として
 *  拒む。番地を作れない・受け取った後に tree を展開できないのは、host と作業台の側の失敗のまま。 */
function makeWorkbench(named: WorkspaceConfig, at: string, target: string, { source, branch }: CopySource = { source: `refs/heads/${target}`, branch: target }, seed?: string): string {
  const unreadable = (cause: unknown) => namedClosureUnreadable(named, branch, "the workbench", cause);
  try {
    // shallow な名前の場所からの fetch は境界の ref を黙って拒み(git 2.47 の実測)、作りかけが別の git の失敗で落ちる —— 先に名指す
    try {
      assertNotShallow(named.path);
    } catch (cause) {
      throw unreadable(cause);
    }
    const config = { "receive.denyCurrentBranch": "updateInstead" };
    const refspecs = seed ? [`${seed}:${HANDOFF_SEED_REF}`] : [];
    return makeCheckout({ at, named, source: seed ?? source, branch: target, refspecs, description: `the workbench for ${target}`, config, fetchFailure: unreadable });
  } catch (err) {
    // ADR 0382 決定5: 作りかけを残さない —— 書く先の branch まで着いた作りかけは作業ツリーが tip と違い、人間の作業と見分けられずに残り続ける
    removeTree(at, { maxRetries: 3 });
    throw err;
  }
}

/** ADR 0414 決定4: 作業台を開く扉が準備(基準の比較か最初の撮り)より前に撃つ shallow の確かめ —— 文は作業台を作る手の名前の場所の側の拒否と
 *  同じ(ADR 0411 決定5、`head` が文の頭)。git が答えない名前の場所は今どおり準備が扱う(決定5)。前から disk にある作業台 `workbench` の
 *  `board/*` は、名前の場所の側で落ちた引き直し(`repointBoardRefs` の段A)と同じく消す。 */
function refuseShallowBeforePreparation(named: WorkspaceConfig, workbench: string, head = ""): void {
  try {
    assertNotShallow(named.path);
  } catch (cause) {
    if (!(cause instanceof ShallowRepositoryError)) return;
    if (placeHasRepository(workbench)) deleteRefs(workbench, `refs/heads/${BOARD_BRANCHES}/`);
    throw new DomainError(`${head}workspace ${named.name}: ${cause.message}`);
  }
}

/** 開くたびに `board/*` を引き直す。この呼び出しで作った作業台(`made`)の引き直しが落ちれば、消してから投げる —— 開けなかったと言う扉の後に
 *  作業台を残さない(ADR 0382 決定5)。 */
function repointOpened(named: WorkspaceConfig, path: string, made: boolean, carried?: Carried): void {
  try {
    readingWorkbench(path, () => repointBoardRefs(named, path, carried));
  } catch (err) {
    if (made) removeTree(path, { maxRetries: 3 });
    throw err;
  }
}

/** 作業台を開けなかった扉の文を `stop` で閉じる。名前の場所の側の拒否(ADR 0411 決定3・5)は開き直しでは直らないので、その文をそのまま言い、
 *  開き直しも作業台を消すことも誘わない。ほかは開けなかった理由と扉の答え直し `retry`(`subject` が文の頭)で、読めない作業台は直してから答え
 *  直させる(ADR 0427 決定4)。 */
function couldNotOpenWorkbench(err: unknown, retry: string, { subject = "The board", stop = "." } = {}): string {
  const why = err instanceof Error ? err.message : String(err);
  const repair = err instanceof WorkbenchUnreadableError ? "repair it by hand, then " : "";
  return settleFailure("workbenchNotOpened", err, {
    sayRefusal: () => `${why.replace(/\.$/, "")}${stop}`,
    sayRetry: () => `${subject} could not open the workbench (${why}); ${repair}${retry}${stop}`,
  });
}

/** 落ちた git の stderr(無ければ空)。 */
const stderrOf = (cause: unknown) => String((cause as { stderr?: unknown } | null)?.stderr ?? "");

/** 落ちた git や gh の文 —— stderr があればそれ(command line は object を名指さない)、無ければ失敗の文。 */
export const gitFailureText = (cause: unknown) => stderrOf(cause).trim() || (cause instanceof Error ? cause.message : String(cause));

/** ADR 0382 決定3・5: 人間担当の work 自身の作業台 (workspace, `task/<H>`) を開く —— 作り直さず、disk に repo が無いときだけ `copy` から作る。
 *  既定は `task/<H>`(取り込んでいない commit は戻らない、ADR 0374 決定2)、最初の `start_work` は固定より前に読む fork 元の commit
 *  (ADR 0414 決定2)。開くたびに `board/*` を引き直す。返すのは実体の綴りの在り処と、今作ったか。 */
function openHumanWorkWorkbench(named: WorkspaceConfig, base: string, target: string, copy?: CopySource): { path: string; opened: boolean } {
  const at = workbenchAt(named, base, target);
  const opened = !workbenchHasRepository(at);
  if (opened) removeTree(at, { maxRetries: 3 });
  const path = opened ? makeWorkbench(named, at, target, copy) : realpathSync(at);
  repointOpened(named, path, opened);
  return { path, opened };
}

/** ADR 0374 決定2: task の読みが運ぶ人間担当の work 自身の作業台 —— disk にある間だけ、実体の綴りの在り処(完了の dialog の text C4 も
 *  これを言う)と、task が未決着の間だけ、そこへ移るコマンドと clone の remote に足すコマンド(`workbenchCommands`)。`done` の後に
 *  残った作業台(text C7)は何も取り込まないので、push を誘わない。 */
export function humanWorkbenchDisplay(base: string, task: Task): { workbench: string | null; workbench_commands?: string[] } {
  const at = workbenchPath(base, { task: task.id });
  if (!placeHasRepository(at)) return { workbench: null };
  const path = realpathSync(at);
  return { workbench: path, ...(!isSettled(task.status) && { workbench_commands: workbenchCommands(path) }) };
}

/** spec #3273 group C(Surfaces): 人間担当の work の分解の応答に足す1行 —— 作業台の tip が持つ、`task/<H>` に無い commit の数を言う。
 *  無いか、作業台が disk に無いか書く先の branch が無ければ undefined。tip は ADR 0364 の手で検証済みの写しに読む。 */
export function notTakenInWarning(named: WorkspaceConfig, base: string, taskId: string): string | undefined {
  const target = taskBranch(taskId);
  const place = workbenchOnDisk(named, workbenchAt(named, base, target));
  if (place === undefined) return undefined;
  const count = judgeWorkbench(named, place, target, { boardMove: true }, (owner, read, judged) =>
    owner.kind === "mine" && read && judged ? Number(workerRepoGit(read.verified, "rev-list", "--count", read.tip, `^${judged.targetSha}`)) : 0,
  );
  if (count === 0) return undefined;
  return `the children fork from ${target}, and ${count} commit${count === 1 ? "" : "s"} in the workbench at ${place.path} ${count === 1 ? "is" : "are"} not taken in yet.`;
}

/** ADR 0382 決定3: 子の merge back の conflict を、書く先の人間担当の work 自身の作業台で受けるか —— 書き始め済み(`task_work_started`)で
 *  `done` の前だけ。それ以外は子ごとの作業台。 */
function humanWorkReceives(db: Db, target: string): boolean {
  const owner = target.startsWith("task/") ? getTask(db, taskIdOfBranch(target)) : undefined;
  return owner !== undefined && owner.assignee === HUMAN_ACTOR_ID && !isSettled(owner.status) && hasStartedWork(db, owner.id);
}

/** ADR 0371 決定7: 作業台の `refs/heads/board/*` を名前の場所の branch の今の値に引き直す —— 人間がそこへ書いたものは上書きされて
 *  消え、人間の branch と作業ツリーは動かさない。盤面が読むのは書く先の branch の tip だけ。 */
function repointBoardRefs(named: WorkspaceConfig, workbench: string, carried?: Carried): void {
  const boardRefs = `refs/heads/${BOARD_BRANCHES}/`;
  // ADR 0427 決定2: 作業台の読めない ref は作業台の側で拒む —— 確かめずに受け取れば、段A の fetch がその ref で落ちて名前の場所のせいになる
  assertWorkbenchRefsRead(workbench);
  // git は checkout 中の branch へ fetch しないので、HEAD が `board/*` に居れば同じ commit で切り離す(tree も index も動かさない)
  if (workbenchHeadBranch(workbench)?.startsWith(boardRefs)) {
    git(workbench, "update-ref", "--no-deref", "HEAD", requiredRef(workbench, "HEAD", workerRepoGit, true));
  }
  // `board/origin/<protected>` は盤面が origin から読んだばかりの保護ブランチ —— 追いつきの conflict が merge させる相手(text A2)。
  // 名前の場所の origin の他の写しは引かない —— 写し `refs/remotes/origin/task/<root>` は盤面が最後に push した値で、GitHub の head ではない
  // (ADR 0376 決定3)。`board/origin/task/<root>` を持つのは、鍵が GitHub の head を運ぶ作業台だけ —— その head は名前の場所のどの ref でもない
  // (写しは最後に push した値のまま)ので sha で引く(ADR 0376 決定4、text D1)
  const tracking = remoteTrackingRef(protectedBranch(named));
  const refspecs = [
    ...(isRemoteBacked(named) ? [`+${tracking}:${INCOMING_REFS}${shortRef(tracking)}`] : []),
    ...(typeof carried === "object" ? [`+${carried.sha}:${INCOMING_REFS}${shortRef(carried.ref)}`] : []),
  ];
  try {
    // ADR 0411 決定3・5 と追記(#3763): 段A —— 名前の場所から盤面だけの名前空間へ、作業台を作る fetch と同じ strict な検査で object ごと受け取る。
    // 落ちれば名前の場所の側で、古い `board/*` は消す(名前の場所の今の値に見えたまま残さない —— 次に開く手が引き直して同じ拒否を言う)。
    // shallow な名前の場所は境界の ref を黙って落とすので先に名指す
    try {
      assertNotShallow(named.path);
      // ADR 0481 決定10: tag を追わない —— 注釈付き tag の object は書く先の tip から辿れず、ブランチ外の作業として当たる
      fetchRefsUnder(workbench, [...STRICT_FETCH, "fetch", ...FETCH_FLAGS, "--no-tags"], named.path, { from: "refs/heads/", to: INCOMING_REFS, refspecs });
    } catch (cause) {
      deleteRefs(workbench, boardRefs);
      const repair = cause instanceof UnreadableRefError ? " Repair it by hand first." : "";
      const why = cause instanceof ShallowRepositoryError ? cause.message : `the board cannot give the named workspace's branches to the workbench as \`${boardBranch("*")}\`: ${gitFailureText(cause)}.${repair} The board opens no workbench for workspace ${named.name} until every branch of the named workspace at ${named.path} reads whole and passes that check.`;
      throw hostFailure(cause) ?? new NamedPlaceFetchError(`workspace ${named.name}: ${why}`, { cause });
    }
    // 段B —— 受け取った値を作業台の中で `board/*` へ移す。ここの失敗(人間の linked worktree が `board/*` に居る、残った lock)は作業台の側
    fetchRefsUnder(workbench, ["fetch", ...FETCH_FLAGS, "--prune"], ".", { from: INCOMING_REFS, to: boardRefs, bounded: true });
  } finally {
    deleteRefs(workbench, INCOMING_REFS);
  }
}

/** 作業台の `prefix` の下の ref を1つずつ消す —— 消せない ref があっても残りを消す(読めない ref が1つでもあれば何もしない)。 */
function deleteRefs(workbench: string, prefix: string): void {
  const refs = tryRead("workbenchRefs", () => [...refsUnder(workbench, prefix, true).keys()]);
  if (!refs.ok) return;
  for (const ref of refs.value) {
    try {
      git(workbench, "update-ref", "-d", ref);
    } catch (err) {
      settleFailure("workbenchRefRemoval", err, QUIETLY);
    }
  }
}

/** `board/*` を引き直す。作業台の ref が読めないか、名前の場所の側か host で落ちれば、その理由を返す。残りは言わない —— 作業台の中の git の失敗と、fetch の前に宣言を
 *  確かめる手(`isRemoteBacked`)の失敗で、後のほうでは包む commit も作業台に届いていない。どちらも次の拒否か開く手が引き直す。 */
function repointOrWhyNot(named: WorkspaceConfig, workbench: string, carried?: Carried): string | undefined {
  try {
    repointBoardRefs(named, workbench, carried);
    return undefined;
  } catch (err) {
    return settleFailure("workbenchRepoint", err, { sayWhy: ({ error }) => (error as Error).message, goOn: () => undefined });
  }
}

/** ADR 0371 決定7: 取り込みの拒否は `board/*` を引き直してから投げる。 */
function repointingOnRefusal<T>(named: WorkspaceConfig, workbench: string, intake: () => T, carried?: Carried): T {
  try {
    return intake();
  } catch (err) {
    // 引き直せなくても拒否の理由を人間に返す。名前の場所の側で落ちれば `board/*` は消えたので、拒否の文が誘う `board/*` の merge は届かない ——
    // 拒否の型のまま、その理由を足す
    if (err instanceof Error && err.cause instanceof BrokenTipError) throw err;
    const why = repointOrWhyNot(named, workbench, carried);
    if (why !== undefined && err instanceof Error) err.message = `${endSentence(err.message)} ${why}`;
    throw err;
  }
}

/** 取り込んだと言う文の頭(text C6 と、取り込みの後に作業台を消せなかった文)。 */
const tookIn = (target: string, { tip, commit }: { tip: string; commit: string }) => `took ${tip} in as ${commit} on ${target}.`;

/** spec #3273 の入口の表の後 / text C6: 作業台を残す取り込みの後、作業台の書く先の branch を読んだ tip からの CAS で包む commit へ進め、
 *  `board/*` を引き直して text C6 を返す。包む commit は人間の tip の tree を持つので作業ツリーは clean のまま。間に push が着いていれば
 *  進めずにそう言う。すでに包む commit に居れば(答え直しの前に進めていた、ADR 0401 決定4)進めずに進んだと読む。ref も event も書いた後
 *  なので、作業台の失敗では拒まない。`board/*` を名前の場所の側で引き直せなければ、進めずにその理由を言う。 */
function advanceKeptWorkbench(named: WorkspaceConfig, workbench: string, target: string, { tip, commit }: { tip: string; commit: string }, carried?: Carried): string {
  // 包む commit は名前の場所にしか無い —— `board/*` を引き直して object ごと作業台に届けてから進める(ADR 0411 決定2)
  const why = repointOrWhyNot(named, workbench, carried);
  // 包む commit が作業台に届いていない —— 進めず、`board/*` の merge を誘わずにその理由を言う
  if (why !== undefined) return `${tookIn(target, { tip, commit })} ${why}`;
  let advanced = true;
  try {
    // ADR 0401 決定4: 死の前に包む commit へ進めた作業台(答え直し)は進んだまま
    if (requiredRef(workbench, `refs/heads/${target}`, workerRepoGit, true) !== commit) workerRepoGit(workbench, "update-ref", `refs/heads/${target}`, commit, tip);
  } catch (err) {
    advanced = settleFailure("workbenchAdvance", err, { leaveToHuman: () => false });
  }
  return (
    `${tookIn(target, { tip, commit })} In a clone, fetch the workbench and fast-forward to \`${boardBranch(target)}\` before you write on.` +
    (advanced ? "" : ` Merge \`${boardBranch(target)}\` into your branch before the next take-in.`)
  );
}

/** 取り込みの手が受け取る束: 作業台の基点、入口、`workbench_taken_in` に残す回答者と、書く瞬間に読む時刻(#3384: 取り込みの前に await を挟む呼び手がある)。 */
export type IntakeContext = { workbenchBase: string; entry: IntakeEntry; answerer: Answerer; now: () => Date; humanInstructionSource?: string };

/** 取り込みの event の actor —— 回答者か呼び手(spec #3273 の識別子の表 / pin A5)。 */
export type Answerer = { actorId: string; origin: EventOrigin };

/** 作業台で ref を引き直す `board/` の下の名前(`shortRef` の短い名前から)。 */
const boardBranch = (short: string) => `${BOARD_BRANCHES}/${short}`;

/** 運ばれる側: 名前の場所の ref か、盤面が origin から読んだばかりの値をその名前で運ぶもの(ADR 0376 決定1・3 —— GitHub の head は名前の場所の
 *  ref に書かない。写し `refs/remotes/origin/task/<root>` は最後に push した値のまま)。鍵と `board/*` の名前は `ref` から、値は `sha` から。 */
type Carried = string | { ref: string; sha: string; label?: string };
const carriedRef = (carried: Carried) => (typeof carried === "string" ? carried : carried.ref);
const carriedSha = (named: WorkspaceConfig, carried: Carried) => (typeof carried === "string" ? requiredRef(named.path, carried) : carried.sha);

/** (書く先, 運ばれる側) の作業台の在り処(ADR 0382 決定1)—— 開く手・取り込む手・印を読む手が同じ綴りで引く。 */
const workbenchAt = (named: WorkspaceConfig, base: string, target: string, carried?: Carried) =>
  CHECKOUT_LAYOUT.workbench.at(base, named, target, carried && shortRef(carriedRef(carried)));

/** 人間の clone から同じことをする手(spec #3273 text の `{clone}`)。 */
const fromOwnClone = (target: string, ref: string) =>
  `(or, in your own clone with the workbench as a remote: fetch it, \`git merge <remote>/${ref}\`, and push ${target} to it)`;

/** ADR 0371 決定2〜5: 作業台の書く先の branch の tip を1度だけ読み、盤面所有の写しの中で取り込みの検査をすべて通してから、`use` に
 *  検証済みの写しと書く先の値を渡す —— 写しは `use` が返ると消える。拒否は ref も記録も書かない。tip がこの入口のものでなければ(ADR 0382 決定2)
 *  取り込むものが無く undefined。`carried` は tip が祖先に持つべき、merge で運ばれる側の ref(`refs/heads/*` か `refs/remotes/*`)で、人間自身の
 *  内容の作業台には無い。祖先のほかに履歴は、他の task のブランチの commit を持つ tip だけを入口が宣言した範囲で拒む(ADR 0382 決定4 と追記(#3769)
 *  —— `-s ours` も cherry-pick も、どの task のブランチにも無い commit の merge も通る)。`checks` は入口に固有の検査。 */
function inspectWorkbenchTip<T>(
  db: Db,
  named: WorkspaceConfig,
  place: UntrustedCheckout,
  target: string,
  carried: Carried | undefined,
  { approved, otherTasks, humanContent = false, admit, checkedTip, inKey, humanWork, humanInstructionChanges = false, returnValue, beforeWrite }: EntryChecks,
  use: (read: VerifiedTip, old: string, humanInstructions: readonly InstructionWrite[]) => T,
): T | undefined {
  const old = approved ?? requiredRef(named.path, `refs/heads/${target}`);
  const inputs = [{ branch: target, sha: old, label: target }];
  if (carried) {
    const branch = shortRef(carriedRef(carried));
    inputs.push({ branch, sha: carriedSha(named, carried), label: (typeof carried === "object" && carried.label) || branch });
  }
  const at = place.path;
  const again = humanWork?.again ?? "answer again";
  try {
    return judgeWorkbench(named, place, target, { carried, boardMove: !humanContent && !humanWork, inKey, again }, (owner, read) => {
      // ADR 0382 決定6: 人間担当の work の扉は作りかけ(書く先の branch が無い作業台)を disk から消えた作業台と同じに拒む(text C2e)
      if (owner.kind === "refuse") throw new IntakeRefusedError(humanWork && !read ? humanWork.gone : owner.reason);
      // ADR 0371 決定6: 検査した tree だけを書く —— 検査の間に動いた tip も、取り込むものが無くなった作業台も、検査していない
      if (checkedTip !== undefined && (owner.kind !== "mine" || read?.tip !== checkedTip)) throw new IntakeRefusedError(checkedTipMoved(at, target, checkedTip));
      if (owner.kind !== "mine" || !read) return undefined;
      admit?.();
      const { tip, verified } = read;
      const copy = { ...named, path: verified };
      // ADR 0411 決定3: 名前の場所の値と比べる手だけを名前の場所の側に包む —— 人間の作業ツリーの読みと拒否は包まない
      const withNamed = <V>(compare: () => V) => comparedWithNamedPlace(named, compare);
      const missing = withNamed(() => inputs.find(({ sha }) => !isAncestor(copy, sha, tip, workerRepoGit)));
      if (missing) {
        const merge = boardBranch(missing.branch);
        // spec #3273 text C2a: 人間担当の work の tip が欠くのは、子の成果が届いた `task/<H>`
        if (humanWork && missing.branch === target) {
          throw new IntakeRefusedError(`${target} has moved on since your tip (work of its children arrived). In the workbench at ${at}, on ${target}, run \`git merge ${merge}\` ${fromOwnClone(target, merge)}, then ${again}.`);
        }
        throw new IntakeRefusedError(`the workbench at ${at} is not ready: ${target} there does not contain ${missing.label} (\`${merge}\`). Run \`git merge ${merge}\` there ${fromOwnClone(target, merge)}, then ${again}.`);
      }
      const branches = withNamed(() => otherTaskBranches(db, named, verified, tip, [...inputs.map(({ sha }) => sha), ...(otherTasks.alsoExcluded?.() ?? [])], otherTasks.range));
      if (branches.length > 0) throw new IntakeRefusedError(otherTasks.refusalFor(branches, at));
      if (boardViewStatus(at, { ...verifiedTipBases(read), exclude: [] }).length > 0) {
        throw new IntakeRefusedError(`the workbench at ${at} has uncommitted changes — commit or discard them, then ${again}.`);
      }
      // ADR 0371 決定5 / ADR 0362 決定2 / ADR 0365 決定2: 完了の門と同じ検査を、入力の tip のどれとも違う entry にだけ —— 比べる相手は fork 元
      // との merge-base でなく入力の tip。運ばれてきただけの変更は人間の書いたものではない
      // ADR 0374 決定6: 人間が merge した帰り先の値も入力の tip —— そこから入った変更を人間の変更に数えない(pin C18)
      const merged = returnValue !== undefined && withNamed(() => isAncestor(copy, returnValue, tip, workerRepoGit)) ? [{ sha: returnValue }] : [];
      const inputTips = [...inputs, ...merged].map(({ sha }) => sha);
      const [first, ...rest] = withNamed(() => inputTips.map((sha) => diffTreeEntries(verified, sha, tip, { workerTree: true })));
      const differing = first!.filter(({ path }) => rest.every((delta) => delta.some((other) => other.path === path)));
      const refuse = (paths: string[], what: string, route = "") => {
        if (paths.length > 0) throw new IntakeRefusedError(`the tip of the workbench at ${at} changes ${paths.map(displayWorktreePath).join(", ")}, which ${what}; take that change out and commit, then ${again}.${route}`);
      };
      // ADR 0371 決定6: 人間自身の内容の入口は、書き込む tree が隠せない形を持てば(人間が変えたかに依らず)拒む
      const { unhideable } = recordedSettingsDisposition(verified, tip, workerRepoGit);
      refuse(unhideable && (humanContent || differing.some(({ path }) => path === unhideable.path)) ? [unhideable.path] : [], "is a shape the board cannot hide");
      // ADR 0371 決定5: 人間しか書けない path は purely-local の保護ブランチへ人間自身の内容を入れる入口だけが通す
      if (!humanContent) refuse(humanOnlyPathChanges(differing), "is written only by a human", humanOnlyPathRoute(db, named));
      refuse(gitlinkChanges(differing), "is a gitlink");
      // ADR 0448 決定8: 面接室の木には指示の file の門を掛けない。
      // ADR 0382 決定3: 運ばれる側を鍵に持たない子の merge back も、人間担当の work 自身の作業台で受ける。
      const instructions = isRemoteBacked(named) || isInterviewRoomName(db, named.name) ? undefined
        : withNamed(() => judgeIntakeInstructions(db, named, verified, tip, inputTips, differing, humanInstructionChanges || humanContent || humanWork !== undefined || inKey === false));
      if (instructions) refuse(instructions.untrusted, "is an untrusted instruction change");
      beforeWrite?.(read);
      return use(read, old, instructions?.human ?? []);
    });
  } catch (err) {
    if (err instanceof BrokenTipError) throw new IntakeRefusedError(`${err.message}; repair it by hand, then ${again}.`, { cause: err });
    // 上限超過の文は worker の tree を名指す —— 人間には作業台の在り処で言う
    if (err instanceof WorkerTreeGitTimeoutError) throw new IntakeRefusedError(err.about(`the workbench at ${at}`), { cause: err });
    throw err;
  }
}

/** 取り込みの検査が拒んだ —— 人間が作業台で直せる理由で、文はそのまま人間に届く。 */
class IntakeRefusedError extends Error {}

/** 検査した tip が取り込む時点の作業台の tip でない —— 検査していない tree は書かない。 */
const checkedTipMoved = (at: string, target: string, tip: string) =>
  `${target} in the workbench at ${at} is no longer ${tip}, the tip the board checked, so nothing was taken in. Answer again to check the tip it has now.`;

/** ADR 0371 決定4: 検査を通った tip を包む commit(第1親が書く先の値、第2親が人間の tip、tree は人間の tip)を作り、書く先の ref を旧値の CAS で
 *  口から書いて `workbench_taken_in` を残し、取り込んだ tip と包む commit を返す。 */
function takeInWorkbench(
  db: Db,
  named: WorkspaceConfig,
  place: UntrustedCheckout,
  target: string,
  carried: Carried | undefined,
  /** 取り込みが書く先へ運ぶ task —— 書き込みの記録が付く(ADR 0478 決定4)。人間自身の内容の入口は無い。 */
  taskId: string | null,
  { entry, answerer, now, humanInstructionSource }: IntakeContext,
  checks: EntryChecks,
): { tip: string; commit: string } | undefined {
  const ref = `refs/heads/${target}`;
  return inspectWorkbenchTip(db, named, place, target, carried, { ...checks, humanInstructionChanges: humanInstructionSource !== undefined }, ({ tip, verified, tipRef, own }, old, humanInstructions) => {
    carryIntoNamed(named, subjectOf(place), { source: verified, ref: tipRef, own, tip, description: "the workbench tip" });
    const commit = writeBoardMerge(db, named, `${tip}^{tree}`, old, tip, `Take in ${target} from the workbench`);
    // ADR 0401 決定1: Git の書き込みが済んでから記録する。間で落ちても、信頼できると誤記しない。
    advanceBranch(db, named, ref, old, commit, { reason: "take_in", taskId, at: now() });
    const record = () => {
      const at = now();
      if (humanInstructionSource !== undefined && humanInstructions.length > 0) {
        recordInstructionTrust(db, named.name, humanInstructions, "human", humanInstructionSource, at);
      }
      appendEvent(db, {
        taskId: null,
        ...answerer,
        at,
        payload: { kind: "workbench_taken_in", workspace: named.name, target: ref, tip, commit, entry, ...(carried !== undefined && { carried: carriedRef(carried) }) },
      });
    };
    // ADR 0405 決定1: 取り込みの event と人間名義の版を同じ transaction に刻む。
    if (humanInstructionSource === undefined || humanInstructions.length === 0) record();
    else db.transaction(record)();
    return { tip, commit };
  });
}

/** ADR 0382 決定4 の数える task の範囲: local 着地と `task/*` へ書く入口(追記、#3769)はすべての task(決着済み・cancel 済みを含む)、
 *  `take in` と封じ込めの回答は未決着か着地待ち(hold を含む)の task。 */
type TaskRange = "every task" | "unsettled or landing-waiting";

/** ADR 0382 決定4(#3352 の追記4)と追記(#3769): 作業台の tip が持つ、`excluded`(入口の入力の tip と、入口が足す帰り先・保護ブランチの今の値)の
 *  どれにも無い commit を含む task のブランチのうち、`range` の task のもの —— 入口は範囲と足す値を渡す。着地の済んだ task の commit は保護ブランチの
 *  今の値にある(保護ブランチへ書く入口では書く先、`task/*` へ書く入口では足す値)ので、範囲に入っても拒まない。worker の tip(ADR 0417)は
 *  名前の場所へ運んだ後に名前の場所で数える —— `verified` に名前の場所を渡す(検証済みの写しに objects を借りさせない、ADR 0412 決定2)。 */
function otherTaskBranches(db: Db, named: WorkspaceConfig, verified: string, tip: string, excluded: string[], range: TaskRange): string[] {
  const branches = new Map([...refsUnder(named.path, "refs/heads/task/")].map(([ref, sha]) => [shortRef(ref), sha]));
  if (range === "unsettled or landing-waiting") {
    for (const branch of [...branches.keys()]) if (!unsettledOrLandingWaiting(db, taskIdOfBranch(branch))) branches.delete(branch);
  }
  return foreignTaskBranches(verified, named.path, tip, excluded, branches);
}

/** ADR 0382 決定4: 未決着か着地待ち(hold は着地待ち)の task。done の task の内容は帰り先を辿って根の着地でだけ保護ブランチに入るので、
 *  祖先に cancel のあるものは着地を待たない。盤面の知らない名前の `task/*` は task ではない。 */
function unsettledOrLandingWaiting(db: Db, id: string): boolean {
  const task = getTask(db, id);
  if (task === undefined || task.status === "cancelled") return false;
  if (!isSettled(task.status)) return true;
  return !underCancel(db, id);
}

/** 祖先に cancel された task がある。 */
const underCancel = (db: Db, id: string) =>
  db.prepare(`${ancestorsSql("?")} SELECT 1 FROM tasks WHERE id IN (SELECT id FROM ancestors) AND status = 'cancelled'`).get(id) !== undefined;

/** 他の task の commit を持つ tip の拒否文の結び: 運ばれる側 `carried` だけを merge し直す手(local 着地と、運ばれる側のある `task/*` へ書く入口)。
 *  `drops` はやり直しが落とすもの。 */
const mergeOnlyCarried = (target: string, carried: string, again: string, drops = "your merge") =>
  `Start ${target} in the workbench over with \`git reset --hard ${boardBranch(target)}\` — this drops ${drops} there too — then merge only ` +
  `\`${boardBranch(carried)}\`, resolve its conflict again and ${again}.`;

/** ADR 0382 追記(#3769): `task/*` へ書く入口の他の task の検査 —— 範囲はすべての task。入力の tip のほかに、保護ブランチの今の値(remote-backed では
 *  盤面が読んだ origin の値 —— 着地した task の commit はそこにある)と、`returnValue` が読む帰り先の今の値(人間はそれを merge する、ADR 0374 決定6。
 *  tip が含むかに依らない)の commit も数えない。拒否文の結びは、運ばれる側の無い入口では自分の commit だけを残す手を、ある入口では `carried` だけを
 *  merge し直す手を言う(`dropsOwnWork` は人間担当の work 自身の作業台で子を受ける入口 —— 書きかけの commit も落ちる)。 */
function taskWriteOtherTasks(
  db: Db,
  named: WorkspaceConfig,
  { target, again, carried, dropsOwnWork = false, returnValue }: { target: string; again: string; carried?: string; dropsOwnWork?: boolean; returnValue?: () => string | undefined },
): EntryChecks["otherTasks"] {
  const closing =
    carried === undefined
      ? `To keep only your own commits, start ${target} in the workbench over with \`git reset --hard ${boardBranch(target)}\` and commit them again — \`git cherry-pick\` copies a change you still want without its history — then ${again}.`
      : mergeOnlyCarried(target, carried, again, dropsOwnWork ? "your merge and your own commits not taken in yet" : undefined);
  const refusalFor = (branches: string[], at: string) =>
    branches.map((branch) => `the tip of the workbench at ${at} contains commits of ${otherTaskClause(db, branch)}`).join(" ") + ` ${closing}`;
  return { range: "every task", refusalFor, alsoExcluded: () => taskWriteExcluded(named, returnValue) };
}

/** ADR 0382 追記(#3769) / ADR 0417 決定2: `task/*` へ書く手が入力の tip のほかに数えない、保護ブランチの今の値(remote-backed では盤面が読んだ
 *  origin の値)と、`returnValue` が読む帰り先の今の値。 */
const taskWriteExcluded = (named: WorkspaceConfig, returnValue?: () => string | undefined): string[] =>
  [requiredRef(named.path, exactProtectedBranchRef(named)), returnValue?.()].filter((sha) => sha !== undefined);

/** 他の task の commit を持つ tip の拒否文の、ブランチ `branch` を名指して盤面がその成果を運ぶか(cancel 済みなら運ばない)を言う句。 */
function otherTaskClause(db: Db, branch: string): string {
  const id = taskIdOfBranch(branch);
  const cancelled = getTask(db, id)?.status === "cancelled" || underCancel(db, id);
  return `${branch}, ${cancelled ? "which was cancelled, so the board does not carry its work." : "and the board carries a task's work itself — a child's by its merge back, a root's by its landing."}`;
}

/** ADR 0492 決定6: merge back の作業台の question の `take in` —— その子を運ぶ鍵の作業台が取り込める tip を持てば取り込む(ADR 0382 決定1)。 */
function takeInMergeBack(db: Db, named: WorkspaceConfig, { target, carried }: ConflictPair, intake: IntakeContext) {
  const ref = incomingRef(named, carried);
  const taskId = ref === exactProtectedBranchRef(named) ? taskIdOfBranch(target) : taskIdOfBranch(carried);
  const humanWork = humanWorkReceives(db, target);
  // ADR 0382 追記(#3769): 人間担当の work 自身の作業台の tip は書きかけも運び、そこには帰り先の merge がありうる。帰り先が読めなければ(帰り先なし、
  // ref が無い)足さない —— 数える側に倒れて取り込みの拒否になり、取り込みの回答を git の失敗で落とさない
  const returnValue = () => {
    try {
      return returnBranchOf(db, named, getTask(db, taskIdOfBranch(target))!, "complete", intake.now()).sha;
    } catch {
      return undefined;
    }
  };
  const otherTasks = taskWriteOtherTasks(db, named, { target, again: "answer again", carried, dropsOwnWork: humanWork, returnValue: humanWork ? returnValue : undefined });
  return takeInExistingWorkbench(db, named, target, ref, taskId, intake, { checks: { otherTasks }, humanWork });
}

/** ADR 0376 決定8: 昇格の retry は追いつきの前に、(`task/<root>`, origin の保護ブランチ) の作業台が取り込める tip を持てば先に取り込み、
 *  作業台を残したならその text C6 を、消せなかったならそう言う文を返す。運ばれる側は origin の保護ブランチ(text A2)。 */
export function takeInCatchUp(db: Db, workspace: WorkspaceConfig, taskId: string, intake: IntakeContext): string | undefined {
  const [target, carried] = [taskBranch(taskId), exactProtectedBranchRef(workspace)];
  const otherTasks = taskWriteOtherTasks(db, workspace, { target, again: "answer again", carried: shortRef(carried) });
  return takeInExistingWorkbench(db, workspace, target, carried, taskId, intake, { checks: { otherTasks } })?.kept;
}

/** ADR 0382 決定1: preserve the workbench key and its `board/origin/task/*` alias for work already in progress. */
const outsideHeadRef = (taskId: string) => remoteTrackingRef(taskBranch(taskId));
const outsideHead = (taskId: string, head: string, label?: string): Carried => ({ ref: outsideHeadRef(taskId), sha: head, label });

/** ADR 0376 決定4・7・8: 昇格の retry と、外の push が落とした内容の merge question への `merge` は、追いつきより前に、
 *  (`task/<root>`, GitHub の head) の作業台が取り込める tip を持てば先に取り込み、
 *  取り込んだなら、作業台を残したときの text C6 か消せなかったときの文を返す。tip が今読んだ head を欠けば、`board/origin/task/<root>` をその head へ引き直して拒む。 */
export function takeInOutsideHead(db: Db, workspace: WorkspaceConfig, taskId: string, head: string, label: string, intake: IntakeContext): { kept: string | undefined } | undefined {
  const target = taskBranch(taskId);
  const otherTasks = taskWriteOtherTasks(db, workspace, { target, again: "answer again", carried: shortRef(outsideHeadRef(taskId)) });
  return takeInExistingWorkbench(db, workspace, target, outsideHead(taskId, head, label), taskId, intake, { checks: { otherTasks } });
}

/** 入口に固有の検査。`approved` は書く先の値として使う ADR 0103 の突き合わせが認めた値(その後に動いた値は CAS が拒む)。`otherTasks` は
 *  ADR 0382 決定4 と追記(#3769): どの入口も宣言する、数える task の範囲と、その task の commit を持つ tip の拒否文(ブランチと作業台の在り処を受ける)、
 *  入力の tip のほかに数えない値。`humanContent` は
 *  人間自身の内容の入口(`take in`)—— 盤面の手が無く、人間しか書けない path を通し、書き込む tree が隠せない形を持てば拒む。
 *  `admit` は tip がこの入口のものと判ったときだけ掛ける入口の条件(拒むなら投げる)。`checkedTip` は書く前に組の検査を通した tip で、
 *  読んだ tip がこれでなければ拒む(ADR 0371 決定6)。 */
type EntryChecks = {
  approved?: string;
  /** 省略できない(ADR 0382 追記、#3769)—— 入口を足せば範囲を書かなければ型で落ちる。`alsoExcluded` は入力の tip のほかに数えない値で、tip を数えるときだけ読む。 */
  otherTasks: { range: TaskRange; refusalFor: (branches: string[], at: string) => string; alsoExcluded?: () => string[] };
  humanContent?: boolean;
  /** This entrance can attest a new instruction version written by the human in the workbench. */
  humanInstructionChanges?: boolean;
  admit?: () => void;
  checkedTip?: string;
  /** 鍵に運ばれる側が入っているか(ADR 0382 決定3: 人間担当の work 自身の作業台は子の入口を鍵に持たない)。既定は入っている。 */
  inKey?: boolean;
  /** 人間担当の work 自身の入口(ADR 0374 決定5〜7、ADR 0382 決定3・6): 盤面の手が無い。`again` は拒否文の答え直し、`gone` は作りかけの拒否文。 */
  humanWork?: { again: string; gone: string };
  /** 内容の検査だけに数える入力の tip —— tip がそれを含むときだけ(ADR 0374 決定6 の帰り先の値)。 */
  returnValue?: string;
  /** 検査を全部通った tip を書く直前に掛ける入口の検査(拒むなら投げる)。 */
  beforeWrite?: (read: VerifiedTip) => void;
};

/** 鍵の作業台があれば取り込み、包む commit と、作業台を残したか消せなかったときの文を返す(取り込むものが無ければ undefined)。拒否は
 *  `board/*` を引き直してから投げる。取り込んだ後の片付けは `settleTakenInWorkbench`。 */
function takeInExistingWorkbench(
  db: Db,
  named: WorkspaceConfig,
  target: string,
  carried: Carried,
  taskId: string,
  intake: IntakeContext,
  /** `checks` は入口に固有の検査。`humanWork` は ADR 0382 決定3: 書く先の人間担当の work 自身の作業台で受ける —— 鍵に運ばれる側は入らず、
   *  `done` まで消さない(決定5)。 */
  { checks, humanWork = false }: { checks: EntryChecks; humanWork?: boolean },
): { commit: string; kept: string | undefined } | undefined {
  const place = workbenchOnDisk(named, humanWork ? workbenchAt(named, intake.workbenchBase, target) : workbenchAt(named, intake.workbenchBase, target, carried));
  if (place === undefined) return undefined;
  const taken = repointingOnRefusal(named, place.path, () => takeInWorkbench(db, named, place, target, carried, taskId, {
    ...intake, ...(humanWork && { humanInstructionSource: taskIdOfBranch(target) }),
  }, { ...checks, inKey: !humanWork }), carried);
  if (taken === undefined) return undefined;
  if (humanWork) return { commit: taken.commit, kept: advanceKeptWorkbench(named, place.path, target, taken, carried) };
  return { commit: taken.commit, kept: settleTakenInWorkbench(named, place, target, carried, taken, false) };
}

/** ADR 0382 決定5 / ADR 0401 決定4: 鍵の作業台の取り込みの後の片付け —— 取り込みの直後(`taken` は取り込んだ tip と包む commit)と、
 *  取り込みで着地した後・記録の前に死んだ盤面の答え直し(`reanswer`。`taken` は着地の commit の第2親とその commit で、着地の merge(第2親が
 *  task の tip)と第2親の無い着地は取り込みではないので無い —— ADR 0418 決定3)が共有する。tip が取り込んだまま(取り込んだ tip か、答え直しでは進めた後の包む commit)で人間の作業が残っていなければ消し、
 *  残っていれば残してその branch を包む commit へ進め、text C6 を返す。読めなければ、最初の回答は残して進める。答え直しは、死の後に人間が
 *  commit していれば(持ち主 `mine`)残してそう言い、取り込みでない着地・ほかへ動いた tip・読めない作業台は何もせず残す。投げない —— ref も event
 *  も書いた後なので拒まない(ADR 0401 決定1 の (3))。 */
function settleTakenInWorkbench(
  named: WorkspaceConfig,
  place: UntrustedCheckout,
  target: string,
  carried: Carried,
  taken: { tip: string; commit: string } | undefined,
  reanswer: boolean,
): string | undefined {
  const judged = tryRead("takenInWorkbench", () => judgeWorkbench(named, place, target, { carried, boardMove: true }, (owner, read) => ({ owner, tip: read?.tip })));
  if (!judged.ok) return reanswer || taken === undefined ? undefined : advanceKeptWorkbench(named, place.path, target, taken, carried);
  const { owner, tip } = judged.value;
  if (reanswer && owner.kind === "mine") return notTakenInKept(place.path);
  if (taken === undefined) return undefined;
  const takenIn = tip === taken.tip || (reanswer && tip === taken.commit);
  if (reanswer && !takenIn) return undefined;
  if (owner.kind !== "nothing" || !takenIn) return advanceKeptWorkbench(named, place.path, target, taken, carried);
  return removeWrittenWorkbench(place.path, tookIn(target, taken));
}

/** `intake` question の選択肢(spec #3273 の識別子の表)。 */
export const INTAKE_OPTIONS = ["take in", "close"] as const;

/** その workspace の開いた `intake` question の id。 */
export function openIntakeQuestionId(db: Db, name: string): string | undefined {
  const row = db
    .prepare("SELECT id FROM tasks WHERE type = 'question' AND status = 'todo' AND question_intake_workspace = ? ORDER BY rowid LIMIT 1")
    .get(name) as { id: string } | undefined;
  return row?.id;
}

/** spec #3273 text D6(ADR 0376 決定12): remote-backed の workspace で人間しか書けない path を入れる道。 */
const originRoute = (named: WorkspaceConfig) =>
  ` Put the change into origin's ${protectedBranch(named)} — a fast-forward push from your own clone, or a merge of your own PR. ` +
  `Never push from ${named.path}. Tasks that have already forked do not get it; it takes effect from the next fork.`;

/** spec #3273 text A7c の出口: 人間しか書けない path を入れる道 —— purely-local なら開いた `intake` question か `open_workbench`、
 *  remote-backed なら text D6。 */
function humanOnlyPathRoute(db: Db, named: WorkspaceConfig): string {
  if (isRemoteBacked(named)) return originRoute(named);
  const question = openIntakeQuestionId(db, named.name);
  return question
    ? ` To change a human-only path, use the intake question ${question} of workspace ${named.name}.`
    : ` To change a human-only path, open a workbench for ${named.name} (\`open_workbench\`).`;
}

/** spec #3273 への上書き(ADR 0382 決定4): 人間自身の内容の作業台が書く先に無い commit をすでに持つとき、それと捨て方を言う句(text A13・A14)。 */
const heldCommitsClause = (owner: WorkbenchOwner, branch: string) =>
  owner.kind === "mine"
    ? ` The workbench already holds commits that ${branch} does not have; to start over from the board's value, run \`git reset --hard ${boardBranch(branch)}\` there.`
    : "";

/** spec #3273 text B8 の remote-backed の文。 */
const pushFixToOrigin = (branch: string) => ` Push the fix to origin's ${branch} from your own clone, then answer.`;

/** spec #3273 text B8 の purely-local の文。 */
const commitFixInWorkbench = (path: string, branch: string) => ` The board opened the workbench at ${path}: commit the fix there on ${branch}, then answer.`;

/** 作業台が無いときの出口 —— 封じ込めの回答は作業台を開かない(無ければ検査だけ)ので、開き直す手は `open_workbench`。 */
const openWorkbenchExit = (branch: string) => `open it with \`open_workbench\`, commit the fix there on ${branch}, then answer`;

/** 人間自身の内容の作業台が書く先の branch とともに disk にある。 */
const holdsTargetBranch = (at: string, branch: string) =>
  placeHasRepository(at) && readingWorkbench(at, () => workbenchRef(at, `refs/heads/${branch}`) !== undefined);

/** ADR 0373 決定9: 組の停止が開く作業台 —— 開くのは鍵ごとに冪等で、書く先の branch のある作業台は作り直さない(無視された file も人間のもの)。
 *  作りかけは開く手の規則で作り直す。返すのは修理の道の文(text B8、ADR 0382 決定4 の句)。開けなければそう言う(fail-closed)。registry の止まりだけは投げ直す
 *  —— 止まりは立て済みで、組の停止を重ねない(ADR 0444 決定1)。 */
function containmentStopRoute(db: Db, named: WorkspaceConfig, base: string, now: Date): string {
  const branch = protectedBranch(named);
  const route = tryRead("containmentWorkbench", () => {
    if (isRemoteBacked(withRememberedRepoCheck(db, named, () => now))) return pushFixToOrigin(branch);
    const at = CHECKOUT_LAYOUT.workbench.at(base, named, branch);
    let opened: { path: string; owner: WorkbenchOwner };
    if (holdsTargetBranch(at, branch)) {
      opened = { path: realpathSync(at), owner: judgeOnDisk(named, at, branch) };
      repointOpened(named, opened.path, false);
    } else opened = openWorkbench(named, base, branch);
    return `${commitFixInWorkbench(opened.path, branch)}${heldCommitsClause(opened.owner, branch)}`;
  });
  return route.ok ? route.value : ` ${couldNotOpenWorkbench(route.reason, openWorkbenchExit(branch))}`;
}

/** ADR 0373 決定9: (Harness, workspace) の組を止める唯一の口 —— purely-local の workspace なら人間自身の内容の作業台を開いて、組の Quarantine を
 *  登録し、止めた資源を返す。remote-backed の workspace と面接室の名前には作業台を開かない。理由には修理の道を足す(text B8、Codex は text G1)。 */
export function stopContainmentPair(db: Db, harness: Harness, named: WorkspaceConfig, reason: string, base: string, now: Date): ResourceStop {
  const stop = (text: string) => registerResourceStop(db, "workspaceContainment", workspaceContainmentValue(harness, named.name), text, now);
  if (isInterviewRoomName(db, named.name)) return stop(reason);
  const route = containmentStopRoute(db, named, base, now);
  return stop(`${endSentence(reason)}${harness === "codex" ? ifTheSkillIsTracked(route) : route}`);
}

/** ADR 0371 決定6 / ADR 0382 決定5: `open_workbench` —— purely-local の workspace の人間自身の内容の作業台 (workspace, 保護ブランチ) を開き、
 *  workspace に `intake` question を1つ立てる。question が開いていて作業台が書く先の branch とともに disk にあれば `board/*` の引き直しのほかは何も変えず(pin A13)、
 *  同じ question を名指す。そうでなければ開く手の規則で開く —— question が開いていて作業台が disk に無いか作りかけなら作り直す。
 *  remote-backed の workspace は拒む(text A9)。基準の行が無ければ、開く前に最初の撮りをする(ADR 0383 決定2、`captureFirstBaseline`)。
 *  question の登録者は呼び手。返すのは text A14。`board` は pickup の最初の撮りと同じ確認が引く registry の口と盤面の固定点。 */
export async function openHumanContentWorkbench(
  db: Db,
  workspace: WorkspaceConfig,
  base: string,
  caller: Answerer,
  now: () => Date,
  board: { resolveRegistered: WorkspaceResolver | undefined; boardState?: BoardState },
): Promise<string> {
  const branch = protectedBranch(workspace);
  if (isRemoteBacked(withRememberedRepoCheck(db, workspace, now))) {
    throw new DomainError(`workspace ${workspace.name} is remote-backed, so ${branch} is changed on origin.${originRoute(workspace)}`);
  }
  const at = CHECKOUT_LAYOUT.workbench.at(base, workspace, branch);
  if (!holdsBaseline(db, workspace.name)) await captureFirstBaseline(db, workspace, at, { ...board, now });
  // ADR 0436 決定3・4: 最初の撮りの後も、作業台の `board/*` を名前の場所から引き直す前に印を照らす —— 食い違えば撮りの前と同じ text C1a で拒む
  else await preparedOrRefused(db, workspace, "open a workbench", { now }, async () => assertWorkspaceBelongingMark(db, workspace, board.boardState?.homeId, now()));
  let question = openIntakeQuestionId(db, workspace.name);
  let opened: { path: string; owner: WorkbenchOwner };
  try {
    // 書く先の branch の確かめも作業台に撃つ git —— 読めなければ question が閉じているときと同じ文(#3587)
    if (question !== undefined && holdsTargetBranch(at, branch)) {
      opened = { path: realpathSync(at), owner: judgeOnDisk(workspace, at, branch) };
      // 開くたびに `board/*` を引き直す —— 前の引き直しが名前の場所の側で落ちて消えた `board/*` を、名前の場所の拒否として言い直す(ADR 0411 決定5)
      repointOpened(workspace, opened.path, false);
    } else opened = openWorkbench(workspace, base, branch);
  } catch (err) {
    if (err instanceof WorkbenchUnreadableError) throw new DomainError(`the board cannot read the workbench at ${err.at} (${err.message}); repair it by hand, then open it again.`);
    throw new DomainError(couldNotOpenWorkbench(err, "open it again", { subject: "the board" }));
  }
  const { path, owner } = opened;
  const held = heldCommitsClause(owner, branch);
  if (question === undefined) {
    // spec #3273 text A13
    const title = `take in commits for ${branch} of workspace ${workspace.name}`;
    question = registerTask(
      db,
      {
        type: "question",
        title,
        purpose:
          `You opened the workbench at ${path}. Commit on ${branch} there ${fromOwnClone(branch, boardBranch(branch))}. ` +
          `\`take in\`: the board checks the tip and writes it to ${branch}. \`close\`: closes this question and takes nothing in; the workbench stays on disk.${held}`,
        completion_criteria: "a human takes the workbench's commits in or closes the question",
        question: [{ title, options: [...INTAKE_OPTIONS], recommendation: INTAKE_OPTIONS[0] }],
        question_kind: { kind: "intake", workspace: workspace.name },
        workspace: workspace.name,
      },
      now(),
      caller.actorId,
      caller.origin,
    ).id;
  }
  // spec #3273 text A14
  return `opened the workbench at ${path} for ${branch} of workspace ${workspace.name}; answer question ${question} when your commits are there.${held}`;
}

/** 基準の行の無い名前の最初の撮りを止めている Quarantine —— その種類と値、止めている workspace の名前、開いている question。 */
type FirstCaptureHold = { quarantine: "workspace" | "workspaceContainment"; value: string; workspace: string; question: string };

/** ADR 0373 決定13 追記: 基準の行の無い名前 `name` の最初の撮りを止めている Quarantine —— その名前自身の Quarantine と、
 *  基準の行を持つ面接室でない名前の Quarantine(workspace・組の封じ込め)。無ければ undefined。 */
function firstCaptureHold(db: Db, name: string): FirstCaptureHold | undefined {
  const own = openQuarantineQuestion(db, "workspace", name);
  if (own) return { quarantine: "workspace", value: name, workspace: name, question: own.id };
  const open = [
    ...[...openQuarantineQuestions(db, "workspace")].map(([value, question]): FirstCaptureHold => ({ quarantine: "workspace", value: value!, workspace: value!, question })),
    ...[...openQuarantineQuestions(db, "workspaceContainment")].map(([value, question]): FirstCaptureHold => ({
      quarantine: "workspaceContainment",
      value: value!,
      workspace: parseWorkspaceContainmentValue(value!).workspace,
      question,
    })),
  ];
  return open.find((held) => holdsFirstCaptures(db, held.workspace));
}

/** ADR 0383 決定1・2: 基準の行の無い名前の `open_workbench` は、pickup の最初の撮りと同じ準備を通ってから撮る —— 基準の行を持つ名前の
 *  Quarantine が開いている間の待ち(ADR 0373 決定13 追記。この名前自身の Quarantine の間も pickup と同じく進まない)、pickup が開く前に
 *  掛ける項、決定13 の確認と全撮り(`prepareRefBaseline`)。判定は pickup と同じ関数が持つ。落ちれば作業台を開かずに拒む
 *  (どの失敗が場所を Quarantine で止めるかは `preparedOrRefused`)。Quarantine の待ちの後、撮る前に
 *  shallow な名前の場所を拒む(ADR 0414 決定4、`workbench` は開く作業台の番地)。 */
async function captureFirstBaseline(
  db: Db,
  workspace: WorkspaceConfig,
  workbench: string,
  board: { resolveRegistered: WorkspaceResolver | undefined; boardState?: BoardState; now: () => Date },
): Promise<void> {
  refuseWhileHeld(db, workspace.name, "open a workbench");
  // ADR 0414 決定4: shallow の確かめは撮るより前 —— 拒んだ扉は基準の行を残さない
  refuseShallowBeforePreparation(workspace, workbench);
  const { now } = board;
  const named = withRememberedRepoCheck(db, workspace, now);
  await preparedOrRefused(db, workspace, "open a workbench", { now }, async () => {
    fireBeforeOpenPredicates(named, checkoutPickupPredicates(named, board.boardState));
    prepareRefBaseline(db, named, { resolveRegistered: board.resolveRegistered, now });
  });
}

/** spec #3273 text C1a: 盤面の行為 `verb` を止めている Quarantine を名指して拒む。 */
const quarantinedRefusal = (verb: string, name: string, question: string) =>
  new DomainError(`cannot ${verb}: workspace ${name} is quarantined — answer question ${question} first.`);

/** その workspace の Quarantine が開いている間は拒む(#3155 の追加要件)。基準の行の無い名前は、基準の行を持つ名前の Quarantine の間も
 *  待つ(ADR 0373 決定13 追記 —— `firstCaptureHold` は自分の Quarantine を先に見る)。text C1a。 */
export function refuseWhileHeld(db: Db, name: string, verb: string): void {
  const own = openQuarantineQuestion(db, "workspace", name);
  const held = holdsBaseline(db, name) ? own && { workspace: name, question: own.id } : firstCaptureHold(db, name);
  if (held) throw quarantinedRefusal(verb, held.workspace, held.question);
}

/** The types whose repair is local, of the named place's side: a place that overlaps the board's fixed points (ADR 0377 決定4), a worker-withheld sections
 *  declaration that does not apply (ADR 0493 決定3), and a skill name overlap on the protected branch (ADR 0498 決定6). The
 *  human doors and the entrance before the slot ask it, because they still ask for guidance on the rest of that family. */
const LOCAL_REPAIRS = [BoardStateOverlapError, WithheldSectionsMismatchError, SkillNameOverlapError] as const;
const repairedLocally = (err: unknown): boolean => LOCAL_REPAIRS.some((type) => (err instanceof PickupGateError ? err.cause : err) instanceof type);

/** The families whose repair is local: a different origin or declared repo (ADR 0378 決定3・6〜8), another home's belonging mark (ADR 0436
 *  決定4). */
const LOCAL_REPAIR_FAMILIES: readonly FailureFamily[] = ["remoteMismatch", "rememberedRepo", "belongingMark"];

/** A failure no token probe can repair, so no repo-access guidance is added. The human doors ask this, because they take no destination from
 *  the table for the failure they caught (ADR 0522 決定1). The pickup asks for less guidance: its cells send the whole named place's side to `placeQuarantine`. */
export function isLocalRepair(err: unknown): boolean {
  return LOCAL_REPAIR_FAMILIES.includes(failureFamilyOf(err)) || repairedLocally(err);
}

/** ADR 0067 決定2 の pickup 側の扉。pickup の門と準備の失敗を、`withRepoAccessGuidance` が案内を連ねた原因で quarantine する。表の
 *  `guidedPlaceQuarantine` の実行で、どの失敗がここへ来るかは表が決める。 */
export async function quarantineWithRepoAccessGuidance(
  db: Db,
  github: GitHubClient | undefined,
  workspace: WorkspaceConfig,
  err: unknown,
  now: () => Date,
  live: () => boolean,
): Promise<ResourceStop | undefined> {
  const read = await withRepoAccessGuidance(db, github, workspace, err, now, live);
  return read && (read.stop ?? quarantineWorkspace(db, workspace.name, read.cause, now()));
}

/** 案内を連ねた原因を返す(案内の宛先の読みが場所を止めれば、その停止)。失敗が落ちた瞬間に**1回だけ**、その repo の token を仲介が
 *  出せるかを訊き、出せなければ install の案内を原因に連ねる(修復の中身は ADR 0093 決定8)。
 *
 *  訊かない条件は3つで、どれも元の原因をそのまま返す: 案内の要らない型の失敗(`LOCAL_REPAIRS`)、`github` 不在(盤面が GitHub 身元を
 *  持たない)、`repo` が github.com を指していない(非 GitHub の remote / remote 正本の宣言そのものが無い)。撃ち直しはしない —— install も
 *  push 権限も GitHub 側の人間の操作であり、盤面がこの場で直せる手は無い。`live` は pickup の継続の門(#1973): 失敗が届いた時点か
 *  修復の問い合わせの後に session が終わっていれば undefined で、呼び手は quarantine もしない —— 資源の事実は次の pickup が同じ準備で
 *  やり直す。 */
async function withRepoAccessGuidance(
  db: Db,
  github: GitHubClient | undefined,
  workspace: WorkspaceConfig,
  err: unknown,
  now: () => Date,
  live: () => boolean = () => true,
): Promise<{ stop: ResourceStop } | { stop?: undefined; cause: unknown } | undefined> {
  if (!live()) return undefined;
  let guidance: string | null = null;
  if (!repairedLocally(err)) {
    // 宣言そのものが無い(`isRemoteBacked` が偽)workspace も、非 GitHub の remote と同じ `undefined` に落ちる —— どちらもこの扉を持たない
    let ref: RepoSlug | undefined;
    try {
      ref = workspaceNetworkDestination(workspace)?.github;
    } catch (cause) {
      return settleFailure("guidanceDestination", cause, { placeQuarantine: ({ error }) => ({ stop: quarantineWorkspace(db, workspace.name, error, now()) }) });
    }
    // 仲介の断りも到達失敗も `tokenRefusal` が理由の文字列に畳むので、ここは投げない
    if (github && ref) guidance = (await repairRepoAccess(github, ref)).guidance;
    if (!live()) return undefined;
  }
  // 案内は元の原因を**置き換えず**に連結する —— なぜ落ちたか(生の git のエラー)と何をすれば直るかは別の情報で、どちらも人間の1つの question か拒否文に載る
  return { cause: guidance ? new Error(`${err instanceof Error ? err.message : String(err)}\n\n${guidance}`) : err };
}

/** text C1a: `prepare`(pickup と同じ準備)の失敗を pickup と同じ workspace の Quarantine にして、止めた Quarantine を名指して拒む。
 *  基準の違反と、その場で直す故障(`isLocalRepair`)は落ちた場所の名前で止め、ほかは repo アクセスの修復案内を添える。pickup と違い、名前の場所の側の残りの失敗にも
 *  案内を添える(pickup は案内なしで止める)。remote の側の失敗は、名前の場所を止めずに理由と案内を言う(ADR 0553 決定3)。registry が読めない落ち方は
 *  Quarantine を立てずにその理由を、盤面の側の checkout が作れない落ち方と、task の記録と宣言の食い違いと、型の無い失敗は、名前の場所を止めずにその理由を言う。 */
async function preparedOrRefused(
  db: Db,
  workspace: WorkspaceConfig,
  verb: string,
  board: { now: () => Date; github?: GitHubClient },
  prepare: () => Promise<void>,
): Promise<void> {
  const stopped = (stop: ResourceStop) => quarantinedRefusal(verb, stop.value!, openQuarantineQuestion(db, "workspace", stop.value)!.id);
  try {
    await prepare();
  } catch (err) {
    if (err instanceof FirstCaptureRefusedError) throw stopped(err.stop);
    if (err instanceof FirstCaptureRegistryReadError || err instanceof RegistryUnreadableError) throw new DomainError(`cannot ${verb}: the board could not read the registry (${err.message}).`);
    // ADR 0419 決定2・4: 記録と宣言の食い違いは名前の場所の故障ではない —— 入口で読んでも準備の await の間に起きても、何も書かずに拒む
    if (err instanceof CheckoutHostError || err instanceof DeclaredRepoMismatchError) throw new DomainError(`cannot ${verb}: ${err.message}`);
    // ADR 0427 決定3 / ADR 0433 決定1: 盤面のバグはどの名前の場所の故障でもない —— 落ちたのは開こうとした場所とも限らない
    if (failureFamilyOf(err) === "unclassified") throw new DomainError(`cannot ${verb}: ${err instanceof Error ? err.message : String(err)}`);
    const place = err instanceof PickupGateError ? err.place : workspace;
    if (err instanceof RefsMovedError || (err instanceof PickupGateError && err.cause instanceof RefsMovedError) || isLocalRepair(err)) {
      throw stopped(quarantineWorkspace(db, place.name, err, board.now()));
    }
    // ADR 0419 決定2・4: 別の失敗(token の取得など)で落ちても、案内の宛先の読みが食い違いを見つければ同じ拒否を言う
    const read = (await withRepoAccessGuidance(db, board.github, place, err, board.now).catch((cause: unknown) => {
      throw cause instanceof DeclaredRepoMismatchError ? new DomainError(`cannot ${verb}: ${cause.message}`) : cause;
    }))!;
    if (read.stop) throw stopped(read.stop);
    // ADR 0553 決定3: 人間はその場で結果を見ていて、やり直せる
    if (failureFamilyOf(err) === "remoteSide") throw new DomainError(`cannot ${verb}: ${(read.cause as Error).message}`);
    throw stopped(quarantineWorkspace(db, place.name, read.cause, board.now()));
  }
}

/** 人間担当の work の扉の準備の材料 —— pickup の準備と同じもの(読む場所は門が組む)に、門の固定点と家の識別子と修復案内の GitHub client。 */
export type HumanWorkPreparation = Omit<PickupPreparation, "reads" | "live"> & { boardState?: BoardState; github?: GitHubClient };

/** ADR 0374 決定2・6: `start_work` と、タスクブランチを持つ人間担当の work の完了の準備 —— その workspace の Quarantine の間は拒み、
 *  pickup と同じ門・fetch・基準の比較か最初の撮りを通す。落ちれば拒む(どの失敗が場所を
 *  Quarantine で止めるかは `preparedOrRefused`)。
 *  ADR 0419 決定1・4: タスクブランチを持つ task は、pickup の入口と同じ順(門の開く前の項の後、網と基準の行より前)で記録を今の宣言と比べる。 */
export async function prepareHumanWork(db: Db, workspace: WorkspaceConfig, task: Task, verb: string, board: HumanWorkPreparation): Promise<void> {
  refuseWhileHeld(db, workspace.name, verb);
  await preparedOrRefused(db, workspace, verb, board, async () => {
    const reads = await pickupGate(db, workspace, task, board.workspacesBaseDir, board.now, board.boardState);
    const entered = pickupRepoCheck(db, task, board.now, board.resolveRegistered)?.(workspace);
    entered?.checkDeclaredRepo({ ...entered.checkRememberedRepo(entered), name: entered.name });
    await preparePickupPlace(db, entered ?? workspace, task, { ...board, reads });
  });
}

/** ADR 0374 決定2・3: 書き始める(`start_work`)—— shallow の確かめと準備を通し、作業台を開いて(`board/*` の受け取りまで)から1つの固定の
 *  瞬間(自分の空の列、タスクブランチを持たない未決着の work の祖先を上から、その時点の系譜から `task/<H>`。各 task の列・ref・event は
 *  一緒に書く)、`board/*` を引き直して `task_work_started` を残す(順は ADR 0414 決定1〜4)。2回目以降は同じ在り処を返して `board/*` を
 *  引き直し、disk から消えた作業台は `task/<H>` から開き直す。名前の場所の作業ツリーも HEAD も動かさない。固定の失敗は準備の失敗と同じに
 *  `preparedOrRefused` が受け、この呼び出しが作った作業台を消す。作業台を開けない失敗は名前の場所を
 *  止めずに拒む。返すのは作業台の在り処。ADR 0390 決定1・2: 準備の後の同じ同期区間で、系譜の帰り先の持ち主が解放を負えば
 *  何も書かずに拒む(系譜を読む git の失敗は固定の失敗と同じに扱う)。 */
export async function startHumanWork(
  db: Db,
  workspace: WorkspaceConfig,
  task: Task,
  caller: Answerer,
  board: HumanWorkPreparation,
  /** 最後の await の後に扉の門を掛け直し、今の行を返す(拒むなら投げる)—— 準備の fetch の間に Edit や cancel が行を替えうる。 */
  recheck: () => Task,
): Promise<string> {
  const verb = "start work";
  const target = taskBranch(task.id);
  const couldNotOpen = (err: unknown) => new DomainError(`cannot ${verb}: ${couldNotOpenWorkbench(err, "start work again", { subject: "the board" })}`);
  // ADR 0414 決定4: shallow の確かめは Quarantine の待ちの後、準備(基準の比較か最初の撮り)より前 —— pickup と同じ順。完了と取り込みが
  // 共有する準備には入れない(shallow になった名前の場所にも今どおり届く、#3788)
  refuseWhileHeld(db, workspace.name, verb);
  refuseShallowBeforePreparation(workspace, workbenchAt(workspace, board.workspacesBaseDir, target), `cannot ${verb}: `);
  await prepareHumanWork(db, workspace, task, verb, board);
  task = recheck();
  let refusal: DomainError | undefined;
  let workbench: { path: string; opened: boolean } | undefined;
  let missingTips: CopySource["missingTips"];
  await preparedOrRefused(db, workspace, verb, board, async () => {
    // ADR 0390 決定2: 固定の瞬間(`fixTaskAndUnstartedAncestors`)まで await は無い。系譜を読む git の失敗は Quarantine に畳み、拒否はこの外で投げる(中で投げると盤面のバグとして言い直される)
    const copy = readBeforeFixing(db, workspace, task, board.defaultWorkspaceName, "before the copy was made", () => {
      refusal = returnOwnerRefusal(db, workspace, lineageTaskBranch(db, workspace, task, board.now), verb);
      return refusal ? undefined : copySourceBeforeFixing(db, workspace, task, board.now, board.defaultWorkspaceName);
    });
    if (!copy) return;
    // ADR 0414 決定1・2: 作業台(`board/*` の受け取りまで)を先に作り、通ってから固定を書く —— 名前の場所の側で落ちる扉は固定を何も書かない
    try {
      workbench = openHumanWorkWorkbench(workspace, board.workspacesBaseDir, target, copy);
    } catch (err) {
      // 作業台は元を ref の名前で fetch する —— 照らした後に無くなった ref は、開けない拒否でなく動いた ref として止める
      compareReliedRefs(db, workspace, task, board.defaultWorkspaceName, "before the task branch was fixed");
      // 作業台を開けないのは人間が壊した作業台か host の事情 —— 名前の場所を止めず、開き直しを案内する(text C2b の開けない形と同じ)。
      // 名前の場所の側の拒否はその文のまま(ADR 0411 決定5)、Quarantine にしない
      refusal = couldNotOpen(err);
      return;
    }
    const now = board.now();
    try {
      fixTaskAndUnstartedAncestors(db, workspace, task, board.defaultWorkspaceName, now, { forkSource: copy.forkSource, fillOwnColumn: true });
      missingTips = copy.missingTips;
    } catch (err) {
      // ADR 0414 決定2: この呼び出しが作った作業台だけ消す —— 前から disk にある作業台は人間の commit を持ちうる
      try {
        if (workbench.opened) removeTree(workbench.path, { maxRetries: 3 });
      } catch {
        // 固定が落ちた理由を消さない
      }
      throw err;
    }
  });
  if (refusal) throw refusal;
  // ADR 0508 決定4: pickup と同じく、固定が通った後に固定の前の読みが引けなかった着地した tip を刻む —— 準備の失敗に畳まない(Quarantine にしない)
  recordLandedTipsMissing(db, missingTips, board.now());
  const { path, opened } = workbench!;
  // ADR 0414 決定3: 固定の後に `task/<H>` と固定した祖先のブランチを `board/*` へ足す —— ここで落ちるのは作業台と host の側だけで、今の「開けない」拒否
  try {
    repointOpened(workspace, path, opened);
  } catch (err) {
    throw couldNotOpen(err);
  }
  if (!hasStartedWork(db, task.id)) {
    const { registry_commit } = workspace;
    appendEvent(db, { taskId: task.id, ...caller, at: board.now(), payload: { kind: "task_work_started", ...(registry_commit !== undefined && { registry_commit }) } });
  }
  return path;
}

/** spec #3273 text C8: 作業台の無い人間担当の work の取り込み。 */
export const NO_WORKBENCH = "this task has no workbench — run start_work first.";

/** spec #3273 text A8b / C8: 作業台の tip が書く先に含まれ、取り込むものが無い。 */
const nothingToTakeIn = (target: string, path: string) => `nothing to take in: ${target} in the workbench at ${path} is the value the board already has.`;

/** spec #3273 text C2e(`verb` は答え直す行為)。 */
const workbenchGone = (at: string, target: string, verb: string) =>
  `the workbench of this task is gone from ${at}; commits that were not taken in are lost. Run start_work to open it again from ${target}, then ${verb} again.`;

/** ADR 0374 決定6〜11 / spec #3273 group C: タスクブランチを持つ人間担当の work の完了の、準備の後の同期区間 —— 検査 → `task/<H>` を書く →
 *  `done`(`finish`)。H の merge back は撃たず、呼び手が突く収束が運ぶ(ADR 0492 決定4)。作業台があれば取り込みを先に(tip が `task/<H>` に含まれれば取り込まない)、無ければ取り込まない。
 *  検査: 系譜の帰り先の持ち主が解放を負っていない(ADR 0390 決定1〜3)、子孫の後始末が済んでいて、下の done の task の内容が `task/<H>` に届いている(text C2c、ADR 0492 決定4)、書き始めたのに作業台が disk に無くない(C2e)、取り込みの検査(帰り先の値も入力の tip、`task/<H>`
 *  の今の値を含む —— C2a、未 commit —— C2d)、帰り先(系譜で決まる。根は保護ブランチ)へ clean に merge できる(C2b。できなければ帰り先の値を
 *  作業台に引き、作業台が無ければ `task_work_started` を書かずに開く)。ref は await を挟まずに読むので、最後の await の後に動いた ref も見る。
 *  `done` の前の検査と取り込みの拒否は task に何も書かない。取り込みの後に `finish` が拒めば(ADR 0427 決定3)、取り込みは残る —— `task/<H>` は包む commit に
 *  進み、`workbench_taken_in` も刻まれていて、task は未決着のまま、作業台も在る。完了し直せば、取り込むものは無いと読んで `done` へ進む。`done` では
 *  作業台を消す —— 読んだ後に tip が動いていれば残し、text C7 を返す。消せなければそう言う文を返す。ディレクトリがもう無ければ、消せたときと同じく
 *  文を返さない。 */
export function completeHumanWork(db: Db, named: WorkspaceConfig, task: Task, base: string, caller: Answerer, now: Date, finish: (forkSource: string, recordedTip: string) => void, checkTip?: CompletionTipCheck): string | undefined {
  const { place, forkSource, taken, recordedTip } = orHumanWorkRefusal(named, () => takeInForCompletion(db, named, task, base, caller, now, checkTip));
  // ADR 0478 決定5: 記録の tip は完了が `task/<H>` に書いた値
  // ADR 0492 決定4: `done` の後の merge back は撃たない —— 呼び手が収束を突き、書く先の pass が運ぶ
  orHumanWorkRefusal(named, () => finish(forkSource, recordedTip));
  // ADR 0401 決定1 の (3): `done` の後は在り処を読み直さない —— 取り込みの前に読んだ作業台を使い回す。読み直せば作業台が消えたときに記録を
  // 書いた後で素の例外を投げ、扉は出口の文でなく例外を見せる
  if (!place) return undefined;
  return removeDoneWorkbench(named, place, taskBranch(task.id), taken?.tip);
}

/** `completeHumanWork` が `task/<H>` を書く前に、完了する `tip` を呼び手に見せる —— 投げれば何も書かずに拒む。`repo` は `tip` と、帰り先(根なら
 *  保護ブランチ)の値 `base` の両方を持つ repo。 */
type CompletionTipCheck = (read: { tip: string; base: string; repo: WorkspaceConfig }) => void;

/** `completeHumanWork` の `done` の前の半分: 検査し、作業台があれば取り込む。返すのは作業台、完了の記録が凍らせる fork 元、取り込んだもの、`task/<H>` の値。 */
function takeInForCompletion(
  db: Db, named: WorkspaceConfig, task: Task, base: string, caller: Answerer, now: Date, checkTip?: CompletionTipCheck,
): { place: UntrustedCheckout | undefined; forkSource: string; taken: { tip: string; commit: string } | undefined; recordedTip: string } {
  const target = taskBranch(task.id);
  const ref = `refs/heads/${target}`;
  const at = workbenchAt(named, base, target);
  const { lineage, ref: returnRef, name: returnName, sha: returnSha } = returnBranchOf(db, named, task, "complete", now);
  const refusal = returnOwnerRefusal(db, named, lineage, "complete");
  if (refusal) throw refusal;
  const unfinished = teardownUnfinishedUnder(db, task.id);
  if (unfinished) throw new DomainError(`task ${unfinished.id} "${unfinished.title}" under this task is still being torn down — complete again once it has finished.`);
  // ADR 0374 決定9 / ADR 0492 決定4: 下の done の task の内容が task/<H> に届くまで(収束が運ぶ)完了しない —— 届く前の done は子の成果を落として帰る
  const undelivered = undeliveredInto(db, named, named.name, task.id, () => now);
  if (undelivered) {
    const { title } = getTask(db, undelivered.taskId)!;
    const lead = undelivered.sha
      ? `the commit ${undelivered.sha} required by a dependency has not reached ${target}`
      : `the work of task ${undelivered.taskId} "${title}" under this task has not reached ${target}`;
    // ADR 0492 決定9: 配達を止めた question は持ち主を塞がない —— 床で待つ理由としてその question を名指す
    const stop = deliveryStopOn(db, target);
    if (stop) throw new DomainError(`${lead}: the board stopped delivering to ${target} on a failure of its own — answer question ${stop} (${getTask(db, stop)!.question_items![0]!.options.map((option) => `\`${option}\``).join(" or ")}), then complete again.`);
    throw new DomainError(`${lead} yet — complete again in a moment.`);
  }
  const place = workbenchOnDisk(named, at);
  if (!place && hasStartedWork(db, task.id)) throw new DomainError(workbenchGone(at, target, "complete"));
  const assertMerges = (tip: string, repo: WorkspaceConfig) => {
    if (isAncestor(repo, returnSha, tip) || writeMergeTree(repo, returnSha, tip) !== undefined) return;
    const conflict = `${target} does not merge cleanly into '${returnName}'.`;
    const merge = boardBranch(shortRef(returnRef));
    let opened: { path: string; opened: boolean };
    try {
      opened = openHumanWorkWorkbench(named, base, target);
    } catch (err) {
      throw new DomainError(`${conflict} ${couldNotOpenWorkbench(err, "complete again and it opens it again")}`);
    }
    const where = opened.opened ? `The board opened the workbench at ${opened.path} for it.` : `In the workbench at ${opened.path}`;
    throw new DomainError(`${conflict} ${where}, on ${target}, run \`git merge ${merge}\` and resolve the conflict ${fromOwnClone(target, merge)}, then complete again.`);
  };
  const assertTip = (tip: string, repo: WorkspaceConfig) => {
    assertMerges(tip, repo);
    checkTip?.({ tip, base: returnSha, repo });
  };
  // ADR 0457 決定2: 完了の記録が凍らせる fork 元は、`task/<H>` を書く前に解く —— 解けなければ何も書かずに投げ、merge back の後は H 自身を含む
  const forkSource = taskForkSource(db, named, task, () => now);
  const taken = place && repointingOnRefusal(named, place.path, () =>
    takeInWorkbench(db, named, place, target, undefined, task.id, { workbenchBase: base, entry: "complete_task", answerer: caller, now: () => now }, {
      humanWork: { again: "complete again", gone: workbenchGone(at, target, "complete") },
      otherTasks: taskWriteOtherTasks(db, named, { target, again: "complete again", returnValue: () => returnSha }),
      returnValue: returnSha,
      beforeWrite: ({ tip, verified }) => assertTip(tip, { ...named, path: verified }),
    }),
  );
  // tip が `task/<H>` に含まれる(取り込むものが無い)か作業台が無い —— 書く値は `task/<H>` の今の値
  const recordedTip = taken?.commit ?? requiredRef(named.path, ref);
  if (!taken) assertTip(recordedTip, named);
  return { place, forkSource, taken, recordedTip };
}

/** ADR 0390 決定1〜3: 系譜の帰り先 `lineage`(`lineageTaskBranch` の値)のタスクブランチの持ち主が解放を負う間の拒否 —— 根(帰り先が
 *  保護ブランチ)と帰り先なしには持ち主が無い。拒まなければ undefined。 */
function returnOwnerRefusal(db: Db, named: WorkspaceConfig, lineage: string | undefined, verb: "complete" | "start work"): DomainError | undefined {
  const owner = lineage === undefined ? undefined : getTask(db, taskIdOfBranch(lineage))!;
  const owed = owner && releaseOwedBy(db, owner);
  if (!owner || !owed) return undefined;
  // ADR 0435 決定1: 記録の食い違う持ち主の解放は誰もやり直さない —— 待たせない
  if (owed === "pending" && !releaseMayCarry(db, () => named)(owner, named.name)) return undefined;
  // ADR 0390 決定3: 人間の回答待ちならその question を名指す。解放待ちは解放をやり直す workspace の Quarantine(子は帰り先と同じ workspace)を、
  // session と後始末は枠の主の session の行(落ちた後始末・閉じ切らなかった session)を待つ。後始末の印がある間は梯子の底の封じ込めの確認も
  // 待ちうるが、その question は盤面全体の鍵で能力検査も立てる(ADR 0033)—— 持ち主の保留は watchdog の記憶にしか無く、ここでは確かめられない
  const question =
    owed === "pending"
      ? openQuarantineQuestion(db, "workspace", named.name)
      : (sessionHaltQuestion(db, owner.id) ?? (owed === "teardown" ? openQuarantineQuestion(db, "containment", null) : undefined));
  return new DomainError(
    `task ${owner.id} "${owner.title}", whose branch this task returns to, is still running or being torn down — ${verb} again once it has finished.${question ? ` Answer question ${question.id} first.` : ""}`,
  );
}

/** ADR 0374 決定8: H の帰り先 —— `parent_id` でなく系譜で決まり、非根は系譜の `task/<P>`、根は保護ブランチ —— の ref・名前・今の値。
 *  ADR 0374 決定6: その値は取り込みと完了の内容の検査の入力の tip でもある。 */
function returnBranchOf(db: Db, named: WorkspaceConfig, task: Task, verb: "take in" | "complete", now: Date): { lineage: string | undefined; ref: string; name: string; sha: string } {
  // ADR 0380 決定3: 帰り先なしを保護ブランチと読まない
  const taken = noReturnAncestor(db, named, task);
  if (taken?.kind === "deleted") throw new DomainError(`cannot ${verb}: ${noReturnCause(taken)}, so this task has no branch to return into.`);
  if (taken) throw new DomainError(lostBranchRefusal(verb, `${taskBranch(taken.ancestor.id)}, the branch this task returns into,`, !isSettled(taken.ancestor.status)));
  const lineage = lineageTaskBranch(db, named, task, () => now);
  const ref = lineage ? `refs/heads/${lineage}` : exactProtectedBranchRef(named);
  return { lineage, ref, name: lineage ?? protectedBranch(named), sha: readingRefs(named.path, ref, () => requiredRef(named.path, ref)) };
}

/** 名前の場所 `named` に当たる人間の扉の1段 `step` を撃つ。失敗のうち、人間が作業台で直せる拒否と名前の場所の側の失敗(文が名前の場所を名指す、
 *  ADR 0359 決定4 と同じく拒むだけ)を扉の拒否にする —— 盤面のほかの失敗は素のまま投げる。ADR 0427 決定3: 読めない ref は名指して拒む。壊れた ref を
 *  渡された git は「読めない」とは言わないので、git の失敗では場所に訊く。 */
export function orHumanWorkRefusal<T>(named: WorkspaceConfig, step: () => T): T {
  try {
    return step();
  } catch (err) {
    const cause = err instanceof GitToolError ? unreadableRefIn(named.path, err.args) ?? err : err;
    const refusal = [IntakeRefusedError, CheckoutUnreadableError, WorktreeStatusError, WorkerTreeGitTimeoutError, CheckoutHostError, NamedPlaceFetchError, UnreadableRefError].some((kind) => cause instanceof kind);
    if (refusal) throw new DomainError((cause as Error).message);
    throw err;
  }
}

/** ADR 0374 決定5〜7 / spec #3273 group C: 完了を伴わない取り込み(`take_in_work`)の、準備の後の同期区間 —— 作業台の tip を `task/<H>` へ
 *  取り込み、作業台を残してその branch を包む commit へ進め(`advanceKeptWorkbench`)、text C6 を返す。作業記録の完了も `done` も merge back も
 *  無く、子孫の後始末が済んでいなくても拒まない。拒否(text C8・C2e・C2a・C2d、作りかけは ADR 0382 決定6 で C2e)は task に何も書かない。 */
export function takeInHumanWork(db: Db, named: WorkspaceConfig, task: Task, base: string, caller: Answerer, now: Date): string {
  const target = taskBranch(task.id);
  const at = workbenchAt(named, base, target);
  const gone = workbenchGone(at, target, "take in");
  // ADR 0374 決定8: 作業台の在り処は disk で読む —— 完了の扉の帰り先との conflict の拒否が開いた作業台は `task_work_started` を持たない
  if (!placeHasRepository(at)) throw new DomainError(hasStartedWork(db, task.id) ? gone : NO_WORKBENCH);
  const place = workbenchPlace(named, realpathSync(at));
  // ADR 0374 決定7: 取り込むものが無い拒否も、拒否として `board/*` を引き直す
  const taken = orHumanWorkRefusal(named, () => repointingOnRefusal(named, place.path, () => {
    // ADR 0374 決定6: 人間が merge した帰り先の値も入力の tip —— 完了と同じ
    const returnValue = returnBranchOf(db, named, task, "take in", now).sha;
    const intaken = takeInWorkbench(db, named, place, target, undefined, task.id, { workbenchBase: base, entry: "take_in_work", answerer: caller, now: () => now }, {
      humanWork: { again: "take in again", gone },
      otherTasks: taskWriteOtherTasks(db, named, { target, again: "take in again", returnValue: () => returnValue }),
      returnValue,
    });
    if (!intaken) throw new DomainError(nothingToTakeIn(target, place.path));
    return intaken;
  }));
  return advanceKeptWorkbench(named, place.path, target, taken);
}

/** 読んだ後に作業台へ届いた commit を取り込まずに作業台を残した、と言う文。 */
const notTakenInKept = (path: string) => `Commits reached the workbench at ${path} after the board read it and were not taken in; the workbench is kept.`;

/** spec #3273 group C: `done` の後に人間担当の work 自身の作業台の中身を読み直し(在り処は取り込みの前に読んだ `place` のまま)、取り込んだ
 *  tip のまま人間の作業が残っていなければ消す。ディレクトリがもう無ければ、判定せずに消せたときと同じく文を返さない。
 *  tip が読んだものから動いていれば(取り込まなかったときは `task/<H>` に含まれなくなっていれば)残して text C7、ほかに残っているもの
 *  (ブランチ外の作業(ADR 0481)か未 commit の変更)や読めない作業台も残して、それを言う。消せない作業台も
 *  そう言う(`removeWrittenWorkbench`)。`done` の後なので拒まない。 */
function removeDoneWorkbench(named: WorkspaceConfig, place: UntrustedCheckout, target: string, takenTip: string | undefined): string | undefined {
  // ADR 0401 決定1 の (3): 消えた作業台は消せたのと同じに終える。`.git` だけ消えてディレクトリが残れば、判定に進んで読めずに残したと言う
  if (!existsSync(place.path)) return undefined;
  let judged: { moved: boolean; left: string[] };
  try {
    judged = judgeWorkbench(named, place, target, { boardMove: true }, (owner, read, workbench) => ({
      moved: owner.kind === "mine" || (takenTip !== undefined && read !== undefined && read.tip !== takenTip),
      // 残った branch と stash の commit が書く先にあるかは名前の場所の値と比べる手(ADR 0411 決定3)
      left: owner.kind === "nothing" ? [] : comparedWithNamedPlace(named, () => humanWorkLeft(workbench!)),
    }));
  } catch (err) {
    if (err instanceof NamedPlaceFetchError) return `completed. ${endSentence(err.message)} The workbench at ${place.path} is kept.`;
    return `completed. The board could not read the workbench at ${place.path} (${err instanceof Error ? err.message : String(err)}), so it is kept.`;
  }
  if (judged.moved) {
    return `completed. ${notTakenInKept(place.path)} The task is done, so they do not enter through it.`;
  }
  if (judged.left.length > 0) return `completed. The workbench at ${place.path} is kept: ${judged.left.join("; ")}. The task is done, so nothing enters through it.`;
  return removeWrittenWorkbench(place.path, "completed.");
}

/** ADR 0371 決定2〜6 / ADR 0382 決定4〜6: `intake` question への `take in` —— 人間自身の内容の作業台の tip を保護ブランチへ取り込む。
 *  条件は local 着地の `merge` と同じ(保護ブランチが基準と一致、workspace の Quarantine が開いていない)に、tip が保護ブランチに含まれれば
 *  拒み(text A8b)、未決着か着地待ち(hold を含む)の task のブランチの commit を持つ tip を拒み(祖先だけ —— cancel した task のブランチと
 *  cherry-pick は通る、text A8c)、書き込む tree が隠せない形を持てば拒む。purely-local であることは答えるときに確かめ直す(text A8d)。
 *  人間しか書けない path は通す。作業台は取り込みの後も消さず(ADR 0382 決定5)、その branch を包む commit へ進める(`advanceKeptWorkbench`)。
 *  返すのは text C6。拒否は ref も記録も書かない。 */
export function takeInHumanContentWorkbench(db: Db, workspace: WorkspaceConfig, intake: Omit<IntakeContext, "entry">): string {
  const branch = protectedBranch(workspace);
  const at = CHECKOUT_LAYOUT.workbench.at(intake.workbenchBase, workspace, branch);
  const shown = existsSync(at) ? realpathSync(at) : at;
  if (isRemoteBacked(withRememberedRepoCheck(db, workspace, intake.now))) {
    throw new Error(
      `workspace ${workspace.name} is remote-backed now, so ${branch} is changed on origin.${originRoute(workspace)} Commits you made in the workbench at ${shown} ` +
        "are not taken in: fetch them from the workbench into your own clone and carry them from there. Answer `close`.",
    );
  }
  assertWorkspaceNotQuarantined(db, workspace);
  const approved = humanContentTargetValue(db, workspace);
  if (!placeHasRepository(at)) {
    throw new Error(`the workbench at ${at} is gone; commits that were not taken in are lost. Open it again with \`open_workbench\` for ${workspace.name}, then answer again.`);
  }
  return takeInHumanContent(db, workspace, at, { ...intake, entry: "intake_question" }, {
    approved,
    nothingNew: (path) => nothingToTakeIn(branch, path),
  })!;
}

/** spec #3273 text A8a: workspace の Quarantine が開いている間、人間自身の内容は取り込まない。 */
function assertWorkspaceNotQuarantined(db: Db, workspace: WorkspaceConfig): void {
  const quarantine = openQuarantineQuestion(db, "workspace", workspace.name);
  if (quarantine) throw new Error(`workspace ${workspace.name} is quarantined — answer question ${quarantine.id} first.`);
}

/** 人間自身の内容の入口が書く先の値として使う、基準と一致する保護ブランチの値。 */
function humanContentTargetValue(db: Db, workspace: WorkspaceConfig): string {
  // ADR 0383 決定2: `open_workbench` が撮るので答える時点では行がある —— 無いのは盤面 DB の直接の書き換えだけで、帯域外の移動とは読まない
  if (!holdsBaseline(db, workspace.name)) {
    throw new Error(`the board holds no baseline for workspace ${workspace.name}, so it cannot check ${protectedBranch(workspace)} — open the workbench again (\`open_workbench\`), then answer again.`);
  }
  return protectedValueAsRecorded(db, workspace);
}

/** ADR 0382 決定4: 人間自身の内容の入口(`take in` と封じ込めの回答)に共通の検査。 */
function humanContentChecks(db: Db, branch: string, checks: Pick<EntryChecks, "approved" | "admit" | "checkedTip">): EntryChecks {
  // spec #3273 text A8c(作業台の在り処を言う —— 文の規則)
  const refusalFor = (branches: string[], tipAt: string) =>
    branches.map((name) => `the tip of the workbench at ${tipAt} contains commits of ${name}, and that task's work enters ${branch} only through its landing — ${landingExit(db, name)}.`).join(" ") +
    ` To take in only your own commits, start ${branch} in the workbench over with \`git reset --hard ${boardBranch(branch)}\`, commit them again and answer again.`;
  return { ...checks, otherTasks: { range: "unsettled or landing-waiting", refusalFor }, humanContent: true };
}

/** ADR 0382 決定4: `take in` と封じ込めの回答が共有する取り込み —— 人間自身の内容の作業台の tip を保護ブランチへ入れ、作業台を残して text C6 を返す。
 *  取り込むものが無ければ、`nothingNew` があればその文で拒み、無ければ undefined。 */
function takeInHumanContent(
  db: Db,
  workspace: WorkspaceConfig,
  at: string,
  intake: IntakeContext,
  { nothingNew, ...checks }: Pick<EntryChecks, "approved" | "admit" | "checkedTip"> & { nothingNew?: (path: string) => string },
): string | undefined {
  const branch = protectedBranch(workspace);
  const place = workbenchPlace(workspace, realpathSync(at));
  const taken = repointingOnRefusal(workspace, place.path, () => {
    const intaken = takeInWorkbench(db, workspace, place, branch, undefined, null, intake, humanContentChecks(db, branch, checks));
    if (!intaken && nothingNew) throw new Error(nothingNew(place.path));
    return intaken;
  });
  return taken && advanceKeptWorkbench(workspace, place.path, branch, taken);
}

/** 封じ込めの回答が取り込む作業台の在り処と、取り込む tip に掛ける入口の条件: workspace の Quarantine(text A8a)と基準の行の無い名前を拒む。 */
const containmentIntake = (db: Db, workspace: WorkspaceConfig, base: string) => {
  const branch = protectedBranch(workspace);
  const admit = () => {
    assertWorkspaceNotQuarantined(db, workspace);
    humanContentTargetValue(db, workspace);
  };
  return { branch, at: CHECKOUT_LAYOUT.workbench.at(base, workspace, branch), admit };
};

/** ADR 0371 決定6 / ADR 0382 決定4: purely-local の組の回答の取り込み。`take in` と同じ手順で、取り込む tip があるときだけ
 *  workspace の Quarantine(text A8a)と基準の行の無い名前を拒み、書き込む tree が隠せない形を持てば書く前に拒み、人間しか書けない path は通す。
 *  作業台が disk に無いか取り込むものが無ければ undefined —— 回答は検査だけをする(text A8b の拒否ではない、ADR 0373 決定7)。
 *  書く先の branch が無い作業台は開き直して答え直すよう拒む(ADR 0382 決定6)。`checkedTip` は `checkContainmentIntake` が検査した tip で、
 *  作業台がそれを持たなくなっていれば拒む。返すのは text C6。 */
export function takeInContainmentRepair(db: Db, workspace: WorkspaceConfig, intake: Omit<IntakeContext, "entry">, checkedTip?: string): string | undefined {
  const { branch, at, admit } = containmentIntake(db, workspace, intake.workbenchBase);
  if (!placeHasRepository(at)) {
    if (checkedTip !== undefined) throw new Error(checkedTipMoved(at, branch, checkedTip));
    return undefined;
  }
  return takeInHumanContent(db, workspace, at, { ...intake, entry: "containment_quarantine" }, { admit, checkedTip });
}

/** ADR 0371 決定6 / ADR 0379 決定1: Codex の検査は Board call を待つので、取り込みを検査の前後に割る —— 取り込みと同じ検査を通した tip の tree を、
 *  検証済みの写しから使い捨ての checkout に展開して `check` に渡す(包む commit は人間の tip の tree を持つので、名前の場所に候補の commit を作らない)。
 *  取り込むものが無ければ undefined。検査の後は `takeInContainmentRepair` に tip を渡して書く。 */
export async function checkContainmentIntake(
  db: Db,
  workspace: WorkspaceConfig,
  workbenchBase: string,
  area: string,
  check: (path: string) => Promise<ContainmentCapability>,
): Promise<{ tip: string; capability: ContainmentCapability } | undefined> {
  const { branch, at, admit } = containmentIntake(db, workspace, workbenchBase);
  const place = workbenchOnDisk(workspace, at);
  if (place === undefined) return undefined;
  const checks = humanContentChecks(db, branch, { admit });
  const prepared = repointingOnRefusal(workspace, place.path, () =>
    inspectWorkbenchTip(db, workspace, place, branch, undefined, checks, ({ tip, verified, tipRef }) => ({
      tip,
      checkout: openThrowawayCheckout(workspace, area, tipRef, verified),
    })));
  return prepared && { tip: prepared.tip, capability: await inThrowawayCheckout(prepared.checkout, check) };
}

/** spec #3273 text B8: 組の検査の拒否に足す、直す先の文 —— 名前の場所で commit すると workspace の Quarantine が立つ。remote-backed は origin の道で、
 *  作業台が残っていれば text A8e まで言う。 */
export function containmentRepairRoute(workspace: WorkspaceConfig, base: string): string {
  const branch = protectedBranch(workspace);
  if (isRemoteBacked(workspace)) return containmentWorkbenchNotTakenIn(workspace, base) || pushFixToOrigin(branch);
  const at = CHECKOUT_LAYOUT.workbench.at(base, workspace, branch);
  return placeHasRepository(at) ? commitFixInWorkbench(realpathSync(at), branch) : ` No workbench is open: ${openWorkbenchExit(branch)}.`;
}

/** spec #3273 text G1: (codex, workspace) の理由と拒否に足す道 —— 盤面は skill の出所を判別しないので条件つきで言う(ADR 0379 決定6)。 */
const ifTheSkillIsTracked = (route: string) => ` If the skill is tracked in the repository:${route}`;

/** text G1 の回答の拒否に足す文。 */
export const codexContainmentRepairRoute = (workspace: WorkspaceConfig, base: string): string => ifTheSkillIsTracked(containmentRepairRoute(workspace, base));

/** spec #3273 text A8e: purely-local の間に開いた作業台が残る workspace が remote-backed になっていれば、その回答のどの拒否にも足す文。無ければ空。 */
export function containmentWorkbenchNotTakenIn(workspace: WorkspaceConfig, base: string): string {
  const branch = protectedBranch(workspace);
  const at = CHECKOUT_LAYOUT.workbench.at(base, workspace, branch);
  if (!isRemoteBacked(workspace) || !placeHasRepository(at)) return "";
  return `${pushFixToOrigin(branch)} Commits you made in the workbench at ${realpathSync(at)} are not taken in: fetch them from the workbench into your own clone and carry them from there.`;
}

/** ADR 0373 決定7・10: 封じ込めの Quarantine の受理の比較 —— pickup と同じ比較器で全 ref を基準と比べ、違えば workspace の Quarantine を立てて拒む
 *  (text B6)。基準は撮り直さない。基準の行が無い名前は比べず行も作らない(repo でない場所も読まない)。 */
export function compareContainmentRefs(db: Db, workspace: WorkspaceConfig, now: Date): void {
  compareAndNameWorkspaceStop(db, workspace, "while the containment Quarantine was open", now);
}

export function compareSkillInjectionRefs(db: Db, workspace: WorkspaceConfig, now: Date): void {
  compareAndNameWorkspaceStop(db, workspace, "before rechecking skill injection", now);
}

function compareAndNameWorkspaceStop(db: Db, workspace: WorkspaceConfig, when: string, now: Date): void {
  compareOrRefuse(db, workspace, when, now, (err) => {
    quarantineWorkspace(db, workspace.name, err, now);
    return new Error(`${err.message}. Answer the workspace Quarantine (question ${openQuarantineQuestion(db, "workspace", workspace.name)!.id}) first.`);
  });
}

/** ADR 0373 決定1・7: workspace の Quarantine の受理の比較 —— pickup と同じ比較器で名前の場所(面接室の名前なら面接室)の全 ref を基準と比べ、
 *  通れば2値行を畳み、違えば text B2 で拒む。基準は撮り直さない。基準の行が無い名前は比べず行も作らない。repo の無い場所は読まない ——
 *  外側の repo を読まず、前半の項がその場所を拒む(spec #3273 の受理の 3)。 */
export function compareAcceptanceRefs(db: Db, workspace: WorkspaceConfig, now: Date): void {
  if (!placeHasRepository(workspace.path)) return;
  // Quarantine が開く前に動いた ref(その移動が Quarantine を立てた)にも当たる時の言い方
  compareOrRefuse(db, workspace, "since the board's baseline", now, (err) => new RefsMovedError(
    `${err.message}. The board does not accept moved refs. Answer \`${RESTORE_THE_BASELINE}\` to put them back; the values it removes stay under ` +
      "`refs/keep-around/<sha>`, and to keep that content you merge or cherry-pick it in a workbench afterwards.",
  ));
}

/** Quarantine の受理の比較の形(ADR 0373 決定7・10): 基準の行が無い名前は比べず、pickup と同じ比較器で比べ、違えば `refuse` の返す拒否を投げる。 */
function compareOrRefuse(db: Db, workspace: WorkspaceConfig, when: string, now: Date, refuse: (moved: RefsMovedError) => Error): void {
  if (!holdsBaseline(db, workspace.name)) return;
  try {
    untilRepaired(() => compareAndFoldBaseline(db, workspace, when, now));
  } catch (err) {
    if (!(err instanceof RefsMovedError)) throw err;
    throw refuse(err);
  }
}

/** ADR 0427 決定4: 回答が読めない ref に当たったときの拒否 —— 出口は人間の手での修理だけで、場所の削除は勧めない。 */
function untilRepaired<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (!(err instanceof UnreadableRefError)) throw err;
    throw new UnreadableRefError(`${err.message}. Repair it by hand, then answer again.`, { cause: err });
  }
}

/** 削除の扉が人間自身の内容の作業台に見つけたもの: 作業台の在り処、書く先の branch、読めなければ読めなかった場所(作業台か名前の場所)と理由。 */
export type HumanContentWorkbenchLeft = { workbench: string; branch: string; unreadable?: { place: string; error: string } };

/** ADR 0382 決定5: workspace の削除の扉 —— 人間自身の内容の作業台に取り込まれていない人間の作業(書く先に無い commit、作業ツリーの変更、
 *  別の branch や stash)があればそれを、無ければ undefined を返す。名前の場所が読めなければ判定できないので、名前の場所を名指す ——
 *  作業台を消せとは言わない。読めない作業台も拒む。 */
export function humanContentWorkbenchLeft(named: WorkspaceConfig, base: string): HumanContentWorkbenchLeft | undefined {
  const branch = protectedBranch(named);
  const at = CHECKOUT_LAYOUT.workbench.at(base, named, branch);
  if (!existsSync(at)) return undefined;
  const workbench = realpathSync(at);
  const unreadable = (place: string, err: unknown): HumanContentWorkbenchLeft => {
    return { workbench, branch, unreadable: { place, error: err instanceof Error ? err.message : String(err) } };
  };
  try {
    if (!workbenchHasRepository(workbench)) return undefined;
  } catch (err) {
    return unreadable(workbench, err);
  }
  try {
    requiredRef(named.path, `refs/heads/${branch}`);
  } catch (err) {
    return unreadable(named.path, err);
  }
  let owner: WorkbenchOwner;
  try {
    // 消すのは盤面の手 —— 作りかけは取り込むものが無い(ADR 0382 決定6)
    owner = judgeOnDisk(named, workbench, branch);
  } catch (err) {
    // ADR 0382 決定2: 読めない作業台はどの入口でも拒む —— 帰責は開く扉と同じ手で分け、ほか(上限超過・host・名前の場所への素の git)は
    // 出し直しで通りうるので、参照の拒否(409)にしない
    if (err instanceof WorkbenchUnreadableError) return unreadable(err.at, err);
    if (err instanceof NamedPlaceFetchError) return unreadable(named.path, err);
    // 上限超過の文は worker の tree を名指す —— 人間には作業台の在り処で言う
    if (err instanceof WorkerTreeGitTimeoutError) throw new Error(err.about(`the workbench at ${workbench}`), { cause: err });
    throw err;
  }
  return owner.kind === "nothing" ? undefined : { workbench, branch };
}

/** ADR 0382 決定5: 削除の門と確認を通った workspace の、人間自身の内容の作業台を registry の commit より前に消す(取り込まれていない作業が無いことは
 *  `humanContentWorkbenchLeft` が確かめた)。失敗は投げる —— entry も行もまだ消えていない。 */
export function removeHumanContentWorkbench(named: WorkspaceConfig, base: string): void {
  const at = CHECKOUT_LAYOUT.workbench.at(base, named, protectedBranch(named));
  if (existsSync(at)) removeBoardCheckout(at, CHECKOUT_LAYOUT.workbench.parents);
}

/** text A8c の出口(ADR 0371 決定6 / ADR 0382 決定4: task の内容は着地でだけ保護ブランチに入る): そのブランチの内容が着地する根 —— 祖先の
 *  一番上 —— の開いた着地 question があれば `merge` を、無ければまだ着地していないことを言う。 */
function landingExit(db: Db, branch: string): string {
  const id = taskIdOfBranch(branch);
  const root = (db.prepare(`${ancestorsSql("?")} SELECT id FROM tasks WHERE id IN (SELECT id FROM ancestors) AND parent_id IS NULL`).get(id) as { id: string } | undefined)?.id ?? id;
  const [question] = openLocalMergeQuestionIds(db, root);
  return question ? `answer \`merge\` on question ${question}` : "it has not landed yet";
}

/** ADR 0018 in one place: an entry's own `path`, or — when it omits one — the
 *  convention-derived location under the base dir. Every consumer that has to
 *  know where a workspace's checkout lives goes through this, so the rule never
 *  gets a second spelling (the board-state overlap gate judges a *prospective*
 *  entry with `conventionCheckoutPath` in pickup-predicates.ts, which is the same rule with no
 *  entry to consult yet). */
export function entryCheckoutPath(
  entry: WorkspaceEntry,
  name: string,
  workspacesBaseDir: string,
): string {
  return entry.path ?? conventionCheckoutPath(name, workspacesBaseDir);
}

export type WorkspaceRegistryProtection =
  | { reason: "registry_repository"; repo: string }
  | { reason: "unreadable_registry_origin" };

type WorkspaceProtection = WorkspaceRegistryProtection | { reason: "flag" };

/** ADR 0381 決定1・2: protected = the flag, or the declared `repo` reaches the registry clone's repository. The checkout
 *  is never read: `path` is only the base a relative declaration resolves against, as its network destination does.
 *  Create one reader per operation so a list reads the registry's origin at most once. */
export function workspaceProtectionReader(registryDir: string): (entry: WorkspaceEntry, path: string) => WorkspaceProtection | undefined {
  let registryOrigin: { value: string | undefined | null } | undefined;
  return (entry, path) => {
    if (entry.repo !== undefined) {
      const declared = networkDestination(entry.repo, path);
      registryOrigin ??= { value: readCheckoutRemote(registryDir) };
      const repo = registryOrigin.value;
      if (repo === null) return { reason: "unreadable_registry_origin" };
      if (repo !== undefined) {
        if (sameRepository(declared.url, networkDestination(repo.trim(), registryDir).url)) {
          return { reason: "registry_repository", repo };
        }
      }
    }
    return entry.protected === true ? { reason: "flag" } : undefined;
  };
}

/** Every registered workspace resolved to its checkout (ADR 0040's boot sweep).
 *  The one full-registry enumeration — the name-keyed resolvers above answer
 *  "where does *this* task run", this answers "what is there to check at all".
 *  Never throws for a name it enumerated itself: the keys and the lookup come
 *  from the same registry object. */
export function listRegisteredWorkspaces(
  registry: Registry,
  workspacesBaseDir: string,
): WorkspaceConfig[] {
  return Object.entries(registry.workspaces).map(([name, entry]) => ({
    name,
    path: entryCheckoutPath(entry, name, workspacesBaseDir),
    branch: entry.branch,
    repo: entry.repo,
    head_repo: entry.head_repo,
    review_allowed_commands: entry.review_allowed_commands,
    allowed_domains: entry.allowed_domains,
    web_fetch_any_site: entry.web_fetch_any_site,
    human_merge_paths: entry.human_merge_paths,
    instruction_paths: entry.instruction_paths,
  }));
}

/** `merge-tree`'s one answer-shaped failure: undefined means conflict; every
 *  other nonzero exit remains an honest tool failure. */
export function writeMergeTree(
  workspace: WorkspaceConfig,
  left: string,
  right: string,
): string | undefined {
  const { clean, listed } = runMergeTree(workspace.path, ["merge-tree", "--write-tree", ...mergeTips(workspace, left, right)]);
  return clean ? listed.trim() : undefined;
}

/** `left` と `right` の commit —— 隔離 view は名前の場所の ref を持たないので、名前でなく値を渡す。 */
const mergeTips = (workspace: WorkspaceConfig, left: string, right: string) => [left, right].map((rev) => requiredRef(workspace.path, `${rev}^{commit}`));

/** `left` に `right` を merge すると conflict する path —— 解き手に届く文が名指す(ADR 0482 決定2)。`-z` で path を引用せずに読む。 */
function conflictedPaths(workspace: WorkspaceConfig, left: string, right: string): ConflictedPath[] {
  const { listed } = runMergeTree(workspace.path, ["merge-tree", "--write-tree", "--no-messages", "-z", ...mergeTips(workspace, left, right)]);
  return conflictedEntries(listed.split("\0").slice(1).filter(Boolean));
}

/** ADR 0103 決定3 / ADR 0243 決定4: `firstParent` と `secondParent` の merge commit を、ref を書く**前に**作る —— index も
 *  worktree も HEAD も使わずに結果ツリーだけを作り(`merge-tree --write-tree`、git ≥ 2.38)、親をこの順に持つ Tidepool 名義の
 *  commit にする。undefined は conflict で、中断状態はどこにも残らない。 */
function mergeCommit(
  db: Db,
  workspace: WorkspaceConfig,
  firstParent: string,
  secondParent: string,
  message: string,
): string | undefined {
  const tree = writeMergeTree(workspace, firstParent, secondParent);
  return tree && writeBoardMerge(db, workspace, tree, firstParent, secondParent, message);
}

function writeBoardMerge(db: Db, workspace: WorkspaceConfig, tree: string, firstParent: string, secondParent: string, message: string): string {
  const commit = git(workspace.path, "commit-tree", tree, "-p", firstParent, "-p", secondParent, "-m", message);
  recordBoardMerge(db, workspace.name, commit);
  return commit;
}

/** ADR 0105 決定1 / ADR 0507 決定2: the content effect of merging `source` into `candidate` —— read only when `candidate` is a value
 *  written outside the board (the protected branch, a PR's head); two values the board writes are read by history (ADR 0507 決定1).
 *  History convergence stays as the cheap first answer; divergent history
 *  needs merge-tree so squash/rebase landing reads the same as a merge commit.
 *  Exit 1 is Git's conflict answer (the candidate would change), while every
 *  other failure remains a tool failure. */
export function branchMergeEffect(
  workspace: WorkspaceConfig,
  candidate: string,
  source: string,
): { changesCandidate: boolean; historyConverged: boolean } {
  const historyConverged =
    Number(git(workspace.path, "rev-list", "--count", `${candidate}..${source}`)) === 0;
  if (historyConverged) return { changesCandidate: false, historyConverged };
  const mergedTree = writeMergeTree(workspace, candidate, source);
  return {
    changesCandidate:
      mergedTree === undefined ||
      mergedTree !== git(workspace.path, "rev-parse", `${candidate}^{tree}`),
    historyConverged,
  };
}

/** ADR 0507 決定1: 盤面が書く2つの値の「届いたか」—— `candidate` が `source` の tip を履歴に持つ。どちらも revision(ref の名前か sha)。
 *  `isAncestor` と同じく、答え(exit 1)でない git の失敗は投げる(fail-closed)。 */
export const historyHolds = (workspace: Pick<WorkspaceConfig, "path">, candidate: string, source: string): boolean => isAncestor(workspace, source, candidate);

/** 盤面がこれから push するタスクブランチの commit(ADR 0231 決定4)。push の前に読む —— PR を作った後で読めずに
 *  落ちれば、開いた PR が記録に残らない。 */
export function taskBranchTip(workspace: WorkspaceConfig, taskId: string): string {
  return requiredRef(workspace.path, `refs/heads/${taskBranch(taskId)}`);
}

/** 出題の写し(ADR 0273 決定3): root の作業ツリーを面接室の保護ブランチの head を親にした盤面名義の commit にし、
 *  受験者が fetch する ref を置く(ADR 0276 決定1)。ADR 0367 決定1: tip の検証と tree の検査は面接室へ運ぶ前に済ませる。
 *  `instructionPaths` は実環境の workspace の `instruction_paths` —— 受験者の spawn が宣言を読むときと同じもの。 */
export function commitRoomCopy(db: Db, place: RunPlace, taskId: string, now: Date, instructionPaths?: string[]): string {
  assertTaskCheckout(place, taskId);
  const room = place.namedPlace;
  const checkout = untrustedTaskCheckout(place);
  const subject = subjectOf(checkout);
  const branch = taskBranch(taskId);
  return withVerifiedUntrustedTip(checkout, branch, (read) => {
    refuseWorkBeyondTaskBranch(place, read, branch, "pose_probe");
    const { tip, verified, budget } = read;
    const parent = requiredRef(room.path, exactProtectedBranchRef(room));
    const input = withBoardViewExcludes(db, place, taskId, read, verifiedTipBases(read));
    return boardWriteTree(place.path, input, (tree, repo, repos) => {
      // ADR 0494 決定2: stage が外した記録が持てない入れ子の repo を、tree を使う前に拒む
      const nested = withoutLinkedWorktrees(place, repos);
      if (nested.length > 0) throw new DomainError(describeRefusal({ axis: "nested_repo", paths: nested }, "pose_probe"));
      assertRecordedParentCommit(room, parent);
      // ADR 0365 決定2: 受験者が populate できない gitlink を足す・進める tree は、面接室へ運ぶ前に拒む。
      const gitlinks = stagedGitlinkChanges({ at: room.path, ref: parent }, { at: repo, ref: tree });
      if (gitlinks.length > 0) throw new RoomCopyGitlinkError(gitlinks);
      // ADR 0481 決定4 の Status 追記(#4497): 面接室を借りる前に tree を厳しい検査に掛ける —— tree は tip の index の上に組むので閉包は staging
      // repo と `verified` にあり、面接室を読まない。借りれば面接室の壊れた写しを root の落第と読む(ADR 0411 決定3: 帰責は段に従う。損傷は
      // ADR 0425 決定1 の入れ直しが受け持つ)。commit は盤面の文と確かめた親だけ。上限超過と host の失敗は今どおり
      try {
        indexStrictly(untrustedRead(checkout), repo, verified, [tree], [`${tip}^{tree}`]);
      } catch (cause) {
        if (!(cause instanceof CheckoutUnreadableError)) throw cause;
        throw new RoomCopyStrictError(gitFailureText(cause.cause ?? cause), { cause });
      }
      // ADR 0498 決定3: 出題の後に直す手は無いので、受理する出題の head の宣言は合っていることをここで保証する
      const mismatch = withheldSectionsMismatchAt({ name: room.name, path: repo, instruction_paths: instructionPaths }, tree, workerRepoTextWithoutHistoryOverrides);
      if (mismatch) throw new RoomCopyDeclarationError(mismatch.reason);
      // ADR 0273 決定1: 受験者の git の履歴に載るので、盤面の語を持たない件名。
      const head = commitStagedTree(repo, tree, parent, "Add the project files");
      // ADR 0388 決定1: 面接室の借りは tip の写しから外し、staging repo と写しの自前の store で数える。
      borrowNamedAfterStage(verified, room);
      carryIntoNamed(room, subject, { source: repo, ref: "HEAD", own: repo, tip: head, staged: true, description: "the probe's environment", borrowing: verified });
      const ref = keepAroundRef(head);
      boardRefWriter(db, room, { reason: "interview_room_copy", taskId, at: now })(ref, head, () => git(room.path, "update-ref", ref, head));
      return head;
    }, budget);
  }, latestPickupBoardRefs(db, taskId));
}

/** 修理子の type は review と同じく lineage に透明(ADR 0272 決定6 / ADR 0279 決定4)。
 *  interview の root もブランチを持たない —— 書けるのは面接室だけ(ADR 0273 決定2)。 */
const transparentToLineage = (type: TaskType): boolean => carriesReadOnly(type) || type === "interview";

/** ADR 0372 決定3: 自分のタスクブランチを切る task の pickup は、同じ workspace に導出される未決着の work の祖先のうち
 *  `task_branch_created` を持たないものを上から固定する —— 空の列に workspace を書き、祖先自身の系譜から ref を作り、event を残す。
 *  導出は「列 → 列が埋まった最も近い祖先 → 既定」(`nearestFilledAncestor`、上で固定した祖先の列もその場で読む)。review の pickup は
 *  lineage に透明なので固定しない。人間担当の祖先も固定する(ADR 0374 決定3)—— 完了の扉が `task/<H>` の merge back を撃つ。
 *  固定の瞬間は `start_work` と pickup がこの1つを呼ぶ: 祖先を上から、最後に task 自身。`fillOwnColumn` は task 自身の空の列も埋めるか
 *  (`start_work`。出所は祖先を埋めた後に読む)。 */
function fixTaskAndUnstartedAncestors(
  db: Db,
  workspace: WorkspaceConfig,
  task: Task,
  defaultWorkspaceName: string | undefined,
  now: Date,
  { forkSource, fillOwnColumn = false }: { forkSource?: string; fillOwnColumn?: boolean },
): void {
  const ancestors = transparentToLineage(task.type) ? [] : ancestorsFromTop(db, task).filter((ancestor) => fixedAncestorName(db, workspace, ancestor, defaultWorkspaceName));
  // ADR 0414 決定9: 型付きの拒否は書く前に全員を上から確かめる —— 下で拒んでも上の ref・event・列を残さない(event は append-only)。
  // ADR 0428 決定1・2: 在る ref を採る根拠は基準 —— 最初の作成も作り直しも、基準に在る値なら event を補える。
  const current = compareReliedRefs(db, workspace, task, defaultWorkspaceName, "before the task branch was fixed");
  // 列の出所だけは書く時に読む —— 上で埋めた祖先の列が下の祖先の出所になる(ADR 0372 決定1・3)。
  // 下の祖先の fork 元の読みは帰り先なしで投げない(#3878): 帰り先を奪う決着した祖先の下に未決着の work は残らない —— give-up は session
  // の終わりを待ち、死んだ祖先の下を倒す(ADR 0380 決定2)。cancel は道連れにし、登録の床は拒む(決定5)。task 自身のブランチが在れば
  // 固定の前の系譜の読みは飛ぶので、それには頼らない
  for (const ancestor of ancestors) {
    const checkedSha = current.get(`refs/heads/${taskBranch(ancestor.id)}`)?.sha;
    createTaskBranch(db, workspace, { ...ancestor, workspace: workspace.name }, now, { checkedSha, filledFrom: filledFrom(db, ancestor) });
  }
  const checkedSha = current.get(`refs/heads/${taskBranch(task.id)}`)?.sha;
  createTaskBranch(db, workspace, task, now, { checkedSha, filledFrom: fillOwnColumn ? filledFrom(db, task) : undefined, forkSource });
}

/** 固定の瞬間が依拠する `task/<id>`: 同じ瞬間に固定する祖先と系譜が読む祖先(系譜に透明な task では親)を上から、見届けが読む修理子、最後に task 自身。
 *  着地が終わった祖先は無ければ読まずに飛ばす(ADR 0421 決定5)ので、失われた祖先は git で読まない(ADR 0380 決定3)ので、数えない。
 *  修理子は祖先でなく複製の元(ADR 0457 決定3)なので、着地が終わっていても数える。 */
function reliedTaskRefs(db: Db, workspace: WorkspaceConfig, task: Task, defaultWorkspaceName: string | undefined): string[] {
  const ancestors = ancestorsFromTop(db, task);
  const transparent = transparentToLineage(task.type);
  const readIds = new Set((transparent ? ancestors.slice(-1) : countedAncestors(db, workspace.name, task)).map(({ id }) => id));
  const read = ({ id }: Task) => !taskBranchLostInForce(db, id) && landedTipForLineage(db, id) === undefined;
  const relied = ancestors.filter((ancestor) => (!transparent && fixedAncestorName(db, workspace, ancestor, defaultWorkspaceName) !== undefined) || (readIds.has(ancestor.id) && read(ancestor)));
  const repair = repairToInspect(db, task);
  return [...relied, ...(repair ? [repair] : []), task].map(({ id }) => `refs/heads/${taskBranch(id)}`);
}

/** 依拠する ref を上から1つずつ、休止中の比較と同じ判定で基準と照らし、最初に拒む ref を名指して投げる(ADR 0414 決定9)—— 無くなった ref も
 *  「動いた」と数え(ADR 0064 決定2)、在るのに基準に無い ref も動いた形で止まる(ADR 0428 決定2)。照らした今の値を返す。 */
function compareReliedRefs(db: Db, workspace: WorkspaceConfig, task: Task, defaultWorkspaceName: string | undefined, when: string): ReturnType<typeof taskRefsAtFixing> {
  const baseline = refValues(storedRefs(db, workspace.name));
  const current = taskRefsAtFixing(workspace);
  const values = new Map([...current].map(([ref, { value }]) => [ref, value]));
  for (const ref of reliedTaskRefs(db, workspace, task, defaultWorkspaceName)) {
    // ADR 0427 決定1: 一覧が黙って飛ばす行き先の無い symref と、ref が無い場合を区別する。
    if (!current.has(ref)) throwIfDangling(workspace.path, ref);
    if (movedFromBaseline(baseline, values, [ref]).length > 0) throw taskRefMoved(workspace, ref, when, baseline.get(ref), values.get(ref));
  }
  return current;
}

/** 固定より前の読み `read` の後に、読みが落ちても依拠する ref を照らす —— 無くなった ref を読んだ失敗と、無いものとして出した答えの両方を
 *  `RefsMovedError` に替える。 */
function readBeforeFixing<T>(db: Db, workspace: WorkspaceConfig, task: Task, defaultWorkspaceName: string | undefined, when: string, read: () => T): T {
  try {
    return read();
  } finally {
    compareReliedRefs(db, workspace, task, defaultWorkspaceName, when);
  }
}

/** ADR 0372 決定3: 同じ固定の瞬間に `workspace` で固定する祖先なら、列に書く名前(導出の値)。固定しない祖先なら undefined。 */
function fixedAncestorName(db: Db, workspace: WorkspaceConfig, ancestor: Task, defaultWorkspaceName: string | undefined): string | undefined {
  const name = ancestor.workspace ?? nearestFilledAncestor(db, ancestor.parent_id)?.workspace ?? defaultWorkspaceName;
  const unfixed = name === workspace.name && ancestor.type === "work" && !isSettled(ancestor.status) && !hasTaskBranchInForce(db, ancestor.id);
  return unfixed ? name : undefined;
}

/** ADR 0372 決定2 の `column_filled_from`: 空の列を固定が埋める出所 —— 列が埋まった最も近い祖先の id、無ければ `default`。列が埋まって
 *  いれば undefined(固定は埋まった列を書き換えない)。 */
function filledFrom(db: Db, task: Pick<Task, "workspace" | "parent_id">): string | undefined {
  return task.workspace === null ? (nearestFilledAncestor(db, task.parent_id)?.id ?? "default") : undefined;
}

/** ADR 0380 決定3: 帰り先なし —— 数える祖先に、効いている失われた event を持ち透明でない祖先がいる(死んだ祖先。間に無事な祖先を挟んでも)。
 *  spec #3273 group H: 未決着の失われた祖先も、作り直されるまで帰り先なし。ADR 0421 決定3: 削除の扉が着地を終えた到達の記録の無い祖先も。
 *  帰り先を奪う最初の祖先とその種類を返し、無ければ undefined。記録だけで読み、git を当てない。
 *  ADR 0414 決定2: 固定の前の読み(`beforeFixing`)では、同じ瞬間の固定が作り直す未決着の祖先は帰り先を奪わない。 */
export function noReturnAncestor(db: Db, workspace: WorkspaceConfig, task: Pick<Task, "type" | "parent_id">, { beforeFixing = false } = {}): NoReturnAncestor | undefined {
  if (transparentToLineage(task.type)) return undefined;
  return noReturnAncestors(db, workspace.name, task).find(({ ancestor }) => !beforeFixing || isSettled(ancestor.status));
}

/** spec #3273 group H(pin C21): 失われたタスクブランチ `branch` で人間の扉が拒む文。`recreate` は `start_work` の固定が作り直せる
 *  (未決着の task —— ADR 0372 決定3 の固定は未決着の祖先だけを作る)ときだけ案内する。 */
export function lostBranchRefusal(verb: string, branch: string, recreate: boolean): string {
  return `cannot ${verb}: ${branch} was lost when the lost refs were given up${recreate ? ` — run start_work to create it again, then ${verb} again` : ""}.`;
}

/** ADR 0053 / ADR 0105: the live integration branch plus the lineage fact a
 *  root needs when a squash/rebase-landed fork source left history divergent.
 *  ADR 0507 決定1・2: a done ancestor carries content to the candidate so far when the candidate does not hold its tip —— by history
 *  when the candidate is an ancestor's task branch, by content (and so `outlivedForkSource`) only against the protected branch.
 *  ADR 0380 決定3: 答えは祖先のブランチ・保護ブランチ(`branch` が undefined)・帰り先なし(`noReturn`)の3つ。 */
export function resolveTaskBranchLineage(
  db: Db,
  workspace: WorkspaceConfig,
  task: Pick<Task, "type" | "parent_id">,
  /** 保護ブランチの ref か、ref を読むときに覚えた repo を確かめる clock(ADR 0404 決定6)。 */
  protectedRefOrClock: string | (() => Date),
  {
    beforeRefRead,
    beforeFixing,
  }: {
    /** 最初の ref の読みの直前に1度だけ呼ぶ(着地の比較、ADR 0370 決定1)。ref を読まない lineage では呼ばない。 */
    beforeRefRead?: () => void;
    /** 同じ瞬間の固定がまだ書かれていない読み(ADR 0414 決定2)—— 固定の導出が最後に当てる既定。 */
    beforeFixing?: { defaultWorkspaceName: string | undefined };
  } = {},
): { branch: string | undefined; outlivedForkSource: boolean; noReturn?: true; landedTip?: string; landedBy?: string; missingTips?: MissingLandedTip[] } {
  const beforeFirstRefRead = () => {
    beforeRefRead?.();
    beforeRefRead = undefined;
  };
  let protectedRef: string | undefined;
  const readProtectedRef = () =>
    (protectedRef ??= typeof protectedRefOrClock === "string" ? protectedRefOrClock : protectedBranchRef(withRememberedRepoCheck(db, workspace, protectedRefOrClock)));
  if (transparentToLineage(task.type)) {
    // ADR 0380 決定3: 失われた親のブランチは git で読まない —— 死んだ task に残る RCA は保護ブランチを読む
    if (task.parent_id && taskBranchLostInForce(db, task.parent_id)) return { branch: undefined, outlivedForkSource: false };
    if (task.parent_id) beforeFirstRefRead();
    return {
      branch:
        task.parent_id && taskBranchExists(workspace, task.parent_id)
          ? taskBranch(task.parent_id)
          : undefined,
      outlivedForkSource: false,
    };
  }

  // ADR 0414 決定2: 固定の前の読みは、固定した後と同じ答えを返す —— ref も作る祖先はそこまでの候補と同じ commit になり、
  // event だけを補う祖先は固定が採る ref の値で数える(ADR 0428 決定1)。
  if (noReturnAncestor(db, workspace, task, { beforeFixing: beforeFixing !== undefined })) return { branch: undefined, outlivedForkSource: false, noReturn: true };
  let candidate: string | undefined;
  let outlivedForkSource = false;
  // ADR 0500 決定2: 上の着地を終えた祖先の着地した tip —— その下の祖先と task 自身は、これに含まれれば着地済み
  let landedTip: string | undefined;
  // その記録を持つ祖先
  let landedBy: string | undefined;
  // ADR 0508 決定4: 名前の場所で引けなかった着地した tip —— 読みは書かず、行動する呼び手が `recordLandedTipsMissing` で刻む
  const missingTips: MissingLandedTip[] = [];
  for (const ancestor of lineageAncestors(db, workspace, task, beforeFixing)) {
    const branch = taskBranch(ancestor.id);
    if (!isSettled(ancestor.status)) {
      candidate = branch;
      continue;
    }
    // 候補が保護ブランチなら、その ref は最初の ref の読み(`beforeRefRead`)より前に読む —— 下の内容の読みは覚えた値を使う
    if (candidate === undefined) readProtectedRef();
    beforeFirstRefRead();
    // ADR 0500 決定2: 着地を終えた記録を持つ祖先は内容で読み直さずに飛ばし、着地した tip を覚える。ADR 0421 決定5 の、ブランチが名前の場所に無い
    // 祖先を読まずに飛ばす形もこれに含まれる。tip の commit が名前の場所に無ければ(別の checkout で登録し直した名前)、下は今の比較(ADR 0507)で読む
    const tip = landedTipForLineage(db, ancestor.id);
    if (tip !== undefined) {
      landedTip = resolvedCommit(workspace, tip);
      landedBy = landedTip === undefined ? undefined : ancestor.id;
      if (landedTip === undefined) missingTips.push({ taskId: ancestor.id, tip });
      // ADR 0500 決定3: 保護ブランチの履歴に無い着地(squash・rebase)の下で根になる子孫は、自分のブランチから保護ブランチへ追いつく
      if (landedTip !== undefined && !isAncestor(workspace, landedTip, readProtectedRef())) outlivedForkSource = true;
      continue;
    }
    if (landedTip !== undefined && candidate === undefined) {
      // ADR 0500 決定2・3: 着地した tip に含まれない祖先は、着地の後に内容を受けた —— 帰り先になり、自分で根になって運ぶ
      if (!isAncestor(workspace, `refs/heads/${branch}`, landedTip)) candidate = branch;
      continue;
    }
    // 前の祖先で決まった候補はローカルのタスクブランチ —— 盤面が書く値どうし
    if (candidate !== undefined) {
      if (!historyHolds(workspace, `refs/heads/${candidate}`, `refs/heads/${branch}`)) candidate = branch;
      continue;
    }
    // ADR 0507 決定2: 保護ブランチは盤面の外で書かれうる —— 内容で読む(ADR 0105 決定1)
    const effect = branchMergeEffect(workspace, readProtectedRef(), branch);
    if (effect.changesCandidate) candidate = branch;
    else if (!effect.historyConverged) outlivedForkSource = true;
  }
  return { branch: candidate, outlivedForkSource, ...(landedTip !== undefined && { landedTip, landedBy }), ...(missingTips.length > 0 && { missingTips }) };
}

/** 着地を終えた祖先 `taskId` の記録の着地した tip `tip` で、名前の場所で引けないもの(ADR 0508 決定4)。 */
type MissingLandedTip = { taskId: string; tip: string };

/** ADR 0508 決定4: 引けない着地した tip を、盤面の名義で (祖先, tip) ごとに1度だけ `landed_tip_missing` に刻む —— 系譜を読んで行動する呼び手
 *  (収束、pickup と `start_work` の固定の後 —— 決定4 は呼び手の選びを #4765 に委ねた)だけが呼ぶ。表示の読みと固定の前の読み(ADR 0414 決定2)は書かない。
 *  どの状態変化の transaction にも入れない: 読んだ時点で tip が引けないことは、呼び手の書き込みの成否に依らず真の事実である(ADR 0405 の外に置く1つ目の種類)。 */
export function recordLandedTipsMissing(db: Db, missing: readonly MissingLandedTip[] | undefined, at: Date): void {
  for (const { taskId, tip } of missing ?? []) {
    const recorded = db
      .prepare("SELECT 1 FROM events WHERE task_id = ? AND kind = 'landed_tip_missing' AND json_extract(payload, '$.landed_tip') = ?")
      .get(taskId, tip);
    if (!recorded) appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "landed_tip_missing", landed_tip: tip } });
  }
}

/** ADR 0372 決定4 / ADR 0380 決定3: 系譜に数える祖先から、残る失われた祖先は git を当てずに外す。固定の前の読み(ADR 0414 決定2)では、
 *  同じ瞬間に固定する祖先で `task/<id>` が在れば、その値を固定が採るので数える(ADR 0428 決定1)。 */
function lineageAncestors(db: Db, workspace: WorkspaceConfig, task: Pick<Task, "parent_id">, beforeFixing?: { defaultWorkspaceName: string | undefined }): Task[] {
  const counted = countedAncestors(db, workspace.name, task).filter((ancestor) => !taskBranchLostInForce(db, ancestor.id));
  if (!beforeFixing) return counted;
  const ids = new Set(counted.map(({ id }) => id));
  const adopted = (ancestor: Task) =>
    fixedAncestorName(db, workspace, ancestor, beforeFixing.defaultWorkspaceName) !== undefined && taskBranchExists(workspace, ancestor.id);
  return ancestorsFromTop(db, task).filter((ancestor) => ids.has(ancestor.id) || adopted(ancestor));
}

/** ADR 0053: the nearest work branch in the task's live lineage, or undefined —— the protected branch is the bottom of that lineage, or it has
 *  no return (ADR 0380 決定3). Its callers (merge back at release and at the acceptance's redo, the closed root, the human doors' wait
 *  for the return branch's owner —— ADR 0390 決定1) skip both: they act only on an ancestor's branch. A caller that would read undefined as the protected branch uses `resolveTaskBranchLineage`. */
export function lineageTaskBranch(
  db: Db,
  workspace: WorkspaceConfig,
  task: Pick<Task, "type" | "parent_id">,
  protectedRefOrClock: string | (() => Date),
): string | undefined {
  return resolveTaskBranchLineage(db, workspace, task, protectedRefOrClock).branch;
}

/** 名前の場所の HEAD を保護ブランチへ戻す1手。ADR 0345 決定2: HEAD の行に予告して畳む。ADR 0356 決定5: 人間の checkout で
 *  ignored の削除は撃たない(ADR 0352 の削除は worker が走った checkout のものだった)。 */
function checkoutThroughGate(db: Db, workspace: WorkspaceConfig, branch: string, by: RefWriteBy): void {
  const ref = `refs/heads/${branch}`;
  const oldTip = requiredRef(workspace.path, "HEAD");
  const local = refsOrAbsent(workspace.path, [ref]).get(ref)!;
  // ADR 0356 決定5: preserve checkout's creation of a missing local protected branch from origin. Any other missing branch fails here, in git's words.
  const tip = local || requiredRef(workspace.path, isRemoteBacked(workspace) && branch === protectedBranch(workspace) ? remoteTrackingRef(branch) : ref);
  const writes: Array<[string, string]> = [["HEAD", symrefValue(ref)], ...(local ? [] : [[ref, tip] satisfies [string, string]])];
  writeBoardRefs(db, workspace, writes, () => {
    writeWithWorktree(db, workspace, oldTip, tip, () => {
      if (writes.length > 1) git(workspace.path, "update-ref", ref, tip, "");
      git(workspace.path, "symbolic-ref", "HEAD", ref);
    });
  }, { reason: "resting_position", ...by });
}

/** ADR 0448 決定4: 盤面の名義で、task のブランチの path を渡された版(mode と blob を空白で繋いだもの)に戻す commit を書いて ref を進める
 *  (null は path を消す)。ADR 0454 決定1: tree が同じでも、書き手を盤面に替えるために戻す commit を書く。 */
export function commitTrustedVersions(
  db: Db,
  named: WorkspaceConfig,
  taskId: string,
  versions: readonly InstructionVersion[],
  message: string,
  now: Date,
): string | undefined {
  if (versions.length === 0) return undefined;
  const ref = `refs/heads/${taskBranch(taskId)}`;
  const tip = requiredRef(named.path, ref);
  const commit = withBoardGit(named.path, (view) => {
    const tree = writeTreeWithInstructionVersions(view, tip, versions);
    return view(["commit-tree", tree, "-p", tip, "-m", message]).trim();
  });
  recordInstructionRevert(db, named.name, commit, versions);
  advanceBranch(db, named, ref, tip, commit, { reason: "instruction_revert", taskId, at: now });
  return commit;
}

/** ADR 0356 決定5: advancing a checked-out branch and following it are one ref-gate step. */
function advanceBranch(db: Db, workspace: WorkspaceConfig, ref: string, oldTip: string, tip: string, cause: RefWriteCause): void {
  const follows = headValue(workspace) === symrefValue(ref);
  boardRefWriter(db, workspace, cause)(ref, tip, () => {
    const write = () => git(workspace.path, "update-ref", ref, tip, oldTip);
    if (follows) writeWithWorktree(db, workspace, oldTip, tip, write);
    else write();
  });
}

/** ADR 0356 決定5: check worktree overwrites before the ref write and roll back if the ref write fails. */
function writeWithWorktree(db: Db, workspace: WorkspaceConfig, oldTip: string, tip: string, write: () => void): void {
  if (oldTip === tip) {
    write();
    return;
  }
  const sparse = storedSparsePolicy(db, workspace.name) ?? undefined;
  boardReadTree(workspace.path, oldTip, tip, sparse);
  try {
    write();
  } catch (cause) {
    try {
      boardReadTree(workspace.path, tip, oldTip, sparse);
    } catch (rollback) {
      throw new AggregateError([cause, rollback], `${String(cause)}; worktree rollback failed: ${String(rollback)}`);
    }
    throw cause;
  }
}

/** 帰り先の無い系譜の task の fork 元を問われた —— その task の失敗で、出口は cancel(ADR 0421 決定3)。名前の場所は quarantine しない。
 *  登録の床と人間の扉が先に拒むので、届くのは削除の扉が着地を終える前に登録された task だけである。 */
export class NoReturnLineageError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "noReturnLineage";
  constructor(task: Pick<Task, "id">, taken: NoReturnAncestor) {
    super(`task ${task.id} has no branch to return to: ${noReturnCause(taken)}. Cancel task ${task.id}.`);
  }
}

/** タスクブランチを切る sha(ADR 0053)。面接室で走る受験者と root は、面接室が提供する切る元から切る(ADR 0386 決定1 / ADR 0276 決定1)。
 *  ADR 0362 決定2: 作成と完了の門が同じ出所を読む。 */
function taskForkSource(db: Db, workspace: WorkspaceConfig, task: Task, now: () => Date): string {
  if (interviewRole(db, task) !== undefined) return roomForkSource(db, workspace, task);
  return lineageForkSource(db, workspace, task, now).sha;
}

/** 系譜から切る fork 元(ADR 0053)—— 読んだ branch の名前(祖先のタスクブランチか保護ブランチ)とその commit。`beforeFixing` は
 *  `resolveTaskBranchLineage` と同じ。 */
function lineageForkSource(db: Db, workspace: WorkspaceConfig, task: Task, now: () => Date, beforeFixing?: { defaultWorkspaceName: string | undefined }): { branch: string; sha: string; missingTips?: MissingLandedTip[] } {
  // ADR 0421 決定3: 系譜に透明な review でも、宛先がブランチに依存するものは帰り先の無い系譜で走らせない
  const review = settledNoReturnAncestorOfReview(db, task);
  if (review) throw new NoReturnLineageError(task, review);
  const checked = withRememberedRepoCheck(db, workspace, now);
  const base = exactProtectedBranchRef(checked);
  const lineage = resolveTaskBranchLineage(db, workspace, task, base, { beforeFixing });
  // ADR 0380 決定3: 帰り先なしの task の fork 元は問われない(spec #3273 group H)—— 保護ブランチから切らない
  if (lineage.noReturn) throw new NoReturnLineageError(task, noReturnAncestor(db, workspace, task, { beforeFixing: beforeFixing !== undefined })!);
  if (beforeFixing) refuseForkSourceOfAnotherRepo(db, workspace, task, lineage.branch, base);
  return { branch: lineage.branch ?? protectedBranch(checked), sha: requiredRef(workspace.path, `${lineage.branch ?? base}^{commit}`), ...(lineage.missingTips && { missingTips: lineage.missingTips }) };
}

/** ADR 0419 決定5: ブランチを初めて切る task は、分かれる元の祖先のブランチ `branch` の宣言の repo の記録を今の宣言と比べ、食い違えば投げる。
 *  内容が今の保護ブランチに在れば止めない —— 疑い(実測していない、issue #5621): squash 着地の後に保護ブランチが同じ行を直すと、
 *  同じ履歴の repo でも「無い」と答えて止まりうる。同じ瞬間に固定される祖先は、まだタスクブランチの記録を持たないので比べない。面接の task の
 *  ブランチは面接室にだけ在り、ここで読む名前の場所では分かれる元にならない。 */
function refuseForkSourceOfAnotherRepo(db: Db, workspace: WorkspaceConfig, task: Task, branch: string | undefined, protectedRef: string): void {
  if (branch === undefined || hasTaskBranch(db, task.id) || !hasTaskBranchInForce(db, taskIdOfBranch(branch))) return;
  const disagreement = declaredRepoHalfDisagreement(db, taskIdOfBranch(branch), workspace);
  if (disagreement === undefined) return;
  // 履歴を共有しない repo には `merge-tree` が答えない —— その内容は保護ブランチに無い
  const related = gitAnswers(() => git(workspace.path, "merge-base", protectedRef, branch));
  if (!related || branchMergeEffect(workspace, protectedRef, branch).changesCandidate) throw new DeclaredRepoMismatchError(disagreement);
}

/** ADR 0414 決定2: 固定より前に作る複製(作業台・task の checkout)の元 `source` —— タスクブランチを持つ task はそのブランチ、無ければ固定より
 *  前に読む fork 元の commit。`branch` は元を読んだ branch(閉包を受け取れない拒否が名指す)。`forkSource` は固定が `task/<id>` に書く commit
 *  (複製が受け取った値)で、タスクブランチを持つ task には無い。 */
type CopySource = { source: string; branch: string; forkSource?: string; inspects?: Task; missingTips?: MissingLandedTip[] };

/** ADR 0414 決定7: 面接室で走る task(受験者・root)の複製の元は面接室が提供するもの(ADR 0386 決定1)—— タスクブランチがあればそれ、
 *  無ければ切る元を面接室で解いた commit で、固定はそれを `task/<id>` に書く。解けなければ `roomForkSource` の文で投げる。 */
function roomCopySource(db: Db, room: WorkspaceConfig, task: Task): Omit<CopySource, "branch"> {
  if (taskBranchExists(room, task.id)) return { source: `refs/heads/${taskBranch(task.id)}` };
  const sha = roomForkSource(db, room, task);
  return { source: sha, forkSource: sha };
}

function copySourceBeforeFixing(db: Db, named: WorkspaceConfig, task: Task, now: () => Date, defaultWorkspaceName: string | undefined): CopySource {
  const own = taskBranch(task.id);
  if (taskBranchExists(named, task.id)) {
    // ADR 0419 決定5 / ADR 0428 決定1: 在る ref を固定が採る場合も、初めて切る task である
    if (!hasTaskBranch(db, task.id)) {
      const base = exactProtectedBranchRef(withRememberedRepoCheck(db, named, now));
      refuseForkSourceOfAnotherRepo(db, named, task, resolveTaskBranchLineage(db, named, task, base, { beforeFixing: { defaultWorkspaceName } }).branch, base);
    }
    // ADR 0457 決定3: 見届けの HEAD は修理子の tip —— checkout の `task/<review>` に引くが、解放は名前の場所の `task/<review>` を動かさない
    const repair = inspectedRepair(db, named, task);
    const branch = repair ? taskBranch(repair.id) : own;
    return { source: `refs/heads/${branch}`, branch, ...(repair && { inspects: repair }) };
  }
  const { branch, sha, missingTips } = lineageForkSource(db, named, task, now, { defaultWorkspaceName });
  return { source: sha, branch, forkSource: sha, ...(missingTips && { missingTips }) };
}

/** ADR 0351 決定3 / ADR 0356 決定5: 作成も口を通す plumbing —— 無い行に fork 元の sha を予告する。名前の場所では checkout しない。
 *  ADR 0372 決定2: ref を書いた後に `task_branch_created` を残す。`filledFrom` は同じ固定が空の列に `task.workspace` を書くときの出所で、
 *  列と event は1つの transaction で書く。ADR 0428 決定1: 基準と照合した時点で ref が在れば、そのとき確かめた sha で event だけを補う。
 *  `forkSource` は複製が先に受け取った fork 元の commit(ADR 0414 決定2)—— 無ければここで読む。 */
function createTaskBranch(db: Db, workspace: WorkspaceConfig, task: Task, now: Date, { checkedSha, filledFrom, forkSource }: { checkedSha: string | undefined; filledFrom?: string; forkSource?: string }): void {
  const ref = `refs/heads/${taskBranch(task.id)}`;
  let sha = checkedSha;
  if (sha === undefined) {
    const source = forkSource ?? taskForkSource(db, workspace, task, () => now);
    // 固定の確かめの後で置かれた symref の指し先には書かない。
    boardRefWriter(db, workspace, { reason: "task_branch_create", taskId: task.id, at: now })(ref, source, () => git(workspace.path, "update-ref", "--no-deref", ref, source, ""));
    sha = source;
  } else if (hasTaskBranchInForce(db, task.id)) return;
  // ADR 0273 決定8: 面接室で切る task も列の実環境の名前を残す
  const name = task.workspace ?? workspace.name;
  // 面接室で走る task(Interview の root と受験者)はここで記録しない: 受験者は面接室にしか届かず着地しないので記録しない(ADR 0399 決定3)、
  // root は面接室でなく実環境の宣言で準備が記録する(ADR 0435 決定1)。記録の git は transaction の外で読む
  const stamp = interviewRootIdOf(db, task) === undefined ? taskRecordStamp(workspace, name === workspace.name ? sha : undefined) : undefined;
  db.transaction(() => {
    if (filledFrom !== undefined) fillEmptyWorkspace(db, task.id, name);
    appendEvent(db, {
      taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: now,
      payload: { kind: "task_branch_created", sha, workspace: name, ...(filledFrom !== undefined && { column_filled_from: filledFrom }) },
    });
    stamp?.(db, task.id);
  })();
}

function sparsePatternPath(workspace: WorkspaceConfig): string {
  return resolve(workspace.path, git(workspace.path, "rev-parse", "--git-path", "info/sparse-checkout"));
}

/** ADR 0360 決定1・2: spawn は外す entry 1つにつき除外の行を1つ書く。pattern は gitignore の綴りなので glob の文字を逃がす —— 逃がさないと
 *  `app/[id]/CLAUDE.md` が pattern に当たらず、`reset --hard` が元の版を戻す(git 2.47 で再現)。 */
const literalIgnorePath = (path: string): string => `/${path.replace(/[\\*?[\] ]/g, "\\$&")}`;
const boardSparsePattern = (hide: readonly string[]) => ["/*", ...hide.map((path) => `!${literalIgnorePath(path)}`), ""].join("\n");

const configEnabled = (workspace: WorkspaceConfig, key: string) =>
  git(workspace.path, "config", "--type=bool", "--default=false", "--get", key) === "true";

function readSparsePolicy(workspace: WorkspaceConfig): SparsePolicy | undefined {
  const patternPath = sparsePatternPath(workspace);
  return existsSync(patternPath) && configEnabled(workspace, "core.sparseCheckout")
    ? { pattern: namedPlaceDiskStep(workspace.path, () => readFileSync(patternPath, "utf8")), cone: configEnabled(workspace, "core.sparseCheckoutCone") }
    : undefined;
}

function storedSparsePolicy(db: Db, key: string): SparsePolicy | null | undefined {
  const row = db.prepare("SELECT policy FROM workspace_sparse_policies WHERE name = ?").pluck().get(key) as string | undefined;
  return row === undefined ? undefined : JSON.parse(row) as SparsePolicy | null;
}

function describeChanges(changes: WorktreeChange[], separator: string): string {
  return changes.map(({ path, status }) => `${status} ${displayWorktreePath(path)}`).join(separator);
}

/** ADR 0433 決定2・3・5: 解放が、盤面が持つ worker の tip の写しに撃つ手 —— git の失敗は worker の repo か host の失敗、写しを読む一時の dir を fs が
 *  拒めば host の失敗で、名前の場所の側にしない。ほかは盤面のバグなので型を付けない。 */
const onTipCopy = (checkout: string): CopyStep => (step) => {
  try {
    return step();
  } catch (cause) {
    if (cause instanceof GitToolError || cause instanceof GitOutOfSpaceError) throw asUntrustedFailure({ checkout, noun: TASK_CHECKOUT }, cause);
    throw (cause as NodeJS.ErrnoException).syscall ? copyHostError(TASK_CHECKOUT, cause) : cause;
  }
};

/** 盤面の view が運ばない path(ADR 0360 Status 追記、#3111): 検証済みの写しの `tip` から導く hidden settings と、ADR 0069 の shadow 残骸と、
 *  盤面が節を落としたままの file(ADR 0493 決定4)。
 *  出題の写し・非完了の退避・完了の門・完了後の観測・read-only の残り物の観測は同じこの集合を外す —— 綴りが割れれば門が名指すものを退避が運ばない。
 *  入れ子の repo は view 自身が外す(ADR 0365 決定3)。 */
function boardViewExcludes(db: Db, place: TaskCheckoutPlace, taskId: string, tip: string, verifiedTipRepo: string, onCopy = asThrown, fallback?: { repo: string; deadline: number; readRecorded: typeof git }): string[] {
  const readGit: typeof git = fallback?.readRecorded ?? ((repo, ...args) => onCopy(() => workerRepoGit(repo, ...args)));
  // ADR 0360 決定1・2: Claude の spawn だけが settings を隠す。この checkout を開いた pickup で Codex が走ったなら通常どおり変更を読む。
  const codexPickup = pickupSpawn(db, taskId, checkoutPickup(db, taskId, place.path))?.payload.harness === "codex";
  const hide = codexPickup ? [] : recordedSettingsDisposition(verifiedTipRepo, tip, readGit).hide;
  const revisionOptions = fallback ? ["--no-replace-objects"] : [];
  // ADR 0509 決定3: 2段目は symlink を取る。stub を探すために、その symlink を辿らない。
  const remnants = taskCheckoutRemnants(place.path, (path) => readGit(verifiedTipRepo, ...revisionOptions, "ls-tree", "--name-only", tip, "--", path) !== "", fallback && checkoutPathStat);
  // ADR 0493 決定4: 盤面が書いたままの file は運ばず、worker が編集した file は外さない。
  const withheld = withheldWrites(db, taskId, place.path).filter((file) => onCopy(() => holdsWithheldFile(place.path, file, fallback?.repo ?? verifiedTipRepo, fallback?.deadline)));
  return [...hide, ...remnants, ...withheld.map(({ path }) => path)];
}

/** ADR 0360 決定2: the task checkout still holds a settings file after the hiding. Only Claude's preparation looks at it (ADR 0522 決定8). */
export class SettingsNotHiddenError extends Error {}

/** Keep the recorded settings entries `hide` (ADR 0360 決定1) in Git but out of the worker's physical checkout by
 *  writing the task checkout's own sparse-checkout before spawn, and keep the files the board withheld sections from (`withheld`,
 *  ADR 0493 決定4) outside the same patterns, with their skip-worktree bit re-marked after the set clears it. `withheld` is required: a
 *  caller that forgot it would run the set and silently clear the bit. The checkout is board-made and recreated at every
 *  pickup, so there is no human sparse state to copy or restore (ADR 0356 決定2、ADR 0293 追記、issue #3032). The
 *  worker's Git env preserves the sparse S bit despite the sandbox's settings stub (ADR 0037 機構2); sparse-checkout
 *  alone cannot. */
export function excludeWorkspaceProjectSettings(place: RunPlace, taskId: string, hide: string[], withheld: readonly string[], options?: { reapplied: boolean }): void {
  assertTaskCheckout(place, taskId);
  if (hide.length > 0 || options?.reapplied) {
    // ADR 0493 決定4: 節を落とした file も pattern の外に置く(`reset --hard` が pattern を当て直す)。set は在る file の bit を外すので付け直す
    gitWithInput(boardSparsePattern([...hide, ...withheld]), place.path, "sparse-checkout", "set", "--no-cone", "--stdin");
    markSkipWorktree(place.path, withheld);
  }
  // ADR 0360 決定2: 隠したか否かに依らず盤面自身の実体化を確かめる —— 残れば CLI が読む(ADR 0346 決定1)ので spawn しない
  for (const path of PROJECT_SETTINGS_PATHS) {
    if (!lstatSync(join(place.path, path), { throwIfNoEntry: false })) continue;
    throw new SettingsNotHiddenError(
      hide.includes(path)
        ? `workspace ${place.name}: could not exclude ${path}: still in the task checkout after sparse-checkout`
        : `workspace ${place.name}: ${path} is in the task checkout but not in the recorded tree, so the board has nothing to exclude it with`,
    );
  }
}

/** ADR 0378 決定1: warm the token for the declared repo before a synchronous fetch. */
export async function ensureWorkspaceToken(
  workspace: WorkspaceConfig,
  auth: GitHubAuth | undefined,
  options: { fresh?: boolean } = {},
): Promise<void> {
  const key = workspaceNetworkDestination(workspace)?.key;
  await auth?.ensureToken(key, options);
}

/** ADR 0500 決定5: 収束が merge された根の着地を終える前に、保護ブランチの写しを進める —— 写しは pickup と
 *  後始末の fetch でしか動かず、merge の直後はまだ merge された内容を持たない。走っている session の基準の下で写しを
 *  動かすので、原本の sha を先に知ってから口を通して書く(ADR 0243 決定3)。失敗は投げる(呼び手の根の失敗になる)。 */
export async function refreshProtectedBranch(db: Db, workspace: WorkspaceConfig, auth: GitHubAuth | undefined, now: () => Date, taskId: string | null): Promise<void> {
  workspace = withRememberedRepoCheck(db, workspace, now);
  if (!isRemoteBacked(workspace)) return;
  await ensureWorkspaceToken(workspace, auth);
  fetchProtectedCopy(db, workspace, auth, { taskId, at: now() });
}

const protectedCopyListeners = new WeakMap<Db, (workspace: string) => void>();

/** ADR 0553 決定4: 保護ブランチの写しの fetch が通るたびに、どの経路でも、workspace の名前を `heard` へ渡す。盤面に1つ。 */
export function onProtectedCopyFetched(db: Db, heard: (workspace: string) => void): void {
  protectedCopyListeners.set(db, heard);
}

/** 保護ブランチの写しを原本へ進める盤面の書き込み(ADR 0243 決定3)—— 口を通し、書き込みの記録を残す(ADR 0478 決定2〜4)。 */
function fetchProtectedCopy(db: Db, workspace: WorkspaceConfig, auth: GitHubAuth | undefined, by: RefWriteBy): void {
  fetchBranchCopy(workspace, auth, protectedBranch(workspace), boardRefWriter(db, workspace, { reason: "protected_copy_fetch", ...by }));
  protectedCopyListeners.get(db)?.(workspace.name);
}

async function ensureHeadRepoToken(workspace: WorkspaceConfig, auth: GitHubAuth | undefined, options: { fresh?: boolean } = {}): Promise<void> {
  // 宣言の無い出元 repo は token が無くても名指して止める —— `auth?.` は引数を評価しない
  const key = landingHeadRepo(workspace).key;
  await auth?.ensureToken(key, options);
}

/** ADR 0376 決定1 / ADR 0395 決定1: PR の無いタスクブランチの出元 repo の head を、上限つき・認証つきの `ls-remote` 1回で読む。exit 0 で行が無ければ
 *  「読めて、無い」で undefined、非ゼロは「読めなかった」で投げる。写しを進める fetch(`fetchBranchCopy`)は使わない —— 無いブランチを
 *  失敗にし、最後に push した値として読む写し(決定3)を書き換える。 */
export async function readTaskBranchHead(db: Db, workspace: WorkspaceConfig, auth: GitHubAuth | undefined, branch: string, now: () => Date): Promise<string | undefined> {
  workspace = withRememberedRepoCheck(db, workspace, now);
  await ensureHeadRepoToken(workspace, auth);
  return remoteBranchSha(workspace, auth, branch, HEAD_REPO_REMOTE);
}

/** ADR 0242 決定1: GitHub の commit が手元に無ければ sha で取る。token の取得と、交渉用に ref を読む同期の fetch を分ける
 *  (ADR 0370 決定1)。ADR 0395 決定1: head は出元 repo から取り、fetch は `refs/` に何も書かない(FETCH_HEAD だけ)。 */
export function prepareFetchCommitIfMissing(db: Db, workspace: WorkspaceConfig, sha: string, auth: GitHubAuth | undefined, now: () => Date, remote: GitRemote = HEAD_REPO_REMOTE): Promise<() => void> | undefined {
  if (tryRead("commitPresence", () => git(workspace.path, "cat-file", "-e", `${sha}^{commit}`)).ok) return;
  const checked = withRememberedRepoCheck(db, workspace, now);
  const token = remote === HEAD_REPO_REMOTE ? ensureHeadRepoToken(checked, auth) : ensureWorkspaceToken(checked, auth);
  return token.then(() => () => fetchCommit(checked, auth, sha, remote));
}

/** pickup の準備に要る盤面の deps。`live` は pickup の継続の門(#1973、`liveSession`): token の await の後に閉じていれば
 *  git に進まずに戻る —— 呼び手は戻った後に同じ門を読む。 */
type PickupPrep = { githubAuth?: GitHubAuth; live?: () => boolean };

/** pickup の準備: 開く場所すべての ref の基準と鮮度を確かめ、走る場所だけにタスクブランチを立てる
 *  (実環境に root のブランチを立てない、ADR 0273 決定2)。
 *  ADR 0351 決定2: 基準は切れない —— 行が無いか NULL なら最初の撮り、あれば盤面が書く前に除外無しで比べる。以後の書き込みは口が畳む。
 *  比較は読む場所の後半(`reads`、ADR 0329 決定10・11)より前 —— 走る場所の違反は読む場所を書く前に止まる。 */
export async function prepareWorkspaceAtPickup(db: Db, workspace: WorkspaceConfig, task: Task, board: PickupPreparation & { area: string }): Promise<void> {
  // ADR 0411 決定5: task の checkout は閉包を全部持つ複製 —— shallow な名前の場所は、基準の比較か最初の撮り・origin の fetch・タスクブランチの
  // 作成・checkout の作成より前に止める
  assertNotShallow(workspace.path);
  await preparePickupPlace(db, workspace, task, board);
  if (board.live?.() === false) return;
  // ADR 0356 決定1・2: タスクブランチは名前の場所(面接室を含む)の ref として作るだけで、worker は fetch した task の checkout で走る
  const now = board.now();
  const realEnvironment = task.type === "interview" ? board.realEnvironment : undefined;
  if (task.type === "interview" && !realEnvironment) throw new CheckoutHostError(`the real environment for ${task.id} was not supplied at pickup`);
  openTaskCheckout(db, workspace, task, board, now, {
    defaultWorkspaceName: board.defaultWorkspaceName,
    fix: (forkSource) => fixTaskAndUnstartedAncestors(db, workspace, task, board.defaultWorkspaceName, now, { forkSource }),
    realEnvironment,
    checkBeforeFixing: board.checkBeforeFixing,
  });
  // ADR 0435 決定1: Interview の root の記録は面接室でなく実環境の宣言 —— root の行から学ぶ起草はその workspace の今の宣言と比べる。
  // root は着地せず pickup の入口も比べない(ADR 0399 決定3)ので、この記録を読むのは起草だけ
  if (realEnvironment) stampTaskRecord(db, task.id, realEnvironment);
}

/** ADR 0448 決定5 / ADR 0401 決定1: 作業ツリーを触る前に同じ checkout の置き換えを記録する —— spawn の文が名指し、解放はその path を残り物に数えない(ADR 0463 決定2)。 */
export function prepareReviewInstructions(db: Db, named: WorkspaceConfig, task: Task, harness: Harness, now: Date): string {
  const { path: checkout } = taskRunPlaceForBoard(db, task, () => named);
  const plan = reviewInstructionPlan(db, named, task, checkout, harness);
  if (plan.versions.length === 0) return plan.tip;
  appendEvent(db, {
    taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: now,
    payload: { kind: "review_instruction_replacement", checkout, ...plan },
  });
  return applyInstructionReplacement(checkout, named.path, plan);
}

/** ADR 0493 決定4・8 / ADR 0401 決定1: worker が従う版の tree から節を落とし、記録してから checkout の file を書き換える。
 *  同じ checkout の2度目の spawn も tree の blob を読み、前回の書き換えを重ねない。 */
export function prepareWithheldSections(
  db: Db, named: WorkspaceConfig, task: Task,
  { checkout, source, checkoutTree, conflicted: conflicts }: { checkout: string; source: string | undefined; checkoutTree: string; conflicted?: readonly string[] },
  now: Date,
): void {
  const prior = withheldRecord(db, task.id, checkout);
  const previous = prior?.written ?? [];
  let plan: ReturnType<typeof withheldSectionsPlan>;
  try {
    plan = source === undefined ? undefined : withheldSectionsPlan(named, source, undefined, conflicts);
  } catch (err) {
    // ADR 0498 決定4: ここで初めて見える不一致は書き手に返せない —— workspace を止めず task の失敗
    throw err instanceof WithheldSectionsMismatchError ? new SpawnWithheldSectionsMismatchError(err.message, { cause: err }) : err;
  }
  const files = plan?.files ?? [];
  if (files.length === 0 && previous.length === 0 && !plan?.conflicted) {
    if (prior?.reapplied) setWithheldExcludes(checkout, []);
    return;
  }
  const standing = previous.flatMap(({ path, blob, mode: recordedMode }) => {
    // Older records omitted the mode. Restore only if the current original establishes it.
    const mode = recordedMode ?? entryAt(named.path, checkoutTree, path)?.mode;
    return mode && holdsWithheldFile(checkout, { path, blob, mode }, named.path) ? [{ path, version: `${mode} ${blob}` }] : [];
  });
  if ((source !== checkoutTree && files.length > 0) || standing.length > 0) {
    const checkedOut = gitTextWithoutHistoryOverrides(named.path, "ls-tree", "-r", "--name-only", "-z", checkoutTree).split("\0").filter(Boolean);
    for (const { path } of [...files, ...standing]) {
      const conflict = checkedOut.find((other) => path !== other && worktreePathsOverlap(path, other));
      if (conflict !== undefined) {
        throw new DomainError(`The instruction file ${JSON.stringify(path)} overlaps ${JSON.stringify(conflict)} in the task checkout.`);
      }
    }
  }
  if (previous.length > 0) {
    // ADR 0493 決定4: 同じ checkout は盤面が書いたままの file だけを元に戻す。途中で落ちても前の記録から残りを判別できる。
    markSkipWorktree(checkout, previous.map(({ path }) => path), "clear");
    if (standing.length > 0) applyInstructionReplacement(checkout, named.path, { tip: checkoutTree, versions: standing }, "restore");
  }
  for (const { path } of files) {
    const original = entryAt(named.path, checkoutTree, path);
    const intact = original === undefined ? checkoutPathStat(checkout, path) === undefined
      : holdsWithheldFile(checkout, { path, blob: original.sha, mode: original.mode }, named.path);
    if (!intact) throw new DomainError(`The task checkout has changes to ${JSON.stringify(path)} that the instruction rewrite would overwrite.`);
  }
  // 落とした版の blob は tip の履歴に無いので、置き換えの view が読める名前の場所に書く
  const written = files.map(({ path, mode, body }) => ({ path, mode, blob: gitWithInput(body, named.path, "hash-object", "-w", "--stdin") }));
  appendEvent(db, {
    taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: now,
    payload: {
      kind: "worker_withheld_sections", checkout, declaration: plan?.declaration ?? null,
      sections: files.flatMap(({ path, headings }) => headings.map((heading) => ({ path, heading }))),
      written,
      ...(plan?.conflicted && { conflicted: plan.conflicted }),
      ...(prior && { reapplied: true }),
    },
  });
  const untracked = markSkipWorktree(checkout, written.map(({ path }) => path));
  if (prior || untracked.length > 0) setWithheldExcludes(checkout, untracked);
  if (written.length > 0) {
    applyInstructionReplacement(checkout, named.path, { tip: checkoutTree, versions: written.map(({ path, mode, blob }) => ({ path, version: `${mode} ${blob}` })) });
  }
}

/** ADR 0493 決定4: この checkout で盤面が節を落とした版(spawn の記録から)。 */
function withheldRecord(db: Db, taskId: string, checkout: string) {
  const record = latestEventOfTask(db, taskId, "worker_withheld_sections")?.payload;
  return record?.checkout === checkout ? record : undefined;
}

export const withheldWrites = (db: Db, taskId: string, checkout: string) => withheldRecord(db, taskId, checkout)?.written ?? [];

/** ADR 0493 決定4: この checkout で盤面が節を落とした path —— Claude の sparse の pattern の外に置く。 */
export function withheldSettingsDisposition(db: Db, taskId: string, checkout: string): { paths: string[]; reapplied: boolean } {
  const record = withheldRecord(db, taskId, checkout);
  return { paths: record?.written.map(({ path }) => path) ?? [], reapplied: record?.reapplied === true };
}

/** A non-directory ancestor is an obstruction, never permission to follow a symlink. */
function checkoutPathStat(checkout: string, path: string): Stats | "obstructed" | undefined {
  const parts = path.split("/");
  const file = parts.pop()!;
  let parent = checkout;
  try {
    for (const part of parts) {
      parent = join(parent, part);
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (!stat) return undefined;
      if (!stat.isDirectory()) return "obstructed";
    }
    return lstatSync(join(parent, file), { throwIfNoEntry: false });
  } catch (err) {
    throw asUntrustedFailure({ checkout, noun: TASK_CHECKOUT }, err);
  }
}

function holdsWithheldFile(checkout: string, { path, blob, mode }: { path: string; blob: string; mode?: string }, objectsFrom: string, deadline?: number): boolean {
  const stat = checkoutPathStat(checkout, path);
  if (stat === "obstructed") return false;
  const diskMode = stat && ((stat.mode & 0o100) !== 0 ? "100755" : "100644");
  return stat?.isFile() === true && (mode === undefined || mode === diskMode) && worktreeHoldsBlob(checkout, path, blob, objectsFrom, deadline);
}

/** ADR 0493 決定4: untracked rewrites use the checkout-local exclude, leaving the actual index untouched. */
function setWithheldExcludes(checkout: string, paths: string[]): void {
  const exclude = ".git/info/exclude";
  const stat = checkoutPathStat(checkout, exclude);
  if (stat === "obstructed" || !stat?.isFile()) throw new Error("The task checkout's Git exclude file cannot be updated.");
  const file = join(checkout, exclude);
  const previous = readFileSync(file, "utf8");
  const saved = previous.replace(/\n# tidepool: withheld instructions\n[\s\S]*?\n# tidepool: end withheld instructions\n/g, "");
  if (paths.some((path) => /[\r\n]/.test(path))) throw new Error("The task checkout cannot hide a generated instruction path containing a line break.");
  const next = paths.length === 0 ? saved : `${saved}\n# tidepool: withheld instructions\n${paths.map(literalIgnorePath).join("\n")}\n# tidepool: end withheld instructions\n`;
  if (next !== previous) {
    const staged = `${file}.${randomUUID()}.tmp`;
    writeFileSync(staged, next, { flag: "wx" });
    try {
      renameSync(staged, file);
    } finally {
      rmSync(staged, { force: true });
    }
  }
  for (const path of paths) {
    if (!gitAnswers(() => git(checkout, "check-ignore", "-q", "--", `./${path}`))) {
      throw new Error(`Git ignore rules in the task checkout expose the generated instruction file ${JSON.stringify(path)}.`);
    }
  }
}

function reviewInstructionPlan(db: Db, named: WorkspaceConfig, task: Task, checkout: string, harness: Harness) {
  const tip = requiredRef(checkout, "HEAD^{commit}", gitWithoutHistoryOverrides);
  // ADR 0360 決定1・3: Claude の settings の実体化と、隠せない形の判定は既存の guard に任せる。
  const settings = harness === "claude-code" ? PROJECT_SETTINGS_PATHS : [];
  return reviewInstructionVersions(db, named, task, tip, (path) => !settings.some((setting) => worktreePathsOverlap(path, setting)));
}

type PickupPreparation = PickupPrep & {
  checkBeforeFixing?: (checkout: string) => void;
  reads?: ReadonlyArray<{ place: WorkspaceConfig; predicates: PickupPredicate[] }>;
  /** ADR 0426 決定1: root が読む、pickup の門を通った実環境。 */
  realEnvironment?: WorkspaceConfig;
  /** 面接室と作業台の番地の基点(ADR 0018)と、開いた event の時刻(ADR 0356 決定2)。時刻は準備の await の後、書く同期区間ごとに読む(#3384)。 */
  workspacesBaseDir: string;
  now: () => Date;
  /** registry の名前を引く口(ADR 0373 決定13 の最初の撮りの確認が引く)。省けない —— 撮る呼び手が渡し忘れれば確認が黙って消える。
   *  undefined は registry の無い盤面で、確認は掛からない。 */
  resolveRegistered: WorkspaceResolver | undefined;
  /** 未着手の祖先の導出が最後に当てる既定(ADR 0372 決定1・3)。undefined は既定の無い盤面。 */
  defaultWorkspaceName: string | undefined;
};

/** pickup の準備のうちタスクブランチを作る前まで —— 基準の比較か最初の撮り、休止中の変更、読む場所、開いた後の項(remote-backed は
 *  origin の保護ブランチの fetch)。`start_work` と人間担当の work の完了も同じ準備を通す(ADR 0374 決定2・6)。 */
async function preparePickupPlace(db: Db, workspace: WorkspaceConfig, task: Task, board: PickupPreparation): Promise<void> {
  // ADR 0401 決定7: 比較が予告中の行を畳む前に読む —— 畳んだ後は途中で止まった移動の証拠が残らない
  const stalledMoveNote = stalledCheckoutMoveNote(db, workspace);
  prepareRefBaseline(db, workspace, board);
  const rootId = interviewRootIdOf(db, task);
  // ADR 0351 決定5: 走る名前の場所だけ、後半が書く前に休止中の変更を読む。shadow の例外は無い。
  // ADR 0356 決定3: 名前の場所(面接室を含む)は自分の git で読む —— 盤面の view は worker が走った checkout のもので、人間の登録前の
  // `info/exclude` を永久の quarantine にしない
  const changes = ownWorktreeStatus(workspace.path);
  if (changes.length > 0) {
    throw PickupGateError.of(workspace, new NamedPlaceSideError(
      `workspace ${workspace.name} has uncommitted changes while resting: ${describeChanges(changes, "\n")} — a process ${stalledMoveNote ? "may have written" : "wrote"} them after the board moved the checkout.${stalledMoveNote}${discardUncommitted()}`,
    ));
  }
  for (const read of board.reads ?? []) {
    if (safeRealpath(read.place.path) === safeRealpath(workspace.path)) continue;
    // ADR 0351 決定6: 読む場所も後半が書く前に比べ、違反は読む場所の名前で止める。
    try {
      prepareRefBaseline(db, read.place, board);
    } catch (err) {
      settleFailure("readPlaceBaseline", err, {
        wrapWithPlace: ({ error }) => {
          throw PickupGateError.of(read.place, error);
        },
      });
    }
    await firePickupPredicates(db, read.place, read.predicates, "after-open", board);
    if (board.live?.() === false) return;
  }
  const predicates = rootId === undefined ? checkoutPickupPredicates(workspace) : roomPickupPredicates(db, rootId, "");
  await firePickupPredicates(db, workspace, predicates, "after-open", board);
}

/** ADR 0064 決定1: この checkout が今持っている **`refs/*` 全部**。タグも stash も
 *  remote-tracking ref も含む —— 列挙は黙って古くなるので、範囲を名前で切らない。
 *  `for-each-ref` の出力は refname 順に並んでいるので、そのまま1本のテキストとして
 *  持てる(決定6)。比較は行の集合差分で撮るので順序そのものには依らないが、
 *  決定2 が要求する「動いた ref の名指し」が行差分でそのまま取れるのはこの形ゆえで
 *  あり、盤面の書き込みの予告と畳みも同じ refname 順を保つ(`writeBoardRefs`)。
 *
 *  ADR 0081: symref の行だけは解決値ではなく**指し先**を持つ。`for-each-ref` の
 *  既定は symref を解決値で出すので、盤面が `origin/main` を1本書くと `origin/HEAD`
 *  の行まで動き、盤面の書き込みの口(ADR 0243)が名指しした1行しか畳まないぶんが
 *  取り残されて無実の quarantine になる。指し先で数えれば行は不変で、symref 自身の
 *  可動部(付け替え・削除・新規作成)は行差分に残る。
 *
 *  ADR 0345 決定2: `for-each-ref` は HEAD を出さないので1行足す。`HEAD` は `refs/` より前に並ぶので refname 順のまま。 */
function currentRefs(workspace: WorkspaceConfig): string {
  const refs = everyRef(workspace.path, REF_SNAPSHOT_FORMAT);
  return `${readingRefs(workspace.path, "HEAD", () => headValue(workspace))} HEAD${refs && `\n${refs}`}`;
}

/** 固定の瞬間の `task/*`。基準と照らす値と引き取る sha は1つの一覧から取る —— 2度に分けて読むと、間に現れたか動いた ref の sha が照らされずに通る
 *  (ADR 0428 決定2)。object の無い ref は、一覧の前に別の読みで止める(#3826)。 */
function taskRefsAtFixing({ path }: WorkspaceConfig): Map<string, { value: string; sha: string }> {
  const prefix = "refs/heads/task/";
  refsWithObjectsUnder(path, prefix);
  const lines = everyRef(path, "--format=%(objectname) %(symref) %(refname)").split("\n").map((line) => line.split(" ") as [string, string, string]);
  return new Map(lines.filter(([, , ref]) => ref?.startsWith(prefix)).map(([sha, target, ref]) => [ref, { value: target ? symrefValue(target) : sha, sha }]));
}

/** 基準の symref の行の値(ADR 0081: 解決値でなく指し先)。 */
function symrefValue(target: string): string {
  return `symref=${target}`;
}

/** 基準の行の値が symref なら指し先、そうでなければ undefined(`symrefValue` の逆)。 */
function symrefTarget(value: string): string | undefined {
  return value.startsWith("symref=") ? value.slice("symref=".length) : undefined;
}

/** 書き込み後の HEAD の tip: HEAD の値、symref なら指し先の値。値の出所は呼び手が決める。 */
function tipAfter(valueAfter: (ref: string) => string): string {
  const head = valueAfter("HEAD");
  const target = symrefTarget(head);
  return target === undefined ? head : valueAfter(target);
}

/** 基準の HEAD 行の値: 指し先、detached なら sha。 */
function headValue({ path }: WorkspaceConfig): string {
  const target = symrefTargetOf(path, "HEAD");
  return target === undefined ? requiredRef(path, "HEAD") : symrefValue(target);
}

/** ADR 0373 決定13: 最初の撮りの確認に落ちた —— 落ちた workspace の Quarantine はもう立っていて、`stop` がそれを名指す。
 *  撮りに来た task(や着地)はこの停止で待つ(spec #3273)。 */
export class FirstCaptureRefusedError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "firstCaptureRefused";
  constructor(readonly stop: ResourceStop) {
    super(stop.reason);
  }
}

/** ADR 0373 決定13: 最初の撮りの確認が名前を引く口が、registry に名前が無い以外の理由で落ちた —— 引けない名前に数えず、どの名前の
 *  Quarantine でもない失敗にする。止まりを立て済みの `RegistryUnreadableError` は包まずに素で投げる(ADR 0444 決定4)。 */
export class FirstCaptureRegistryReadError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "firstCaptureUnresolved";
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

function prepareRefBaseline(db: Db, workspace: WorkspaceConfig, board: { resolveRegistered: WorkspaceResolver | undefined; now: () => Date }): void {
  const key = workspace.name;
  const first = !holdsBaseline(db, key);
  const declaration = withRememberedRepoCheck(db, workspace, board.now).checkRememberedRepo(workspace);
  if (!first) compareAndFoldBaseline(db, workspace, "while the checkout rested since the last session", board.now());
  else if (board.resolveRegistered && !isInterviewRoomName(db, key)) confirmBaselinesBeforeFirstCapture(db, board.resolveRegistered, board.now());
  const pin = storedSparsePolicy(db, key);
  if (pin !== undefined && !first) return;
  // ADR 0356 決定3: an existing checkout without a pin may already carry worker-written rules.
  const policy = first && pin === undefined ? readSparsePolicy(workspace) : undefined;
  db.transaction(() => {
    if (first) {
      writeSnapshot(db, key, currentRefs(workspace));
      writeRememberedRepo(db, key, encodeWorkspaceRepo(declaration));
    }
    if (pin === undefined) db.prepare("INSERT INTO workspace_sparse_policies (name, policy) VALUES (?, ?)").run(key, JSON.stringify(policy ?? null));
  })();
}

/** ADR 0370 決定1: 着地が名前の場所の ref を読む前の比較 —— pickup と同じ比較器で全 ref を基準と比べ、動いていれば `RefsMovedError`。
 *  基準の行が無い名前は、pickup が開く前に掛ける項(固定点との交差と所属の印を含む)を撃ってから `prepareRefBaseline` で最初の
 *  撮りをする(ADR 0383 決定2 の Status 追記 / ADR 0399 決定7 —— 最初に触れる入口はどれも同じ項を通る。ADR 0373 決定13 の確認は
 *  `prepareRefBaseline` が掛ける)。項は同期で撃ち、撮るまで await を挟まない。落ちた項は `PickupGateError`(覚えた repo の食い違いは
 *  自分で Quarantine を立てる `WorkspaceRepoMismatchError` のまま、根の記録と宣言の食い違いは素の `DeclaredRepoMismatchError`)。
 *  撮れない間は、止めている Quarantine を持つ `FirstCaptureRefusedError` を投げる(決定13 追記の待ち)。最初の撮りの確認が名前を引く口が、
 *  registry に名前が無い以外の理由で落ちれば `FirstCaptureRegistryReadError`。registry の止まりを立て済みの失敗は、項でも確認でも包まず素の
 *  `RegistryUnreadableError` で投げる(ADR 0444 決定4)。最初の撮りの確認の比較で起きた host の失敗と型の無い失敗も、どの名前も
 *  止めずに素で投げる(ADR 0433 決定2・5)。 */
export function compareRefsBeforeLanding(
  db: Db,
  workspace: WorkspaceConfig,
  board: { resolveRegistered: WorkspaceResolver | undefined; boardState?: BoardState; now: Date },
): void {
  if (holdsBaseline(db, workspace.name)) {
    // ADR 0436 決定3・4: 最初の撮りの後の着地も、名前の場所の git を読み書きする前に印を照らす(撮りの前は上の項が照らす)
    assertWorkspaceBelongingMark(db, workspace, board.boardState?.homeId, board.now);
    compareAndFoldBaseline(db, workspace, "before landing read them", board.now);
    return;
  }
  const held = firstCaptureHold(db, workspace.name);
  if (held) throw new FirstCaptureRefusedError({ quarantine: held.quarantine, value: held.value, reason: `workspace ${held.workspace} is quarantined` });
  const now = () => board.now;
  const named = withRememberedRepoCheck(db, workspace, now);
  try {
    fireBeforeOpenPredicates(named, checkoutPickupPredicates(named, board.boardState));
  } catch (err) {
    // 覚えた repo の項は自分で Quarantine を立てる —— 着地へは今までどおり素の `WorkspaceRepoMismatchError` で返す
    throw err instanceof PickupGateError && err.cause instanceof WorkspaceRepoMismatchError ? err.cause : err;
  }
  prepareRefBaseline(db, named, { resolveRegistered: board.resolveRegistered, now });
}

/** 面接室の名前(鍵は root id)。 */
function isInterviewRoomName(db: Db, name: string): boolean {
  return getTask(db, name)?.type === "interview";
}

/** ADR 0373 決定13: registry の名前の最初の撮りの前に、基準の行を持つ workspace(面接室を除く)が全部引けて基準どおりであることを
 *  確かめる —— `workspaces.yaml` の手編集の改名が比べずに基準をやり直さない。比較はいつもの比較器で、通れば2値行を畳む。引けないのは
 *  registry に名前が無いときだけで、それ以外の失敗は `FirstCaptureRegistryReadError` で、registry の止まりを立て済みの失敗は素で投げる(数えない)。落ちた名前の Quarantine を立てて投げる。
 *  比較で起きた host の失敗と型の無い失敗は、どの名前も止めずに素で投げる(ADR 0433 決定2・5)。 */
function confirmBaselinesBeforeFirstCapture(db: Db, resolveRegistered: WorkspaceResolver, now: Date): void {
  const names = db.prepare("SELECT name FROM workspace_state WHERE ref_snapshot <> '' ORDER BY name").pluck().all() as string[];
  for (const name of names.filter((name) => !isInterviewRoomName(db, name))) {
    let place: WorkspaceConfig;
    try {
      place = resolveRegistered(name);
    } catch (err) {
      place = settleFailure("firstCaptureLookup", err, {
        placeQuarantine: ({ error }) => {
          throw new FirstCaptureRefusedError(quarantineWorkspace(db, name, error, now));
        },
        unresolvedName: ({ error }) => {
          throw new FirstCaptureRegistryReadError(error);
        },
      });
    }
    try {
      compareAndFoldBaseline(db, place, "while the checkout rested since the last session", now);
    } catch (err) {
      settleFailure("firstCaptureComparison", err, {
        // 読めない checkout も基準どおりとは言えない —— 違いと同じくその名前で止める
        placeQuarantine: ({ error }) => {
          throw new FirstCaptureRefusedError(quarantineWorkspace(db, name, error, now));
        },
      });
    }
  }
}

/** ADR 0378 決定6・10: writing refs preserves the remembered repository on an existing row. */
function writeSnapshot(db: Db, key: string, refs: string): void {
  db.prepare(
    `INSERT INTO workspace_state (name, ref_snapshot) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET ref_snapshot = excluded.ref_snapshot`,
  ).run(key, refs);
}

// ADR 0378 決定6: SQL NULL means unlearned; JSON null is a learned purely-local declaration.
function encodeWorkspaceRepo({ path, repo }: Pick<WorkspaceConfig, "path" | "repo">): string {
  return JSON.stringify(repo !== undefined && isRelativeLocalPath(repo) ? networkDestination(repo, path).url : repo ?? null);
}

function readRememberedRepo(db: Db, name: string): string | null | undefined {
  return db.prepare("SELECT remembered_repo FROM workspace_state WHERE name = ? AND ref_snapshot <> ''").pluck().get(name) as string | null | undefined;
}

function writeRememberedRepo(db: Db, name: string, value: string | null): void {
  db.prepare("UPDATE workspace_state SET remembered_repo = ? WHERE name = ?").run(value, name);
}

/** ADR 0391 決定1: publish announces a held baseline's repo before it writes anything; the check folds it (ADR 0391 決定3).
 *  The ADR's `予告の前の値|宛先` is stored as the JSON array `[before, destination]`: an array cannot be mistaken for the 1-value
 *  JSON string or null, and a local path may contain `|` or any other separator. */
export function announcePublishedRepo(db: Db, workspace: WorkspaceConfig): void {
  const { name } = workspace;
  const before = readRememberedRepo(db, name);
  if (before === undefined) return;
  writeRememberedRepo(db, name, JSON.stringify([rememberedValues(before ?? "null")[0], JSON.parse(encodeWorkspaceRepo(workspace))]));
}

/** The remembered values of a learned row: one, or `[before, destination]` while a publish is announced (ADR 0391 決定1). */
function rememberedValues(saved: string): (string | null)[] {
  const value = JSON.parse(saved) as string | null | (string | null)[];
  return Array.isArray(value) ? value : [value];
}

/** A remote predicate (ADR 0378 決定3 for origin, ADR 0395 決定2 for the head repo) as a yes/no: does the checkout's remote agree
 *  with the declaration? It keeps its own catch, because a transaction may run it after its first write; `FAILED_READS.remoteAgreement` says
 *  what it counts. */
function remoteAgrees(assertMatches: (workspace: WorkspaceConfig) => void, workspace: WorkspaceConfig): boolean {
  try {
    assertMatches(workspace);
    return true;
  } catch (err) {
    if (err instanceof RemoteRepositoryMismatchError) return false;
    throw err;
  }
}

export class WorkspaceRepoMismatchError extends DomainError {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  static readonly [FAILURE_FAMILY]: FailureFamily = "rememberedRepo";
}

/** A disagreement with what the board remembered is a workspace stop (ADR 0378 決定6〜8): quarantine the workspace, then throw. */
function stopOnRememberedRepo(db: Db, name: string, reason: string, now: Date): never {
  // Workspace Quarantine adds its own punctuation after the reason.
  quarantineWorkspace(db, name, reason.slice(0, -1), now);
  throw new WorkspaceRepoMismatchError(reason);
}

/** ADR 0436 決定3・4: 登録済みの workspace の扉が、最初の撮りの後に名前の場所の git を動かす前の印の照合。別の家の印なら、覚えた repo の
 *  食い違い(`stopOnRememberedRepo`)と同じくその workspace の Quarantine を立てて投げる。`homeId` の無い盤面は照らさない。 */
export function assertWorkspaceBelongingMark(db: Db, workspace: Pick<WorkspaceConfig, "name" | "path">, homeId: string | undefined, now: Date): void {
  if (homeId === undefined) return;
  try {
    // ADR 0545 決定3: 開く前の項と同じ手 —— 読めない印は、基準を持つ場所でも名前の場所の側の失敗(disk の満杯なら host の失敗)
    namedPlaceDiskStep(workspace.path, () => claimBelongingMark(workspace.path, homeId));
  } catch (err) {
    settleFailure("belongingMarkCheck", err, {
      placeQuarantine: ({ error }) => {
        quarantineWorkspace(db, workspace.name, error, now);
        throw error;
      },
    });
  }
}

/** ADR 0378 決定6〜8: a disagreement is a workspace stop even when the caller ignores a failed network read. */
export function assertRememberedRepo(db: Db, workspace: WorkspaceConfig, now: Date): void {
  const { name, path, repo } = workspace;
  const saved = readRememberedRepo(db, name);
  if (saved === undefined) return;
  if (saved === null) {
    writeRememberedRepo(db, name, encodeWorkspaceRepo(workspace));
    return;
  }
  const values = rememberedValues(saved);
  const destination = (value: string | null | undefined) => value == null ? undefined : networkDestination(value, path).url;
  // ADR 0391 決定2: while announced, either value agrees with the declaration
  const agreed = values.findIndex((value) => sameRepository(destination(value), destination(repo)));
  if (agreed >= 0) {
    // ADR 0391 決定3: fold only once origin agrees too — a remote-backed registry clone can show a stale declaration
    if (values.length > 1 && remoteAgrees(assertRemoteDeclarationMatchesClone, workspace)) writeRememberedRepo(db, name, JSON.stringify(values[agreed]));
    return;
  }
  // ADR 0391 決定2: an announced row names the value before the announcement
  const remembered = values[0] ?? undefined;
  const reason = remembered === undefined
    ? `workspace ${name} was registered as purely-local, but its registry entry now declares repo ${repositoryLabel(repo!)}. Remove \`repo:\`; to give the workspace a remote, publish it.`
    : repo === undefined
      ? `workspace ${name} was registered for repo ${repositoryLabel(remembered)}, but its registry entry no longer declares one. Put \`repo:\` back and answer.`
      : `workspace ${name} was registered for repo ${repositoryLabel(remembered)}, but its registry entry now says ${repositoryLabel(repo)}. Put \`repo:\` back and answer. To move the workspace to another repository, delete it afterwards and register it again.`;
  stopOnRememberedRepo(db, name, reason, now);
}

/** A head repo and its GitHub repository id (ADR 0422 決定4), as the door read them. */
export type HeadRepoIdentity = { repo: string; id: string };

/** A remembered head repo and its repository id; null for no head repo, or an id not remembered. */
type RememberedHeadRepo = { repo: string | null; id: string | null };

/** `remembered_head_repo_id` mirrors `remembered_head_repo`'s shape: one value, or `[before, next]` while the door's change is
 *  announced (ADR 0391 決定1) —— so a check folding after a dead door keeps the "next" id. */
function readRememberedHeadRepo(db: Db, name: string): RememberedHeadRepo[] {
  const row = db.prepare("SELECT remembered_head_repo AS repo, remembered_head_repo_id AS id FROM workspace_state WHERE name = ?").get(name) as
    | { repo: string | null; id: string | null }
    | undefined;
  const repos = row?.repo == null ? [null] : rememberedValues(row.repo);
  const ids = row?.id == null ? [] : rememberedValues(row.id);
  return repos.map((repo, index) => ({ repo, id: ids[index] ?? null }));
}

function writeRememberedHeadRepo(db: Db, name: string, values: RememberedHeadRepo[]): void {
  const encode = (field: (string | null)[]) => (field.length === 1 ? (field[0] === null ? null : JSON.stringify(field[0])) : JSON.stringify(field));
  db.prepare(
    `INSERT INTO workspace_state (name, remembered_head_repo, remembered_head_repo_id) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET remembered_head_repo = excluded.remembered_head_repo, remembered_head_repo_id = excluded.remembered_head_repo_id`,
  ).run(name, encode(values.map(({ repo }) => repo)), encode(values.map(({ id }) => id)));
}

/** Which remembered head repo the declaration agrees with, or -1. The last match: a fork recreated under the same name is "next"
 *  (ADR 0422 決定4). */
function agreedHeadRepo(values: RememberedHeadRepo[], declared: string | undefined): number {
  const agrees = ({ repo }: RememberedHeadRepo) => repo === null ? declared === undefined : declared !== undefined && sameRepository(repo, declared);
  for (let index = values.length - 1; index >= 0; index--) if (agrees(values[index]!)) return index;
  return -1;
}

/** ADR 0391 決定1 の形を出元 repo に: the update door announces `[before, next]` — each with its repository id — before it touches the
 *  checkout or the registry, so a door that dies midway leaves a row the check folds by itself (ADR 0422 決定5). `before` is the
 *  remembered value the current declaration agrees with, else the remembered one — a declaration edited outside the door never
 *  becomes `before`. The row is made when the workspace has none yet. */
export function announceHeadRepo(db: Db, workspace: WorkspaceConfig, next: HeadRepoIdentity | undefined): void {
  const values = readRememberedHeadRepo(db, workspace.name);
  const before = values[agreedHeadRepo(values, workspace.head_repo)] ?? values[0]!;
  writeRememberedHeadRepo(db, workspace.name, [before, next ?? { repo: null, id: null }]);
}

/** ADR 0395 決定2: the declared head repo must be the one the door remembered — compared on every destination decision and in the
 *  pickup predicate like the remembered repo (ADR 0378 決定6〜8). #3560: nothing remembered never learns — a head repo added outside
 *  the door is a workspace stop, with or without a baseline. The exits name the door's removal, which this check does not gate.
 *  Returns the remembered repository id of the agreed value (null for no head repo, or none remembered). */
export function assertRememberedHeadRepo(db: Db, workspace: WorkspaceConfig, now: Date): string | null {
  const { name, head_repo: declared } = workspace;
  const values = readRememberedHeadRepo(db, name);
  const agreed = agreedHeadRepo(values, declared);
  if (agreed >= 0) {
    // ADR 0391 決定3 / ADR 0422 決定5: the fold only writes the row and needs no human, once the checkout's head repo remote agrees too
    if (values.length > 1 && remoteAgrees(assertHeadRemoteMatchesDeclaration, workspace)) writeRememberedHeadRepo(db, name, [values[agreed]!]);
    return values[agreed]!.id;
  }
  const remembered = values[0]!.repo;
  const reason = remembered === null
    ? `workspace ${name} declares head repo ${repositoryLabel(declared!)}, but the board never recorded one for it. Clear the head repo in the workspace settings, or remove \`head_repo:\` by hand, and answer; then set it there to use it.`
    : declared === undefined
      ? `workspace ${name} was given head repo ${repositoryLabel(remembered)}, but its registry entry no longer declares one. Put \`head_repo:\` back by hand and answer; then clear it in the workspace settings to drop it.`
      : `workspace ${name} was given head repo ${repositoryLabel(remembered)}, but its registry entry now says ${repositoryLabel(declared)}. Put \`head_repo:\` back by hand, or clear the head repo in the workspace settings, and answer; then set it there to change it.`;
  stopOnRememberedRepo(db, name, reason, now);
}

/** ADR 0422 決定2: a declared head repo whose repository id the board does not remember is not pushed to —— "no id" never reads as
 *  "never sent". One workspace stop, like a head repo edited outside the door (ADR 0395 決定2, #3560), never a root's question
 *  (ADR 0403 決定4). The door is the exit: it reads the id again, and does not run this check before it. */
function assertRememberedHeadRepoId(db: Db, workspace: WorkspaceConfig, now: Date): string | undefined {
  const id = assertRememberedHeadRepo(db, workspace, now);
  if (workspace.head_repo === undefined) return undefined;
  if (id !== null) return id;
  stopOnRememberedRepo(db, workspace.name, `${noRememberedHeadRepoId(workspace.name, workspace.head_repo)}, and answer.`, now);
}

export function withRememberedRepoCheck<T extends WorkspaceConfig>(
  db: Db,
  workspace: T,
  now: () => Date,
  resolveCurrent?: (name: string) => WorkspaceConfig,
): T & Required<Pick<WorkspaceConfig, "checkRememberedRepo">> {
  return {
    ...workspace,
    checkRememberedRepo: workspace.checkRememberedRepo ?? ((place: WorkspaceConfig) => {
      // ADR 0066 決定5 / ADR 0378 決定7: a token lookup can span publish's synchronous update, so check the current declaration.
      const current = resolveCurrent?.(place.name) ?? place;
      assertRememberedRepo(db, current, now());
      const rememberedId = assertRememberedHeadRepoId(db, current, now());
      if (current.path !== place.path) {
        // ADR 0399 決定3・5: 登録し直しで repo も変わった根には、一般の path の拒否より両方の repo を名指す。
        place.checkDeclaredRepo?.(current);
        throw new RemoteRepositoryMismatchError(`workspace ${place.name}: the registered checkout path changed during the operation. Retry with the current entry.`);
      }
      // ADR 0378 決定3: an earlier pickup predicate only checked the declaration it was given.
      if (current.repo !== place.repo) assertRemoteDeclarationMatchesClone(current);
      if (current.head_repo !== place.head_repo) assertHeadRemoteMatchesDeclaration(current);
      return rememberedId === undefined ? current : { ...current, head_repo_id: rememberedId };
    }),
  };
}

/** ADR 0399 決定1 / ADR 0435 決定2: the one writer of a task's record, built from the declaration the pickup reached: the declared repo, or
 *  under a repo-less declaration the protected-branch commit the task stands on (standingCommit from its fork 元 `fork`; null when git cannot
 *  answer, which matches nothing —— a pickup is never stopped for it). The git runs here, outside any transaction; the returned stamp only
 *  writes, so a caller puts it in the transaction of the state change it records. Written once: a lost branch's rebuild (ADR 0392) keeps the
 *  recorded value. */
export function taskRecordStamp(declaration: Declaration, fork?: string): (db: Db, taskId: string) => void {
  const repo = recordedForm(declaration);
  const standing = repo === null ? tryRead("standingCommit", () => standingCommit(declaration, fork)) : undefined;
  const commit = standing?.ok ? (standing.value ?? null) : null;
  return (db, taskId) => {
    db.prepare("UPDATE tasks SET declared_repo = ?, declared_commit = ? WHERE id = ? AND declared_repo IS NULL").run(JSON.stringify(repo), commit, taskId);
  };
}

/** Stamps a task's record from `declaration` now (taskRecordStamp). */
export function stampTaskRecord(db: Db, taskId: string, declaration: Declaration, fork?: string): void {
  taskRecordStamp(declaration, fork)(db, taskId);
}

/** ADR 0399 決定1: the first landing write after publish replaces only a purely-local record (JSON null), once. */
export function recordPublishedDeclaredRepo(db: Db, taskId: string, repo: Pick<ReturnType<typeof networkDestination>, "key" | "url">): void {
  db.prepare("UPDATE tasks SET declared_repo = ? WHERE id = ? AND declared_repo = 'null'").run(JSON.stringify(comparedRepo(repo)), taskId);
}

/** ADR 0399 決定1: the one writer of a root's head repo —— `headRepo` is the fork its first push of `task/<id>` reached, or the fork
 *  a PR on that branch was found on. Written once and never overwritten. The destination is read in the comparison's synchronous
 *  section (ADR 0399 決定3 / ADR 0378 決定7). */
export function recordHeadRepo(db: Db, taskId: string, headRepo: Pick<ReturnType<typeof networkDestination>, "key" | "url">): void {
  db.prepare("UPDATE tasks SET head_repo = ? WHERE id = ? AND head_repo IS NULL").run(comparedRepo(headRepo), taskId);
}

const cannotBeCarriedMessage = (taskId: string, workspace: string, was: string, declares: string) =>
  `${taskBranch(taskId)} cannot be carried: ${was}, but workspace ${workspace} now ${declares}, so the board does not carry it there.`;

/** The declared repo recorded for a task (`recordedForm`): null under a purely-local declaration, undefined without a record. */
export function recordedDeclaredRepo(db: Db, taskId: string): string | null | undefined {
  const row = db.prepare("SELECT declared_repo FROM tasks WHERE id = ?").get(taskId) as { declared_repo: string | null } | undefined;
  return row?.declared_repo == null ? undefined : (JSON.parse(row.declared_repo) as string | null);
}

/** The declared-repo half of `declaredRepoDisagreement`, which the send of task branches to a head repo reads alone (ADR 0419 決定7):
 *  no record —— a task without a row included —— disagrees (fail-closed), a purely-local record agrees with any declaration, a different
 *  kind disagrees, the same kind compares by ADR 0378 決定4. */
export function declaredRepoHalfDisagreement(db: Db, taskId: string, current: Pick<WorkspaceConfig, "name" | "path" | "repo">): string | undefined {
  const recorded = recordedDeclaredRepo(db, taskId);
  const declared = recordedForm(current);
  if (recorded === null || recorded === declared) return undefined;
  const was = recorded === undefined ? "the board has no record of the repo it was picked up for" : `the board recorded repo ${repositoryLabel(recorded)} for it`;
  return cannotBeCarriedMessage(taskId, current.name, was, declared === null ? "declares no repo (purely-local)" : `declares repo ${repositoryLabel(declared)}`);
}

/** ADR 0399 決定3: the one comparison of a task's records with the current declaration. Declared repo: `declaredRepoHalfDisagreement`.
 *  Head repo: a record must equal the declared head repo; no record disagrees only for a root with a recorded PR under a declaration
 *  with a repo. Returns the stop naming both in the ADR 0378 決定4 comparison form, or undefined when they agree. */
export function declaredRepoDisagreement(db: Db, taskId: string, current: Pick<WorkspaceConfig, "name" | "path" | "repo" | "head_repo">): string | undefined {
  const disagreement = declaredRepoHalfDisagreement(db, taskId, current);
  if (disagreement !== undefined) return disagreement;
  const row = db.prepare("SELECT head_repo, pr_number FROM tasks WHERE id = ?").get(taskId) as { head_repo: string | null; pr_number: number | null } | undefined;
  const stop = (was: string, declares: string) => cannotBeCarriedMessage(taskId, current.name, was, declares);
  const headRepo = recordedForm(current, "head_repo");
  const declaresHead = headRepo === null ? "declares no head repo" : `declares head repo ${repositoryLabel(headRepo)}`;
  const pushed = row?.head_repo ?? null;
  if (pushed !== null) return pushed === headRepo ? undefined : stop(`it was pushed to head repo ${repositoryLabel(pushed)}`, declaresHead);
  const prNumber = row?.pr_number ?? null;
  // ADR 0399 Status 追記: without a declared repo the board reaches no GitHub, so a missing record guards nothing there
  if (prNumber === null || current.repo === undefined) return undefined;
  return stop(`the board has no record of the head repo its PR #${prNumber} was pushed from`, declaresHead);
}

export class DeclaredRepoMismatchError extends DomainError {
  static readonly [FAILURE_FAMILY]: FailureFamily = "declaredRepo";
}

/** ADR 0399 決定1・3: a prior task branch records that preparation reached the repo. A pickup stopped before then can still try for the first time. */
function pickupRepoCheck(db: Db, task: Task, now: () => Date, resolveRegistered: WorkspaceResolver | undefined) {
  if (interviewRootIdOf(db, task) !== undefined || !hasTaskBranch(db, task.id)) return undefined;
  return (workspace: WorkspaceConfig) => withDeclaredRepoCheck(db, withRememberedRepoCheck(db, workspace, now, resolveRegistered), task.id);
}

/** The pickup entrance's outcome: the task is not compared (Interview tasks, a task without a task branch —— its fork source is compared after the fetch, `refuseForkSourceOfAnotherRepo`), it
 *  is compared (`entered` holds the comparison), its record disagrees with the declaration (`disagreement` says how; the caller writes the stop), or it stopped —— its name drifted. */
export type PickupEntrance = { outcome: "not compared" } | { outcome: "compared"; entered: EnteredPlace } | { outcome: "disagrees"; disagreement: string } | { outcome: "stopped" };
/** The entrance's comparison, carried to each place a pickup uses (`enteredAt`). */
export type EnteredPlace = Pick<WorkspaceConfig, "name"> & Required<Pick<WorkspaceConfig, "checkRememberedRepo" | "checkDeclaredRepo">>;

/** ADR 0419 決定1・3: the pickup entrance. A compared task (`pickupRepoCheck`) gets the comparison its issue reads and its preparation
 *  use —— it compares again at every destination read (ADR 0399 決定3) —— or, when its record disagrees with the declaration, the
 *  disagreement its caller writes as the one stop: no network, no record, no workspace Quarantine. The before-open predicates of every place the pickup gate opens
 *  run first, so a place measured broken without the network stops as that place (`PickupGateError`); a diverged main needs the fetch
 *  and is measured by a later pickup (#3922). A task not compared is not resolved here. */
export async function pickupEntrance(
  db: Db,
  task: Task,
  resolve: (taskWorkspace: string | null) => WorkspaceConfig,
  workspacesBaseDir: string,
  now: () => Date,
  boardState?: BoardState,
): Promise<PickupEntrance> {
  const guard = pickupRepoCheck(db, task, now, resolve);
  if (!guard) return { outcome: "not compared" };
  const place = resolveOrQuarantine(db, resolve, derivedWorkspace(db, task), now());
  if (!place) return { outcome: "stopped" };
  // ADR 0419 決定1 / #3922: the gate's places carry no comparison, so a Quarantine's repair guidance cannot turn into the task's stop
  await pickupGate(db, withRememberedRepoCheck(db, place, now, resolve), task, workspacesBaseDir, now, boardState);
  const entered = guard(place);
  const disagreement = declaredRepoDisagreement(db, task.id, { ...entered.checkRememberedRepo(entered), name: entered.name });
  return disagreement === undefined ? { outcome: "compared", entered } : { outcome: "disagrees", disagreement };
}

/** ADR 0419 決定1・3: the landing entrance —— `workspace` with the comparison of root `rootId`, which every operation that carries the root's content or
 *  handles its PR uses, and which compares again at every destination read. When the root's record disagrees with the declaration it throws
 *  `DeclaredRepoMismatchError` before the operation starts; what is asked, refused or recorded for it is the caller's. */
export function landingEntrance<T extends WorkspaceConfig>(db: Db, workspace: T, rootId: string, now: () => Date, resolveRegistered: WorkspaceResolver | undefined): T & EnteredPlace {
  const entered = withDeclaredRepoCheck(db, withRememberedRepoCheck(db, workspace, now, resolveRegistered), rootId);
  entered.checkDeclaredRepo({ ...entered.checkRememberedRepo(entered), name: entered.name });
  return entered;
}

/** `place`, looked up where it is used, with the entrance's comparison —— the comparison comes only from the entrance. */
export function enteredAt(entered: EnteredPlace, place: WorkspaceConfig): WorkspaceConfig {
  return { ...place, checkRememberedRepo: entered.checkRememberedRepo, checkDeclaredRepo: entered.checkDeclaredRepo };
}

/** ADR 0399 決定3 / ADR 0378 決定7: every destination read for `taskId` compares its declared repo and head repo records with the
 *  rechecked declaration, in the same synchronous section as the read and before the network. It runs after the remembered-repo
 *  check, so a hand-edited `repo:` stays the workspace's stop (ADR 0378 決定6・8). */
function withDeclaredRepoCheck<T extends WorkspaceConfig>(db: Db, workspace: T, taskId: string): T & Required<Pick<WorkspaceConfig, "checkDeclaredRepo">> {
  return {
    ...workspace,
    checkDeclaredRepo: (current) => {
      const disagreement = declaredRepoDisagreement(db, taskId, current);
      if (disagreement) throw new DeclaredRepoMismatchError(disagreement);
    },
  };
}

/** ADR 0351 決定7: 行の寿命は workspace の寿命 —— 削除の扉が基準と sparse の pin の行ごと消す。残すと同名を別 path で登録し直したとき
 *  旧 checkout の基準と比べる。面接室の行を消すのは `run with an empty room` だけ(ADR 0373 決定11)。 */
export function dropWorkspaceState(db: Db, name: string): void {
  db.transaction(() => {
    db.prepare("DELETE FROM workspace_state WHERE name = ?").run(name);
    db.prepare("DELETE FROM workspace_sparse_policies WHERE name = ?").run(name);
  })();
}

/** その名前の行が残っているか —— 撮りを持たない行(出元 repo を覚えただけ)も数える(ADR 0401 決定5)。 */
export function holdsWorkspaceState(db: Db, name: string): boolean {
  return db.prepare("SELECT 1 FROM workspace_state WHERE name = ?").get(name) !== undefined;
}

/** 名前が registry に無いのに行が残るときの原因と出口(ADR 0401 決定5)。登録の扉の拒否と B9 が共有する。削除の扉の commit を
 *  registry の ref で探し、見つかればその sha を、無ければ(手編集)条件つきで戻す先を言う。`registry` が無い呼び手も条件つき。 */
export function leftoverStateExit(name: string, registry: Pick<RegistrySource, "dir" | "mode"> | undefined): string {
  const search = registry && doorDeletionCommit(name, registry);
  const deletion = search?.ok ? search.value : undefined;
  const cause = deletion
    ? `A deletion of "${name}" stopped midway: registry commit ${deletion} removed the entry, but the board kept its state`
    : search?.ok === false
      ? `The board could not read the registry's history (${search.reason instanceof Error ? search.reason.message : String(search.reason)}), so it cannot tell whether the deletion door removed "${name}"`
      : `The board found no registry commit from the deletion door for "${name}"; the entry was likely removed or renamed by hand`;
  const restore = deletion
    ? `as it was in workspaces.yaml at ${deletion}^`
    : "as it was before it was removed (in workspaces.yaml at the parent of the commit that removed it, if it was committed)";
  // 覚えた repo と違う宣言は戻した後の2回目の拒否になる(ADR 0378 決定10)
  return `${cause}. To clear it, in order: put the entry back in the registry under that name ${restore}, with its repo and head_repo as well as its path (a repo other than the one the board remembers is refused again); accept the open Quarantine question for "${name}", if any; delete the workspace through the deletion door; register it again (under a new name to rename it)`;
}

/** 削除の扉が registry に打つ commit の message。扉の書き込みと `doorDeletionCommit` の探索が同じ綴りを読む。 */
export function workspaceDeletionMessage(name: string): string {
  return `delete workspace ${name} via WebUI`;
}

/** 名前の top-level の行を最後に変えた commit が削除の扉の commit ならその sha。後の再登録・手編集・revert があれば古い削除を名指さない。
 *  git が読めなければ読めない理由を返す —— 「見つからなかった」とは答えず(ADR 0427 決定1)、B9 の Quarantine を立てる前に投げもしない。 */
function doorDeletionCommit(name: string, { dir, mode }: Pick<RegistrySource, "dir" | "mode">): ReadResult<string | undefined> {
  return tryRead("deletionCommit", () => {
    // 名前の規則(英数字・`-`・`_`・`.`、registry の読みも課す)で正規表現に効くのは `.` だけ
    const keyLine = `^${name.replaceAll(".", "\\.")}:`;
    const [sha, subject] = git(dir, "log", "-1", "--format=%H%n%s", "-G", keyLine, registryRef(mode), "--", "workspaces.yaml").split("\n");
    return subject === workspaceDeletionMessage(name) ? sha : undefined;
  });
}

/** 盤面がその名前の基準の行を持つか(ADR 0373 決定13・14)。 */
export function holdsBaseline(db: Db, name: string): boolean {
  return storedRefs(db, name) !== "";
}

function storedRefs(db: Db, workspaceName: string): string {
  const row = db
    .prepare("SELECT ref_snapshot FROM workspace_state WHERE name = ?")
    .get(workspaceName) as { ref_snapshot: string | null } | undefined;
  // 行無しと NULL は空文字: 運んだ後の全 ref の比較は違反として止まり(ADR 0064 決定6)、門の無い解放の書く前の検査は通る(ADR 0480 決定2)。
  // pickup・作業台を開く操作・着地で最初に触れるときと
  // Quarantine の受理は「まだ基準を持ったことがない」と読む(ADR 0351 決定2 / ADR 0370 決定1 / ADR 0383 決定2)。
  return row?.ref_snapshot ?? "";
}

/** 基準の行の値が持つ値の集まり: 1値、予告中なら `<old>|<new>` の2値(ADR 0243 決定1)。 */
function baselineValues(recorded: string | undefined): string[] {
  return (recorded ?? "").split("|");
}

/** 基準の行の値が、今の ref の値を「動いていない」と読むか。基準を読む側(pickup と解放の比較 —— ADR 0351 決定2 /
 *  ADR 0064 決定2、着地の帯域外判定 —— ADR 0103 決定1)はどれもこれで解く: 予告中の行は2値のどちらとも一致で通す(ADR 0243 決定2)。
 *  行が無いことと ref が無いことは、どちらも空文字として突き合わせる。 */
function baselineAllows(recorded: string | undefined, actual: string | undefined): boolean {
  return baselineValues(recorded).includes(actual ?? "");
}

/** `refs` のうち基準の値のままでないもの。休止中の比較は基準と今のキーの和集合を、固定の瞬間は依拠する ref を渡す —— どちらも削除を「動いた」と数える。 */
function movedFromBaseline(baseline: ReadonlyMap<string, string>, current: ReadonlyMap<string, string>, refs: Iterable<string>): string[] {
  return [...refs].filter((ref) => !baselineAllows(baseline.get(ref), current.get(ref)));
}

/** 盤面自身の記録が持つ `ref` の値、記録に行が無ければ undefined。行の**有無**を
 *  呼び出し側に返すのは、着地の帯域外判定(ADR 0103 決定1)が「記録に無い」を不一致
 *  として扱いつつ、人間へ返す理由をそこで書き分けるためである。 */
function recordedRef(db: Db, workspaceName: string, ref: string): string | undefined {
  return refValues(storedRefs(db, workspaceName)).get(ref);
}

/** 基準の比較で動いた ref が見つかった —— pickup と解放は workspace quarantine に落とし(pickup は repo アクセスの案内を付けない ——
 *  fetch の失敗ではなく、案内は repo アクセスの失敗の瞬間だけのもの、ADR 0067 決定2)、完了の門は資源の停止を登録せず session を回収し
 *  (ADR 0424 決定2・3)、受理のやり直しは回答の拒否として投げる。 */
export class RefsMovedError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "refsMoved";
}

/** 基準 `baseline` と比べる今の全 ref。読めない ref があれば投げる —— ADR 0526 決定3: 一覧は行き先の無い symref を黙って落とすので、基準が持つ
 *  ref がそうなっていれば「削除」でなく「読めない」。 */
function refsBesideBaseline(workspace: WorkspaceConfig, baseline: ReadonlyMap<string, string>): Map<string, string> {
  const current = refValues(currentRefs(workspace));
  for (const ref of baseline.keys()) if (!current.has(ref)) throwIfDangling(workspace.path, ref);
  return current;
}

/** ADR 0064 の不変条件の1つの比較器で、通れば2値行を畳む(ADR 0351 決定2・4): ref がすべて基準の値のままであることを要求する ——
 *  移動・削除・新規作成のいずれも違反で、削除が最も静かな破壊であるからこそ「動いたものだけを見る」綴りは選ばない(ADR 0064 決定2)。
 *  どの呼び手も何も除かない —— 解放も自分で書いた ref を書いた値で畳んでから比べる(ADR 0359 決定2・4 / ADR 0373 決定12)。通れば、落ちて残った2値行を ref が持つ側に畳む(ADR 0351 決定4)。
 *
 *  メッセージは**動いた ref を名指しする**。quarantine の確認 question の本文に載り、
 *  人間の修理手順がそのまま読める形になる。予告中の行は2値のまま載る。 */
function compareAndFoldBaseline(db: Db, workspace: WorkspaceConfig, when: string, now: Date): ReadonlyMap<string, string> {
  const before = refValues(storedRefs(db, workspace.name));
  const after = refsBesideBaseline(workspace, before);
  const moved = movedFromBaseline(before, after, new Set([...before.keys(), ...after.keys()]));
  if (moved.length > 0) {
    throw new RefsMovedError(
      `workspace ${workspace.name}: refs changed ${when} — ` +
        [
          ...moved.filter((ref) => before.has(ref)).map((ref) => `was: ${before.get(ref)} ${ref}`),
          ...moved.filter((ref) => after.has(ref)).map((ref) => `now: ${after.get(ref)} ${ref}`),
        ].join(", "),
    );
  }
  const announced = [...before].filter(([, value]) => baselineValues(value).length > 1);
  if (announced.length > 0) {
    db.transaction(() => {
      updateBaseline(db, workspace, (values) => announced.forEach(([ref]) => values.set(ref, after.get(ref) ?? "")));
      for (const [ref, value] of announced) recordLeftoverWrite(db, workspace, ref, value, after.get(ref) ?? "", now);
    })();
  }
  return after;
}

/** 基準を書き換える。基準を持たない checkout(盤面がまだ持ったことがない)には何もしない —— 行を作らず、盤面がその名前に最初に
 *  触れる時点(pickup・作業台を開く・着地の収束)が全体を撮る(ADR 0351 決定2 / ADR 0373 決定7 の Status 追記 / ADR 0383 決定2)。保存値の綴りは常に「`currentRefs` の出力」= **refname 順**である(ADR 0064 決定6)。 */
function updateBaseline(db: Db, workspace: WorkspaceConfig, edit: (values: Map<string, string>) => void): boolean {
  const stored = db
    .prepare("SELECT ref_snapshot FROM workspace_state WHERE name = ?")
    .get(workspace.name) as { ref_snapshot: string | null } | undefined;
  if (!stored?.ref_snapshot) return false;
  const values = refValues(stored.ref_snapshot);
  edit(values);
  db.prepare("UPDATE workspace_state SET ref_snapshot = ? WHERE name = ?").run(
    [...values]
      .filter(([, value]) => value !== "")
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([ref, value]) => `${value} ${ref}`)
      .join("\n"),
    workspace.name,
  );
  return true;
}

/** 1つの ref の値、無ければ空文字。読めなければ「無い」と答えずに投げる(ADR 0526 決定2)。 */
function readRef(workspace: WorkspaceConfig, ref: string): string {
  const read = tryRead("refValue", () => refsOrAbsent(workspace.path, [ref]).get(ref)!);
  return read.ok ? read.value : "";
}

/** 書き込みの前後の読み: 基準の行と同じ綴りで読む。HEAD だけ別なのは指し先で数えるから(ADR 0081)—— `readRef` の sha は未生の HEAD を見分ける呼び手が使う。 */
function readCheckoutValues(workspace: WorkspaceConfig, refs: readonly string[]): (ref: string) => string {
  const read = tryRead("refValue", () => {
    const values = refsOrAbsent(workspace.path, refs.filter((ref) => ref !== "HEAD"));
    if (refs.includes("HEAD")) values.set("HEAD", readingRefs(workspace.path, "HEAD", () => headValue(workspace)));
    return values;
  });
  return (ref) => (read.ok ? read.value.get(ref)! : "");
}

/** ADR 0478 決定4: 盤面の ref の書き込みを記録に残す文脈 —— 書いた理由、書いた task(無ければ盤面に付く)、時刻。 */
export interface RefWriteCause {
  reason: RefWriteReason;
  taskId: string | null;
  at: Date;
}

/** 理由を足す前の文脈 —— 1つの手が理由の違う書き込みを続けて撃つとき(休止位置と保護ブランチの追従)。 */
type RefWriteBy = Omit<RefWriteCause, "reason">;

/** 盤面の ref の書き込みの記録を1つ書く(ADR 0478 決定2〜4)。kind は task に付くか盤面に付くかで分かれ、payload は同じ形。 */
function recordRefWrite(db: Db, workspace: WorkspaceConfig, ref: string, old: string, value: string, { reason, taskId, at }: RefWriteCause): void {
  const write = { workspace: workspace.name, ref, old, new: value, reason };
  if (taskId === null) appendEvent(db, { taskId: null, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "ref_written_without_task", ...write } });
  else appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "ref_written", ...write } });
}

/** ADR 0478 決定2・4: 落ちた盤面の2値行 `row` を畳むとき、ref の値 `value` が予告の前の値から動いていれば、落ちた書き込みが届いたので
 *  書いた手を知らないまま盤面に付けて記録する —— 後の比較の畳みと、後の盤面の書き込みの畳みが同じこれを撃つ。 */
function recordLeftoverWrite(db: Db, workspace: WorkspaceConfig, ref: string, row: string, value: string, at: Date): void {
  const [old] = baselineValues(row);
  if (value !== old) recordRefWrite(db, workspace, ref, old!, value, { reason: "unknown", taskId: null, at });
}

/** ADR 0243 の口: 盤面が ref を書くときはここを通る(ADR 0356 決定5 の worktree の追従も含む)。書く前に基準のその行を
 *  `<old>|<new>` に予告し、`write()` を撃ち、ref を読み返して `new` なら `{new}`、違えば `{old}` に畳む —— 読み返した
 *  値そのものを基準に入れることは無い(決定2)。`write()` が投げても畳んでから投げ直す。予告と畳みの間で盤面が
 *  落ちれば2値の行が残り、どちらの値も違反と読まれない(決定5)—— 次の比較が ref の持つ側に畳む(ADR 0351 決定4)。
 *  ADR 0478 決定2・3: 値が変わった ref ごとに、畳みと同じ transaction で `cause` の記録を書く —— 畳みが旧値に戻した ref は書けなかった
 *  ので残さない。基準の行の無い名前は畳まず、書いた後に読み返して変わっていれば記録だけを書く。
 *  ADR 0526 決定4: 書く前の値を読めなければ何も書かずに投げる。読み返せなければ畳みも記録もせずに投げ、2値の行を次の比較に畳ませる。
 *
 *  `write()` は同期に限る —— 予告→書く→畳むが1つの同期区間になり、盤面の他の書き込みと交差しない。token の取得
 *  (仲介への往復)は呼び手が予告の前に済ませる。
 *
 *  `alsoAnnounce` は refs の予告と同じ transaction で撃つ別の予告 —— publish の覚えた repo(ADR 0391 決定1)。畳みは呼び手が持つ。 */
export function writeBoardRefs(
  db: Db,
  workspace: WorkspaceConfig,
  writes: ReadonlyArray<readonly [ref: string, newValue: string]>,
  write: () => void,
  cause: RefWriteCause,
  alsoAnnounce?: () => void,
): void {
  // ADR 0243 決定5: 基準の行は落ちた盤面の予告で2値でありうる —— 記録の旧値は書く前の ref から読む
  // ADR 0526 決定4: 読めなければ、予告も書き込みもせずに投げる
  const refs = writes.map(([ref]) => ref);
  const old = readCheckoutValues(workspace, refs);
  const before = new Map<string, string>();
  // ADR 0391 決定1: publish's remembered repo is announced in the same DB write as the refs, before `write()` —— a refused announcement ends before any trace exists
  const announced = db.transaction(() => {
    alsoAnnounce?.();
    return updateBaseline(db, workspace, (values) => {
      for (const [ref, newValue] of writes) {
        const previous = values.get(ref) ?? "";
        before.set(ref, previous);
        const candidates = baselineValues(previous);
        // ADR 0243 決定5: a retry keeps the existing announcement if it already covers this write.
        if (candidates.length === 1 || !candidates.includes(newValue)) values.set(ref, `${previous}|${newValue}`);
      }
    });
  })();
  const fold = () =>
    db.transaction(() => {
      const read = readCheckoutValues(workspace, refs);
      if (announced) updateBaseline(db, workspace, (values) => {
        for (const [ref, newValue] of writes) values.set(ref, read(ref) === newValue ? newValue : before.get(ref)!);
      });
      for (const [ref, newValue] of writes) {
        const value = read(ref);
        const row = before.get(ref) ?? "";
        // この書き込みが残っていた2値行を1値に畳む —— 落ちた書き込みの記録を、この書き込みの記録より先に書く
        if (announced && value === newValue && baselineValues(row).length > 1) recordLeftoverWrite(db, workspace, ref, row, old(ref), cause.at);
        if (value !== old(ref) && (!announced || value === newValue)) recordRefWrite(db, workspace, ref, old(ref), value, cause);
      }
    })();
  try {
    write();
  } catch (err) {
    // 畳みの失敗で書き込みの失敗を置き換えない —— 畳めなかった行は2値のまま残り、落ちた盤面と同じに読まれる
    try {
      fold();
    } catch (foldErr) {
      settleFailure("failedWriteFold", foldErr, {
        logged: ({ error }) => console.warn(`[workspace] ${workspace.name}: folding the announced baseline failed after the write failed`, error),
      });
    }
    throw err;
  }
  fold();
}

const inFlightNames = new WeakMap<Db, Set<string>>();

/** ADR 0373 決定8: 名前の場所の ref を書く回答と操作が共有する in-flight の鍵 —— 鍵は workspace の名前1つで、盤面(DB)ごとに持つ。
 *  取れれば放す関数を、検査中の別の回答か操作が持っていれば null を返す。 */
export function takeWorkspaceInFlightKey(db: Db, name: string): (() => void) | null {
  const held = inFlightNames.get(db) ?? new Set<string>();
  inFlightNames.set(db, held);
  if (held.has(name)) return null;
  held.add(name);
  return () => held.delete(name);
}

/** 戻す先: 基準と違う ref ごとに基準の値(予告中の行は予告の前の値)、空文字は消す。基準の行が無い名前は比べずに空 —— 戻す先が無い(ADR 0373 決定7)。
 *  読めない ref が1つでもあれば、戻す先も失われた ref も数えずに拒む(ADR 0427 決定4)。 */
function restoreTargets(db: Db, workspace: WorkspaceConfig): { current: Map<string, string>; targets: Map<string, string> } {
  const stored = storedRefs(db, workspace.name);
  if (stored === "" && placeHasRepository(workspace.path)) untilRepaired(() => everyRef(workspace.path));
  const baseline = refValues(stored);
  const current = stored === "" ? new Map<string, string>() : untilRepaired(() => refsBesideBaseline(workspace, baseline));
  const targets = new Map<string, string>();
  for (const ref of new Set([...baseline.keys(), ...current.keys()])) {
    if (!baselineAllows(baseline.get(ref), current.get(ref))) targets.set(ref, baselineValues(baseline.get(ref))[0]!);
  }
  return { current, targets };
}

function isSha(value: string): boolean {
  return value !== "" && symrefTarget(value) === undefined;
}

/** ADR 0373 決定4: 書き戻しが `ref` の今の値 `value` から keep-around に持ちうる sha —— symref の行(HEAD を含む)は名前なので持たず、`refs/stash` は reflog の各件。
 *  今の値の無い `refs/stash` も reflog を確かめる —— 残っていれば、ref は消されたのでなく壊れている(ADR 0427 決定4、#3826)。 */
function keepAroundCandidates(workspace: WorkspaceConfig, ref: string, value: string): string[] {
  if (symrefTarget(value) !== undefined) return [];
  if (ref !== "refs/stash") return isSha(value) ? [value] : [];
  try {
    return stashEntries(workspace.path);
  } catch (err) {
    // ADR 0409 決定4: 並べられない件は在るか無いか分からない sha と同じ —— 書かずに拒み、text T3 の形で reflog を名指す
    const reported = String((err as { stderr?: unknown }).stderr ?? "").trim() || (err instanceof Error ? err.message : String(err));
    throw new Error(`could not read the reflog of refs/stash in ${workspace.path} (${reported}). Nothing was written; fix what git reports there, then answer again.`, { cause: err });
  }
}

/** ADR 0409 決定4: 戻す先と keep-around に持ちうる値のすべてを手元で読む。1つでも在るか無いか分からなければ、何も書かずに拒む(text T3)。
 *  `present` は sha ごとの答え、`missing` は戻す先の object が手元に無い ref —— 失われたか(ADR 0409 決定1)はまだ決めていない。 */
function readRestore(db: Db, workspace: WorkspaceConfig) {
  const { current, targets } = restoreTargets(db, workspace);
  const keepable = new Map([...targets.keys()].map((ref) => [ref, keepAroundCandidates(workspace, ref, current.get(ref) ?? "")]));
  const shas = new Set([...[...targets.values()].filter(isSha), ...[...keepable.values()].flat()]);
  const present = new Map([...shas].map((sha) => [sha, knownPresence(workspace, sha)]));
  const missing = [...targets].filter(([, value]) => isSha(value) && !present.get(value));
  return { current, targets, keepable, present, missing };
}

/** ADR 0380 決定4 / ADR 0395 決定1・3 / ADR 0409 決定3: 手元に無い戻す先の sha を取りに行き、相手が `not our ref` と答えた sha(lacking)の集合を返す
 *  (purely-local では undefined)。タスクブランチと宣言中の fork の記録の sha は出元 repo から、取れなければ答えを問わず origin から取り、両方が無いと
 *  答えたときだけ集合に入る。ほかの sha は origin から取る。宣言中でない fork の記録の sha は origin からだけ取り、取れなければ無いと答えられても
 *  「分からない」—— 盤面はその fork の名前を覚えず、聞けない(ADR 0422)。それ以外の失敗はすべて「分からない」として何も書かずに拒む(text T2)。 */
export async function fetchLostTargets(db: Db, place: WorkspaceConfig, auth: GitHubAuth | undefined): Promise<ReadonlySet<string> | undefined> {
  if (!isRemoteBacked(place)) return undefined;
  // ADR 0409 決定4: token を待つ前に全部を読み、分からなければその場で拒む —— この読みは早く拒むためだけで、失われたかはまだ決めない
  const { missing } = readRestore(db, place);
  const protectedName = protectedBranch(place);
  const declaredId = workspaceHeadRepoDestination(place)?.id;
  const declaredRecords = declaredId === undefined ? undefined : headRepoRecordRef(declaredId, "");
  const taskRef = (ref: string) => ref !== `refs/heads/${protectedName}` && ref !== remoteTrackingRef(protectedName) &&
    (ref.startsWith("refs/heads/task/") || ref.startsWith(remoteTrackingRef("task/")) || (declaredRecords !== undefined && ref.startsWith(declaredRecords)));
  // 宣言中でない fork の記録の行の sha も、タスクブランチか宣言中の fork の記録の行が欲しがるなら、そちらと同じく出元 repo → origin の順に取る
  const headRepoWanted = new Set(missing.filter(([ref]) => taskRef(ref)).map(([, sha]) => sha));
  const otherFork = ([ref, sha]: readonly [string, string]) => ref.startsWith(HEAD_REPO_RECORDS) && !taskRef(ref) && !headRepoWanted.has(sha);
  const fromHeadRepo = ([ref, sha]: readonly [string, string]) => taskRef(ref) || (ref.startsWith(HEAD_REPO_RECORDS) && headRepoWanted.has(sha));
  const otherForks = new Set(missing.filter(otherFork).map(([, sha]) => sha));
  // 記憶した repo の食い違い(ADR 0378 決定6〜8: 食い違いは workspace の停止)は届かなさにも取れなさにも包まない
  const passThrough = (err: unknown) => err instanceof WorkspaceRepoMismatchError || err instanceof RemoteRepositoryMismatchError;
  const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const locationOf = (remote: GitRemote) => remote === HEAD_REPO_REMOTE
    ? place.head_repo === undefined ? "the head repo" : `head repo ${repositoryLabel(place.head_repo)}`
    : "origin";
  const warmed = new Set<GitRemote>();
  const warm = async (remote: GitRemote, shas: string[]) => {
    if (warmed.has(remote)) return;
    try {
      await (remote === HEAD_REPO_REMOTE ? ensureHeadRepoToken : ensureWorkspaceToken)(place, auth, { fresh: true });
    } catch (err) {
      if (passThrough(err)) throw err;
      const location = locationOf(remote);
      throw new Error(`could not reach ${location} to look for ${shas.join(", ")} (${reason(err)}). Nothing was written; answer again once ${location} is reachable.`);
    }
    warmed.add(remote);
  };
  // 取れれば undefined、落ちればその失敗
  const fetchFrom = (remote: GitRemote, sha: string): unknown => {
    try {
      fetchCommit(place, auth, sha, remote);
      return undefined;
    } catch (err) {
      if (passThrough(err)) throw err;
      return err;
    }
  };
  const saysLacking = (err: unknown, sha: string) => err instanceof RemoteLacksObjectError && err.sha === sha;
  const notSaidLackingError = (remote: GitRemote, sha: string, err: unknown) => {
    const location = locationOf(remote);
    // ADR 0409 決定5 / ADR 0395 決定2: 出元 repo が答えないままなら、出口は出元 repo の差し替え
    const exit = remote === HEAD_REPO_REMOTE ? ", or change the workspace's head repo." : ".";
    return new Error(`fetching ${sha} from ${location} failed (${reason(err)}), and ${location} did not say it lacks it. Nothing was written; answer again once the fetch can succeed${exit}`);
  };
  const lacking = new Set<string>();
  for (const remote of ["origin", HEAD_REPO_REMOTE] as const) {
    const headRepo = remote === HEAD_REPO_REMOTE;
    // ADR 0409 決定4 の読み (2): 前の段で届いた sha(origin から取った同じ sha、根の head が運んできた子の tip)は取り直さず、そのための token も待たない
    const wanted = [...new Set(missing.filter((row) => fromHeadRepo(row) === headRepo).map(([, sha]) => sha))].filter((sha) => !knownPresence(place, sha));
    if (wanted.length === 0) continue;
    await warm(remote, wanted);
    for (const sha of wanted) {
      if (knownPresence(place, sha)) continue;
      const failure = fetchFrom(remote, sha);
      if (failure === undefined) continue;
      if (headRepo) {
        // ADR 0409 決定3: 出元 repo は差し替えうる(ADR 0395 決定2)—— 取れなければ答えを問わず origin にも聞く
        await warm("origin", [sha]);
        const fromOrigin = fetchFrom("origin", sha);
        if (fromOrigin === undefined) continue;
        if (!saysLacking(fromOrigin, sha)) throw notSaidLackingError("origin", sha, fromOrigin);
      }
      if (!headRepo && otherForks.has(sha)) {
        throw new Error(
          `fetching ${sha} from origin failed (${reason(failure)}); the board pushed it to a head repo the workspace no longer declares, which it cannot ask, so whether it is lost is unknown. ` +
            "Nothing was written; answer again once origin has it, or declare that head repo again.",
        );
      }
      if (!saysLacking(failure, sha)) throw notSaidLackingError(remote, sha, failure);
      lacking.add(sha);
    }
  }
  return lacking;
}

/** ADR 0373 決定3・4: 基準と違う ref を全部基準の値へ書き戻し(基準に無い ref は消す)、外す値を `refs/keep-around/<sha>` に持ち続ける。
 *  受理の 7b(spec #3273)の1つの同期区間で、比べ直すところから書くまでに await を挟まない。予告中の行は ref がどの値とも違うときだけ予告の前の値へ戻す。
 *  戻す先の object が1つでも無ければ何も書かずに拒む。持ち続けるのは ref が持っていた sha だけ —— symref の行(HEAD を含む)は名前なので
 *  戻すだけ、object の無い値は持てない、`refs/stash` は reflog の各件。clean だった tree は書いた後の HEAD に揃え、dirty なら拒む。
 *  `baseline_restored` は書けた分を残す —— 途中で落ちても書き戻しと一緒に残る。外した値を返し、違いが無ければ何も書かずに空を返す。
 *  `lacking`(remote-backed、`fetchLostTargets` の答え): 相手が無いと答えた sha。省略は purely-local で、手元に無い sha をそのまま失われたと数える。
 *  `giveUpAnswer`(give-up に答えている workspace の Quarantine の `question`、ADR 0373 決定5): object の無い ref は拒まずに今の値で基準に入れ(ref が無ければ
 *  行を消す。失われた `task/<id>` は今の値を keep-around へ移して ref と行を消す —— ADR 0392 決定1)、`lost_refs_accepted` と失われた `task/<id>` ごとの `task_branch_lost` を書き戻しより先に残し、同じ transaction で付帯子を倒し、
 *  失われた task を指す開いた着地の question とキューの行を引退させる(ADR 0375 決定1・4・9、ADR 0407 決定2 —— 着地の終わりは失われた event から読み、
 *  記録は書かない)。その transaction の直前の同じ同期区間で `refuseIfInFlight` を失われる task に当て、処理中の印があるか収束がこの workspace の根を
 *  着地させていれば何も書かずに拒む(ADR 0407 決定2 とその追記、ADR 0288 決定2 と同じ形)。give-up で失われた ref が無ければ、
 *  今の checkout に保護ブランチが無ければ、何も書かずに拒む。 */
export function restoreBaseline(
  db: Db,
  workspace: WorkspaceConfig,
  now: Date,
  lacking?: ReadonlySet<string>,
  giveUpAnswer?: { question: string; refuseIfInFlight: (lostTaskIds: string[]) => void },
): KeptValue[] {
  const giveUp = giveUpAnswer !== undefined;
  // ADR 0409 決定4: 読みは最初の書き込みと B4a・B3・B4b のどの拒否よりも前に全部済ませる —— 分からない sha が残る間は取り消せない側へ案内しない
  const { current, targets, keepable, present, missing } = readRestore(db, workspace);
  // ADR 0409 決定4: remote-backed では、非同期の段で「無い」と分かった sha だけを失われたと数える —— ほかが手元に無いのは await の間に消えた
  const vanished = lacking && missing.find(([, sha]) => !lacking.has(sha));
  if (vanished) {
    throw new Error(`the restore target ${vanished[1]} of ${vanished[0]} went missing in ${workspace.path} while the board was answering. Nothing was written; answer again.`);
  }
  // 残った手元に無い ref は、どれも無いと分かっている(ADR 0409 決定1)
  const lost = missing;
  const lostTask = (ref: string) => (ref.startsWith("refs/heads/task/") ? getTask(db, taskIdOfBranch(ref.slice("refs/heads/".length))) : undefined);
  if (giveUp) {
    if (lost.length === 0) throw new Error(`no ref of workspace ${workspace.name} is lost — answer \`${RESTORE_THE_BASELINE}\`.`);
    // ADR 0392 決定1: 失われた event を書く `task/<id>` は決着を問わず消す —— 今の値は書き戻しが keep-around で持ち続ける
    for (const [ref] of lost) {
      if (lostTask(ref) && current.has(ref)) targets.set(ref, "");
      else targets.delete(ref);
    }
    // ADR 0373 決定5: 書き戻しの前に保護ブランチの ref が在ることを明示で確かめる —— purely-local では後半の休止がそれを読まず、空の `git init` が通ってしまう(#3242)
    const branch = protectedBranch(workspace);
    if (!current.has(`refs/heads/${branch}`)) {
      throw new Error(
        `${workspace.path} has no '${branch}' branch. Nothing was written. Put a commit on ${branch} there (re-clone the repository, or commit on ${branch}), then answer again.`,
      );
    }
  } else if (lost.length > 0) {
    throw new Error(
      `${lost.map(([ref, sha]) => `cannot restore ${ref} to ${sha}: that commit no longer exists in ${workspace.path}.`).join("\n")} Nothing was written. ` +
        `If these are lost for good, answer \`${GIVE_UP_THE_LOST_REFS}\`.`,
    );
  }
  if (targets.size > 0) verifyWorkspaceClean(db, workspace);
  const kept: KeptValue[] = [...targets.keys()].flatMap((ref) => keepable.get(ref)!.filter((sha) => present.get(sha)).map((sha) => ({ ref, sha })));
  if (giveUp) {
    giveUpAnswer.refuseIfInFlight(lost.flatMap(([ref]) => lostTask(ref)?.id ?? []));
    db.transaction(() => {
      // 記録が git の書き込みより先でよいのは、失われたと数えるのが基準の sha の object の不在で、ref の今の値を読まないから —— 書き戻しの前に
      // 落ちても記録は偽にならない。失われた `task/<id>` の行をここで消すので、人間の値で残った ref は違反のまま、次に通る回答は
      // `restore the baseline` だけで、それが落ちなかった give-up と同じ終わりへ書く(#3624)。行に今の値を入れると `repaired by hand` が通る
      updateBaseline(db, workspace, (values) => lost.forEach(([ref]) => values.set(ref, lostTask(ref) ? "" : (current.get(ref) ?? ""))));
      appendEvent(db, {
        taskId: null,
        actorId: BOARD_ACTOR_ID,
        origin: "board",
        payload: { kind: "lost_refs_accepted", workspace: workspace.name, lost: lost.map(([ref, sha]) => ({ ref, sha })) },
        at: now,
      });
      // ADR 0375 決定1・9: 失われた `task/<id>` ごとに task へ event を残す —— 後の段で回答が拒まれても残る
      const lostTasks = lost.flatMap(([ref, sha]) => {
        const task = lostTask(ref);
        if (!task) return [];
        appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_lost", sha }, at: now });
        return [task.id];
      });
      // ADR 0407 決定2: ブランチの無い task の着地の question には答えようが無い —— 根かどうかによらず閉じ、閉じた理由を question 自身に刻む
      for (const id of lostTasks) retireLandingDecisions(db, id, now, { stamp: { kind: "task_branch_lost_observed" } });
      // 透明か死んだかは同じ回答の兄弟の event も読むので、倒すのは全部を刻んだ後(ADR 0375 決定4・9)
      const lostResolvers = resolversOnLostBranches(db, exactProtectedBranchRef(workspace));
      fellLostBranchAttachments(db, lostTasks, giveUpAnswer.question, now, lostResolvers);
      // ADR 0492 決定6・9: 書く先か運ばれる側のブランチが失われた merge back の作業台の question と配達を止めた question は閉じる —— 付帯子の倒しは
      // ブランチに依存する行だけを倒す。運ばれる側が解き手なら、その運ぶ内容(`carriedChain`)の喪失でも閉じる
      const lostBranches = [...lostTasks, ...lostResolvers].map(taskBranch);
      for (const id of mergeBackQuestionsOn(db, lostBranches)) settleQuestionAsObserved(db, id, { kind: "task_branch_lost_observed" }, now);
    })();
  }
  if (targets.size === 0) return [];
  // 終わりの状態で書く: 人間が作った `refs/keep-around/<その sha>` は消さずに残る。持ち続ける ref が先、削除は書き込みより先(人間が作った
  // `refs/heads/a/b` を消してからでないと基準の `refs/heads/a` を書けない)、HEAD とその指し先は最後 —— 途中で落ちても HEAD は元の tip に居て、
  // tree の巻き戻しが合う。HEAD が指していた branch の削除は HEAD を書いた後
  const headTargets = [symrefTarget(current.get("HEAD") ?? ""), symrefTarget(targets.get("HEAD") ?? "")];
  const restores = [...targets].filter(([ref]) => !kept.some(({ sha }) => ref === keepAroundRef(sha)));
  const last = (ref: string) => ref === "HEAD" || headTargets.includes(ref);
  const writes = new Map([
    ...kept.map(({ sha }) => [keepAroundRef(sha), sha] as const),
    ...restores.filter(([ref, value]) => !last(ref) && value === ""),
    ...restores.filter(([ref, value]) => !last(ref) && value !== ""),
    ...restores.filter(([ref, value]) => last(ref) && ref !== "HEAD" && value !== ""),
    ...restores.filter(([ref]) => ref === "HEAD"),
    ...restores.filter(([ref, value]) => last(ref) && ref !== "HEAD" && value === ""),
  ]);
  const tipRestored = tipAfter((ref) => writes.get(ref) ?? current.get(ref) ?? "");
  const tipBefore = readRef(workspace, "HEAD");
  const written = new Set<string>();
  try {
    writeBoardRefs(db, workspace, [...writes], () => {
      const write = () => {
        for (const [ref, value] of writes) {
          const target = symrefTarget(value);
          // --no-deref: symref の行を書き換え・消しても指し先の branch に書き抜けない
          if (value === "") git(workspace.path, "update-ref", "--no-deref", "-d", ref);
          else if (target !== undefined) git(workspace.path, "symbolic-ref", ref, target);
          else git(workspace.path, "update-ref", "--no-deref", ref, value);
          written.add(ref);
        }
      };
      if (tipBefore !== "" && isSha(tipRestored)) writeWithWorktree(db, workspace, tipBefore, tipRestored, write);
      else write();
    }, { reason: "baseline_restore", taskId: null, at: now });
  } finally {
    if (written.size > 0) {
      appendEvent(db, {
        taskId: null,
        actorId: BOARD_ACTOR_ID,
        origin: "board",
        payload: {
          kind: "baseline_restored",
          workspace: workspace.name,
          restored: restores.map(([ref]) => ref).filter((ref) => written.has(ref)),
          kept: kept.filter(({ sha }) => written.has(keepAroundRef(sha))),
        },
        at: now,
      });
    }
  }
  return kept;
}

/** spec #3273 text B11: 書き戻しが外して keep-around に残した値の1行。 */
export const keptValueNotice = ({ ref, sha }: KeptValue): string => `${ref} was ${sha}, kept as ${keepAroundRef(sha)}`;

/** ADR 0409 決定2: 手元の「無い」は git が `missing` と答えて何も報告しないことだけ。型を答えれば、何か報告していても在る。replace ref は在る object を
 *  黙って `missing` と見せ、lazy fetch は読みを網に出すので、どちらも切って読む。T3 が sha を名指せるよう sha ごとに読み、分からなければ拒む(text T3)。 */
function knownPresence(workspace: WorkspaceConfig, sha: string): boolean {
  let line: string;
  let stderr: string;
  let cause: unknown;
  try {
    ({ stdout: line, stderr } = gitReporting(workspace.path, ["cat-file", "--batch-check"], { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }, `${sha}\n`));
    line = line.trim();
    stderr = stderr.trim();
  } catch (err) {
    cause = err;
    [line, stderr] = ["", ((err as { stderr?: string }).stderr ?? String(err)).trim()];
  }
  if (line === `${sha} missing` && stderr === "") return false;
  if (line.startsWith(`${sha} `) && line !== `${sha} missing`) return true;
  throw new NamedPlaceSideError(`could not tell whether ${sha} is in ${workspace.path} (${stderr || line}). Nothing was written; fix what git reports there, then answer again.`, { cause });
}

/** 1つの workspace の基準に束ねた1本の口(`writeBoardRefs` の1本の形)。 */
export function boardRefWriter(db: Db, workspace: WorkspaceConfig, cause: RefWriteCause): RefWriter {
  return (ref, newValue, write) => writeBoardRefs(db, workspace, [[ref, newValue]], write, cause);
}

/** ADR 0556 決定2: 盤面の sandbox を使える session の checkout に、sandbox が stub を置く path の空のファイルか dir を、worker が起きる前に置く。worker の
 *  コマンドの sandbox と盤面の sandbox が重なると、stub を作った側が先に終わって消した時に、残った側の書き込みの拒否が外れる(#5842 の実測)。元から
 *  在るファイルはどちらも消さない。git には見えず(`openTaskCheckout` の exclude)、解放は残骸として扱う(`taskCheckoutRemnants`)。 */
export function placeSandboxStubs(checkout: string): void {
  for (const path of SANDBOX_STUB_PATHS) {
    // "obstructed": `.claude` が dir でない。symlink の先へ書かない
    if (checkoutPathStat(checkout, path) !== undefined) continue;
    mkdirSync(SANDBOX_STUB_DIRS.has(path) ? join(checkout, path) : dirname(join(checkout, path)), { recursive: true });
    if (!SANDBOX_STUB_DIRS.has(path)) writeFileSync(join(checkout, path), "", { flag: "wx" });
  }
  // 隠した settings(ADR 0360 決定2)の場所にも置く。worker の env は同じ設定を運ぶが、CLI が session の始めに撃つ git は env の設定を読まず、変更と報告する
  git(checkout, "config", EXPECT_FILES_OUTSIDE_OF_PATTERNS.key, EXPECT_FILES_OUTSIDE_OF_PATTERNS.value);
}

/** ADR 0069 の3条件 —— **既知パス・untracked・0 バイト**をすべて満たすファイルだけが
 *  「セッションの遺物ではないと確定的に識別できるもの」である。tree rule の退避除外と
 *  完了の門(ADR 0084)の dirty 判定は同じ集合を見なければならない —— 2箇所に綴りが
 *  分かれれば、片方だけが残骸を数えて無実の拒否や取りこぼしが生まれる。
 *  tracked は盤面が読む tip の tree で決める(ADR 0356 決定3 / ADR 0367 決定1)。 */
function taskCheckoutRemnants(checkout: string, isTracked: (path: string) => boolean, statPath?: typeof checkoutPathStat): string[] {
  return SANDBOX_STUB_PATHS.filter((path) => {
    let stat: ReturnType<typeof checkoutPathStat>;
    try {
      stat = statPath ? statPath(checkout, path) : lstatSync(join(checkout, path), { throwIfNoEntry: false });
    } catch (err) {
      // 祖先がディレクトリでない path(worker が `.claude` をファイルにした形)に 0 byte の stub は置けない(ADR 0069 の既知パス)
      if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      // ADR 0367 決定1: 既知の残骸を探すために worker の worktree を読む手も stage と同じ帰責。
      throw asUntrustedFailure({ checkout, noun: TASK_CHECKOUT }, err);
    }
    return stat !== "obstructed" && stat?.isFile() && stat.size === 0 && !isTracked(path);
  });
}

/** task の checkout の worktree を、worker の tip に対して盤面の view だけで読む(ADR 0356 決定3)。view は tip を写して検証した写しを借りる
 *  (ADR 0412 決定1)。運ばない path は除く。ADR 0463 決定2: 盤面が指示の file を置き換えた review の checkout(ADR 0448 決定5)は、置き換えた
 *  tree と比べる —— 盤面の書いたものは残り物に数えず、worker がその path に書いたものは数える。置き換えの版は tip の履歴にあるので写しが持つ。 */
function taskCheckoutChanges(db: Db, place: TaskCheckoutPlace, taskId: string, read: VerifiedTip, onCopy = asThrown): WorktreeChange[] {
  const { tip, verified } = read;
  const replacement = latestEventOfTask(db, taskId, "review_instruction_replacement")?.payload;
  const head = replacement?.checkout === place.path && replacement.tip === tip
    ? onCopy(() => withBoardGit(verified, (view) => view(["commit-tree", writeTreeWithInstructionVersions(view, tip, replacement.versions), "-p", tip, "-m", "instruction replacement"]).trim()))
    : tip;
  const input = withBoardViewExcludes(db, place, taskId, read, verifiedTipBases(read, [{ path: "", head }]), onCopy);
  return onCopy(() => boardViewStatus(place.path, input));
}

const wipMarker = (task: Task): string => `WIP: task ${task.id}`;

/** ADR 0084: 退避コミットの subject にタスクの title を添える —— 完了の門が入った後に
 *  WIP が残るのは完了**以外**の解放だけなので、履歴を読む人間には「どのタスクの
 *  途中なのか」が id だけでは足りない。本文の起草はしない(盤面は LLM を焚かない)。
 *
 *  issue-backed タスクは title を持たない(本物は issue の展開(`expandIssue`)が使用の
 *  瞬間に解決する)。ここは同期の機械処理なので GitHub を叩かず、素の形に落ちる。
 *  ADR 0471 決定1: 題は agent も書くので、PR title と同じく参照を包んでから件名に埋め込む。 */
function wipSubject(task: Task): string {
  const bare = wipMarker(task);
  return task.github_issue_number !== null ? bare : `${bare} — ${wrapReferencesInBackticks(task.title)}`;
}

/** ADR 0350 決定1: 完了の門は work タスクに掛かり、workspace の Quarantine では変わらない。
 *  ADR 0359 決定3: 同じ範囲で、完了の解放は未コミットの変更を退避せず報告後の書き込みとして観測する。 */
export function completionTreeGateApplies(task: Task): boolean {
  return task.type === "work";
}

/** ADR 0359 決定3: worker の checkout は観測だけに使う。着地は名前の場所の記録から進める。read-only の残り物の観測も同じ手(ADR 0463 決定2)。
 *  `recorded` は盤面が worker に渡した tip の候補。 */
function observeTaskCheckout(db: Db, place: TaskCheckoutPlace, taskId: string, recorded: readonly string[]): TaskCheckoutWriteObservation | undefined {
  const boardRefs = latestPickupBoardRefs(db, taskId);
  // ADR 0359 決定5: view の上限超過も、完了済みの解放では「読めない」観測
  // ADR 0477 決定6: 写しの上限超過も —— 決着した task には走らせ直すものも記録に無い成果も無いので、停止を立てない
  const observed = tryRead("taskCheckoutWrites", () => {
    // 写し(`withVerifiedUntrustedTip`)は名前の場所を先に読むので、その前に worker の repo を読む —— 名前の場所も読めない解放でも、
    // 読めない worker の repo を観測にする(ADR 0359 決定5)
    readUntrustedTip(untrustedRead(untrustedTaskCheckout(place)), taskBranch(taskId));
    // ADR 0412 決定5: 写しを作る —— 完了の後に worker が壊した repo と写しの上限超過は「読めない」観測
    return withVerifiedUntrustedTip(untrustedTaskCheckout(place), taskBranch(taskId), (read): TaskCheckoutWriteObservation | undefined => {
      // ADR 0481 決定7: ブランチ外の作業は committed / uncommitted より先に判じ、記録するだけで取り置かない
      if (read.beyondBranch!.length > 0) return { observation: "beyond_branch", items: read.beyondBranch! };
      if (!recorded.includes(read.tip)) return { observation: "committed", worker_tip: read.tip };
      const paths = taskCheckoutChanges(db, place, taskId, read, onTipCopy(place.path)).map(({ path }) => path);
      return paths.length > 0 ? { observation: "uncommitted", paths } : undefined;
    }, boardRefs);
  });
  return observed.ok ? observed.value : { observation: "unreadable", reason: (observed.reason as Error).message };
}

/** What to throw when the protected branch cannot be opened or followed: git's failure and the place's own state get the named place's type and
 *  `what` before their text (ADR 0433 決定3・4); everything else goes on as it was thrown (決定2・5). One such failure in a bundle is enough: a
 *  write whose rollback failed too leaves the place's worktree broken. */
function parkFailure(cause: unknown, what: string): unknown {
  const failures: unknown[] = cause instanceof AggregateError ? cause.errors : [cause];
  if (!failures.some((failure) => ["gitTool", "namedPlaceSide"].includes(failureFamilyOf(failure)))) return cause;
  return new NamedPlaceSideError(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
}

/** ADR 0052 決定7 / ADR 0356 決定5: the resting checkout shows the protected branch's current tree.
 *  A remote-backed place follows origin only by fast-forward, preserving ahead or diverged commits for repair. */
function parkOnProtectedBranch(db: Db, workspace: WorkspaceConfig, by: RefWriteBy): void {
  const branch = protectedBranch(workspace);
  const remoteBacked = isRemoteBacked(workspace);
  try {
    // 盤面は名前の場所の HEAD を動かさない(ADR 0356 決定1)が、origin にしか無い保護ブランチは HEAD を保護ブランチの外に置く —— 人間が動かした
    // HEAD は受理の比較が拒む(ADR 0373 決定1)
    if (headValue(workspace) !== symrefValue(`refs/heads/${branch}`)) checkoutThroughGate(db, workspace, branch, by);
  } catch (cause) {
    throw parkFailure(cause, `workspace ${workspace.name}: protected branch '${branch}' cannot be checked out`);
  }
  if (!remoteBacked) return;
  const ref = remoteTrackingRef(branch);
  const remoteSha = requiredRef(workspace.path, ref);
  const localRef = `refs/heads/${branch}`;
  const localSha = requiredRef(workspace.path, localRef);
  try {
    if (localSha === remoteSha) return;
    if (isAncestor(workspace, localSha, remoteSha)) {
      advanceBranch(db, workspace, localRef, localSha, remoteSha, { reason: "protected_branch_follow", ...by });
      return;
    }
    if (!isAncestor(workspace, remoteSha, localSha)) throw new NamedPlaceSideError("the local and remote histories diverged");
  } catch (cause) {
    throw parkFailure(cause, `workspace ${workspace.name}: protected branch '${branch}' cannot fast-forward to ${ref}`);
  }
  throw new NamedPlaceSideError(
    `workspace ${workspace.name}: local '${branch}' is ahead of ${ref} — out-of-band local ` +
      "commits were never pushed, so parking here would show a state the remote does not have",
  );
}

/** Quarantine resolution's verification gate (issue #21, GLOSSARY.md): the
 *  board never takes a repair confirmation on faith. Any failure to observe
 *  a clean tree — dirty, or not even a usable git repository — is treated
 *  the same, fail-closed, same posture as the pickup's resting check on the
 *  named place (ADR 0351 決定5). */
export function verifyWorkspaceClean(db: Db, workspace: WorkspaceConfig): void {
  assertOwnGitDirectory(workspace.path);
  let status: WorktreeChange[];
  try {
    // ADR 0356 決定3: 名前の場所(面接室を含む)は自分の git で読む
    status = ownWorktreeStatus(workspace.path);
  } catch (err) {
    throw new Error(
      `workspace ${workspace.name} is not a usable git repository: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  if (status.length > 0) {
    throw new Error(`workspace ${workspace.name} still has uncommitted changes.${stalledCheckoutMoveNote(db, workspace)}${discardUncommitted()}`);
  }
}

/** ADR 0401 決定7 (#3199): 予告中の行が HEAD の tip を今の tip から動かすなら、盤面自身の checkout の移動が `read-tree` の後 ref を書く
 *  前に止まったかもしれない —— その目標を名指す注記。HEAD から tip を辿る道は `restoreBaseline` と同じ `tipAfter` で、値は予告の行の
 *  目標(再予告で3値以上なら最後の値 —— `writeBoardRefs` が足す)、予告の無い行は今の値。checkout されていない ref の予告
 *  (`task/<id>` の作成)は木を動かさないので注記しない。ref を読めなければ注記を足さない —— 注記は拒否文に添えるもので、置き換えない。 */
function stalledCheckoutMoveNote(db: Db, workspace: WorkspaceConfig): string {
  const baseline = refValues(storedRefs(db, workspace.name));
  if (![...baseline.values()].some((value) => baselineValues(value).length > 1)) return "";
  const move = tryRead("stalledCheckoutMove", () => ({
    target: tipAfter((ref) => {
      const values = baselineValues(baseline.get(ref));
      return values.length > 1 ? values.at(-1)! : readCheckoutValues(workspace, [ref])(ref);
    }),
    tip: readRef(workspace, "HEAD"),
  }));
  if (!move.ok || !isSha(move.value.target) || move.value.target === move.value.tip) return "";
  const { target } = move.value;
  // 木ごと比べる: index だけ(`--cached`)では移動の上に書かれた未 stage の変更が通り、続く捨てる操作に消される。read-tree が足した file は
  // index に載るので `??` には出ない
  return ` The board's own checkout move may have stopped part-way: its target is ${target}. If \`git diff ${target}\` prints nothing and ` +
    "`git status --porcelain` shows no `??` line, that is what happened — do not commit them.";
}

/** ADR 0137 決定3: the open Confirmation question is the only state. */
export function workspaceNeedsHuman(db: Db, name: string): boolean {
  return openQuarantineQuestion(db, "workspace", name) !== undefined;
}

/** Tree-rule failure containment (quarantine, GLOSSARY.md): put the repair in
 *  front of the human as a 1-choice Confirmation question (issue #21) — its
 *  tasks stay out of the slot while it is open. The answer isn't a choice
 *  between outcomes, it's a confirmation that repair happened, verified before
 *  it is accepted (see submitAnswer in human-verbs.ts).
 *  Name-only (issue #26 / ADR 0009): the trigger can be a tree-rule failure
 *  (path known, folded into `cause`'s message) or an unknown workspace name
 *  encountered at resolution time (no path to know) — both quarantine the
 *  same way, keyed on the name alone. 返すのは止めた資源 —— pickup を止めた呼び手が `pickup_stopped` に刻む(ADR 0274)。 */
export function quarantineWorkspace(
  db: Db,
  workspaceName: string,
  cause: unknown,
  now: Date,
): ResourceStop {
  const reason = cause instanceof Error ? cause.message : String(cause);
  // spec #3273 text B9: 基準の行を持つ名前が引けない間は、どの workspace も最初の撮りをしない(ADR 0373 決定13)。出口は登録の扉の拒否と同じ文(ADR 0401 決定5)
  const baselineHeldSentence = cause instanceof UnknownWorkspaceError && holdsBaseline(db, workspaceName)
    ? `. The board holds a baseline for "${workspaceName}", so no workspace captures a first baseline until it resolves again. ${leftoverStateExit(workspaceName, cause.registry)}`
    : "";
  return registerResourceStop(db, "workspace", workspaceName, `${reason}${baselineHeldSentence}`, now);
}

/** The one fallback shape shared by every board-driven workspace consumer
 *  (scheduler pickup, mcp release, watchdog/restart teardown): prefer the
 *  registry-backed resolver when configured, else fall back to a fixed
 *  single workspace (pre-#26 shape, and still today's shape for a caller
 *  with no registry at all). Undefined means no workspace tracking exists —
 *  a task whose named place is its workspace skips the workspace step
 *  entirely, not just resolution; an Interview root and its examinees still
 *  act on the recorded interview room (ADR 0363 決定1〜3 の Status 追記). */
export type WorkspaceResolver = (taskWorkspace: string | null) => WorkspaceConfig;

export function buildWorkspaceResolver(
  resolveWorkspace: WorkspaceResolver | undefined,
  workspace: WorkspaceConfig | undefined,
): WorkspaceResolver | undefined {
  return resolveWorkspace ?? (workspace && (() => workspace));
}

/** The shared shape behind every async, board-driven use of a task's
 *  execution workspace (issue #26 / ADR 0009: pickup, release, watchdog,
 *  restart, landing) — `resolve` throwing `UnknownWorkspaceError` (registry drift)
 *  never escapes to the caller; it quarantines the name in its place and the
 *  caller treats the workspace step as absent for this cycle. A human's own
 *  synchronous request (registration, a quarantine/merge answer) is not this
 *  seam — those fail fast with a DomainError instead (ADR 0009). `onStop` は止めた資源を呼び手へ渡す(ADR 0274)。
 *  ADR 0363 決定2: worker の verb は呼ばない —— 走った後の drift の観測者は後始末、session の後に PR が待つ間は landing の
 *  2 つの poll で(ADR 0366 決定4)、verb は資源の停止を登録しない(拒むか回収する、ADR 0424 決定2・3)。 */
export function resolveOrQuarantine(
  db: Db,
  resolve: (taskWorkspace: string | null) => WorkspaceConfig,
  taskWorkspace: string | null,
  now: Date,
  onStop?: (stop: ResourceStop) => void,
): WorkspaceConfig | undefined {
  try {
    return resolve(taskWorkspace);
  } catch (err) {
    return settleFailure("workspaceLookup", err, {
      placeQuarantine: ({ cause }) => {
        const stop = quarantineWorkspace(db, (cause as UnknownWorkspaceError).workspaceName, cause, now);
        onStop?.(stop);
        return undefined;
      },
    });
  }
}

/** 名前が registry に無い(drift)ときだけ undefined を返し、他の失敗は投げる。drift を登録しない読み手のもの —— 登録するのは観測者の3人:
 *  走る前の pickup の門、走った後の後始末、session の後に PR が待つ間の landing の2 つの poll(ADR 0363 決定2 / ADR 0366 決定4)。worker の
 *  verb は登録しない(拒むか回収する、ADR 0424 決定2・3)。記憶の書き込みが transaction の中で最初の書き込みの後にも呼ぶので、catch を自分で
 *  持つ —— 何を畳むかは `FAILED_READS.workspaceDeclaration` が言う。 */
export function resolveUnlessDrifted(
  resolve: (taskWorkspace: string | null) => WorkspaceConfig,
  taskWorkspace: string | null,
): WorkspaceConfig | undefined {
  try {
    return resolve(taskWorkspace);
  } catch (err) {
    if (!(err instanceof UnknownWorkspaceError)) throw err;
    return undefined;
  }
}

/** 盤面の書き込み1つが `task/<id>` に運んだ commit の題を、1行に1つ、古い順に読む手(spec #5662「後の worker と判事」)。first-parent だけをたどり、取り込んだ `main` の
 *  commit を数えない(決定10)。人間の作業台の取り込みは盤面の包む commit なので、第2親の人間の tip から読む(ADR 0371 決定4)。読めなければ null。
 *  shortcut: 書き込み1つに git を1度起こす —— 書き込みの多い木で読みが遅くなれば、まとめて読む。 */
export function commitSubjects(db: Db, resolve: WorkspaceResolver | undefined): CommitSubjects {
  const places = new Map<string, WorkspaceConfig | undefined>();
  const placeOf = (name: string) => {
    if (!places.has(name)) places.set(name, recordedInterviewRoom(db, name) ?? resolve?.(name));
    return places.get(name);
  };
  return ({ workspace, old, new: tip, reason }) => {
    const read = tryRead("historyCommits", () => {
      const named = placeOf(workspace);
      return named && gitWithoutHistoryOverrides(named.path, "log", "--first-parent", "--reverse", "--no-show-signature", "--format=%s", reason === "take_in" ? `${tip}^2` : tip, `^${old}`, "--");
    });
    return (read.ok ? read.value : undefined) ?? null;
  };
}

/** 解放が checkout をどう扱うか(ADR 0359 決定1・2・5 / ADR 0483 決定1)。`false` は完了の報告を受け取っていない解放で、checkout の作業を
 *  タスクブランチへ運び、読めなければ task の失敗にする。`true` は完了で、門のある type は `task_completed` の記録の tip だけを残して報告後の
 *  書き込みを観測し、門の無い type は運ぶ。`{ stopTip }` は完了の門が①で止めた完了で、止まりの tip だけを残して報告後の書き込みを観測する。
 *  読めない checkout を観測にするのは記録の tip があるときだけで、門の無い完了では worktree を取り置き、
 *  取り置けなければ checkout を持つ(ADR 0485 決定1・2)。帰り先へ運ぶのは収束の書く先の pass(ADR 0492 決定4)。 */
export type ReleaseSettlement = boolean | { stopTip: string };

/** 未決着の task の作業が写しの上限を超えたとき、解放がどうするか(ADR 0477 決定6): `stop` は取り分の停止を立てて解放を負ったまま残し、`set_aside` は
 *  ほかの運べない作業と同じく worktree を取り置くか checkout を持つ(ADR 0485 決定1・2)。`because` は取り置きが立てる failure question が先に言う理由。 */
type OverLimitRelease = "stop" | { set_aside: true; because?: string };

/** The teardown's release of a task checkout, and its redo by the answer to an allotment stop. A work completion fetches the protected copy; the
 *  convergence's write-target pass carries its content into the ancestor branch (ADR 0492 決定4). A failure of the named place becomes the
 *  workspace's Quarantine; a host failure, the registry's stop and a board bug are thrown to the caller (`taskCheckoutRelease`). When the remote gives
 *  no answer to that fetch, the release goes on without it (ADR 0553 決定6). */
export function releaseWorkspace(
  db: Db,
  workspace: WorkspaceConfig,
  task: Task,
  now: Date,
  fetchProtected = false,
  githubAuth?: GitHubAuth,
  tokenFailure?: unknown,
  /** 完了の門と記録の tip による解放の違いは `ReleaseSettlement` を参照。 */
  completed: ReleaseSettlement = false,
  /** 盤面の家の識別子(ADR 0436 決定3)—— 名前の場所に運ぶ前に所属の印を照らす。Absent → 照らさない。 */
  homeId?: string,
  overLimit?: OverLimitRelease,
): void {
  assertTaskCheckout(workspace, task.id);
  releaseTaskCheckout(db, workspace, task, now, fetchProtected, githubAuth, tokenFailure, completed, homeId, overLimit);
}

/** 名前の場所を休止位置へ戻す。完了なら保護ブランチの写しを fetch する —— 帰り先へ運ぶのは収束の書く先の pass(ADR 0492 決定4)で、
 *  後始末は突くだけ。fetch が remote の側の失敗で落ちても、休止位置へは戻す(ADR 0553 決定6)。 */
function settleBranches(db: Db, workspace: WorkspaceConfig, task: Task, now: () => Date, fetchProtected: boolean, githubAuth: GitHubAuth | undefined, tokenFailure: unknown): void {
  workspace = withRememberedRepoCheck(db, workspace, now);
  // 完了の後始末は保護ブランチの写しを fetch する(収束が帰り先を読む写し)。token は呼び出し元が
  // `ensureWorkspaceToken` で温めてある(ADR 0093)。温められなかったときは、その
  // 失敗を fetch が落ちたのと同じ位置で投げる —— WIP は既に退避済みで、行き先は
  // 同じである。呼び出し元で投げると slot が解放されない。
  if (fetchProtected) {
    try {
      if (tokenFailure !== undefined) throw tokenFailure;
      // ADR 0351 決定3: 基準は切れないので、後始末の fetch も口を通す
      if (isRemoteBacked(workspace)) fetchProtectedCopy(db, workspace, githubAuth, { taskId: task.id, at: now() });
    } catch (err) {
      // ADR 0553 決定6: 成果はもう名前の場所に着いていて、同じ fetch を次の pickup がやり直す
      settleFailure("releaseProtectedFetch", err, loggedAs(`[teardown] task ${task.id}: could not fetch the protected branch of workspace ${workspace.name}`));
    }
  }
  parkOnProtectedBranch(db, workspace, { taskId: task.id, at: now() });
}

/** ADR 0369 決定7: 成果が名前の場所のタスクブランチに着いたら(read-only 保証を運ぶ type は残り物を記録したら、ADR 0463 決定2)`task_checkout_released` を刻む。
 *  刻んだ後に名前の場所の側の失敗で Quarantine になっても最後に checkout を消す。呼び手へ投げた失敗では消さない —— 後始末の撃ち直しが解放をやり直して消し
 *  (ADR 0433 決定2・5)、撃ち直す後始末の無い回答は `redoReleasesOverLimit` が消す。 */
function releaseTaskCheckout(
  db: Db,
  place: TaskCheckoutPlace,
  task: Task,
  now: Date,
  fetchProtected: boolean,
  githubAuth: GitHubAuth | undefined,
  tokenFailure: unknown,
  completed: ReleaseSettlement,
  homeId: string | undefined,
  overLimit: OverLimitRelease | undefined,
): void {
  const { namedPlace, path: checkout } = place;
  // ADR 0485 決定3: Quarantine の理由は人間に届く —— 失敗の本文(stage の不変条件の破れなど)が名指す task の checkout の在り処を伏せる
  const stop = {
    placeQuarantine: ({ error }: Failure) =>
      quarantineWorkspace(db, namedPlace.name, Object.assign(new Error(hideTaskCheckoutLocations(db, task.id, error instanceof Error ? error.message : String(error))), { cause: error }), now),
  };
  // 決着より前に消す: 決着の失敗を覆わず、消せなければ何も書かずに投げて後始末の再実行が消し直す
  releaseReadCheckouts(db, task.id);
  // ADR 0436 決定3・4: 名前の場所へ運ぶ(タスクブランチ)前に印を照らす —— 別の家の印なら運ばずにその workspace の Quarantine。
  // 運ぶのは受理の後の積み残しの解放がやり直す(ADR 0369 決定6)
  try {
    if (homeId !== undefined) namedPlaceDiskStep(namedPlace.path, () => claimBelongingMark(namedPlace.path, homeId));
  } catch (err) {
    settleFailure("taskCheckoutRelease", err, stop);
    return;
  }
  const released = taskCheckoutWasReleased(db, task.id, checkout);
  if (!released) {
    try {
      if (!bringTaskCheckout(db, place, task, now, completed, "during the session", overLimit)) return;
    } catch (err) {
      settleFailure("taskCheckoutRelease", err, stop);
      return;
    }
  }
  try {
    // ADR 0064 決定5 / ADR 0356 決定4: 基準は名前の場所だけが持ち、task の checkout の ref の移動は読まない。HEAD も比べる ——
    // 盤面は名前の場所の HEAD を動かさない(ADR 0356 決定1)ので、session の間の HEAD の移動は人間の書き込み(ADR 0351)
    // ADR 0373 決定12: 退避の行は書いた値で畳まれている(`writeBoardRefs`)—— タスクブランチも除かずに比べる
    compareAndFoldBaseline(db, namedPlace, "during the session", now);
    settleBranches(db, namedPlace, task, () => now, fetchProtected, githubAuth, tokenFailure);
  } catch (err) {
    settleFailure("taskCheckoutRelease", err, stop);
  }
  removeReleasedTaskCheckout(db, task.id, now, { workspace: namedPlace, stop });
}

type ReleasedCheckout = { boardRefs: readonly BoardRef[]; lost: EventRowOf<"task_branch_lost"> };
type ReleasedCleanup = { workspace: WorkspaceConfig; stop?: { placeQuarantine: (failure: Failure) => void } };

/** ADR 0485 決定1・2: 解放後に失われたブランチの写しも、記録に入ってから消す。名前の場所に届かなければ次の掃除がやり直す。 */
export function removeReleasedTaskCheckout(db: Db, taskId: string, now: Date, cleanup?: ReleasedCleanup): void {
  const everLost = latestEventOfTask(db, taskId, "task_branch_lost") !== undefined;
  let released = latestEventOfTask(db, taskId, "task_checkout_released");
  while (released) {
    if (existsSync(released.payload.path)) cleanReleasedCheckout(db, taskId, released, now, cleanup);
    if (!everLost) break;
    released = latestEventOfTask(db, taskId, "task_checkout_released", released.id);
  }
}

// ADR 0506 決定7: 後の session が開いても、解放した checkout の起点と鍵は元の pickup のもの。
function cleanReleasedCheckout(
  db: Db,
  taskId: string,
  released: EventRowOf<"task_checkout_released">,
  now: Date,
  cleanup?: ReleasedCleanup,
): void {
  const checkout = released.payload.path;
  const opened = latestEventOfTask(db, taskId, "task_checkout_opened", released.id);
  if (!opened || opened.payload.path !== checkout) return;
  const pickup = checkoutPickup(db, taskId, checkout);
  if (pickup !== undefined && holdsCheckout(db, taskId, pickup)) return;
  // ADR 0506 決定7: 記録から欠けうるのは、解放の後に最初に失われたブランチに着いていた作業だけ —— 失われたまま解放した checkout は、解放の中で全部取り置いた
  const lost = taskBranchLostInForce(db, taskId, released.id) ? undefined
    : listEventsOfKinds(db, ["task_branch_lost"], { after: released.id }).find(({ task_id }) => task_id === taskId);
  if (lost) {
    if (!cleanup || pickup === undefined) return;
    // ADR 0485 決定2: 削除だけ落ちた取り置きと、人間が手放した checkout を運び直さない。
    const recorded = listEvents(db, taskId).some(({ id, payload }) =>
      (payload.kind === "task_checkout_beyond_branch_kept" && payload.pickup === pickup && id > lost.id) ||
      (payload.kind === "task_checkout_unheld" && payload.pickup === pickup));
    const task = getTask(db, taskId)!;
    if (!recorded && !carriesReadOnly(task.type)) {
      const namedPlace = taskNamedPlace(db, task, cleanup.workspace);
      const place = { ...namedPlace, path: checkout, namedPlace, reads: [] };
      try {
        bringTaskCheckout(db, place, task, now, false, "out of band", "stop", { boardRefs: opened.payload.board_refs ?? [], lost });
      } catch (err) {
        if (!cleanup.stop) throw err;
        settleFailure("taskCheckoutRelease", err, cleanup.stop);
        return;
      }
      if (holdsCheckout(db, taskId, pickup)) return;
    }
  }
  removeBoardCheckout(checkout, CHECKOUT_LAYOUT.task.parents);
}

/** この session の読み専用の checkout を消す(冪等)。issue #3105 の spec: 記録の価値の無い派生物なので、決着が落ちて task の checkout を
 *  唯一の写しとして残す解放(ADR 0356 決定2)でも、解放を飛ばす後始末(ADR 0363 決定4)でも消す。 */
export function releaseReadCheckouts(db: Db, taskId: string): void {
  for (const read of sessionReadCheckouts(db, taskId)) removeBoardCheckout(read.path, CHECKOUT_LAYOUT.read.parents);
  const real = sessionRealEnvironmentCheckout(db, taskId);
  if (real) removeBoardCheckout(real.path, CHECKOUT_LAYOUT.realEnvironment.parents);
}

/** 外への書き込み(ref・event・`done`)の後に作業台を消す —— 投げない(ADR 0401 決定1 の (3): 書いた後の拒否は出口を名指せない)。
 *  消せなければ(作業台自身でも、空になった親の rmdir でも)残ったものはそのままに、済んだことを言う文 `settled` に在り処と原因を足した文を返す。
 *  削除は途中で止まりうるので、人間の作業を残したとは言わない。 */
function removeWrittenWorkbench(path: string, settled: string): string | undefined {
  try {
    removeBoardCheckout(path, CHECKOUT_LAYOUT.workbench.parents);
    return undefined;
  } catch (err) {
    return settleFailure("writtenWorkbenchRemoval", err, {
      sayWhatIsLeft: ({ error }) => `${settled} The board could not remove the workbench at ${path} (${error instanceof Error ? error.message : String(error)}); remove what is left of it by hand.`,
    });
  }
}

/** 盤面が作った checkout を消し、`parents` 段までの空になった親も消す。同じ task の残した checkout が並ぶ親は残す。 */
function removeBoardCheckout(path: string, parents: number): void {
  removeTree(path, { maxRetries: 3 });
  for (let dir = dirname(path), i = 0; i < parents; i++, dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch (err) {
      if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
  }
}

/** ADR 0369 決定1〜3: workspace の Quarantine の受理の検査が、着け先が `place` の済まなかった解放の「運ぶ」だけをやり直す。後の段は
 *  撃たない —— session の間の ref の比較はやり直さず、merge back は受理がこの後にやり直し、checkout はその後で消す。名前の場所の
 *  事情の失敗は呼び手へ投げる —— Quarantine は既に開いていて、登録し直すと理由が消える。運べない作業は後始末と同じく
 *  worktree を取り置くか盤面が持つ(ADR 0485 決定1・2)。決着(完了か、①で止めた完了か —— ADR 0483 決定1)は `completed` が後始末と同じく記録から導く。
 *  ADR 0481 決定4: merge back 後の `task/<id>` と checkout の HEAD が分かれていれば、後始末と同じく取り置く —— 鍵は解放を負う session の pickup。 */
export function redoOwedReleases(
  db: Db,
  place: WorkspaceConfig,
  defaultWorkspaceName: string | undefined,
  now: Date,
  completed: (task: Task) => ReleaseSettlement,
): void {
  for (const task of tasksOwingReleaseOn(db, place.name, defaultWorkspaceName, releaseMayCarry(db, () => place))) {
    bringTaskCheckout(db, taskRunPlaceForBoard(db, task, () => place), task, now, completed(task), "out of band");
  }
}

/** ADR 0369 決定7: 着け先が `name` の、解放済みで disk に残る各 session の checkout を消す —— 消せずに投げても、次の回答が消し直す。記録が今の宣言と
 *  食い違う task の、記録に入っていない作業は `place` へ運び直さず、その checkout を残す(ADR 0435 決定1)。 */
export function removeReleasedTaskCheckoutsOn(db: Db, place: WorkspaceConfig, defaultWorkspaceName: string | undefined, now: Date): void {
  const carriesRelease = releaseMayCarry(db, () => place);
  for (const task of tasksReleasedOn(db, place.name, defaultWorkspaceName)) {
    removeReleasedTaskCheckout(db, task.id, now, carriesRelease(task, place.name) ? { workspace: place } : undefined);
  }
}

/** ADR 0481 決定4: 名前の場所が先なら HEAD の上の変更を書かず、HEAD まで進めればすべての起点を表せるときだけ運ぶ。運べない作業は
 *  取り置き(`keepBeyondBranch`)、`task/<id>` は名前の場所の値のまま返す。ADR 0491 決定1〜4: `task/<id>` を進める枝は、書く値(HEAD か WIP)を
 *  名前の場所に入れた後、書く前に1回だけ完了の門と同じ判定に掛け、当たれば同じく取り置く。`keepAll` があれば、運べるかを判じずに取り置く。 */
function releaseTip(db: Db, place: TaskCheckoutPlace, task: Task, namedTip: string, now: Date, keepAll?: { because?: KeepCause }): ReleasedTipAndBases {
  // ADR 0485 決定2: 持った後で解放が止まっても、人間の答えまで運び直さない。
  const original = keepAll?.because?.offBranch?.afterRelease;
  const pickup = checkoutPickup(db, task.id, place.path);
  if (pickup !== undefined && holdsCheckout(db, task.id, pickup)) return { tip: namedTip, bases: worktreeBases(namedTip) };
  const checkout = untrustedTaskCheckout(place);
  const subject = subjectOf(checkout);
  const { namedPlace } = place;
  const onCopy = onTipCopy(place.path);
  const branch = taskBranch(task.id);
  const ref = `refs/heads/${branch}`;
  // ADR 0485 決定1: 盤面が checkout に書いた ref を起点から外すのは、値を記録が持つから —— 名前の場所から失われた値は外さない
  const boardRefs = (original?.boardRefs ?? latestPickupBoardRefs(db, task.id)).filter(({ value }) => {
    try {
      return !keepAll?.because?.offBranch || knownPresence(namedPlace, value);
    } catch (err) {
      // 扉の文に畳まれた host の失敗を取り出す(ADR 0433 決定5)
      throw hostFailure((err as Error).cause) ?? err;
    }
  });
  return withVerifiedUntrustedTip(checkout, { headForBranch: branch }, (read) => {
    // ADR 0423 決定3: 名前の場所の履歴は名前の場所の object だけで辿る —— 要るときに1度だけ組む
    let namedObjects: Set<string> | undefined;
    const reached = (sha: string) =>
      sha === namedTip || (namedObjects ??= new Set(namedTip ? gitWithoutHistoryOverrides(namedPlace.path, "rev-list", "--objects", "--no-object-names", namedTip).split("\n") : [])).has(sha);
    const keep = (because?: KeepCause) => keepBeyondBranch(db, place, task, namedTip, read, reached, boardRefs, now, because);
    if (keepAll || read.origins!.head.sha === undefined) return keep(keepAll?.because);
    const { tip: head, verified } = read;
    let items = read.beyondBranch!;
    const canAdvance = !namedTip || namedTip === head || onCopy(() => missingIn(verified, [namedTip])).size === 0;
    if (!canAdvance) {
      // ADR 0423 決定3: この履歴は名前の場所の object だけで辿れる。
      const knownHead = resolvedCommit(namedPlace, head, gitWithoutHistoryOverrides);
      // HEAD が名前の場所に無いときも、記録の祖先の破損とは区別する。
      if (knownHead === undefined) gitWithoutHistoryOverrides(namedPlace.path, "rev-list", "--quiet", namedTip);
      if (knownHead !== head || !isAncestor(namedPlace, head, namedTip, gitWithoutHistoryOverrides)) {
        const onTaskBranch = read.origins!.refs.get(ref) === head && items.every(({ kind }) => kind === "linked_worktree");
        return keep(onTaskBranch ? { onBranch: false, checkHistory: true } : undefined);
      }
      const otherOrigin = (item: BeyondBranchItem) => item.kind === "ref" || item.kind === "stash";
      items = items.filter((item) => !otherOrigin(item) || !reached(item.sha));
    }
    if (items.length > 0) return keep();
    // ADR 0494 決定1・3: 記録が持てない入れ子の repo —— stage が外したものを取り、下で作業を丸ごと取り置く
    const nestedUnreadable = "the board could not read the nested repositories in the task checkout";
    // 結果は捨てる: stage の前の読みは、読めない・時間上限を worktree の取り置きへ下げるため(ADR 0485 決定1)
    uncarryable(nestedUnreadable, () => unrecordableNestedRepos(place, read, onCopy));
    let nested: string[] = [];
    if (canAdvance) {
      // ADR 0417 決定4: 運ぶ HEAD の閉包に他の task の commit があれば `task/<id>` を書かない。
      const refuse = (branches: string[]): never => {
        throw new UncarryableCheckoutError(`the tip of the task checkout contains commits of ${branches.join(", ")}, so the board did not write refs/heads/${branch} from it — the board carries a task's work itself.`);
      };
      receiveWorkerTip(db, place, task, namedTip, { range: "every task", refuse }, read);
    } else {
      // ADR 0398 決定1: ref が進んでいても、checkout を消す前に共通の閉包が名前の場所で読めることを確かめる。
      ensureCarriedWhole(namedPlace, subject, { own: verified, tip: head, description: "the task checkout HEAD" });
    }
    const input = withBoardViewExcludes(db, place, task.id, read, verifiedTipBases(read), onCopy);
    const headTree = onCopy(() => workerRepoGit(verified, "rev-parse", "--verify", `${head}^{tree}`));
    const candidate = boardWriteTree(place.path, input, (tree, repo, repos): string | undefined => {
      nested = uncarryable(nestedUnreadable, () => withoutLinkedWorktrees(place, repos));
      if (!canAdvance) {
        // ADR 0481 決定4: ref を書いた後に止まった解放は、同じ HEAD と tree の WIP をもう積まない。
        if (tree !== headTree) {
          const [parents, recordedTree, recordedSubject] = gitWithoutHistoryOverrides(namedPlace.path, "show", "-s", "--encoding=UTF-8", "--format=%P%n%T%n%s", namedTip).split("\n");
          const marker = wipMarker(task);
          if (parents === head && recordedTree === tree && (recordedSubject === marker || recordedSubject?.startsWith(`${marker} — `))) {
            const commit = gitTextWithoutHistoryOverrides(namedPlace.path, "cat-file", "commit", namedTip);
            if (gitWithInput(commit, namedPlace.path, "hash-object", "-t", "commit", "--stdin") !== namedTip) {
              throw new NamedPlaceFetchError(`workspace ${namedPlace.name}: the WIP commit ${namedTip} does not hash to its name`);
            }
            if (onCopy(() => missingIn(verified, [tree])).size > 0) {
              ensureCarriedWhole(namedPlace, subject, { own: repo, tip: tree, staged: true, description: "the WIP tree" });
            }
            return namedTip;
          }
        }
        gitWithoutHistoryOverrides(namedPlace.path, "ls-tree", "-r", "--format=%(objectname)", namedTip);
        // HEAD が名前の場所より手前で worktree に変更がある —— 取り置く(巻き戻しの WIP を作らない)
        return tree === headTree ? namedTip : undefined;
      }
      if (tree === headTree) return head;
      const wip = commitStagedTree(repo, tree, head, wipSubject(task));
      // ADR 0481 決定4 の Status 追記(#4497): 取り置きと同じ厳しい検査 —— 落第と時間上限は運べない作業(門の無い完了でも「読めない」観測にしない)
      uncarryable(`the board did not carry the worktree's uncommitted changes onto ${branch}`, () =>
        indexStrictly(untrustedRead(checkout), repo, verified, [wip], [head]),
      );
      // ADR 0388 決定1 / ADR 0367 Status 追記: staging repo の自前の store で確かめの対象を数える。
      carryIntoNamed(namedPlace, subject, { source: repo, ref: "HEAD", own: repo, tip: wip, staged: true, description: "the WIP commit" });
      return wip;
    }, read.budget.forThrowaway(), onCopy);
    const refused = candidate === undefined || candidate === namedTip ? undefined : releaseRefusedWork(db, namedPlace, task, now, candidate);
    // ADR 0494 決定3: 入れ子の repo があれば task/<id> を動かさず作業を丸ごと取り置く —— view は入れ子を外すので、tree が HEAD と同じに見える
    // 枝でも中身は checkout にしか無い。書く候補があれば作業はブランチの上にある
    if (nested.length > 0) return keep({ onBranch: candidate !== undefined, refused });
    // ADR 0511 決定2: 運ぶ WIP の親は HEAD —— 書き手は linked worktree を stage しない
    if (candidate !== undefined && !refused) return { tip: candidate, bases: { fromCheckout: () => input.worktrees } };
    return keep(refused && { onBranch: true, refused });
  }, boardRefs);
}

/** 門の無い解放の `task/<id>` の値と、その経路で分かる base(ADR 0511 決定2)。 */
type ReleasedTipAndBases = { tip: string; bases: RouteBases };

/** 解放の経路で分かる base を、比較の入力の `worktrees` の形で隠れた宣言の検査へ運ぶ(ADR 0540 決定5 / ADR 0511 決定2・3)。
 *  ADR 0499 決定5: 名指しの読みは解放の本体の結果を変えないので、どれも検査の中で読む。
 *  - `fromCheckout`: 1段目の取り置きか運ぶ経路が、checkout から読んで種にした worktree と base(読めなければ投げる)—— 本体の base はどちらも
 *    HEAD なので、並んでも1つで足りる。
 *  - `whenNothingKept`: 記録に取り置きが無いときの base(無ければ前者)。 */
type RouteBases = { fromCheckout: () => ComparisonBases["worktrees"]; whenNothingKept?: ComparisonBases["worktrees"] };

const SEPARATE_STAGES_REASON = "the release record may hold work from separate stages of this release, so the board did not check the task checkout for hidden .gitignore files";

/** 隠れた宣言の検査の base。ADR 0511 決定3: 段(1段目・2段目の取り置きと、運んだ WIP)は今ある ref でなく解放の記録から判じる。2段目の取り置きが
 *  1段目の取り置きか運んだ WIP と並べば投げる —— 検査は走らず理由を残す(ADR 0499 決定5)。2段目だけならその段の base、ほかは経路の base ——
 *  1段目の取り置きと運んだ WIP の base はどちらも checkout の HEAD なので、並んでも運んだかを判じない。 */
function releaseBases(named: WorkspaceConfig, taskId: string, tip: string, kept: { pickup: number; refs: readonly KeptRef[] } | undefined, route: RouteBases): ComparisonBases["worktrees"] {
  const kinds = new Map((kept?.refs ?? []).map(({ ref, sha }) => [keptRefKind(taskId, kept!.pickup, ref), sha]));
  const stages = new Set([...kinds.keys()].map(keptRefStage));
  if (stages.size > 1) throw new Error(SEPARATE_STAGES_REASON);
  if (stages.has("second")) {
    const bases = secondStageBases(named, kinds.get("worktree"), kinds.get("worktree_nested"));
    // ADR 0511 決定3: 親が今の tip でなければ、2段目の後に運んだ。tip が無ければ親は fork 元で、運んだ段は無い
    if (tip && bases[0]!.head !== tip) throw new Error(SEPARATE_STAGES_REASON);
    return bases;
  }
  return (stages.size === 0 ? route.whenNothingKept : undefined) ?? route.fromCheckout();
}

function releaseRefusedWork(db: Db, named: WorkspaceConfig, task: Task, now: Date, tip: string): RefusedWork | undefined {
  const judged = tryRead("releaseForkSource", () => refusedEntries(db, named, task, () => now, tip));
  // 解けない fork 元は取れない始点として取り置く(fail-closed、#4567)—— 名前の場所を止めず、tree で当たる形も名指す
  if (!judged.ok) return { kind: "unresolved_start", reason: (judged.reason as Error).message, entries: unhideableEntries(named, tip) };
  return judged.value.refusal && judged.value.refused;
}

/** ADR 0491 決定3: 取り置きが決まった tip は差分を判じ直さず、始点の無い履歴だけを名指す。 */
function orphanedTaskBranch(db: Db, named: WorkspaceConfig, task: Task, now: Date, tip: string): RefusedWork | undefined {
  if (resolverValuesOf(db, task.id)) return;
  const diff = tryRead("releaseForkSource", () => taskDiff(db, named, task, () => now, tip));
  return diff.ok && diff.value.start === undefined ? noSharedHistoryWork(diff.value.forkSource, unhideableEntries(named, tip)) : undefined;
}

/** ADR 0481 決定4・5: 門の無い解放で運べないブランチ外の作業を取り置く —— `task/<id>` は名前の場所の値 `namedTip` のまま、`namedTip` から
 *  辿れない(`reached` が偽の)起点と、本体と checkout の中の linked worktree の worktree の WIP(各自の HEAD が親、orphan は親が無い)を、
 *  名前の場所の `refs/board/kept/<task>/<pickup>/<n>` に盤面の ref の口で書き、event と取り置きの question を同じ transaction で書く。
 *  取り置き済みかは event で判じ、この段の ref(番号付きと入れ子の worktree の項目)があって event が無いやり直しは読み直さずに event と question
 *  だけを補う —— タスクブランチがその後に失われていれば、取り置きに無い起点を次の番号に足す(ADR 0506 決定7)。ADR 0506 決定1〜3: 2段目の ref だけがあれば自分の起点を取り置き、event と question は2段目の ref も本文から言えることで名指す。
 *  作業は名前の場所へ入れる前に厳しい index の検査に掛け、時間上限と落第は worktree の取り置きへ下げる(ADR 0485 決定1)。写しの上限超過は型のまま投げる(ADR 0477 決定6)。何も取り置くものが
 *  無ければ何も書かない。返すのは `task/<id>` の値と、この経路で分かる base(ADR 0511 決定3)。 */
function keepBeyondBranch(
  db: Db,
  place: TaskCheckoutPlace,
  task: Task,
  namedTip: string,
  read: VerifiedTip,
  reached: (sha: string) => boolean,
  boardRefs: readonly BoardRef[],
  now: Date,
  because?: KeepCause,
): ReleasedTipAndBases {
  const { namedPlace, path: checkout } = place;
  const origins = read.origins!;
  const pickup = checkoutPickup(db, task.id, checkout)!;
  // ADR 0511 決定2: この段が種にした base —— 取り置き済みのやり直しは checkout を読み直す
  let seededBases: BaseWorktree[] | undefined;
  const bases: RouteBases = { fromCheckout: () => seededBases ?? firstStageBases(origins, withCheckoutPaths(checkout, linkedWorktrees(place, origins).inside)) };
  if (keptWhole(db, task.id, pickup, because?.offBranch)) return { tip: namedTip, bases };
  const prefix = `${keptWorkRefPrefix(task.id)}${pickup}/`;
  const nestedRef = keptNestedWorktreeRef(task.id, pickup);
  const branch = taskBranch(task.id);
  const roots = unreachedOrigins(origins, reached, boardRefs);
  const keptFailurePrefix = `the board could not keep the work beyond ${branch}`;
  const { inside, outside } = uncarryable(keptFailurePrefix, () => linkedWorktrees(place, origins));
  const worktrees = withCheckoutPaths(checkout, inside);
  seededBases = firstStageBases(origins, worktrees);
  const linkedHeads = new Set(origins.worktrees.map(({ head }) => head.sha));
  const scopedRoots: Omit<WrittenKeptRef, "ref">[] = roots.map(({ sha, holds, worktree }) => {
    if (origins.worktrees.length === 0) return { sha, holds };
    // Shared refs are listed by the main repo too. Scope a checked-out tip to each worktree that actually uses it.
    const linked = worktrees.filter(({ name, head }) => name === worktree || head === sha).map(({ path }) => path);
    const main = sha === origins.head.sha || (worktree === undefined && !linkedHeads.has(sha));
    return { sha, holds, worktree_paths: main ? ["", ...linked] : linked };
  });
  const listed = pickupKeptRefs(namedPlace, task.id, pickup);
  const existing = listed.filter(({ kind }) => keptRefStage(kind) === "first");
  // ADR 0506 決定5: 2段目の ref がどの worktree の中身かは、linked worktree があれば分からない
  const secondStage = namedByTheOtherStage(namedPlace, listed.filter(({ kind }) => keptRefStage(kind) === "second"), origins.worktrees.length === 0);
  let refs: KeptRef[];
  let added: WrittenKeptRef[];
  let nestedRepos: string[] = [];
  const carryKept = (staged: WrittenKeptRef[]) => {
    // shortcut: 取り置きの ref ごとに閉包の全部を名前の場所で確かめる —— ref が多く履歴が長い checkout が出れば1回に束ねる
    for (const { ref, sha, holds } of staged) {
      carryIntoNamed(namedPlace, subjectOf(untrustedTaskCheckout(place)), { source: read.verified, ref, own: read.verified, tip: sha, description: `the kept ${holds}`, anyObjectType: true });
    }
    return staged;
  };
  if (existing.length > 0) {
    // ADR 0481 決定4: ref を書いた後に止まった解放 —— 名前の場所の ref から補う。番号は起点の順、その後ろは WIP。入れ子の worktree の項目の
    // path は盤面が書いた commit の本文
    refs = existing.map(({ ref, sha: value, kind }) => {
      if (kind === "nested") {
        nestedRepos = keptCommitBody(namedPlace, value);
        return { ref, sha: value, holds: nestedWorktreeHolds(nestedRepos), ...(origins.worktrees.length > 0 && { worktree_paths: nestedWorktreePaths(nestedRepos, worktrees) }) };
      }
      const root = scopedRoots[Number(ref.slice(prefix.length))];
      if (root?.sha === value) return { ref, ...root };
      // ADR 0506 決定4・5: 起点の値が今の観測と合わない ref は名札を持たず(決定4)、checkout の中に linked worktree があれば位置も分からない(決定5)
      return { ref, sha: value, ...(origins.worktrees.length > 0 && { worktree_paths: inside.length === 0 ? [""] : null }) };
    });
    // ADR 0506 決定7: ブランチが失われる前の取り置きは、`task/<id>` から辿れた起点を取っていない
    const missing = because?.offBranch?.lostAt ? scopedRoots.filter(({ sha }) => !existing.some((kept) => kept.sha === sha)) : [];
    const next = Math.max(-1, ...existing.flatMap(({ ref, kind }) => (kind === "numbered" ? [Number(ref.slice(prefix.length))] : []))) + 1;
    added = missing.length === 0 ? [] : uncarryable(keptFailurePrefix, () => {
      const staged = missing.map((root, n) => ({ ...root, ref: `${prefix}${next + n}` }));
      indexStrictly(untrustedRead(untrustedTaskCheckout(place)), read.own, read.verified, staged.map(({ sha }) => sha), [read.tip]);
      onTipCopy(place.path)(() => staged.forEach(({ ref, sha }) => workerRepoGit(read.verified, "update-ref", ref, sha)));
      return carryKept(staged);
    });
    refs.push(...added);
  } else {
    added = uncarryable(keptFailurePrefix, () => {
      // ADR 0494 決定3: ほかの理由の取り置きにも入れ子の worktree を足す
      const { refs: staged, nestedRepos: repos } = stageKept(db, place, task, read, origins, scopedRoots, worktrees, seededBases, prefix, nestedRef);
      nestedRepos = repos;
      return carryKept(staged);
    });
    refs = added;
  }
  // ADR 0506 決定1: 2段目の ref が残っていれば、1段目に取り置くものが無くても event と question で名指す
  if (refs.length === 0 && secondStage.refs.length === 0 && outside.length === 0) return { tip: namedTip, bases };
  // ADR 0491 決定3 の Status 追記: 記録と繋がらない task branch は、取り置くために objects を引いてから始点を判じる。
  const orphan = because?.checkHistory ? orphanedTaskBranch(db, namedPlace, task, now, read.tip) : undefined;
  const refused = because?.refused ?? orphan;
  const items = because?.onBranch ? [] : beyondBranch(origins, reached, { boardRefs, headOn: (head) => head.sha === namedTip })
    .filter((item) => !orphan || (item.kind !== "head" && !(item.kind === "ref" && item.ref === `refs/heads/${branch}`)));
  const linkedNames = new Set(items.flatMap((item) => item.kind === "linked_worktree" ? [item.name] : []));
  const recoveredLinks = secondStage.linkedNames.filter((name) => !linkedNames.has(name)).map((name) => ({ kind: "linked_worktree" as const, name }));
  if (added.length > 0) writeKeptRefs(db, namedPlace, added.map(({ ref, sha }) => [ref, sha] as const), task.id, now);
  const allRefs = [...refs, ...secondStage.refs];
  // ADR 0494 決定1・3: 指し先の読めない linked worktree の dir の中身は、入れ子の worktree の項目が持つ —— 読まなかったとは言わない
  const held = outside.length === 0 || nestedRepos.length === 0
    ? new Set<string>()
    : uncarryable(keptFailurePrefix, () => {
      const read = untrustedRead(untrustedTaskCheckout(place));
      try {
        return new Set(nestedRepos.map((path) => gitfileTarget(place, read, path)));
      } catch (cause) {
        throw asUntrustedFailure(read, cause);
      }
    });
  const unread = outside.filter(({ name }) => !held.has(linkedWorktreeGitDir(place, name)));
  const said = `The board released the task checkout of task ${task.id}`;
  const beyondFacts = items.map((item) => `- ${beyondBranchWording(item, branch).fact}`).join("\n");
  const beyondAlso = refused && beyondFacts ? `\n\nThe checkout also had work beyond ${branch}:\n${beyondFacts}` : "";
  // ADR 0491 決定5: 門が拒む作業はブランチ外の作業ではない。ADR 0494 決定3: 入れ子の repo だけが理由なら、どちらとも別の言い方
  const keptBeyond = `work kept beyond the task branch of task ${task.id}`;
  const [title, reason] = because?.offBranch
    ? [keptBeyond, `${because.offBranch.said}\n\n${said} without carrying its work onto its task branch ${branch}.`]
    : refused
    ? [`work the completion gate refuses, kept off the task branch of task ${task.id}`,
      `${said} without carrying its work onto its task branch ${branch}, because the completion gate refuses it:\n${refusedWorkFacts(refused).map((fact) => `- ${fact}`).join("\n")}`]
    : items.length === 0 && nestedRepos.length > 0
    ? [`work with nested repositories, kept off the task branch of task ${task.id}`, `${said} without carrying its work onto its task branch ${branch}, because ${NESTED_REPOSITORIES_FACT}.`]
    : [keptBeyond, `${said} with work beyond its task branch ${branch}:\n${beyondFacts}`];
  const nestedAlso = nestedRepos.length > 0 && (because?.offBranch || refused || items.length > 0) ? `\n\nAlso, ${NESTED_REPOSITORIES_FACT}.` : "";
  db.transaction(() => {
    appendEvent(db, {
      taskId: task.id,
      actorId: BOARD_ACTOR_ID,
      origin: "board",
      payload: { kind: "task_checkout_beyond_branch_kept", path: checkout, pickup, items: [...items, ...recoveredLinks], ...(refused && { refused }), ...(nestedRepos.length > 0 && { nested_repos: nestedRepos }), ...(secondStage.worktreeExcluded.length > 0 && { excluded: secondStage.worktreeExcluded }), refs: allRefs, outside_worktrees: outside },
      at: now,
    });
    raiseKeptWorkQuestion(
      db,
      getTask(db, task.id)!,
      pickup,
      title,
      reason + beyondAlso + nestedAlso +
        (allRefs.length === 0 ? "" : `\n\nThat work is not on ${branch}: the board kept it in workspace ${namedPlace.name}, never pushed and never deleted:\n${allRefs.map(keptRefLine).join("\n")}`) +
        (secondStage.refs.some(({ holds }) => holds === RECORDED_PARENT_WORKTREE_HOLDS) ? `\n\n${KEPT_WORKTREE_IGNORE_RULE}` : "") +
        // 一覧は全部の ref —— 除いた path が無いのは2段目の worktree の項目だと名指す
        excludedFrom(keptWorktreeRef(task.id, pickup), secondStage.worktreeExcluded) +
        // ADR 0485 決定3: 指し先は checkout の在り処 —— 名前だけを言う
        (unread.length === 0 ? "" : `\n\nThe board did not read these linked worktrees (missing, or outside the task checkout):\n${unread.map(({ name }) => `- ${name}`).join("\n")}`),
      now,
    );
  })();
  return { tip: namedTip, bases };
}

/** ADR 0511 決定2: 1段目が種にした base —— 本体は HEAD(生まれていなければ無し)、checkout の中の linked worktree は各自の head。 */
const firstStageBases = (origins: CheckoutOrigins, worktrees: { path: string; head: string | undefined }[]): BaseWorktree[] =>
  [{ path: "", head: origins.head.sha }, ...worktrees.map(({ path, head }) => ({ path, head }))];

/** checkout の中の linked worktree に、checkout からの相対の path を付ける。 */
function withCheckoutPaths(checkout: string, inside: LinkedWorktree[]): (LinkedWorktree & { path: string })[] {
  const root = inside.length > 0 ? safeRealpath(checkout) : checkout;
  return inside.map((worktree) => ({ ...worktree, path: relative(root, safeRealpath(worktree.dir)) }));
}

/** ADR 0511 決定2・3 / ADR 0509 決定1: 2段目の取り置きが種にした worktree と base —— 本体も、gitfile で見分けた linked worktree も、記録の
 *  worktree の commit の親(`keepWorktree` が使った記録の親)。読めなければ投げる。 */
function secondStageBases(named: WorkspaceConfig, worktree: string | undefined, nested: string | undefined): BaseWorktree[] {
  if (!worktree) throw new Error("the release record has no kept worktree of the second stage to read its base from");
  const head = gitWithoutHistoryOverrides(named.path, "rev-parse", "--verify", `${worktree}^1`);
  return [{ path: "", head }, ...(nested ? keptNestedWorktreeBody(named, nested).linked : []).map(({ path }) => ({ path, head }))];
}

/** ADR 0485 決定1: 運べない段で落ちた理由を、worktree の取り置きの question に渡す。 */
function uncarryable<T>(what: string, step: () => T): T {
  try {
    return step();
  } catch (err) {
    return settleFailure("uncarryableWork", err, {
      uncarryable: ({ cause }) => {
        throw new UncarryableCheckoutError(`${what}: ${(cause as Error).message}`, { cause });
      },
    });
  }
}

/** 取り置きの question の ref の行 —— 名札が無ければ ref と値だけ(ADR 0506 決定3)。 */
const keptRefLine = ({ ref, sha, holds }: KeptRef): string => `- ${ref} at ${sha}${holds ? `: ${holds}` : ""}`;

/** ADR 0485 決定1: worktree だけの取り置きの項目 `subject` が除いた path を言う段落 —— 無ければ空。 */
const excludedFrom = (subject: string, excluded: string[]): string =>
  excluded.length === 0 ? "" : `\n\nThese paths are not in ${subject} (${EXCLUDED_FROM_WORKTREE}):\n${excluded.map((path) => `- ${displayWorktreePath(path)}`).join("\n")}`;

/** 書いた段が自分の ref に付ける名札は必ずある —— 名札が無いのは自分の段が書いていない ref だけ(ADR 0506 決定3・4)。 */
type WrittenKeptRef = KeptRef & { holds: string };

/** 名前の場所の、pickup の prefix の下の ref と、名前から読んだ種類(ADR 0506 決定1)。 */
type ListedKeptRef = { ref: string; sha: string; kind: KeptRefKind };
export const pickupKeptRefs = (named: WorkspaceConfig, taskId: string, pickup: number): ListedKeptRef[] =>
  listKeptRefs(named, `${keptWorkRefPrefix(taskId)}${pickup}/`).map(({ ref, value }) => ({ ref, sha: value, kind: keptRefKind(taskId, pickup, ref) }));

/** ADR 0506 決定3・5: 自分の段が書いていない ref を、名前と盤面が書いた commit の本文から言えることだけで名指す —— 番号付きの ref は worker の commit
 *  を含みうるので本文を読まず、名札を持たない。`placeKnown` でなければ(linked worktree がある、または有無が分からない)どの worktree の中身かは
 *  分からない(`worktree_paths: null`)。`worktreeExcluded` は2段目の worktree の項目が除いた path。 */
function namedByTheOtherStage(named: WorkspaceConfig, listed: ListedKeptRef[], placeKnown: boolean): { refs: KeptRef[]; worktreeExcluded: string[]; linkedNames: string[] } {
  const worktreeExcluded: string[] = [];
  const linkedNames = new Set<string>();
  const refs = listed.map(({ ref, sha, kind }): KeptRef => {
    if (kind === "numbered") return { ref, sha };
    if (kind === "worktree") {
      const { holds, excluded } = keptWorktreeRecord(named, sha);
      worktreeExcluded.push(...excluded);
      return { ref, sha, holds };
    }
    const { repos, linked } = keptNestedWorktreeBody(named, sha);
    for (const { name } of linked) linkedNames.add(name);
    return { ref, sha, holds: nestedWorktreeHolds(repos, linked) };
  });
  return { refs: placeKnown && linkedNames.size === 0 ? refs : refs.map((ref) => ({ ...ref, worktree_paths: null })), worktreeExcluded, linkedNames: [...linkedNames] };
}

/** ADR 0509 決定1・4: ref の commit と event の名札は、記録の親を使う ignore 規則を説明できる版を示す。 */
export const RECORDED_PARENT_WORKTREE_HOLDS = "the last state of the task checkout's worktree, with no history";
export const KEPT_WORKTREE_IGNORE_RULE = "The kept worktree applies its ignore rules only to files that the recorded parent does not track.";
const LEGACY_WORKTREE_HOLDS = "the last state of the task checkout's worktree, regular files only, with no history";

/** ADR 0506 決定3: 止まった解放が書いた除外 path と、盤面の commit の subject から言える版だけを読む。 */
export function keptWorktreeRecord(named: WorkspaceConfig, sha: string): { holds: string; excluded: string[] } {
  const message = gitWithoutHistoryOverrides(named.path, "show", "-s", "--format=%s%n%b", sha);
  const newline = message.indexOf("\n");
  const holds = message.slice(0, newline).startsWith(`${RECORDED_PARENT_WORKTREE_HOLDS} — task `) ? RECORDED_PARENT_WORKTREE_HOLDS : LEGACY_WORKTREE_HOLDS;
  return { holds, excluded: keptRecordJson(named, sha, message.slice(newline + 1)) };
}

/** 盤面が書いた取り置きの commit の本文 —— JSON でなければ、ref が名前の場所で別の commit に置き換わっている。 */
function keptRecordJson<T>(named: WorkspaceConfig, sha: string, body: string): T {
  try {
    return JSON.parse(body) as T;
  } catch (cause) {
    throw new NamedPlaceSideError(`workspace ${named.name}: the kept commit ${sha} does not hold what the board writes there`, { cause });
  }
}

/** ADR 0485 決定1 / ADR 0494 の射程の境界: worktree だけの取り置きが除いた path(`excluded`)の種類 —— question と #4502 の注入が言う。 */
export const EXCLUDED_FROM_WORKTREE = "a populated submodule or a file of a type the board could not keep";

/** worktree だけの取り置きが厳しい検査に落ちた(ADR 0485 決定2 の `strict_check`)。 */
class WorktreeStrictCheckError extends CheckoutUnreadableError {}

const overLimitSentence = (taskId: string, limit: number) =>
  `The work in the task checkout of task ${taskId} is over the limit of ${showAmount.tip(limit)}, so the board did not carry it onto its task branch.`;

function worktreeBases(namedTip: string): RouteBases {
  // ADR 0511 決定2: 持てば記録に足したものは無いので base は `task/<id>` の tip(無ければ base は無い)
  return {
    // ADR 0511 決定1: 1段目が種にした HEAD と linked worktree の head は `.git` からしか読めない —— 別の commit から導き直さない
    fromCheckout: () => {
      throw new Error("the board cannot read the worktrees and bases the first stage of this release kept, because the git repository of the task checkout cannot be read");
    },
    whenNothingKept: [{ path: "", head: namedTip || undefined }],
  };
}

/** ADR 0485 決定1・2 / ADR 0509 決定3: 運べない作業の解放 —— worktree の file を取り置き、名前の場所の側以外の原因で
 *  落ちれば checkout を持つ。どちらも取り置きの question を立て、未決着なら worker の repo の故障の failure question も立てる(今どおり ——
 *  retry は取り置きの question に答えるまで再開しない)。`task_checkout_release_failed` は書かない。やり直しの鍵は #4501 の規則: 取り置きか
 *  持つ event のある pickup は何もしない、ref があって event が無ければ event と question だけを足す。名前の場所の側の失敗は投げる(解放を負う)。
 *  写しの上限超過(ADR 0477 決定6)も同じ道を通るが、repo は読めるので題と理由は上限 `limit` を名指す。`because` は failure question が先に言う、走らせない理由。
 *  `offBranch` の出口は理由の前にその事実を言い、failure question は解放の終わりが立てる(`raiseOffBranchFailure`)。
 *  返すのは、この経路で分かる base(ADR 0511 決定3)。 */
function setAsideWorktree(db: Db, place: TaskCheckoutPlace, task: Task, namedTip: string, failure: Error, limit: number | undefined, now: Date, because?: string, offBranch?: OffBranchExit): RouteBases {
  const pickup = checkoutPickup(db, task.id, place.path);
  // 取り置きの ref と question の鍵は pickup —— 盤面の pickup は checkout を開く前に必ず刻む(`openTaskCheckout`)
  if (pickup === undefined) throw new Error(`task ${task.id} opened its task checkout without a pickup to key the set-aside`);
  const bases = worktreeBases(namedTip);
  if (keptWhole(db, task.id, pickup, offBranch) || holdsCheckout(db, task.id, pickup)) return bases;
  const outcome = keepOrCountWorktree(db, place, task, pickup, namedTip, now);
  const exit = failure instanceof UncarryableCheckoutError ? "uncarryable" : "unreadable";
  const message = hideTaskCheckoutLocations(db, task.id, failure.message);
  const reason = limit !== undefined ? overLimitSentence(task.id, limit)
    : exit === "uncarryable" ? message
    : `The board could not read the git repository of the task checkout of task ${task.id}: ${message}`;
  db.transaction(() => {
    recordWorktreeOutcome(db, place, task, pickup, offBranch?.exit ?? exit, outcome, offBranch ? `${offBranch.said}\n\n${reason}` : reason, now, (title, context) =>
      raiseKeptWorkQuestion(db, getTask(db, task.id)!, pickup, title, context, now));
    if (offBranch) return;
    // ADR 0356 決定2 の failure question は今どおり —— 在り処でなく取り置きの question を指す
    const current = getTask(db, task.id)!;
    if (current.status === "done" || current.status === "cancelled" || hasOpenFailureQuestion(db, task.id)) return;
    registerFailureQuestion(
      db,
      current,
      limit !== undefined ? `the work is over the limit of ${showAmount.tip(limit)}: ${current.title}`
        : exit === "uncarryable" ? `the board could not carry the work: ${current.title}`
        : `the git repository of the task checkout could not be read: ${current.title}`,
      `${because ? `${because}\n\n` : ""}${limit !== undefined ? reason : message}\n\n${"kept" in outcome ? "The board kept the last state of the worktree" : "The board holds the task checkout"}; the kept-work question on this task says what it holds.`,
      now,
      `"retry" picks this task up again at the queue head in a new task checkout, but it does not resume until the kept-work question is answered. `,
    );
  })();
  return bases;
}

/** worktree だけの取り置き: 書いた ref の値と、除いた path。`nested` は入れ子の worktree の項目(ADR 0494 決定3)—— 取った入れ子の repo。 */
type KeptNestedContents = { repos: string[]; linked: { path: string; name: string }[] };
type KeptWorktree = { ref: string; sha: string; holds: string; excluded: string[]; nested?: KeptNestedContents & { ref: string; sha: string } };
/** worktree だけの取り置きが落ちた原因と、その文。 */
type WorktreeNotKept = { cause: HeldCause; detail: string };
type HeldCount = ReturnType<typeof countHeldCheckout>;
/** worktree だけの取り置きの結果 —— 取り置けたか、落ちて持つ checkout を数えたか。`firstStageRefs` は同じ pickup の下に1段目が書いた ref(ADR 0506 決定1)。 */
type WorktreeOutcome = ({ kept: KeptWorktree } | { notKept: WorktreeNotKept; counted: HeldCount }) & { firstStageRefs: KeptRef[] };

/** 取り置きを撃ち、落ちれば持つ checkout を数え、1段目が書いた ref を読む —— 数える walk は上限まで fs を読むので、呼び手の transaction の外で。 */
function keepOrCountWorktree(db: Db, place: TaskCheckoutPlace, task: Task, pickup: number, parent: string, now: Date): WorktreeOutcome {
  const result = keepWorktree(db, place, task, pickup, parent, now);
  // ADR 0506 決定5: gitfile の文面では、別の段が書いた ref がどの worktree の中身かは分からない。
  const firstStageRefs = namedByTheOtherStage(place.namedPlace, pickupKeptRefs(place.namedPlace, task.id, pickup).filter(({ kind }) => keptRefStage(kind) === "first"), false).refs;
  return "cause" in result ? { notKept: result, counted: countHeldCheckout(place.path), firstStageRefs } : { kept: result, firstStageRefs };
}

/** 取り置きの結果を記録し(取り置きの event か `task_checkout_held`)、question の題と本文を `write` に渡す —— 立てるか書き直すかは呼び手。 */
function recordWorktreeOutcome(
  db: Db,
  place: TaskCheckoutPlace,
  task: Task,
  pickup: number,
  exit: HeldExit,
  outcome: WorktreeOutcome,
  reason: string,
  now: Date,
  write: (title: string, context: string) => void,
): void {
  if ("kept" in outcome) {
    const { excluded, nested } = outcome.kept;
    const refs = [...worktreeRefs(outcome.kept), ...outcome.firstStageRefs];
    const items = nested?.linked.map(({ name }) => ({ kind: "linked_worktree" as const, name })) ?? [];
    const payload = { kind: "task_checkout_beyond_branch_kept" as const, path: place.path, pickup, items, excluded, ...(nested?.repos.length && { nested_repos: nested.repos }), refs, outside_worktrees: [] };
    appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload, at: now });
    write(`the last state of the worktree of task ${task.id}, kept off its task branch`, keptWorktreeContext(task, place.namedPlace, reason, outcome.kept) + earlierKept(place.namedPlace, outcome.firstStageRefs));
    return;
  }
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_checkout_held", pickup, exit, stage: "worktree", cause: outcome.notKept.cause, ...outcome.counted }, at: now });
  write(`the task checkout of task ${task.id}, held by the board`, heldContext(task, place.namedPlace, reason, outcome.notKept, outcome.firstStageRefs));
}

/** 盤面が checkout を持つ失敗の、記録と question が言う原因(ADR 0485 決定2)。 */
const heldCauseOf = (failure: unknown): HeldCause =>
  failure instanceof WorkerTreeGitTimeoutError ? "time_limit"
  : failure instanceof CopyOverLimitError ? "over_limit"
  : failure instanceof CheckoutHostError ? "host"
  : failure instanceof WorktreeStrictCheckError ? "strict_check"
  : failure instanceof NoReturnLineageError ? "no_return"
  : "untreeable";

/** ADR 0485 決定1: worktree の file を、名前の場所の `task/<id>` の tip(`parent`、無ければ fork 元)を親にした履歴の無い1つの commit に
 *  して `keptWorktreeRef` に取り置き、ADR 0494 決定3: 入れ子の repo の worktree は親の無い別の commit にして `keptWorktreeNestedRef` に取り置く ——
 *  worker の `.git` は使わない。項目を全部確かめてから2つの ref を1度に書く。名前の場所の側以外の原因で落ちれば原因を返し、ref は書かない。ref が
 *  既にあれば(書いた後に止まった解放)読み直さず、除いた path と取った入れ子の repo は各自の commit の本文から読む。 */
function keepWorktree(db: Db, place: TaskCheckoutPlace, task: Task, pickup: number, parent: string, now: Date): KeptWorktree | WorktreeNotKept {
  const { namedPlace } = place;
  const ref = keptWorktreeRef(task.id, pickup);
  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  const existing = refSnapshotValue(namedPlace.path, ref);
  if (existing) {
    const nested = refSnapshotValue(namedPlace.path, nestedRef);
    return { ref, sha: existing, ...keptWorktreeRecord(namedPlace, existing), ...(nested && { nested: { ref: nestedRef, sha: nested, ...keptNestedWorktreeBody(namedPlace, nested) } }) };
  }
  let staged: ReturnType<typeof stageWorktree>;
  try {
    staged = stageWorktree(db, place, task, parent || taskForkSource(db, namedPlace, task, () => now));
  } catch (err) {
    return settleFailure("worktreeSetAside", err, {
      holdCheckout: ({ cause }) => ({ cause: heldCauseOf(cause), detail: hideTaskCheckoutLocations(db, task.id, (cause as Error).message) }),
    });
  }
  const nested = staged.nested && { ref: nestedRef, ...staged.nested };
  writeKeptRefs(db, namedPlace, [[ref, staged.sha], ...(nested ? [[nestedRef, nested.sha] as const] : [])], task.id, now);
  return { ref, sha: staged.sha, holds: RECORDED_PARENT_WORKTREE_HOLDS, excluded: staged.excluded, ...(nested && { nested }) };
}

/** 盤面所有の空の repo の上で worktree を stage し(`boardWriteWorktree`)、stage の後で名前の場所の objects を借りて `parent` を親に commit を書き、
 *  名前の場所へ入れる前に厳しい検査(ADR 0481 決定4)に掛けてから運ぶ。ADR 0494 決定3: 入れ子の repo の worktree も1段目と同じ取り方
 *  (`boardWriteNestedTrees`)で親の無い commit にし、同じ検査に掛けて運ぶ。stage・commit・検査は全部1つの上限の中(ADR 0357 決定1 / ADR 0494 決定4)——
 *  名前の場所へ運ぶ fetch と確かめは各自の上限で走る。 */
function stageWorktree(db: Db, place: TaskCheckoutPlace, task: Task, parent: string): { sha: string; excluded: string[]; nested?: KeptNestedContents & { sha: string } } {
  const { namedPlace } = place;
  const checkout = untrustedTaskCheckout(place);
  const read = untrustedRead(checkout);
  const budget = new CopyBudget();
  const onCopy = onTipCopy(place.path);
  // ADR 0423 決定1〜3 / ADR 0494 決定4: 同じ上限を使っても、記録だけを読む手は名前の場所の帰責。
  const readRecorded: typeof git = (cwd, ...args) => {
    try {
      return workerRepoGitUntil(read.deadline, cwd, args);
    } catch (cause) {
      if (!(cause instanceof WorkerTreeGitTimeoutError)) throw cause;
      throw new NamedPlaceSideError(`workspace ${namedPlace.name}: ${cause.about("the recorded parent")}`, { cause });
    }
  };
  const format = readRecorded(namedPlace.path, "rev-parse", "--show-object-format");
  const bases = recordedParentBases(namedPlace, read, parent, readRecorded);
  const dir = hostStep(TASK_CHECKOUT, () => mkdtempSync(join(tmpdir(), "tidepool-worktree-aside-")));
  try {
    const empty = join(dir, "empty");
    hostStep(TASK_CHECKOUT, () => initBoardCopy(empty, format));
    // ADR 0540 決定2: 除く path は比べる直前に1回だけ読む —— 2つの stage と記録の entry を戻す手が同じ値を使う
    const input = { ...bases, objectsFrom: empty, exclude: boardViewExcludes(db, place, task.id, parent, namedPlace.path, onCopy, { repo: empty, deadline: read.deadline, readRecorded }) };
    // ADR 0506 決定3: 止まった解放のやり直しは本文を読む。ADR 0388 決定1・2: 検査は commit と tree の閉包だけで、親の履歴の損傷は入れ直しが受ける。
    const keep = (repo: string, tree: string, parentOf: string | undefined, message: string, description: string) => {
      const sha = commitStagedTree(repo, tree, parentOf, message, read.deadline);
      try {
        packAndIndex(read.deadline, repo, empty, workerRepoGitUntil(read.deadline, repo, ["rev-list", "--objects", "--no-walk", sha]));
      } catch (cause) {
        const failure = asUntrustedFailure(read, cause);
        throw failure instanceof CheckoutUnreadableError ? new WorktreeStrictCheckError(failure.message, { cause }) : failure;
      }
      carryIntoNamed(namedPlace, subjectOf(checkout), { source: repo, ref: "HEAD", own: repo, tip: sha, staged: true, description });
      return sha;
    };
    return boardWriteWorktree(place.path, input, read.deadline, (tree, repo, { excluded, nested: nestedPaths }) => {
      // ADR 0412 決定2: 名前の場所を借りた repo の上では stage できない —— 入れ子の stage が先
      const nested = nestedPaths.length === 0 ? undefined : boardWriteNestedTrees(place.path, input, nestedPaths, read.deadline, (nestedTree, nestedRepo, paths, excludedInside) => {
        excluded.push(...excludedInside);
        const linked = paths.flatMap((path) => {
          const at = input.linkedWorktreeAt(path);
          return at === undefined ? [] : [{ path, name: at.name }];
        });
        const repos = paths.filter((path) => input.linkedWorktreeAt(path) === undefined);
        const message = `${nestedWorktreeHolds(repos, linked)}\n\n${JSON.stringify({ repos, linked })}`;
        return { sha: keep(nestedRepo, nestedTree, undefined, message, "the kept nested worktrees"), repos, linked };
      }, budget, onCopy);
      excluded.sort();
      assertBeforeDeadline(read);
      borrowNamedAfterStage(empty, namedPlace, readRecorded);
      const restoredTree = restoreRecordedWorktreeEntries(repo, input, read.deadline);
      const sha = keep(repo, restoredTree ?? tree, parent, `${RECORDED_PARENT_WORKTREE_HOLDS} — task ${task.id}\n\n${JSON.stringify(excluded)}`, "the kept worktree");
      return { sha, excluded, ...(nested && { nested }) };
    }, budget, onCopy);
  } finally {
    removeTree(dir);
  }
}

/** ADR 0485 決定2: 原因ごとの、worktree を取り置けなかった文。 */
const notKeptSentence = ({ cause, detail }: WorktreeNotKept): string => {
  switch (cause) {
    case "time_limit":
      return `keeping it did not finish within ${WORKER_TREE_GIT_TIMEOUT_MS / 1000} s`;
    case "untreeable":
      return `git cannot make a tree of it (${detail})`;
    case "strict_check":
      return `its content failed the strict check that guards the record (${detail})`;
    case "over_limit":
      return detail;
    case "no_return":
      return "the branch this task returns to was lost or deleted, so the board has no commit to record it on";
    case "host":
      return `the board's host failed (${detail})`;
  }
};

/** ADR 0485 決定1: worktree だけの取り置きの question の本文 —— 履歴の無い最後の状態で、除いた path は入っていないと言う。ADR 0494 決定3: 入れ子の
 *  worktree の項目は別の行で、path と履歴の無い最後の状態を名指す。 */
const keptWorktreeContext = (task: Task, named: WorkspaceConfig, reason: string, kept: KeptWorktree) =>
  `${reason}\n\nSo the board kept its worktree instead, without carrying it onto its task branch ${taskBranch(task.id)}: ` +
  `the last state of the worktree, with no history. The board kept it in workspace ${named.name}, never pushed and never deleted:\n${worktreeRefs(kept).map(keptRefLine).join("\n")}` +
  (kept.holds === RECORDED_PARENT_WORKTREE_HOLDS ? `\n\n${KEPT_WORKTREE_IGNORE_RULE}` : "") + excludedFrom("it", kept.excluded);

/** worktree だけの取り置きが書いた ref と名札 —— 項目の後ろに入れ子の worktree の項目(ADR 0494 決定3)。 */
function worktreeRefs({ ref, sha, holds, nested }: KeptWorktree): WrittenKeptRef[] {
  const hasLinked = !!nested?.linked.length;
  const refs: WrittenKeptRef[] = [{ ref, sha, holds, ...(hasLinked && { worktree_paths: [""] }) }];
  if (nested) {
    const { repos, linked } = nested;
    const worktree_paths = [...new Set([...nestedWorktreePaths(repos, linked), ...linked.map(({ path }) => path)])].sort();
    refs.push({ ref: nested.ref, sha: nested.sha, holds: nestedWorktreeHolds(repos, linked), ...(hasLinked && { worktree_paths }) });
  }
  return refs;
}

/** ADR 0506 決定1: 2段目の question が名指す、同じ pickup の下に1段目が書いた ref —— 無ければ空。 */
const earlierKept = (named: WorkspaceConfig, refs: KeptRef[]): string =>
  refs.length === 0 ? "" : `\n\nAn earlier attempt of this release kept these refs in workspace ${named.name}, never pushed and never deleted:\n${refs.map(keptRefLine).join("\n")}`;

const [DISCARD, REDO_SET_ASIDE] = HELD_CHECKOUT_ANSWERS;

/** 盤面が持つ checkout の取り置きの question の本文 —— 取り置きをやり直す答えが落ちても同じ形で書き直す。ADR 0506 決定1: 1段目が書いた ref
 *  (`firstStageRefs`)が残っていれば、作業が名前の場所に無いとは言わずにその ref を名指す。 */
const heldContext = (task: Task, named: WorkspaceConfig, reason: string, notKept: WorktreeNotKept, firstStageRefs: KeptRef[]): string =>
  `${reason}\n\nThe board could not keep the regular files of its worktree either: ${notKeptSentence(notKept)}. So the board holds the task checkout ` +
  `instead of removing it: none of its work is on ${taskBranch(task.id)}${firstStageRefs.length === 0 ? ` or kept in workspace ${named.name}. ` : `.${earlierKept(named, firstStageRefs)}\n\n`}Read its files, then answer "${DISCARD}" to remove it, ` +
  `or "${REDO_SET_ASIDE}" to try keeping its worktree again${notKept.cause === "over_limit" ? ", once the board's temporary directory has more free space" : " within the same time limit"}. While the board holds it, this question takes no other answer.`;

/** task の checkout の番地の鍵(ADR 0356 決定2): task id、Interview の root は `<id>.checkout`。 */
const taskCheckoutKey = (db: Db, task: Task): string => (interviewRole(db, task) === "root" ? `${task.id}.checkout` : task.id);

/** ADR 0485 決定2: 盤面が持つ checkout の在り処 —— question の pickup が開いた checkout の記録から引く(最新の pickup の在り処を引く手は使わない)。 */
export function heldCheckoutPath(db: Db, taskId: string, pickup: number): string {
  const opened = listEvents(db, taskId).flatMap(({ id, payload }) => (id > pickup && payload.kind === "task_checkout_opened" ? [payload.path] : []))[0];
  if (opened === undefined) throw new PlaceNotOpenError(`pickup ${pickup} of task ${taskId} opened no task checkout`);
  return opened;
}

/** 取り置きの question が名指す、盤面がまだ持つ checkout —— 持っていなければ拒む。 */
function heldBy(db: Db, question: Task): { owner: Task; pickup: number; exit: HeldExit } {
  const owner = getTask(db, question.parent_id!)!;
  const pickup = question.question_kept_pickup!;
  const exit = heldExit(db, owner.id, pickup);
  if (!exit) throw new DomainError(`the board no longer holds the task checkout of task ${owner.id}`);
  return { owner, pickup, exit };
}

/** ADR 0485 決定2: 盤面が持たなくなったことを書く(`task_checkout_unheld`)—— 返すのは checkout を消す手で、呼び手が書いた後(transaction の外)に撃つ。
 *  消し損ねは、question を閉じる出口と後始末の解放済みの掃除が消し直す。 */
export function unholdCheckout(db: Db, question: Task, reason: "discarded" | "set_aside" | "room_rebuilt", origin: EventOrigin, now: Date): () => void {
  appendEvent(db, { taskId: question.parent_id!, actorId: HUMAN_ACTOR_ID, origin, payload: { kind: "task_checkout_unheld", pickup: question.question_kept_pickup!, reason }, at: now });
  return () => removeUnheldCheckout(db, question);
}

/** ADR 0485 決定2: 取り置きの question への「捨てる」—— 持たなくなったことを書き、checkout を消す手を返す。question は閉じず、塞ぎも外さない
 *  (外すのは `continue`)。親が cancel 済みでも受ける。 */
export function discardHeldCheckout(db: Db, question: Task, now: Date, origin: EventOrigin): () => void {
  heldBy(db, question);
  return unholdCheckout(db, question, "discarded", origin, now);
}

/** ADR 0485 決定2: 取り置きの question への「取り置きをやり直す」—— 同じ上限で worktree だけの取り置きを撃ち直し、結果を同じ question の題と
 *  本文に書き直す。取り置ければ持たなくなったことを書いて checkout を消す手を返し、落ちれば持ったまま原因を言い直して undefined。名前の場所の
 *  側の失敗は投げる(答えの拒否、持ったまま)。親が決着していても撃てる。 */
export function redoSetAside(db: Db, named: WorkspaceConfig, question: Task, now: Date, origin: EventOrigin): (() => void) | undefined {
  const { owner, pickup, exit } = heldBy(db, question);
  const place: TaskCheckoutPlace = { ...named, path: heldCheckoutPath(db, owner.id, pickup), reads: [], namedPlace: named };
  const outcome = keepOrCountWorktree(db, place, owner, pickup, refSnapshotValue(named.path, `refs/heads/${taskBranch(owner.id)}`), now);
  const previous = exit === "branch_lost" ? `The task branch of task ${owner.id} was lost`
    : exit === "earlier_version" ? `The completion record of task ${owner.id} does not name the tip its completion gate passed`
    : exit === "uncarryable" ? `The board could not carry the work of task ${owner.id}`
    : wasOverCopyLimit(db, owner.id, pickup) ? `The work in the task checkout of task ${owner.id} was over the limit on what the board copies out of it`
    : `The board could not read the git repository of the task checkout of task ${owner.id}`;
  const reason = `${previous}, and a human asked the board to keep its worktree again.`;
  return db.transaction(() => {
    recordWorktreeOutcome(db, place, owner, pickup, exit, outcome, reason, now, (title, context) => rewriteKeptWorkQuestion(db, question.id, title, context));
    return "kept" in outcome ? unholdCheckout(db, question, "set_aside", origin, now) : undefined;
  })();
}

/** ADR 0485 決定2: 持たなくなった(`task_checkout_unheld`)のに disk に残る、取り置きの question の pickup の checkout を消し直す —— question を
 *  閉じるどの出口も閉じる前に撃つ。盤面が一度も持たなかった pickup には触らない(その checkout は解放の掃除が持ち主)。 */
export function removeUnheldCheckout(db: Db, question: Task): void {
  const owner = question.parent_id!;
  const pickup = question.question_kept_pickup!;
  const everHeld = listEvents(db, owner).some(({ payload }) => payload.kind === "task_checkout_held" && payload.pickup === pickup);
  if (!everHeld || holdsCheckout(db, owner, pickup)) return;
  const path = heldCheckoutPath(db, owner, pickup);
  if (existsSync(path)) removeBoardCheckout(path, CHECKOUT_LAYOUT.task.parents);
}

/** 取り置く起点と WIP の値を検証済みの写し `verified` に入れ、`prefix` の番号の ref にして返す(名前の場所にはまだ書かない)。名前の場所へ入れる前の
 *  検査(ADR 0481 決定4): 起点と WIP の親の閉包、WIP の新しい object を、checkout を作る fetch と同じ厳しさの `index-pack --strict` に掛ける。 */
function stageKept(
  db: Db,
  place: TaskCheckoutPlace,
  task: Task,
  tipRead: VerifiedTip,
  origins: CheckoutOrigins,
  roots: Omit<WrittenKeptRef, "ref">[],
  inside: (LinkedWorktree & { path: string })[],
  /** 本体と、`inside` の順の linked worktree(`firstStageBases`)。 */
  worktrees: BaseWorktree[],
  prefix: string,
  /** ADR 0494 決定3: 入れ子の worktree の項目の ref。 */
  nestedRef: string,
): { refs: WrittenKeptRef[]; nestedRepos: string[] } {
  const { tip, verified, own, budget } = tipRead;
  const read = untrustedRead(untrustedTaskCheckout(place));
  const heads = [origins.head.sha, ...origins.worktrees.map(({ head }) => head.sha)].filter((sha) => sha !== undefined);
  const wanted = [...new Set([...roots.map(({ sha }) => sha), ...heads])];
  if (wanted.length > 0) indexStrictly(read, own, verified, wanted, [tip]);
  // ADR 0360 決定1 / ADR 0069: 本体の worktree と同じく、盤面が隠した設定と残骸は運ばない
  const onCopy = onTipCopy(place.path);
  const input = withBoardViewExcludes(db, place, task.id, tipRead, verifiedTipBases(tipRead, worktrees), onCopy);
  const wips: Omit<WrittenKeptRef, "ref">[] = [];
  const candidates: string[] = [];
  for (const [n, { path, head }] of input.worktrees.entries()) {
    const holds = n === 0 ? "the worktree's uncommitted changes" : `the linked worktree ${inside[n - 1]!.name}'s uncommitted changes`;
    const wip = boardWriteTree(place.path, input, (tree, repo, repos) => {
      // ADR 0494 決定1・3: 各段の stage が外した入れ子の repo を、checkout からの相対で1つの入れ子の worktree の項目に集める
      candidates.push(...repos.map((nested) => (path ? `${path}/${nested}` : nested)));
      if (tree === onCopy(() => (head === undefined ? emptyTree(repo) : workerRepoGit(verified, "rev-parse", "--verify", `${head}^{tree}`)))) return undefined;
      const commit = commitStagedTree(repo, tree, head, wipSubject(task));
      indexStrictly(read, repo, verified, [commit], head === undefined ? [] : [head]);
      return commit;
    }, budget, onCopy, n);
    if (wip !== undefined) wips.push({ sha: wip, holds, ...(origins.worktrees.length > 0 && { worktree_paths: [path] }) });
  }
  const nested = withoutLinkedWorktrees(place, candidates);
  const refs = [...roots, ...wips].map((kept, n) => ({ ...kept, ref: `${prefix}${n}` }));
  let nestedRepos: string[] = [];
  if (nested.length > 0) {
    // ADR 0494 決定3・4: 入れ子の worktree は履歴の無い1つの commit —— stage も commit も取り置きの段の1つの上限の中。本文は取った path(やり直しが読む)
    refs.push(boardWriteNestedTrees(place.path, input, nested, read.deadline, (tree, repo, repos) => {
      nestedRepos = repos;
      const holds = nestedWorktreeHolds(repos);
      const commit = commitStagedTree(repo, tree, undefined, nestedWorktreeMessage(repos), read.deadline);
      indexStrictly(read, repo, verified, [commit], []);
      return { sha: commit, holds, ref: nestedRef, ...(origins.worktrees.length > 0 && { worktree_paths: nestedWorktreePaths(repos, inside) }) };
    }, budget, onCopy));
  }
  onCopy(() => refs.forEach(({ ref, sha }) => workerRepoGit(verified, "update-ref", ref, sha)));
  return { refs, nestedRepos };
}

/** 取り置く理由(`keepBeyondBranch`): `onBranch` は作業がブランチの上にあること(ブランチ外の項目は数えない —— 判じたときに無かった)。
 *  完了の門が拒む作業(`refused`、ADR 0491 決定2・5)。入れ子の repo は取り置きの各段の stage が外したものを取る(ADR 0494 決定3)。
 *  `checkHistory` は記録を進められないタスクブランチの tip を取り置くときに、差分の始点が取れるかを判じる(ADR 0491 決定3 の Status 追記)。
 *  `offBranch` は運べるかを判じずに取り置く出口で、question は項目の代わりにその事実を言う —— ref の行がどの起点も名指す。 */
type KeepCause = { onBranch: boolean; refused?: RefusedWork; checkHistory?: boolean; offBranch?: OffBranchExit };

/** ADR 0485 決定1: `task/<id>` へ運べないと記録だけで分かる出口 —— 失われたタスクブランチと、記録の tip を名指せない旧版の完了(ADR 0478 決定6)。
 *  `title` は未決着の task に立てる failure question の題。`lostAt` は失われた event の id(旧版の完了は 0)—— それより前の取り置きは、`task/<id>` に
 *  着いていた起点を持たないので、やり直しが同じ pickup に足す(ADR 0506 決定7)。 */
type OffBranchExit = { afterRelease?: ReleasedCheckout; exit: Extract<HeldExit, "branch_lost" | "earlier_version">; title: string; said: string; lostAt: number };

/** pickup `pickup` の取り置きが event まで済んでいて、`offBranch` の出口でもその後に失われたものが無い(ADR 0506 決定7)。 */
function keptWhole(db: Db, taskId: string, pickup: number, offBranch: OffBranchExit | undefined): boolean {
  const kept = latestEventOfTask(db, taskId, "task_checkout_beyond_branch_kept");
  return kept?.payload.pickup === pickup && kept.id > (offBranch?.lostAt ?? 0);
}

// ADR 0494 決定3: 取り置きの question が言う、入れ子の repo の事実 —— 人間宛て(拒否の文の worker 宛ての事実とは別)
const NESTED_REPOSITORIES_FACT = "the task checkout holds git repositories of its own, whose history the record cannot hold";

/** ADR 0494 決定3: 入れ子の worktree の項目の文 —— checkout からの相対の path と、履歴の無い最後の状態であること。 */
function nestedWorktreeHolds(repos: string[], linked: KeptNestedContents["linked"] = []): string {
  const descriptions: string[] = [];
  if (repos.length > 0) descriptions.push(`the nested ${repos.length === 1 ? "repository" : "repositories"} ${repos.map(displayWorktreePath).join(", ")}`);
  if (linked.length > 0) descriptions.push(`the linked ${linked.length === 1 ? "worktree" : "worktrees"} ${linked.map(({ path }) => displayWorktreePath(path)).join(", ")}`);
  return `the last state of ${descriptions.join(" and ")}, with no history`;
}

/** 入れ子の worktree の項目の `worktree_paths`(#4693): 取った入れ子の repo が属する worktree(`""` は本体)—— 項目の tree は checkout からの相対の
 *  path を持つ。新しく取るときも、ref を書いた後に止まった解放のやり直し(commit の本文の path から)も同じ値。 */
const nestedWorktreePaths = (repos: string[], inside: { path: string }[]): string[] =>
  [...new Set(repos.map((repo) => containingWorktree(repo, ["", ...inside.map(({ path }) => path)])))].sort();

/** 入れ子の worktree の項目の commit message —— 本文は取った入れ子の repo(ref を書いた後に止まった解放のやり直しが `keptCommitBody` で読む)。 */
const nestedWorktreeMessage = (repos: string[]): string => `${nestedWorktreeHolds(repos)}\n\n${JSON.stringify(repos)}`;

/** 盤面が書いた取り置きの commit の本文の path の一覧(除いた path か取った入れ子の repo)。 */
const keptCommitBody = <T = string[]>(named: WorkspaceConfig, sha: string): T => keptRecordJson(named, sha, gitWithoutHistoryOverrides(named.path, "show", "-s", "--format=%b", sha));

/** ADR 0506 決定3 / ADR 0509 決定2: 止まった解放のやり直しで linked worktree も本文から復元する。 */
function keptNestedWorktreeBody(named: WorkspaceConfig, sha: string): KeptNestedContents {
  const body = keptCommitBody<string[] | KeptNestedContents>(named, sha);
  return Array.isArray(body) ? { repos: body, linked: [] } : body;
}

/** ADR 0351 / ADR 0373: 取り置きの ref を盤面の ref の書き込みとして基準に載せ、全部を1つの transaction で新しく書く。 */
function writeKeptRefs(db: Db, named: WorkspaceConfig, writes: (readonly [string, string])[], taskId: string, now: Date): void {
  writeBoardRefs(db, named, writes, () => gitWithInput(writes.map(([ref, sha]) => `create ${ref} ${sha}\n`).join(""), named.path, "update-ref", "--stdin"), { reason: "release", taskId, at: now });
}

/** checkout の中にあって取り置きが読む linked worktree: 名前、実体の dir、その HEAD。 */
type LinkedWorktree = { name: string; dir: string; gitdir: string; head: string | undefined };

/** ADR 0481 決定4 / ADR 0335 決定1 の線: linked worktree の指し先(`.git/worktrees/<name>/gitdir`)は worker が書ける —— 実体が checkout の中に
 *  あるときだけ読む(外のファイルを名前の場所に入れない)。相対の指し先(git 2.48 以降の `worktree.useRelativePaths`)は `.git/worktrees/<name>/`
 *  から解く。 */
function linkedWorktrees(place: TaskCheckoutPlace, origins: CheckoutOrigins, read = untrustedRead(untrustedTaskCheckout(place)), readPath = firstGitPath): { inside: LinkedWorktree[]; outside: UnreadWorktree[] } {
  const inside: LinkedWorktree[] = [];
  const outside: UnreadWorktree[] = [];
  for (const { name, head } of origins.worktrees) {
    let gitdir: string | null = null;
    // 無い・空の指し先は読まずに記録する。ADR 0481 決定9: それ以外の読めない指し先(種類の違い・上限超過)は「repo が読めない」で投げる
    try {
      gitdir = registeredWorktreeGitdir(read, name, readPath);
    } catch (cause) {
      throw asUntrustedFailure(read, cause);
    }
    if (gitdir !== null && isInside(dirname(gitdir), place.path)) inside.push({ name, gitdir, dir: dirname(gitdir), head: head.sha });
    else outside.push({ name, gitdir });
  }
  return { inside, outside };
}

function registeredWorktreeGitdir(read: UntrustedRead, name: string, readPath: ReadGitPath): string | null {
  const at = `.git/worktrees/${name}`;
  const target = untrustedEntry(read, `${at}/gitdir`, "regular file") ? readPath(read, `${at}/gitdir`) : undefined;
  return target ? resolve(read.checkout, at, utf8(target)) : null;
}

/** `dir` の実体が `checkout` の実体の下の dir か —— symlink は辿って比べる。読めなければ外。 */
function isInside(dir: string, checkout: string): boolean {
  const inside = tryRead("linkedWorktreeInside", () => realpathSync(dir).startsWith(`${realpathSync(checkout)}${sep}`) && statSync(dir).isDirectory());
  return inside.ok && inside.value;
}

/** ADR 0369 決定7: tip と WIP が名前の場所のタスクブランチに着けば —— read-only 保証を運ぶ type は残り物を記録すれば(ADR 0463 決定2)——
 *  `task_checkout_released` を刻んで true、解放を負ったまま止まれば false。ほかの失敗は投げる —— 後始末は
 *  `taskCheckoutRelease` に、受理のやり直しは回答の拒否にする。 */
function bringTaskCheckout(
  db: Db,
  place: TaskCheckoutPlace,
  task: Task,
  now: Date,
  completed: ReleaseSettlement,
  /** タスクブランチの移動を告げる文の時(後始末は「session の間」、受理のやり直しは帯域外)。 */
  when: string,
  overLimit: OverLimitRelease = "stop",
  afterRelease?: ReleasedCheckout,
): boolean {
  const { namedPlace, path: checkout } = place;
  const taskRef = `refs/heads/${taskBranch(task.id)}`;
  // ADR 0393 決定2 / ADR 0392 決定3: 失われた event が効いていれば、門の有無によらず `task/<id>` を書かない —— give-up が ref と基準の行を
  // 消した後は、門の側が投げて回答が拒まれ続ける
  const lost = afterRelease?.lost ?? taskBranchLostInForce(db, task.id);
  const branchLost: OffBranchExit | undefined = lost && {
    exit: "branch_lost",
    lostAt: lost.id,
    afterRelease,
    title: "the task branch was lost",
    said: afterRelease
      ? `${taskRef} was lost after the board released this task checkout. This work belongs to that original pickup.`
      : `${taskRef} was lost (its commit ${lost.payload.sha} no longer existed in ${namedPlace.path} when the lost refs were given up), so the board did not write it from the task checkout.`,
  };
  // ADR 0463 決定2 / ADR 0485 決定1: 残り物は作業ではない —— ブランチが失われても観測して解放する
  if (carriesReadOnly(task.type)) return releaseReadOnlyCheckout(db, place, task, now, branchLost);
  // ADR 0478 決定6: 門のある完了の記録の tip は完了の記録から読む —— 持たないのは旧版の完了で、運ぶ tip を名指せない。ADR 0483 決定1: ①で止めた
  // 完了は止まりの tip を残す。以下 `recorded` が在ることは、checkout に記録に無い作業を持たない完了であることと同じ —— ブランチが失われた完了の
  // tip は名前の場所に無いので、数えない
  const recorded = lost ? undefined
    : typeof completed === "object" ? completed.stopTip
    : completed === true && completionTreeGateApplies(task) ? latestEventOfTask(db, task.id, "task_completed")?.payload.recorded_tip ?? null : undefined;
  const offBranch: OffBranchExit | undefined = branchLost ?? (recorded === null ? {
    exit: "earlier_version",
    lostAt: 0,
    title: "the completion record names no tip",
    said: `The task completed under an earlier board version, whose completion record does not name the tip its completion gate passed, so the board did not write ${taskRef} from the task checkout.`,
  } : undefined);
  // ADR 0393 決定3: disk に無い checkout に、取り置くものは無い
  if (!afterRelease && offBranch && !existsSync(checkout)) {
    finishRelease(db, task, checkout, { paths: [] }, now, offBranch);
    return true;
  }
  let namedTip = "";
  let nextTip: string | undefined;
  let observation: TaskCheckoutWriteObservation | undefined;
  let bases: RouteBases | undefined;
  try {
    if (recorded) {
      observation = observeTaskCheckout(db, place, task.id, [recorded]);
    } else if (branchLost) {
      // 失われた `task/<id>` は比べも読みもしない —— 名前の場所に何があっても、どの起点も取り置く
      ({ bases } = releaseTip(db, place, task, namedTip, now, { because: { onBranch: false, offBranch: branchLost } }));
    } else {
      // ADR 0373 決定12 / ADR 0480 決定2: 書く前に基準と突き合わせるが、行が無ければ比べない
      namedTip = taskRefAsRecorded(db, namedPlace, taskRef, when, "release");
      // 比べてから worker の repo を読む —— 動いた ref を worker の repo の故障の陰に隠さない
      const cancelled = latestEventOfTask(db, task.id, "task_cancelled")?.payload;
      const handoff = cancelled && "resolver_handoff" in cancelled ? cancelled.resolver_handoff.tip : undefined;
      if (handoff !== undefined && namedTip !== handoff) throw taskRefMoved(namedPlace, taskRef, when, handoff, namedTip);
      // ADR 0482 決定11: the human's workbench takes in the handed-off tip, so later worker writes stay off that branch.
      const keepAll = offBranch ? { because: { onBranch: false, offBranch } } : handoff !== undefined ? {} : undefined;
      ({ tip: nextTip, bases } = judgeAndWriteWorkerTip(db, namedPlace, taskRef, namedTip, { reason: "release", taskId: task.id, at: now }, when, () =>
        releaseTip(db, place, task, namedTip, now, keepAll)));
    }
  } catch (err) {
    const unreadable = (failure: Error, limit?: number): boolean => {
      // ADR 0359 決定5: 門の tip がある完了は記録に無い作業を持たない —— 読めない checkout は観測して消す
      if (recorded) observation = { observation: "unreadable", reason: failure.message };
      // ADR 0485 決定1・2: 記録に無い作業(未決着・cancel 済み・門の無い完了の WIP)は worktree だけを取り置き、落ちれば持つ —— どちらも解放は済む
      else bases = setAsideWorktree(db, place, task, namedTip, failure, limit, now, overLimit === "stop" ? undefined : overLimit.because, offBranch);
      return true;
    };
    const released = settleFailure("taskCheckoutCarry", err, {
      // ADR 0357 決定2 / ADR 0485 決定1: 時間の上限超過も盤面のホストの故障も名前の場所の側でない —— 名前の場所を quarantine しない
      unreadable: ({ cause }) => unreadable(cause as Error),
      // ADR 0477 決定6: 写しが上限を超えた未決着の task は取り分の停止にし、何も運ばず checkout を残す —— 解放を負ったままなので、停止への回答が
      // やり直す(`redoReleasesOverLimit`)。決着した task には走らせ直すものが無いので、停止にせず取り置く。`offBranch` の出口は
      // 上限を上げても運ぶ先が無いので、停止にせず段を下げる(ADR 0485 決定1)
      overCopyLimit: ({ cause }) => {
        const failure = cause as CopyOverLimitError;
        if (recorded === undefined && !offBranch) {
          const stops = !isSettled(task.status) && overLimit === "stop";
          db.transaction(() => {
            const pickup = releasePickup(db, task.id);
            if (pickup !== undefined && !wasOverCopyLimit(db, task.id, pickup)) {
              appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_checkout_over_copy_limit", pickup, limit: failure.limit }, at: now });
            }
            if (stops) registerAllotmentStop(db, { unit: "worker_session", resource: "tip", amount: failure.limit, task_id: task.id, by_release: true }, `The worker session for task "${task.title}" (${task.id})`, now);
          })();
          if (stops) return false;
        }
        return unreadable(failure, failure.limit);
      },
    });
    if (!released) return false;
  }
  // 解放は既に刻んだ。後の session の観測・failure question・解放の記録に触らない。
  if (afterRelease) return true;
  if (observation) recordCheckoutObservation(db, task.id, checkout, "task_checkout_written_after_completion", observation, now);
  const hidden = observeHiddenGitignores(db, place, task.id, () => {
    // ADR 0511 決定2: 門のある完了の base は記録された tip
    if (recorded) return { worktrees: [{ path: "", head: recorded }] };
    const kept = latestEventOfTask(db, task.id, "task_checkout_beyond_branch_kept")?.payload;
    return { worktrees: releaseBases(namedPlace, task.id, nextTip ?? namedTip, kept?.path === checkout ? kept : undefined, bases!) };
  });
  if (nextTip) {
    const current = refSnapshotValue(namedPlace.path, taskRef);
    if (current !== nextTip) throw taskRefMoved(namedPlace, taskRef, when, nextTip, current);
  }
  if (recorded) {
    // ADR 0369 決定7: tree を先に読み、最後に今のタスクブランチが門の tip を持つことを確かめる。
    gitWithoutHistoryOverrides(namedPlace.path, "ls-tree", "-r", "--format=%(objectmode)", recorded);
    const current = refSnapshotValue(namedPlace.path, taskRef);
    if (!current || current.startsWith("symref=")) throw taskRefMoved(namedPlace, taskRef, when, recorded, current);
    if (recorded !== current) {
      if (!isAncestor(namedPlace, recorded, current, gitWithoutHistoryOverrides)) throw taskRefMoved(namedPlace, taskRef, when, recorded, current);
      const latest = refSnapshotValue(namedPlace.path, taskRef);
      if (latest !== current) throw taskRefMoved(namedPlace, taskRef, when, recorded, latest);
    }
  }
  finishRelease(db, task, checkout, hidden, now, offBranch);
  return true;
}

/** 解放済みと刻む —— `task/<id>` へ運ばなかった出口は、同じ transaction で failure question を立てる。 */
function finishRelease(db: Db, task: Task, checkout: string, hidden: HiddenGitignoreObservation, now: Date, offBranch: OffBranchExit | undefined): void {
  db.transaction(() => {
    if (offBranch) raiseOffBranchFailure(db, task, offBranch, now);
    recordTaskCheckoutReleased(db, task.id, checkout, hidden, now);
  })();
}

/** ADR 0356 決定2 / ADR 0393 決定2: `task/<id>` へ運ばなかった解放は、`todo` に戻る決着なら failure question を立てる —— 既に立っている(倒された
 *  session)なら足さない。ADR 0485 決定3: 在り処でなく取り置きの question を指す。 */
function raiseOffBranchFailure(db: Db, task: Task, { title, said }: OffBranchExit, now: Date): void {
  const current = getTask(db, task.id)!;
  if (isSettled(current.status) || hasOpenFailureQuestion(db, task.id)) return;
  const pickup = releasePickup(db, task.id);
  const does = pickup === undefined ? undefined
    : holdsCheckout(db, task.id, pickup) ? "holds the task checkout"
    : latestEventOfTask(db, task.id, "task_checkout_beyond_branch_kept")?.payload.pickup === pickup ? "kept the work of the task checkout"
    : undefined;
  registerFailureQuestion(
    db,
    current,
    `${title}: ${current.title}`,
    does ? `${said}\n\nThe board ${does}; the kept-work question on this task says what it holds.` : said,
    now,
    TASK_RETRY + (does ? "It does not resume until the kept-work question is answered. " : ""),
  );
}

/** ADR 0463 決定1・2: read-only 保証を運ぶ type の解放はどの経路でも `task/<id>` を書かず、残り物を観測して記録し、checkout を解放する ——
 *  読めない checkout も写しの host の失敗も、残すべき成果が無いので「読めない」残り物にする。書かないので書く前の突き合わせ(ADR 0373 決定12)も
 *  撃たない —— 動いた `task/<id>` は後の基準比較が名指す。 */
function releaseReadOnlyCheckout(db: Db, place: TaskCheckoutPlace, task: Task, now: Date, branchLost: OffBranchExit | undefined): true {
  const { namedPlace, path: checkout } = place;
  const taskRef = `refs/heads/${taskBranch(task.id)}`;
  // 比べる tip は盤面が渡した値 —— 見届けの checkout は修理子の tip に立つ(ADR 0457 決定3)。ほかは基準の行で、予告中の2値はどちらも通す
  // (ADR 0243 決定2)。基準の行の無い名前は比べない(ADR 0373 決定7)ので、名前の場所の今の値しか残っていない
  const opened = latestEventOfTask(db, task.id, "task_checkout_opened")?.payload;
  const repairTip = opened?.path === checkout ? opened.task_diff?.repair_tip : undefined;
  const row = recordedRef(db, namedPlace.name, taskRef);
  const given = repairTip ? [repairTip] : baselineValues(row ?? refSnapshotValue(namedPlace.path, taskRef)).filter(isSha);
  const missingBaseline = `the board has no recorded value of ${taskRef} to compare the task checkout with`;
  const read = tryRead("readOnlyResidue", (): TaskCheckoutWriteObservation | undefined =>
    given.length > 0 ? observeTaskCheckout(db, place, task.id, given) : { observation: "unreadable", reason: missingBaseline });
  const residue = read.ok ? read.value : { observation: "unreadable" as const, reason: (read.reason as Error).message };
  if (residue) recordCheckoutObservation(db, task.id, checkout, "task_checkout_read_only_residue", residue, now);
  const hidden = observeHiddenGitignores(db, place, task.id, () => {
    const recordedResidue = latestEventOfTask(db, task.id, "task_checkout_read_only_residue")?.payload;
    const residue = recordedResidue?.path === checkout && recordedResidue.observation === "uncommitted" ? recordedResidue.paths : [];
    if (given.length === 0) throw new Error(missingBaseline);
    // ADR 0511 決定2: read-only 保証を運ぶ type の base は基準の値 —— 予告中の2値はどちらも
    return { residue, worktrees: given.map((head) => ({ path: "", head })) };
  });
  finishRelease(db, task, checkout, hidden, now, branchLost);
  return true;
}

/** ADR 0345 決定1: `task_checkout_released` を刻む前に止まっても、同じ checkout の観測を重ねない。 */
function recordCheckoutObservation(
  db: Db,
  taskId: string,
  path: string,
  kind: "task_checkout_written_after_completion" | "task_checkout_read_only_residue",
  observation: TaskCheckoutWriteObservation,
  at: Date,
): void {
  if (latestEventOfTask(db, taskId, kind)?.payload.path === path) return;
  appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind, path, ...observation }, at });
}

/** ADR 0499 決定5: work is already recorded or held, so a diagnostic failure cannot change its release. ADR 0511 決定2: the bases are what the
 *  release record holds for each worktree. They are read from the named place, where the board keeps released work; the repos a release compares
 *  in are temporary and differ by route. */
function observeHiddenGitignores(
  db: Db,
  place: TaskCheckoutPlace,
  taskId: string,
  readReleaseRecord: () => { worktrees: ComparisonBases["worktrees"]; residue?: string[] },
): HiddenGitignoreObservation {
  const hidden = tryRead("hiddenGitignores", () => {
    const { worktrees, residue } = readReleaseRecord();
    return boardHiddenGitignores(place.path, { worktrees, objectsFrom: place.namedPlace.path }, residue);
  });
  if (hidden.ok) return { paths: hidden.value };
  return { reason: hideTaskCheckoutLocations(db, taskId, hidden.reason instanceof Error ? hidden.reason.message : String(hidden.reason)) };
}

function recordTaskCheckoutReleased(db: Db, taskId: string, path: string, hiddenGitignores: HiddenGitignoreObservation, at: Date): void {
  appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_checkout_released", path, hidden_gitignores: hiddenGitignores }, at });
}

/** ADR 0485 決定1: repo は読めたが、運ぶか取り置く段が落ちた。読めない repo と同じく worktree に下げ、理由は区別する。 */
class UncarryableCheckoutError extends CheckoutUnreadableError {}

/** 盤面が `task/<id>` を書く前に直の ref と基準を確かめ、今の値を返す。行の無い解放は比べず、不一致は `was: … / now: …` で拒む。 */
function taskRefAsRecorded(db: Db, namedPlace: WorkspaceConfig, ref: string, when: string, operation?: "release"): string {
  const current = refSnapshotValue(namedPlace.path, ref);
  const expected = recordedRef(db, namedPlace.name, ref);
  // ADR 0480 決定2: 人間は欠けた記録を直せず、拒めば回答を永久に拒むので、行の無い解放は比べずに運ぶ。
  const compare = operation !== "release" || holdsBaseline(db, namedPlace.name);
  if (current.startsWith("symref=") || (compare && !baselineAllows(expected, current))) throw taskRefMoved(namedPlace, ref, when, expected, current);
  return current;
}

function taskRefMoved(workspace: WorkspaceConfig, ref: string, when: string, expected: string | undefined, current: string | undefined): RefsMovedError {
  return new RefsMovedError(`workspace ${workspace.name}: refs changed ${when} — was: ${expected || "absent"} ${ref}, now: ${current || "absent"} ${ref}`);
}

export const TASK_RETRY = `"retry" picks this task up again at the queue head in a new task checkout; if its task branch was lost, the board makes it again from the fork source. `;

export function hasOpenFailureQuestion(db: Db, taskId: string): boolean {
  return db
    .prepare(
      `SELECT 1 FROM tasks WHERE type = 'question' AND status = 'todo' AND parent_id = ?
         AND question_cancel_option IS NOT NULL AND question_breached_decision IS NULL AND question_instruction_stop IS NULL`,
    )
    .get(taskId) !== undefined;
}

/** ADR 0356 決定5: merge back advances the target ref without switching branches. ADR 0359 決定2: it carries the value the baseline
 *  comparison just checked (the base line holds it), never a fresh read — a carried ref that moved since is refused as a moved ref.
 *  ADR 0528 決定3: from the protected branch it carries `required`, the commit that a dependency's event recorded, however far that branch has moved since.
 *  ADR 0492 決定1: a conflict throws `MergeBackConflictError` and writes nothing — the caller decides who receives it. */
function mergeBackInto(db: Db, workspace: WorkspaceConfig, target: string, taskId: string, now: Date, source = `refs/heads/${taskBranch(taskId)}`, required?: string): void {
  const carried = shortRef(source);
  const ref = `refs/heads/${target}`;
  const oldTip = requiredRef(workspace.path, ref);
  const protectedSide = source === exactProtectedBranchRef(workspace);
  const verified = protectedSide && required ? required : comparedValue(db, workspace, source, `carry it into ${target}`);
  const included = () => {
    if (required === undefined || verified === requiredRef(workspace.path, source)) {
      recordResolverInclusion(db, target, source, exactProtectedBranchRef(workspace), now);
    }
  };
  if (isAncestor(workspace, verified, oldTip)) {
    included();
    return;
  }
  if (!protectedSide && resolutionForHuman(db, workspace, target, taskId)) throw new ResolutionForHumanError(carried, target);
  const sha = isAncestor(workspace, oldTip, verified) ? verified : mergeCommit(db, workspace, oldTip, verified, `Merge ${carried} into ${target}`);
  if (sha === undefined) throw new MergeBackConflictError(carried, target);
  const cause = protectedSide
    ? { reason: "catch_up" as const, taskId: taskIdOfBranch(target) }
    : { reason: "merge_back" as const, taskId };
  advanceBranch(db, workspace, ref, oldTip, sha, { ...cause, at: now });
  included();
}

/** ADR 0492 決定7: 解き手 `taskId` の解決を書く先 `target` へ運ぶのは人間 —— 解き手を立てるときの判定(`humanReceivesConflict`)を、解き手が解いた conflict
 *  (pickup で記録した2つの値の conflict)に当てる。解き手でなければ false。 */
function resolutionForHuman(db: Db, workspace: WorkspaceConfig, target: string, taskId: string): boolean {
  const values = resolverValuesOf(db, taskId);
  return values !== undefined && humanReceivesConflict(db, getTask(db, taskIdOfBranch(target))!, conflictedPaths(workspace, values.target, values.counterpart));
}

/** ADR 0359 決定2 / ADR 0370 決定1: 盤面が比べた `ref` の値 —— 比べた後に動いていれば、`refused`(盤面がしなかったこと)を言って動いた ref として
 *  投げる。merge back の運ばれる側と、`discardMergeBack` が書く前の書く先と運ばれる側を守る。 */
function comparedValue(db: Db, workspace: WorkspaceConfig, ref: string, refused: string): string {
  const verified = recordedRef(db, workspace.name, ref);
  const live = requiredRef(workspace.path, ref);
  if (verified !== live) throw new RefsMovedError(`workspace ${workspace.name}: ${ref} is ${live}, not ${verified ?? "a value"} the board compared, so the board did not ${refused}.`);
  return verified;
}

function incomingRef(named: WorkspaceConfig, carried: string): string {
  return carried === shortRef(exactProtectedBranchRef(named)) ? exactProtectedBranchRef(named) : `refs/heads/${carried}`;
}

/** 依存の成果を上の段から下へ運ぶ組か —— 運ばれる側が保護ブランチか、書く先の祖先のブランチ。この組を書く先の内容だけの merge で閉じると、書く先が後で
 *  上へ帰るときに、もう上に届いているほかの仕事を消す。だから、捨てる手を勧めも書きもしない。 */
const carriesDown = (db: Db, named: WorkspaceConfig, { target, carried }: ConflictPair): boolean =>
  incomingRef(named, carried) === exactProtectedBranchRef(named) ||
  ancestorsFromTop(db, getTask(db, taskIdOfBranch(target))!).some(({ id }) => taskBranch(id) === carried);

/** ADR 0492 決定9: 配達を止めた question への `abandon` —— 運ばれる側の内容を捨て、書く先に `git merge -s ours` と同じ記録(書く先の tree、親は書く先と
 *  運ばれる側の値)を盤面の書き込みの口で書く。書く先が運ばれる側の tip をもう祖先に持つ(ADR 0507 決定3)・運ばれる側のブランチが無い・持ち主が cancel 済みなら書かずに閉じる
 *  —— 拒めば出口が無く、書いた後に回答が落ちても答え直しで閉じる。ADR 0504 決定3: 収束が (書く先, 運ばれる側) をもう導かなければ書かずに閉じ、そう言う文
 *  (`notCarriedNotice`)を返す。ほかの手が書く先を専有している間は拒む(決定5)。依存を運ぶ組(`carriesDown`)の question は `abandon` を受けないので、ここへ来ない。 */
export function discardMergeBack(db: Db, named: WorkspaceConfig, { target, carried }: ConflictPair, now: Date): string | undefined {
  const taskId = taskIdOfBranch(carried);
  if (taskBranchLostInForce(db, taskId) || !taskBranchExists(named, taskId) || getTask(db, taskIdOfBranch(target))?.status === "cancelled") return undefined;
  if (historyHolds(named, `refs/heads/${target}`, `refs/heads/${carried}`)) return undefined;
  const notCarried = notCarriedNotice(db, named, { target, carried }, () => now, false);
  if (notCarried) return notCarried;
  if (heldByAnotherHand(db, named, { taskId, target })) {
    throw new DomainError(
      `${target} is held by another hand (its owner's session or teardown, ${carried}'s teardown, or a conflict receiver on it), so the board did not discard ${carried}'s work; ` +
        "answer `abandon` again once it has finished.",
    );
  }
  const ref = `refs/heads/${target}`;
  const oldTip = comparedValue(db, named, ref, `discard ${carried}'s work there`);
  const carriedTip = comparedValue(db, named, `refs/heads/${carried}`, `discard its work in ${target}`);
  const tree = git(named.path, "rev-parse", `${oldTip}^{tree}`);
  const sha = writeBoardMerge(db, named, tree, oldTip, carriedTip, `Merge ${carried} into ${target}, discarding its work`);
  advanceBranch(db, named, ref, oldTip, sha, { reason: "merge_back", taskId, at: now });
  return undefined;
}

/** merge back の作業台の question の選択肢 —— 取り込みの道(ADR 0371 決定2)の1つの入口。 */
const MERGE_BACK_WORKBENCH_OPTIONS = ["take in"] as const;

/** ADR 0492 決定5・6: 書く先 `target` の生きている受け手 —— question が開いている作業台(merge back の作業台か、根の追いつきの作業台 —— ディスクの在不在では
 *  数えない)か、未決着の解き手(ADR 0482 の根の解き手も、同じ `task/<root>` への merge back の受け手と直列になる)。その question か解き手の id。 */
function liveMergeBackReceiver(db: Db, workspace: WorkspaceConfig, target: string): string | undefined {
  return openMergeBackWorkbenchesOn(db, target)[0] ?? liveCatchUpWorkbench(db, taskIdOfBranch(target), exactProtectedBranchRef(workspace)) ?? liveResolverOn(db, target);
}

/** ADR 0492 決定5: `task/<root>` を merge back の受け手が専有している間の、根の側の回答の拒否(盤面は書かない)—— `did` は盤面がしなかったこと、`answer` は答え直す回答。 */
export function heldByMergeBackRefusal(db: Db, branch: string, did: string, answer: string, catchUp?: string): string {
  const question = catchUp ?? openMergeBackWorkbenchesOn(db, branch)[0];
  const receiver = question && `${workbenchLabel(db, question)} question ${question}`;
  if (receiver) return `${branch} is held by ${receiver}, so the board did not ${did}; this answer is refused. Answer \`${answer}\` again once that question has closed.`;
  return withDefinitions(
    `${branch} is held by the receiver of a merge back into it — a conflict resolver or a workbench question — so the board did not ${did}; ` +
      `this answer is refused. Answer \`${answer}\` again once that receiver has finished.`,
    "conflictResolver",
  );
}

/** merge back の conflict の作業台を開き、その在り処・そこで打つ merge・tip の条件・捨て方を言って `take in` の回答で終える文(spec #3273
 *  text A1 —— 作業台の question の本文と、取り込むものの無い `take in` の拒否文)。依存を運ぶ組(`carriesDown`)では捨て方を言わない。作業台を開けなければその理由を言い、答え直しが開き直す(text A7d)。 */
function mergeBackWorkbenchText(db: Db, workspace: WorkspaceConfig, base: string, { carried, target }: MergeBackConflictError): string {
  const discard = (merge: string) => (carriesDown(db, workspace, { target, carried }) ? "" : `To discard ${carried}'s work instead, record that with \`git merge -s ours ${merge}\`. `);
  const exit = (merge: string) => `${discard(merge)}Then answer \`${MERGE_BACK_WORKBENCH_OPTIONS[0]}\`.`;
  return workbenchConflict(workspace, base, { subject: carried, carried: incomingRef(workspace, carried), target, exit, humanWork: humanWorkReceives(db, target) }, ".");
}

/** ADR 0492 決定7: 解き手の解決が人間しか書けないものに当たった(`humanReceivesConflict`)—— 解き手のブランチ `carried` を運ぶ作業台を開き、そこで merge して
 *  確かめる手と `take in` の回答で終える文。merge は clean でありうるので、conflict とは言わない。開けなければその理由を言い、答え直しが開き直す。 */
function resolutionForHumanText(db: Db, workspace: WorkspaceConfig, base: string, { carried, target }: MergeBackConflictError): string {
  const lead =
    `The conflict resolver's merge in ${carried} is for a human to write into '${target}' — ${target} belongs to a human's task, ` +
    "or the merge touches a path only a human writes or a gitlink — so the board did not merge it back.";
  const opened = openWorkbenchOrSayWhy(workspace, base, target, `refs/heads/${carried}`, lead, ".", humanWorkReceives(db, target));
  if (typeof opened === "string") return opened;
  const merge = boardBranch(carried);
  return (
    `${lead} The board opened the workbench at ${opened.path} for it. There, on ${target}, run \`git merge ${merge}\` ${fromOwnClone(target, merge)}, ` +
    `then check the result and commit. ${tipCondition(target, carried)} To discard ${carried}'s work instead, record that with \`git merge -s ours ${merge}\`. ` +
    `Then answer \`${MERGE_BACK_WORKBENCH_OPTIONS[0]}\`.`
  );
}

/** 託した作業台の question と、作業台を開き直した拒否の文。盤面は託された merge が解き終わっているかを知らないので、どちらでも成り立つ文にする。review を
 *  判じるのは解き手の完了だけなので、受けていないと言う(ADR 0482 の Status 追記、#5541)。 */
function handoffWorkbenchText(named: WorkspaceConfig, base: string, target: string, carried: string, tip: string): string {
  const { path } = openWorkbench(named, base, target, `refs/heads/${carried}`, tip);
  return `The conflict resolver handed off its merge (${tip}) at ${path}. This resolution has not been reviewed, so check it before you take it in. ` +
    `If anything needs fixing, such as remaining conflict markers, fix it and commit on ${target}, keeping ${tip} in its history. ` +
    `If nothing does, you do not need to commit. Then answer \`${MERGE_BACK_WORKBENCH_OPTIONS[0]}\`.`;
}

/** ADR 0482 決定11: open at the resolver's tip before recording the handoff and cancellation together. */
export function prepareConflictHandoff(db: Db, resolver: Task, place: RunPlace, base: string, analysis: string, at: Date): (actorId: string, now: Date) => Task {
  const mark = resolverMarkOf(db, resolver.id);
  if (!mark) throw new DomainError("only a conflict resolver can hand a conflict to a human");
  if (getTask(db, resolver.id)?.status !== "in_progress") throw new DomainError("only a running conflict resolver can hand off its work");
  assertTaskCheckout(place, resolver.id);
  const named = place.namedPlace;
  const carried = taskBranch(resolver.id);
  const tip = acceptWorkerTip(db, place, resolver.id, at, "conflict_handoff");
  const { target } = mark;
  const instructions = handoffWorkbenchText(named, base, target, carried, tip);
  const title = `Resolve the conflict handed off to ${target}`;
  const ownerId = taskIdOfBranch(target);
  return (actorId, now) => db.transaction(() => {
    const question = registerTask(db, {
      type: "question",
      title,
      purpose: `${instructions}\n\nResolver analysis\n\n${analysis}`,
      completion_criteria: `a human finishes and takes in the conflict resolution on ${target}`,
      question: [{ title, options: [...MERGE_BACK_WORKBENCH_OPTIONS], recommendation: MERGE_BACK_WORKBENCH_OPTIONS[0] }],
      question_kind: { kind: "merge_back_workbench", target, carried },
      parent_id: ownerId,
    }, now, BOARD_ACTOR_ID, "board");
    recordResolverHandoff(db, resolver.id, question.id, tip, actorId, now);
    if (mark.counterpart === exactProtectedBranchRef(named)) {
      appendEvent(db, { taskId: ownerId, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "conflict_fell_to_workbench", question_id: question.id }, at: now });
    }
    return question;
  })();
}

/** ADR 0492 決定6 / ADR 0371 決定2 / ADR 0482 決定11: merge back または託した作業台への `take in` —— 作業台の tip を書く先へ取り込み、作業台を残した(か消せなかった)
 *  文を返す。書く先が運ばれる側の tip をもう祖先に持つ(人間が `take_in_work` で取り込んだ、ADR 0507 決定3)か運ばれる側のブランチが無ければ、取り込まずに閉じる ——
 *  拒めば持ち主に出口が無い。ADR 0504 決定3: 収束が (書く先, 運ばれる側) をもう導かなければ取り込まずに閉じ、作業台の解決が運ばれないと言う文
 *  (`notCarriedNotice`)を返す。取り込むものが無ければ作業台を開き直し、その在り処を言って拒む。人間が作業台で直せる拒否は回答の拒否にする。 */
export function takeInMergeBackWorkbench(db: Db, named: WorkspaceConfig, pair: ConflictPair, intake: IntakeContext): string | undefined {
  return orHumanWorkRefusal(named, () => takeInConflictWorkbench(db, named, pair, intake));
}

function takeInConflictWorkbench(db: Db, named: WorkspaceConfig, { target, carried }: ConflictPair, intake: IntakeContext): string | undefined {
  const ref = incomingRef(named, carried);
  const protectedSide = ref === exactProtectedBranchRef(named);
  const taskId = taskIdOfBranch(carried);
  if (!protectedSide && (taskBranchLostInForce(db, taskId) || !taskBranchExists(named, taskId))) return undefined;
  const notCarried = notCarriedNotice(db, named, { target, carried }, intake.now, true);
  if (notCarried) return notCarried;
  const cancelled = protectedSide ? undefined : latestEventOfTask(db, taskId, "task_cancelled")?.payload;
  if (cancelled && "resolver_handoff" in cancelled) {
    const { tip } = cancelled.resolver_handoff;
    if (isAncestor(named, tip, `refs/heads/${target}`)) return undefined;
    const ref = `refs/heads/${carried}`;
    if (taskRefAsRecorded(db, named, ref, "before workbench intake") !== tip) throw new DomainError(`The handoff no longer has its recorded tip ${tip} on ${carried}.`);
    const otherTasks = taskWriteOtherTasks(db, named, { target, carried, again: "answer again" });
    const beforeWrite = (read: VerifiedTip) => {
      const values = resolverValuesOf(db, taskId);
      if (values === undefined) throw new Error(`Missing recorded merge inputs for handoff from ${carried}.`);
      const literalGit = (repo: string, ...args: string[]) => workerRepoGit(repo, "--literal-pathspecs", ...args);
      const unresolved = conflictedPaths(named, values.target, values.counterpart).filter(({ path }) => {
        const entry = entryAt(read.verified, read.tip, path, literalGit);
        return entry !== undefined && ["100644", "100755"].includes(entry.mode) && hasResolverConflictMarkers(workerRepoGit(read.verified, "cat-file", "blob", entry.sha));
      });
      if (unresolved.length > 0) {
        throw new IntakeRefusedError(`Resolve the remaining conflict markers and commit on ${target} before answering \`take in\`.\n${unresolved.map(({ path }) => `- ${displayWorktreePath(path)}`).join("\n")}`);
      }
    };
    const taken = takeInExistingWorkbench(db, named, target, ref, taskId, { ...intake, humanInstructionSource: taskIdOfBranch(target) }, { checks: { otherTasks, beforeWrite } });
    if (taken) return taken.kept;
    throw new DomainError(handoffWorkbenchText(named, intake.workbenchBase, target, carried, tip));
  }
  if (historyHolds(named, `refs/heads/${target}`, ref)) return undefined;
  const taken = takeInMergeBack(db, named, { target, carried }, { ...intake, entry: "merge_back_workbench" });
  if (taken === undefined) {
    const conflict = new MergeBackConflictError(carried, target);
    throw new DomainError(
      !protectedSide && resolutionForHuman(db, named, target, taskId) ? resolutionForHumanText(db, named, intake.workbenchBase, conflict) : mergeBackWorkbenchText(db, named, intake.workbenchBase, conflict),
    );
  }
  return taken.kept;
}

/** ADR 0492 決定2・3・7・8: conflict した書く先の受け手を立てる —— agent の書く先には盤面が解き手を立てる(付帯子でない独自の種類の子、親は書く先の持ち主、
 *  相手側は運ばれる側のタスクブランチ)。人間担当の書く先(書き始めたかに依らない)、人間が実装した持ち主(ADR 0459 決定5)、人間しか書けない path か
 *  gitlink に当たる conflict、倒れた解き手の後、運ぶ内容ごとの2本の後、担い手が門を通らないときは作業台と question。解き手自身の merge back の
 *  conflict(運ばれる側が解き手)も同じ道を通る。 */
function receiveMergeBackConflict(db: Db, workspace: WorkspaceConfig, base: string, conflict: MergeBackConflictError, now: Date, assigneeDeps?: AssigneeDeps): void {
  const { carried, target } = conflict;
  if (conflict instanceof ResolutionForHumanError) {
    raiseMergeBackWorkbench(db, workspace, base, conflict, now, resolutionForHumanText(db, workspace, base, conflict));
    return;
  }
  const owner = getTask(db, taskIdOfBranch(target))!;
  const protectedRef = exactProtectedBranchRef(workspace);
  const counterpart = incomingRef(workspace, carried);
  const conflicted = conflictedPaths(workspace, `refs/heads/${target}`, counterpart);
  const toWorkbench =
    humanReceivesConflict(db, owner, conflicted) || (counterpart === protectedRef
      ? nextCatchUpReceiver(db, owner.id, protectedRef) === "workbench"
      : mergeBackNeedsWorkbench(db, target, carried, protectedRef));
  const mark = { target, counterpart };
  if (toWorkbench || !registerResolver(db, owner, { mark, conflicted: conflicted.map(({ path }) => path), prNumber: null }, now, assigneeDeps)) {
    raiseMergeBackWorkbench(db, workspace, base, conflict, now);
  }
}

/** ADR 0492 決定7 / ADR 0482 決定5 / ADR 0459 決定5: 書く先 `owner` の conflict を人間が受ける(解き手を立てず作業台と question)—— 持ち主が人間担当(書き始めたかに
 *  依らない)か、人間が実装した(写す担い手が agent でない)か、conflict が人間しか書けない path か gitlink に当たる。根の追いつきと merge back が同じこれを読む。
 *  人間しか書けない path の判定(sandbox)が tasks を読むので、ここに置く。 */
export function humanReceivesConflict(db: Db, owner: Task, conflicted: ConflictedPath[]): boolean {
  const carrier = lineageCarrier(db, owner);
  return (
    isHumanAssigned(owner) ||
    (carrier.kind === "executor" && carrier.name === HUMAN_ACTOR_ID) ||
    conflicted.some(({ path, gitlink }) => gitlink || isHumanOnlyPath(path))
  );
}

/** ADR 0492 決定4・6・7: conflict した書く先に作業台を受け手として立てる —— 作業台を開き(書き始めた人間担当の work ならその作業台、ADR 0382 決定3)、書く先の
 *  持ち主の子として question を立てる。持ち主が待つ子なので、開いている間は表示・pickup・完了の門・早期統合のどれでも持ち主は blocked。作業台を
 *  開けなくても question は立てる —— question が受け手で、答え直しが作業台を開き直す。 */
function raiseMergeBackWorkbench(
  db: Db,
  workspace: WorkspaceConfig,
  base: string,
  conflict: MergeBackConflictError,
  now: Date,
  purpose = mergeBackWorkbenchText(db, workspace, base, conflict),
): void {
  const { carried, target } = conflict;
  const title = `take in the merge of ${carried} into ${target}`;
  registerTask(
    db,
    {
      type: "question",
      title,
      purpose,
      completion_criteria: `a human takes in a workbench tip that merges ${carried} into ${target}`,
      question: [{ title, options: [...MERGE_BACK_WORKBENCH_OPTIONS], recommendation: MERGE_BACK_WORKBENCH_OPTIONS[0] }],
      question_kind: { kind: "merge_back_workbench", target, carried },
      parent_id: taskIdOfBranch(target),
    },
    now,
    BOARD_ACTOR_ID,
    "board",
  );
}

/** text A1 / A2 の共通の形: (書く先, 運ばれる側) の作業台を開き、その在り処・そこで打つ merge・tip の条件を言って `exit` で終える。開けなければ
 *  その理由を言い、答え直しが開き直す(text A7d、`stop` で閉じる)。`carried` は運ばれる側の ref(`board/` の下にはその短い名前)、`subject` は
 *  文の主語。 */
function workbenchConflict(
  workspace: WorkspaceConfig,
  base: string,
  { subject, carried, target, exit, humanWork = false }: { subject: string; carried: string; target: string; exit: (merge: string) => string; humanWork?: boolean },
  stop: string,
): string {
  const conflict = `${subject} does not merge cleanly into '${target}'.`;
  const opened = openWorkbenchOrSayWhy(workspace, base, target, carried, conflict, stop, humanWork);
  if (typeof opened === "string") return opened;
  const source = shortRef(carried);
  const merge = boardBranch(source);
  return (
    `${conflict} The board opened the workbench at ${opened.path} for it${lacksCarried(opened.owner) ? `; its tip does not contain ${source}` : ""}. There, on ${target}, run \`git merge ${merge}\` and resolve the conflict ` +
    `${fromOwnClone(target, merge)}. ${tipCondition(target, source)} ${exit(merge)}`
  );
}

/** spec #3273 の ADR 0382 の上書きの「文」: 盤面の手が conflict し、作業台の tip が書く先に含まれない(人間の commit がある)—— その tip は
 *  運ばれる側を含まない。人間担当の work 自身の作業台では、子を含まない tip は盤面の手の側に判定される(鍵に子が入らない)。 */
const lacksCarried = (owner: WorkbenchOwner) => (owner.kind === "mine" && owner.lacksCarried) || owner.kind === "board";

/** spec #3273 text の `{tip}`。 */
const tipCondition = (target: string, source: string) =>
  `Your tip must contain both ${target} as the board has it now (\`${boardBranch(target)}\`) and ${source}, with nothing uncommitted.`;

/** 拒否の中で作業台を開く(ADR 0371 決定7)。開けなければ、在り処を言わない拒否文(text A7d)を返す —— `lead` は場面の文、`stop` で閉じる。 */
function openWorkbenchOrSayWhy(workspace: WorkspaceConfig, base: string, target: string, carried: Carried, lead: string, stop: string, humanWork = false): { path: string; owner: WorkbenchOwner } | string {
  const opened = tryRead("workbenchOpening", () => {
    if (!humanWork) return openWorkbench(workspace, base, target, carried);
    // ADR 0382 決定3: 書き始めた人間担当の work には自身の作業台で —— 子の入口は鍵に入らない
    const { path } = openHumanWorkWorkbench(workspace, base, target);
    return { path, owner: judgeOnDisk(workspace, path, target, carried, false) };
  });
  if (opened.ok) return opened.value;
  const { reason } = opened;
  if (reason instanceof WorkbenchUnreadableError) return `${lead} The board cannot read the workbench at ${reason.at} (${reason.message}); repair it by hand, then answer again${stop}`;
  return `${lead} ${couldNotOpenWorkbench(reason, "answer again and it opens it again", { stop })}`;
}

/** ADR 0376 決定4 / ADR 0395 決定1: 出元 repo の `task/<root>`(PR が在ればその head)に盤面の知らない commit がある —— head が local の `task/<root>` の祖先で
 *  ない。そのとき盤面は merge も push もせず、(`task/<root>`, GitHub の head) の作業台を開いて `board/origin/task/<root>` をその head に置き、
 *  中身を見るコマンド・そこで打つ merge・tip の条件・答え直す回答を言う(spec #3273 text D1。開けなければ A7d)。clean に merge できるかは
 *  問わない。head が祖先なら undefined。 */
export function outsideCommitsStop(workspace: WorkspaceConfig, workbenchBase: string, taskId: string, head: string): PromotionStopError | undefined {
  const target = taskBranch(taskId);
  if (isAncestor(workspace, head, `refs/heads/${target}`)) return undefined;
  const carried = outsideHead(taskId, head);
  const repo = repositoryLabel(workspace.head_repo!);
  const found = `Head repo ${repo}'s ${target} holds commits the board did not push (${head}).`;
  const opened = openWorkbenchOrSayWhy(workspace, workbenchBase, target, carried, found, ".");
  if (typeof opened === "string") return new PromotionStopError(opened);
  const source = shortRef(carriedRef(carried));
  const merge = boardBranch(source);
  return new PromotionStopError(
    `${found} See them with \`git log --stat ${target}..${merge}\` in the workbench at ${opened.path}. The board does not merge outside commits itself: ` +
      `there, on ${target}, run \`git merge ${merge}\` ${fromOwnClone(target, merge)}. ${tipCondition(target, `${target} on head repo ${repo} (\`${merge}\`)`)} Then answer \`retry\`.`,
  );
}

const outsideHeadWorkbench = (workspace: WorkspaceConfig, base: string, taskId: string) => workbenchAt(workspace, base, taskBranch(taskId), outsideHeadRef(taskId));

/** 印の値(無ければ undefined)。作業台を開く前に読む —— 開き直しは人間の作業の無い作業台を作り直し、印ごと消す。読めなければ「まだ拒んでいない」と
 *  答えずに投げる(ADR 0427 決定1)。 */
export function refusedOnceHead(workspace: WorkspaceConfig, base: string, taskId: string): string | undefined {
  const at = outsideHeadWorkbench(workspace, base, taskId);
  if (!placeHasRepository(at)) return undefined;
  return workbenchRef(realpathSync(at), REFUSED_ONCE);
}

/** push が済んだ印を消す —— 同じ head へもう一度動かされれば、もう一度拒む。 */
export function clearRefusedOnce(workspace: WorkspaceConfig, base: string, taskId: string): void {
  const at = outsideHeadWorkbench(workspace, base, taskId);
  if (placeHasRepository(at)) workerRepoGit(realpathSync(at), "update-ref", "-d", REFUSED_ONCE);
}

/** ADR 0376 決定7 / ADR 0371 決定10: 記録済みの PR の head が盤面の外で巻き戻された・書き換えられた —— `merge` を拒み、(`task/<root>`, GitHub の
 *  head) の作業台を開いて `board/origin/task/<root>` をその head に置き、印をその head にして、戻す・捨てる手順を言う(spec #3273 text A4a・A4b。
 *  開けなければ A7d)。`lacks` は text A4 / A4d の `<branches>` の句。`answerOn` は拒否が question を立て直したときの、次に答える question
 *  (ADR 0394 決定3)—— 無ければ同じ question に答え直す。 */
export function outsidePushRefusal(
  workspace: WorkspaceConfig,
  base: string,
  taskId: string,
  { prNumber, head, headBranch, rewound, lacks, answerOn }: { prNumber: number; head: string; headBranch?: string; rewound: boolean; lacks: string; answerOn?: string },
): string {
  const target = taskBranch(taskId);
  const carried = outsideHead(taskId, head);
  const location = headBranch ? ` (${headBranch})` : "";
  const lead = `PR #${prNumber}'s head${location} was ${rewound ? "moved" : "rewritten"} outside the board to ${head}, which ${lacks}.`;
  const opened = openWorkbenchOrSayWhy(workspace, base, target, carried, lead, ".");
  if (typeof opened === "string") return opened;
  workerRepoGit(opened.path, "update-ref", REFUSED_ONCE, head);
  const source = shortRef(carriedRef(carried));
  const merge = boardBranch(source);
  const discard = `\`git merge -s ours --no-commit ${merge}\`, \`git read-tree -u --reset ${merge}\`, \`git commit\``;
  const place = `${lead} The board opened the workbench at ${opened.path}.`;
  const again = answerOn === undefined ? "again" : `on question ${answerOn}`;
  return rewound
    ? `${place} Answer \`merge\` ${again} and the board pushes that content back. To discard it instead, first run there, on ${target}: ${discard} ` +
        `(or the same in your own clone, then push ${target} to the workbench); then answer \`merge\` ${again}.`
    : `${place} There, on ${target}, either keep that content with \`git merge ${merge}\` ${fromOwnClone(target, merge)}, or discard it with ${discard}. ` +
        `${tipCondition(target, `${headBranch ?? "the PR's observed head"} (\`${merge}\`)`)} Then answer \`merge\` ${again}: the board takes your merge in and pushes it, and CI runs on the result.`;
}

/** ADR 0376 決定6: PR の記録が無い根の巻き戻し —— 出元 repo の head が、盤面が最後に push した値の真の祖先。値は宣言中の fork の記録
 *  (`headRepoRecordRef`)から、盤面自身が push の成功を見て書いた値として読む(決定3 / ADR 0395 決定1・3 / ADR 0422 決定2)。
 *  そのとき盤面は push せず、作業台も開かず、出元 repo への操作2つ(落とされた commit を push し直す / ブランチを消す)を言う
 *  (spec #3273 text D2。`foundPr` は記録の無い見つけた PR)。ADR 0376 決定2: 記録が無ければ止めない。記録と分かれた head は巻き戻しでは
 *  なく、盤面の知らない commit として `outsideCommitsStop` が受ける。巻き戻しでなければ undefined。 */
export function rewindStop(workspace: WorkspaceConfig, taskId: string, head: string, foundPr?: number): PromotionStopError | undefined {
  const branch = taskBranch(taskId);
  const lastPushed = readRef(workspace, headRepoRecordRef(headRepoId(workspace), branch));
  if (lastPushed === "" || lastPushed === head || !isAncestor(workspace, head, lastPushed)) return undefined;
  const target = `head repo ${repositoryLabel(workspace.head_repo!)}'s ${branch}`;
  return new PromotionStopError(
    `${target} was rewound outside the board: it is at ${head} and no longer contains ${lastPushed}, which the board pushed. ` +
      `The board does not push over a rewind. Either push the dropped commits back to ${target} (a fast-forward from ${head} to ${lastPushed}; ` +
      `those commits are in the board's checkout at ${workspace.path} — fetch them from there into your clone, and never push from there), ` +
      `or delete ${target} and the board re-creates it${foundPr === undefined ? "" : ` — deleting it closes PR #${foundPr}`}. Then answer \`retry\`.`,
  );
}

/** ADR 0528 決定3 / ADR 0504 決定1: convergence, the floor and receiver retirement all read the pinned commit. */
function dependencyDelivery(db: Db, named: WorkspaceConfig, id: string) {
  const event = latestEventOfTask(db, id, "dependency_required");
  if (!event || event.payload.workspace !== named.name || taskBranchLostInForce(db, id) ||
    event.id < (latestEventOfTask(db, id, "task_branch_created")?.id ?? 0)) return undefined;
  const target = taskBranch(id);
  const { source, sha } = event.payload;
  const arrived = historyHolds(named, `refs/heads/${target}`, sha);
  return { target, source, sha, arrived, closedAt: event.payload.closed_at };
}

type UndeliveredWork = Extract<WaitedFor, { kind: "undelivered" }>;

/** The open question that stopped the delivery of work to `target`, or to the branch a dependency's commit comes from while that branch lacks it too, and so
 *  on up the line. That question has no parent, so it holds no row by itself (ADR 0492 決定9 / ADR 0543 決定2). A source branch that is gone names none. */
function deliveryStopUpTheLine(db: Db, named: WorkspaceConfig, { target, source, sha }: { target: string; source?: string; sha?: string }): string | undefined {
  const stop = deliveryStopOn(db, target);
  if (stop !== undefined || !source || !sha || source === exactProtectedBranchRef(named)) return stop;
  const above = taskIdOfBranch(shortRef(source));
  if (!taskBranchExists(named, above) || historyHolds(named, source, sha)) return undefined;
  return deliveryStopUpTheLine(db, named, dependencyDelivery(db, named, above) ?? { target: shortRef(source) });
}

/** The row's entry for work that `target` still lacks. `source` is the ref a dependency's commit (`sha`) comes from: from the protected branch no task carries it. */
const undeliveredWork = (db: Db, named: WorkspaceConfig, { taskId, ...work }: { taskId: string; target: string; source?: string; sha?: string }): UndeliveredWork => ({
  kind: "undelivered",
  reason: work.source === undefined ? "below" : "dependency",
  task_id: work.source === exactProtectedBranchRef(named) ? null : taskId,
  question_id: deliveryStopUpTheLine(db, named, work) ?? null,
});

/** The entry for the commit that a dependency requires of `id`'s branch, while the branch lacks it. */
function requiredWork(db: Db, named: WorkspaceConfig, id: string): UndeliveredWork[] {
  const delivery = dependencyDelivery(db, named, id);
  return delivery && !delivery.arrived ? [undeliveredWork(db, named, { ...delivery, taskId: taskIdOfBranch(shortRef(delivery.source)) })] : [];
}

/** ADR 0492 決定6 / ADR 0528 決定3: the finished work that has yet to reach the branch `head` starts from, which keeps pickup behind convergence even before
 *  a conflict receiver is registered. A new child has no branch to compare yet, but its first checkout can already owe work through its fork source.
 *  The pickup gate and the rows read this one answer (ADR 0543 決定1); `refOrClock` is as in `undeliveredMergeBacks`. */
export function undeliveredAtStart(db: Db, named: WorkspaceConfig, defaultWorkspaceName: string | undefined, head: Task, refOrClock: string | (() => Date)): UndeliveredWork[] {
  if (interviewRootIdOf(db, head) === undefined && hasTaskBranch(db, head.id)) {
    return undeliveredMergeBacks(db, named, defaultWorkspaceName, head.id, refOrClock)
      .filter(({ target }) => target === taskBranch(head.id))
      .map((work) => undeliveredWork(db, named, work));
  }
  if (head.type !== "work" || !head.parent_id || resolverMarkOf(db, head.id)) return [];
  const source = lineageAncestors(db, named, head).at(-1);
  return source === undefined ? [] : requiredWork(db, named, source.id);
}

const owesDependency = `(${unsettledSql("status")} AND EXISTS (SELECT 1 FROM events e WHERE e.task_id = tasks.id AND e.kind = 'dependency_required'))`;

function missingDependencies(db: Db, named: WorkspaceConfig, root: string | undefined) {
  const ids = db.prepare(`${subtreeSql("?")} SELECT id FROM tasks
    WHERE workspace = ? AND ${owesDependency}
    AND (? IS NULL OR id IN (SELECT id FROM subtree)) ORDER BY rowid`).pluck().all(root ?? null, named.name, root ?? null) as string[];
  return ids.flatMap(id => {
    const delivery = dependencyDelivery(db, named, id);
    if (!delivery || delivery.arrived) return [];
    const taskId = delivery.source === exactProtectedBranchRef(named) ? id : taskIdOfBranch(shortRef(delivery.source));
    return [{ ...delivery, taskId }];
  });
}

/** ADR 0240 決定4 / ADR 0507 決定1: 帰り先(lineage が指す祖先のタスクブランチ)が tip を祖先に持たない(届いていない)done の work と、その帰り先。`root` があれば
 *  その分解ツリーの中だけ(着地の根ごとの書く先の pass、ADR 0492 決定4)。新しい行から並べる —— 子孫の内容を先に子へ運んでから、子を親へ運ぶ。その後に、依存が
 *  求めた commit をまだ持たないブランチを上の段から並べる(ADR 0528 決定3、`source` と `sha` を持つ)。読めなければ投げる(fail-closed)。
 *  `refOrClock` は `resolveTaskBranchLineage` と同じ: clock なら、届いていると分かった解き手の組を記録し(ADR 0503 決定5)、宣言の repo も確かめる。表示の読みは
 *  保護ブランチの ref を渡し、何も書かない(ADR 0543 決定7)。
 *  shortcut: その workspace の done の子をすべて git で読む —— 収束の書く先の pass は突きのたびに読む。収束が遅くなれば着地の終わった木を SQL で外す。 */
function undeliveredMergeBacks(
  db: Db,
  workspace: WorkspaceConfig,
  defaultWorkspaceName: string | undefined,
  root: string | undefined,
  refOrClock: string | (() => Date),
): Array<{ taskId: string; target: string; source?: string; sha?: string }> {
  const rows = db
    .prepare(
      `${subtreeSql("?")} SELECT id FROM tasks
        WHERE type = 'work' AND status = 'done' AND parent_id IS NOT NULL AND COALESCE(${derivedWorkspaceSql("tasks")}, ?) = ?
          AND (? IS NULL OR id IN (SELECT id FROM subtree))
        ORDER BY rowid DESC`,
    )
    .all(root ?? null, defaultWorkspaceName ?? null, workspace.name, root ?? null) as Array<{ id: string }>;
  const backs = rows.flatMap(({ id }) => {
    const delivery = deliveryOf(db, workspace, id, refOrClock);
    if (delivery.state === "delivered" && typeof refOrClock === "function") {
      recordResolverInclusion(db, delivery.target, `refs/heads/${taskBranch(id)}`, exactProtectedBranchRef(workspace), refOrClock());
    }
    return delivery.state === "undelivered" ? [{ taskId: id, target: delivery.target }] : [];
  });
  return [...backs, ...missingDependencies(db, workspace, root)];
}

/** `taskId` の内容と帰り先の関係 —— 書く先の pass の候補(`undeliveredMergeBacks`、`undelivered` だけ)と (書く先, 運ばれる側) の生死(`pairRetirement`)が
 *  同じこれを読む(ADR 0504 決定1)。`lost` は内容が諦められたかブランチが名前の場所に無い、`no_target` は帰り先がタスクブランチでない(保護ブランチか
 *  帰り先なし)、`owner_cancelled` は帰り先の持ち主が cancel された、`delivered` は帰り先が tip を祖先に持つ(ADR 0507 決定1)。比べられなければ投げる。 */
function deliveryOf(
  db: Db,
  workspace: WorkspaceConfig,
  taskId: string,
  refOrClock: string | (() => Date),
):
  | { state: "lost" }
  | { state: "no_target"; lineage: ReturnType<typeof resolveTaskBranchLineage> }
  | { state: "undelivered" | "delivered" | "owner_cancelled"; target: string; lineage: ReturnType<typeof resolveTaskBranchLineage> } {
  // ADR 0380 決定3: 失われた ref は git で読まない —— give-up が消す(ADR 0392 決定1)ので、在っても task の成果ではない。ADR 0492 決定8: 解き手が運ぶ
  // 元の内容のブランチが失われていれば、その内容も諦められた内容で運ばない
  if (contentGivenUp(db, taskId, exactProtectedBranchRef(workspace)) || !taskBranchExists(workspace, taskId)) return { state: "lost" };
  const lineage = resolveTaskBranchLineage(db, workspace, getTask(db, taskId)!, refOrClock);
  const target = lineage.branch;
  if (!target) return { state: "no_target", lineage };
  // ADR 0492 決定6: cancel 済みの持ち主の書く先には受け手も配達も無い —— 持ち主の cancel は受け手を閉じる
  if (getTask(db, taskIdOfBranch(target))?.status === "cancelled") return { state: "owner_cancelled", target, lineage };
  return { state: historyHolds(workspace, `refs/heads/${target}`, `refs/heads/${taskBranch(taskId)}`) ? "delivered" : "undelivered", target, lineage };
}

/** ADR 0504 決定1: (書く先 `target`, 運ばれる側 `carried`) を収束がもう届いていない内容として導かなければ、その理由。導くなら undefined。根の追いつき
 *  (`carried` が保護ブランチ)は根の着地が終わるまで(`landingOver`)、merge back(`carried` が運ばれる側のブランチ)は運ばれる側の帰り先が `target` で、
 *  まだ入っていない間。依存を運ぶ組は、未決着の書く先が求められた commit をまだ持たない間(ADR 0528 決定3)—— 専有で除く前の導出を読み、受け手自身の専有で自分を退かせない。判じられなければ投げる。呼び手は `judgedPairRetirement` を通す。 */
function pairRetirement(db: Db, workspace: WorkspaceConfig, { target, carried }: ConflictPair, now: () => Date): PairRetired | undefined {
  const owner = taskIdOfBranch(target);
  if (taskBranchLostInForce(db, owner)) return { reason: "side_lost" };
  const requirement = dependencyDelivery(db, workspace, owner);
  if (requirement?.source === incomingRef(workspace, shortRef(carried))) {
    const status = getTask(db, owner)?.status;
    if (status === "cancelled") return { reason: "owner_cancelled" };
    if (!isSettled(status)) return requirement.arrived ? { reason: "carried_in_target" } : undefined;
  }
  if (carried === exactProtectedBranchRef(workspace)) return landingOver(db, owner) ? { reason: "landing_ended", task: owner } : undefined;
  const carriedTask = shortRef(carried).startsWith("task/") ? getTask(db, taskIdOfBranch(shortRef(carried))) : undefined;
  // 保護ブランチでもタスクブランチでもない運ばれる側(登録し直して保護ブランチが変わった名前など)は判じない
  if (!carriedTask) throw new Error(`${carried} is neither the protected branch of workspace ${workspace.name} nor a task branch`);
  const delivery = deliveryOf(db, workspace, carriedTask.id, now);
  if (delivery.state === "lost") return { reason: "side_lost" };
  if (delivery.state !== "no_target" && delivery.target === target) {
    if (delivery.state === "undelivered") return undefined;
    return { reason: delivery.state === "delivered" ? "carried_in_target" : "owner_cancelled" };
  }
  // 帰り先が書く先でなくなった —— 帰り先の判定が読んだもので理由を分ける
  if (delivery.lineage.noReturn) return { reason: "no_return" };
  if (delivery.lineage.landedBy !== undefined) return { reason: "landing_ended", task: delivery.lineage.landedBy };
  return { reason: "content_compared" };
}

/** ADR 0504 決定1・4: (書く先, 運ばれる側) の受け手と、それを名指す question を退かせる理由 —— 収束・解き手の pickup の入口・完了の門・回答の扉がこれ1つを読む。
 *  workspace の Quarantine が開いている間と、判じられない(git の読みや帰り先の判定が落ちる)回は undefined —— 受け手も question も今のまま残す。 */
export function judgedPairRetirement(db: Db, named: WorkspaceConfig, pair: ConflictPair, now: () => Date): PairRetired | undefined {
  if (workspaceNeedsHuman(db, named.name)) return undefined;
  try {
    return pairRetirement(db, named, pair, now);
  } catch (error) {
    console.error(`[workspace] could not judge whether ${pair.carried} is still carried into ${pair.target}; its receiver or question stays as it is:`, error);
    return undefined;
  }
}

/** ADR 0504 決定2・3: 解き手 `resolver` の (書く先, 運ばれる側) がもう導かれなければ、盤面の名義で cancel する書き込み —— pickup の入口(拾わずに)と完了の門
 *  (完了させずに —— 走っている session の止めは完了の verb 自身が承認する)が使う。解き手でないか、導くか、判じられなければ undefined。 */
export function resolverRetirement(db: Db, named: WorkspaceConfig, resolver: Pick<Task, "id">, now: () => Date): ((at: Date) => void) | undefined {
  const mark = resolverMarkOf(db, resolver.id);
  const retired = mark && judgedPairRetirement(db, named, { target: mark.target, carried: mark.counterpart }, now);
  return retired ? (at) => cancelResolverByBoard(db, resolver.id, { resolver_retired: retired }, at, resolver.id) : undefined;
}

/** 回答の扉が言う、(書く先 `target`, 運ばれる側) が導かれなくなった理由。 */
function retiredBecause(retired: PairRetired, target: string): string {
  switch (retired.reason) {
    case "carried_in_target":
      return `it is already in ${target}`;
    case "landing_ended":
      return `the landing of task ${retired.task} has ended`;
    case "content_compared":
      return "an ancestor's content has already reached the protected branch";
    case "no_return":
      return "its lineage has no return branch";
    case "side_lost":
      return "its work was given up or its branch is gone";
    case "owner_cancelled":
      return `the task of ${target} was cancelled`;
  }
}

/** ADR 0504 決定3: (書く先, 運ばれる側) を名指す question への回答の扉 —— 収束がもう導かなければ、書かずに question を閉じる回答が返す文(`workbench` は
 *  作業台の question か)。運ばれる側がもう書く先に入っているとき・導くとき・判じられないときは undefined —— 扉は今どおり進む(入っていれば今どおり黙って閉じる)。 */
export function notCarriedNotice(db: Db, named: WorkspaceConfig, pair: ConflictPair, now: () => Date, workbench: boolean): string | undefined {
  const retired = judgedPairRetirement(db, named, pair, now);
  if (!retired || retired.reason === "carried_in_target") return undefined;
  const { target, carried } = pair;
  return (
    `${carried} is no longer carried into ${target} (${retiredBecause(retired, target)}), so the board wrote nothing to ${target} and closed this question` +
    (workbench ? "; nothing resolved for it in a workbench is carried." : ".")
  );
}

/** ADR 0492 決定6 / ADR 0507 決定1: 帰り先が `task/<taskId>` である子孫の done の work のうち、`task/<taskId>` がまだ tip を祖先に持たない最初のもの。
 *  無ければ、依存が `task/<taskId>` に求めた、まだ届いていない commit(ADR 0528 決定3、`sha` を持つ)。完了の門が読む(pickup の内容の床は `undeliveredAtStart`)。比べられなければ投げる。 */
const undeliveredInto = (db: Db, workspace: WorkspaceConfig, defaultWorkspaceName: string | undefined, taskId: string, now: () => Date) =>
  undeliveredMergeBacks(db, workspace, defaultWorkspaceName, taskId, now).find(({ target }) => target === taskBranch(taskId));

/** ADR 0528 決定2: 完了した `holder` の成果が、`owner` のタスクブランチ(在れば)かその切り出し元に届いているか。同じ木(`parent_id`)の中だけで読む ——
 *  木の外の成果は、issue が閉じたことで済んだと読む。比べられなければ投げる。`refOrClock` は `resolveTaskBranchLineage` と同じで、表示の読みは ref を渡して何も書かない。 */
export function arrivedAtForkSource(db: Db, workspace: WorkspaceConfig, defaultWorkspaceName: string | undefined, owner: Task, holder: Task, refOrClock: string | (() => Date)): boolean {
  if (holder.status !== "done" || treeRootId(db, holder.id) !== treeRootId(db, owner.id)) return false;
  const protectedRef = exactProtectedBranchRef(workspace);
  if (contentGivenUp(db, holder.id, protectedRef) || !taskBranchExists(workspace, holder.id)) return false;
  const tip = `refs/heads/${taskBranch(holder.id)}`;
  if (hasTaskBranchInForce(db, owner.id) && historyHolds(workspace, `refs/heads/${taskBranch(owner.id)}`, tip)) return true;
  const { branch, noReturn, landedTip } = resolveTaskBranchLineage(db, workspace, owner, refOrClock, { beforeFixing: { defaultWorkspaceName } });
  return !noReturn && historyHolds(workspace, branch ? `refs/heads/${branch}` : (landedTip ?? protectedRef), tip);
}

type Requirement = { id: string; source: string; sha: string; closed_at?: string };

/** What `requireDependencyContent` has to do next: nothing, wait for `on`, pin `writes`, or first fetch the protected branch's tip. */
type DependencyStep = { state: "clear" } | { state: "pending"; on: UndeliveredWork[] } | { state: "pin"; writes: Requirement[] } | { state: "fetch" };

/** ADR 0528 決定3: judges without writing or fetching which commits the branches on `head`'s line must contain. `protectedTip` is the freshly fetched tip, once
 *  there is one; `refOrClock` is as in `undeliveredMergeBacks`. */
function dependencyStep(
  db: Db, named: WorkspaceConfig, head: Task,
  met: MetDependency[], refOrClock: string | (() => Date), protectedTip?: Pick<Requirement, "source" | "sha">,
): DependencyStep {
  const line = [...lineageAncestors(db, named, head), head].filter(task => hasTaskBranchInForce(db, task.id) && !isSettled(task.status));
  if (!line.length) return { state: "clear" };
  const refOf = ({ id }: { id: string }) => `refs/heads/${taskBranch(id)}`;
  const holds = (task: { id: string }, sha: string) => historyHolds(named, refOf(task), sha);
  // A requirement that has not arrived is never replaced.
  const outstanding = () => line.flatMap(({ id }) => requiredWork(db, named, id));

  const finished: string[] = [];
  const onItsWay: UndeliveredWork[] = [];
  let closedAt: string | undefined;
  for (const { on, holder } of met) {
    if (holder?.status === "done" && treeRootId(db, head.id) === treeRootId(db, holder.id)) {
      const delivery = deliveryOf(db, named, holder.id, refOrClock);
      const tip = delivery.state === "lost" ? undefined : requiredRef(named.path, refOf(holder));
      if (tip && line.some(task => holds(task, tip))) {
        finished.push(tip);
        continue;
      }
      // Convergence is bringing it to this line. Lost work and work that returns elsewhere may never come, so the closed issue is enough (ADR 0528 決定2)
      if (delivery.state === "undelivered" && line.some(({ id }) => taskBranch(id) === delivery.target)) {
        onItsWay.push({ ...undeliveredWork(db, named, { taskId: holder.id, target: delivery.target }), reason: "dependency" });
        continue;
      }
    }
    if (on.closedAt && on.repo.toLowerCase() === issueRepoOf(named)?.toLowerCase() &&
      (!closedAt || Date.parse(closedAt) < Date.parse(on.closedAt))) {
      closedAt = on.closedAt;
    }
  }
  if (onItsWay.length) return { state: "pending", on: onItsWay };

  for (const sha of finished) {
    // Start at the first branch that already has the finished work.
    const path = line.slice(line.findIndex(task => holds(task, sha)));
    const writes = path.flatMap((task, i): Requirement[] =>
      holds(task, sha) ? [] : [{ id: task.id, source: refOf(path[i - 1]!), sha, closed_at: dependencyDelivery(db, named, task.id)?.closedAt }]);
    if (!writes.length) continue;
    const on = outstanding();
    return on.length ? { state: "pending", on } : { state: "pin", writes };
  }
  if (!closedAt) return { state: "clear" };

  // One commit answers a closure on the whole line: the one a branch above was given for it, or else the protected tip.
  const closed = Date.parse(closedAt);
  const writes: Requirement[] = [];
  let required: Pick<Requirement, "source" | "sha"> | undefined;
  for (const task of line) {
    const cut = latestEventOfTask(db, task.id, "task_branch_created")!;
    // The first commit pinned for this closure or a later one
    const pinned = listEventsOfKinds(db, ["dependency_required"], { after: cut.id }).find(
      ({ task_id, payload }) => task_id === task.id && payload.closed_at !== undefined && Date.parse(payload.closed_at) >= closed,
    )?.payload.sha;
    // GitHub gives closing times in whole seconds, so a closure in the second of the cut may have come after it
    const cutAfter = closed < Math.floor(Date.parse(cut.created_at) / 1000) * 1000;
    if (pinned) {
      required = { source: refOf(task), sha: pinned };
      continue;
    }
    // A branch cut after the closure lacks the content only if the branch it was cut from did
    if (cutAfter && (!required || holds(task, required.sha))) continue;
    if (!writes.length) {
      const on = outstanding();
      if (on.length) return { state: "pending", on };
    }
    required ??= protectedTip;
    if (!required) return { state: "fetch" };
    writes.push({ id: task.id, ...required, closed_at: closedAt });
    required = { source: refOf(task), sha: required.sha };
  }
  // A branch that already holds the commit is pinned too: the record keeps later pickups from carrying a later landing
  return writes.length ? { state: "pin", writes } : { state: "clear" };
}

/** The finished dependencies' work on its way to `head`'s line, as pickup judges it, without writing or fetching (ADR 0543 決定7). Nothing while pickup has yet
 *  to record which commits the line must contain. */
export function dependencyWorkOnItsWay(db: Db, named: WorkspaceConfig, head: Task, met: MetDependency[], protectedRef: string): UndeliveredWork[] {
  const step = dependencyStep(db, named, head, met, protectedRef);
  return step.state === "pending" ? step.on : [];
}

/** ADR 0528 決定3: pin the commits that the branches on `head`'s line must contain, even if no poll saw the dependency open. "pending" holds `head`
 *  until work on its way arrives; "recorded" means that convergence now has something to carry. */
export async function requireDependencyContent(
  db: Db, named: WorkspaceConfig, head: Task,
  met: MetDependency[], auth: GitHubAuth | undefined, now: () => Date,
): Promise<"clear" | "pending" | "recorded"> {
  let step = dependencyStep(db, named, head, met, now);
  if (step.state === "fetch") {
    await refreshProtectedBranch(db, named, auth, now, head.id);
    const source = exactProtectedBranchRef(named);
    step = dependencyStep(db, named, head, met, now, { source, sha: requiredRef(named.path, source) });
  }
  if (step.state === "fetch") throw new Error(`the dependency content of task ${head.id} still asks for the protected branch's tip after it was fetched`);
  if (step.state !== "pin") return step.state;
  const { writes } = step;
  // Publish the whole path at once
  db.transaction(() => {
    for (const { id, ...required } of writes) {
      appendEvent(db, {
        taskId: id, actorId: BOARD_ACTOR_ID, origin: "board", at: now(),
        payload: { kind: "dependency_required", workspace: named.name, ...required },
      });
    }
  })();
  return writes.some(({ id, sha }) => !historyHolds(named, `refs/heads/${taskBranch(id)}`, sha)) ? "recorded" : "clear";
}

/** ADR 0492 決定5: 書く先を今ほかの手が専有している —— 持ち主の session か後始末が走っているか、生きている受け手がいるか、完了した解き手の後始末が
 *  未了(その解き手がまだ運ばれる側の内容を持つ —— 運ばれる側を直接試せば解き手を重ねる)。運ばれる側の後始末が未了なら、その後始末の終わりの突きを待つ。 */
const heldByAnotherHand = (db: Db, workspace: WorkspaceConfig, { taskId, target }: { taskId: string; target: string }, answeredReceiver?: string) => {
  const receiver = liveMergeBackReceiver(db, workspace, target);
  return (receiver !== undefined && receiver !== answeredReceiver) ||
    db.prepare("SELECT 1 FROM tasks WHERE id IN (?, ?) AND (status = 'in_progress' OR teardown_started_at IS NOT NULL)").get(taskIdOfBranch(target), taskId) !== undefined ||
    resolverInTeardownOn(db, target) !== undefined;
};

/** ADR 0555 決定5・6: 書く先 `target` が、打ち切りが効いている根のブランチか、そこへ帰るブランチか。打ち切りは今ある内容を届けないと決めたので、そこへ運べば、答えた時に
 *  あった仕事が後から現れたと読まれる。 */
function returnsToDroppedRoot(db: Db, named: WorkspaceConfig, target: string): boolean {
  for (let branch: string | undefined = target; branch !== undefined; ) {
    const owner = getTask(db, taskIdOfBranch(branch))!;
    if (landingDropped(db, owner.id)) return true;
    branch = lineageTaskBranch(db, named, owner, exactProtectedBranchRef(named));
  }
  return false;
}

/** 今運べる届いていない内容 —— ほかの手が専有する書く先(ADR 0492 決定5)、盤面のバグが配達を止めた書く先(決定9)、打ち切った根へ帰る書く先(続けると答えるまで、
 *  ADR 0555 決定6)と、運ばれる側の記録が今の宣言と食い違うもの(ADR 0435 決定1)を除く。最後の1つは配達だけが外す —— 書く先の pickup と完了の門は、届いていない内容として読み続ける。 */
const deliverable = (db: Db, workspace: WorkspaceConfig, defaultWorkspaceName: string | undefined, root: string | undefined, now: () => Date, answeredReceiver?: string) => {
  const recordAgrees = recordAgreesIn(db, workspace);
  return undeliveredMergeBacks(db, workspace, defaultWorkspaceName, root, now).filter(
    (candidate) =>
      !heldByAnotherHand(db, workspace, candidate, answeredReceiver) &&
      deliveryStopOn(db, candidate.target) === undefined &&
      !returnsToDroppedRoot(db, workspace, candidate.target) &&
      recordAgrees(candidate),
  );
};

/** ADR 0435 決定1: 運ばれる側の記録が今の宣言と一致する(か、書く先の持ち主が未決着で purely-local の)、届いていない内容か。 */
function recordAgreesIn(db: Db, workspace: WorkspaceConfig): (candidate: { taskId: string; target: string }) => boolean {
  const sight = declaredSight(() => workspace);
  return ({ taskId, target }) => mayCarry(db, sight, taskId, workspace.name, !isSettled(getTask(db, taskIdOfBranch(target))?.status));
}

/** `root` の分解ツリーの届いていない内容のうち、記録が今の宣言と食い違うので盤面が運ばないもの(ADR 0435 決定1)の task の id。何も書かない。 */
export function contentNotCarried(db: Db, workspace: WorkspaceConfig, root: string): string[] {
  const recordAgrees = recordAgreesIn(db, workspace);
  return undeliveredMergeBacks(db, workspace, workspace.name, root, exactProtectedBranchRef(workspace)).flatMap((candidate) => (recordAgrees(candidate) ? [] : [candidate.taskId]));
}

/** 盤面のバグが止めた配達の question の選択肢。依存を運ぶ組(`carriesDown`)は `retry` だけを受ける。 */
export const MERGE_BACK_FAILURE_OPTIONS = ["retry", "abandon"] as const;

/** ADR 0492 決定9: 書く先の pass の盤面のバグ —— その書く先への配達だけを止める question を立てる。親を持たない根なので持ち主を塞がない
 *  (書く先の持ち主は done の祖先や人間担当の task でもありうる)。開いている間は `deliverable` がその書く先を飛ばすので、立て直さない。 */
function stopDeliveryOnBoardBug(db: Db, named: WorkspaceConfig, { taskId, target, source, error }: { taskId: string; target: string; source?: string; error: unknown }, now: Date): void {
  const carried = source ? shortRef(source) : taskBranch(taskId);
  console.error(`[workspace] the board failed to merge ${carried} into ${target}; delivery to ${target} stops until its question is answered:`, error);
  const title = `the board failed to merge ${carried} into ${target}`;
  const mayDiscard = !carriesDown(db, named, { target, carried });
  registerTask(
    db,
    {
      type: "question",
      title,
      purpose:
        `The board failed to merge ${carried} into ${target}: ${error instanceof Error ? error.message : String(error)}. This is a failure of the board itself, ` +
        `not of the workspace, so the board stopped delivering to ${target} only; other branches keep receiving work. Answer \`retry\` and the board ` +
        (mayDiscard
          ? `runs this merge back again, or \`abandon\` to discard ${carried}'s work: the board records \`git merge -s ours ${carried}\` on ${target}, which keeps ` +
            `${target}'s content and lets the rest of the work reach it.`
          : "runs this merge again."),
      completion_criteria: mayDiscard
        ? `a human answers whether the board merges ${carried} into ${target} again or discards ${carried}'s work there`
        : `a human has the board merge ${carried} into ${target} again`,
      question: [{ title, options: MERGE_BACK_FAILURE_OPTIONS.slice(0, mayDiscard ? 2 : 1), recommendation: MERGE_BACK_FAILURE_OPTIONS[0] }],
      question_kind: { kind: "merge_back_failure", target, carried },
    },
    now,
    BOARD_ACTOR_ID,
    "board",
  );
}

/** 届いていない merge back を1つずつ運ぶ(1つ運ぶたびに読み直す —— 子孫を運んだ子は、親へ運ぶ内容を新しく持つ)。新しい行から運ぶので、深い
 *  書く先が先に届く。ほかの手が専有する書く先は飛ばし、conflict した書く先は `onConflict` に、失敗の表の `mergeBackCarry` が
 *  `stopDelivery` へ送る失敗で落ちた書く先は `onBoardBug` に渡して、この回はもう書かない。残りの失敗と、`onBoardBug` が無いときの失敗は投げる。 */
function carryMergeBacks(
  db: Db,
  workspace: WorkspaceConfig,
  defaultWorkspaceName: string | undefined,
  root: string | undefined,
  now: () => Date,
  {
    onConflict,
    answeredReceiver,
    onBoardBug,
    beforeFirstWrite = () => true,
  }: {
    /** 今答えている、書く先の受け手の question —— この回答の中ではその専有を配達の妨げに数えない(ADR 0503 決定2)。 */
    answeredReceiver?: string;
    onConflict: (conflict: MergeBackConflictError) => void;
    onBoardBug?: (failure: { taskId: string; target: string; source?: string; error: unknown }) => void;
    /** 運ぶものがあるときだけ、最初の書き込みの前に1回掛ける検査。偽ならこの回は何も書かない。 */
    beforeFirstWrite?: () => boolean;
  },
): void {
  const stopped = new Set<string>();
  let checked = false;
  for (;;) {
    const pending = deliverable(db, workspace, defaultWorkspaceName, root, now, answeredReceiver).filter((candidate) => !stopped.has(candidate.target));
    if (pending.length === 0) return;
    if (!checked && !beforeFirstWrite()) return;
    checked = true;
    const { taskId, target, source, sha } = pending[0]!;
    if (source && sha && source !== exactProtectedBranchRef(workspace) && !historyHolds(workspace, source, sha)) {
      stopped.add(target);
      continue;
    }
    // conflict の受け手を立てる段の失敗も、書く先が分かっているので同じ分け方を通す
    try {
      try {
        mergeBackInto(db, workspace, target, taskId, now(), source, sha);
        continue;
      } catch (err) {
        if (!(err instanceof MergeBackConflictError)) throw err;
        onConflict(err);
      }
    } catch (err) {
      if (!onBoardBug) throw err;
      settleFailure("mergeBackCarry", err, { stopDelivery: ({ error }) => onBoardBug({ taskId, target, source, error }) });
    }
    stopped.add(target);
  }
}

/** ADR 0492 決定4: 収束の書く先の pass —— その workspace(`root` があればその分解ツリー)の届いていない内容を記録と内容から導き、clean なら
 *  運び、conflict すれば受け手を立てる(ほかの手が専有する書く先には書かない —— 決定5)。根の止め(開いている PR、failure question、後始末中の
 *  根、registry)は当てない。名前の場所の故障が人間に出ている workspace には書かない。書く先への merge back の失敗のうち、盤面のバグ(決定9)など
 *  失敗の表の `mergeBackCarry` が `stopDelivery` へ送るものは、その書く先への配達だけを止める question にする。残りと、内容を比べられないことは投げる(呼び手が workspace の
 *  Quarantine にする、決定1)。merge back は名前の場所の HEAD を動かさないので休止位置へ戻す手は要らない。 */
export function deliverMergeBacks(
  db: Db,
  workspace: WorkspaceConfig,
  defaultWorkspaceName: string | undefined,
  /** 作業台を開く基点(ADR 0373 決定9)。 */
  workbenchBase: string,
  now: () => Date,
  /** 運ぶものがあるときだけ、最初の書き込みの前に掛ける基準の比較(ADR 0370 決定1)—— 帯域外の値を運ばない。偽ならこの回は書かない。 */
  compareRefs: () => boolean,
  /** `root`: その根の分解ツリーだけを運ぶ。`assigneeDeps`: 解き手の担い手を掛ける門(ADR 0459 決定5)。 */
  { root, assigneeDeps, answeredReceiver }: { root?: string; assigneeDeps?: AssigneeDeps; answeredReceiver?: string } = {},
): void {
  if (workspaceNeedsHuman(db, workspace.name)) return;
  let compared: boolean | undefined;
  const compareOnce = () => (compared ??= compareRefs());
  try {
    carryMergeBacks(db, workspace, defaultWorkspaceName, root, now, {
      answeredReceiver,
      onConflict: (conflict) => receiveMergeBackConflict(db, workspace, workbenchBase, conflict, now(), assigneeDeps),
      onBoardBug: (failure) => stopDeliveryOnBoardBug(db, workspace, failure, now()),
      beforeFirstWrite: compareOnce,
    });
  } catch (err) {
    settleFailure("mergeBackPass", err, {
      // 比べる前の候補の読みの失敗は、ref が基準から動いたせいなら比較がその Quarantine を名指して立てる(ADR 0370 決定1)
      compareRefsFirst: ({ error }) => {
        if (compared === undefined && !compareOnce()) return;
        throw error;
      },
    });
  }
}

/** 書く先の pass が見る workspace —— 帰り先を持ちうる done の work か、依存が commit を求めた未決着の task(ADR 0528 決定3)の workspace の名前。 */
export function mergeBackWorkspaceNames(db: Db, defaultWorkspaceName: string | undefined): string[] {
  return db
    .prepare(`SELECT DISTINCT COALESCE(${derivedWorkspaceSql("tasks")}, ?) FROM tasks
      WHERE (type = 'work' AND status = 'done' AND parent_id IS NOT NULL) OR ${owesDependency}`)
    .pluck()
    .all(defaultWorkspaceName ?? null)
    .filter((name): name is string => typeof name === "string");
}

/** ADR 0240 決定4: workspace の quarantine の受理の検査がやり直す merge back。届いていない done の work も、依存が求めた commit をまだ持たないブランチも無ければ何もしない
 *  (ネットワークにも出ない)。あれば、走っている session(後始末が未了のものを含む)が無いことを読んでから(ADR 0064)、
 *  保護ブランチの fetch(`refreshProtectedBranch`)→ 帰り先へ merge back → 休止位置へ
 *  戻す、を踏む。どの書き込みも口を通り、基準の行は書いた値に
 *  畳まれる(ADR 0243 決定4)。ADR 0492 決定4: conflict した書く先は飛ばして収束に残す(収束が受け手を立てる)—— conflict でない失敗だけを投げる。
 *  作業台は取り込まない —— conflict の作業台を取り込むのはその question への回答(ADR 0374 決定8 の上書き)。 */
export async function redoMergeBacks(
  db: Db,
  workspace: WorkspaceConfig,
  defaultWorkspaceName: string | undefined,
  auth: GitHubAuth | undefined,
  now: () => Date,
  /** fetch の await の後、ref を読む前の比較(ADR 0370 決定1 / ADR 0373 決定7)。 */
  compareRefs?: () => void,
): Promise<void> {
  // ADR 0492 決定5: 受け手が持つ内容(と、ほかの手が専有する書く先)は撃ち直さない —— それだけなら fetch にも走っている session の拒否にも進まない
  if (deliverable(db, workspace, defaultWorkspaceName, undefined, now).length === 0) return;
  const running = db
    .prepare(
      `SELECT 1 FROM tasks WHERE COALESCE(${derivedWorkspaceSql("tasks")}, ?) = ? AND (status = 'in_progress' OR teardown_started_at IS NOT NULL)`,
    )
    .get(defaultWorkspaceName ?? null, workspace.name);
  if (running) {
    throw new Error(`a session or its teardown is still running in workspace ${workspace.name} — answer again once it has finished`);
  }
  await refreshProtectedBranch(db, workspace, auth, now, null);
  compareRefs?.();
  // どの拒否でも休止位置へ戻す。先に落ちた理由(git の理由)を休止の失敗より優先し、休止の失敗は運び終えたときだけ投げる
  let failure: { error: unknown } | undefined;
  try {
    // ADR 0492 決定4: conflict した書く先は飛ばすだけ —— 受け手は受理の後の収束が立てる
    carryMergeBacks(db, workspace, defaultWorkspaceName, undefined, now, { onConflict: () => {} });
  } catch (error) {
    failure = { error };
  }
  try {
    parkOnProtectedBranch(db, workspace, { taskId: null, at: now() });
  } catch (parkError) {
    if (!failure) throw parkError;
  }
  if (failure) throw failure.error;
}

/** ADR 0103 決定1: 着地の時点で保護ブランチが**盤面自身の記録から外れて**動いていた
 *  ことの証拠。着地経路で quarantine を引き起こす失敗はこれ**だけ**であり(決定4)、
 *  呼び出し元はこの型で「資源の封じ込め」と「回答の拒否」を見分ける。 */
export class OutOfBandProtectedBranchError extends Error {
  constructor(workspaceName: string, branch: string, recorded: string | undefined, actual: string) {
    super(
      `workspace ${workspaceName}: protected branch '${branch}' moved out of band — ` +
        (recorded === undefined
          ? "the board has no recorded position for it"
          : `the board recorded it at ${recorded}`) +
        ` and it now sits at ${actual}`,
    );
  }
}

/** 昇格の失敗の question の本文と retry の拒否にそのまま使う文(ADR 0371 決定11)—— 人間の次の手まで言い切っている。追いつきの conflict
 *  (H6、text A2。作業台を開けなければ A7d)、origin の盤面の知らない commit(text D1)、巻き戻し(text D2)。 */
export class PromotionStopError extends Error {}

/** 追いつきの conflict が (`task/<root>`, 保護ブランチ) の作業台を開いた止まり —— 立つ question がその作業台を `task/<root>` の生きている受け手にする
 *  (ADR 0482 決定5 / ADR 0492 決定6。作業台を開けなくても question が受け手で、答え直しが開き直す)。 */
export class CatchUpConflictStop extends PromotionStopError {
  constructor(message: string, readonly protectedRef: string) {
    super(message);
  }
}

/** ADR 0482 決定2 / ADR 0492 決定5: 根の保護ブランチとの conflict を受ける手の答え —— 解き手を立てた・作業台へ倒す・同じ書く先への merge back の受け手を待つ。 */
export type RootConflictOutcome = "resolver raised" | "workbench" | "held";

/** ADR 0105 決定2: catch the task branch up to the protected ref with the task branch as first parent.
 *  ADR 0356 決定5: a checked-out branch's worktree follows its ref.
 *  ADR 0382 決定1: a conflict opens the (workspace, task branch, protected branch) workbench under `workbenchBase`. */
export function catchUpTaskBranch(
  db: Db, workspace: WorkspaceConfig, taskId: string, workbenchBase: string, now: Date,
  /** ADR 0482 決定2: conflict を解き手に渡す手(conflict した path を受ける)。立てれば作業台を開かない。 */
  raiseResolver?: (conflicted: ConflictedPath[]) => RootConflictOutcome,
): "caught up" | Exclude<RootConflictOutcome, "workbench"> {
  const branch = taskBranch(taskId);
  const ref = `refs/heads/${branch}`;
  const protectedRef = protectedBranchRef(workspace);
  const caughtUp = () => {
    const counterpart = exactProtectedBranchRef(workspace);
    recordResolverInclusion(db, branch, counterpart, counterpart, now);
    return "caught up" as const;
  };
  if (isAncestor(workspace, protectedRef, ref)) return caughtUp();
  // ADR 0492 決定5: merge back の受け手が task/<root> を専有している間は、clean な追いつきも conflict の受け手も書かずに待つ
  if (liveMergeBackReceiverOn(db, branch, exactProtectedBranchRef(workspace)) !== undefined) return "held";
  const taskSha = requiredRef(workspace.path, ref);
  const merged = mergeCommit(db, workspace, taskSha, protectedRef, `Merge ${protectedRef} into ${branch}`);
  const outcome = merged === undefined ? raiseResolver?.(conflictedPaths(workspace, taskSha, protectedRef)) : undefined;
  if (outcome === "resolver raised" || outcome === "held") return outcome;
  if (merged === undefined) {
    // 捨てる文は無い —— もう1つの出口は `abandon promotion` のまま(text A2)。取り込むのは追いつきの作業台の question への `retry` だけなので、`merge` の
    // 中の追いつきも `retry` を言う(ADR 0503 決定3)
    const exit = () => "Then answer `retry`.";
    // 鍵は取り込み(`takeInCatchUp`)と同じ綴りの ref から
    const carried = exactProtectedBranchRef(workspace);
    const message = workbenchConflict(workspace, workbenchBase, { subject: protectedBranch(workspace), carried, target: branch, exit }, ".");
    throw new CatchUpConflictStop(message, carried);
  }
  advanceBranch(db, workspace, ref, taskSha, merged, { reason: "catch_up", taskId, at: now });
  return caughtUp();
}


/** ADR 0103 決定1: 保護ブランチの今の値が盤面の記録と一致すれば返し、一致しなければ(記録に行が無い場合も)帯域外として投げる ——
 *  local 着地と `take in` が書く先の値として使う。 */
function protectedValueAsRecorded(db: Db, workspace: WorkspaceConfig): string {
  const branch = protectedBranch(workspace);
  const ref = `refs/heads/${branch}`;
  const protectedSha = requiredRef(workspace.path, ref);
  const recorded = recordedRef(db, workspace.name, ref);
  if (!baselineAllows(recorded, protectedSha)) throw new OutOfBandProtectedBranchError(workspace.name, branch, recorded, protectedSha);
  return protectedSha;
}

/** ADR 0401 決定4 / ADR 0418 決定2: task の tip(`tip`、省略時は今の `task/<id>`)が保護ブランチ(`protectedSha`、省略時は今の値)に含まれていれば、
 *  この根を持ち込んだ commit —— first-parent の列の上で tip を初めて含む commit、tip 自身が列の上にあれば tip。含まれていなければ undefined。含まれるかは内容(ADR 0105)でなく履歴で読む
 *  —— 別の根が同じ変更を運んでもこの根の着地ではない(ADR 0289 決定3)。列の先頭は他の根の commit でありうる(ADR 0289 決定1)。
 *  ADR 0401 帰結: `task/<id>` が無ければ含まれていると読まない。git が読めなければ投げる。ADR 0401 追記(#3647): hold は question が問うた tip を渡す。 */
export function localLandingCommit(
  workspace: WorkspaceConfig,
  taskId: string,
  tip = `refs/heads/${taskBranch(taskId)}`,
  protectedSha = requiredRef(workspace.path, `refs/heads/${protectedBranch(workspace)}`),
): string | undefined {
  if (!taskBranchExists(workspace, taskId)) return undefined;
  if (!isAncestor(workspace, tip, protectedSha)) return undefined;
  const tipSha = requiredRef(workspace.path, tip);
  const revList = (...args: string[]) => git(workspace.path, "rev-list", ...args, `${tipSha}..${protectedSha}`).split("\n").filter(Boolean);
  // `--first-parent` と `--ancestry-path` を併せると、task の tip が第2親の先にある取り込みの commit を落とす —— 子孫を別に引いて列と突き合わせる
  const descendants = new Set(revList("--ancestry-path"));
  const oldest = revList("--first-parent").filter((commit) => descendants.has(commit)).at(-1);
  // 列の上の最古の子孫の第1親が tip(または子孫が無い)なら、tip 自身が列の上にある
  return oldest === undefined || git(workspace.path, "rev-parse", `${oldest}^1`) === tipSha ? tipSha : oldest;
}

/** ADR 0401 決定4: 取り込みで着地した後に残った鍵の作業台を、取り込みの後と同じ手(`settleTakenInWorkbench`)で片付ける。読めない作業台は
 *  残す —— 着地はもう保護ブランチにあるので拒まない。 */
function settleLandedWorkbench(named: WorkspaceConfig, base: string, target: string, carried: string, landed: string): string | undefined {
  try {
    const place = workbenchOnDisk(named, workbenchAt(named, base, target, carried));
    if (place === undefined) return undefined;
    // ADR 0418 決定3: 包む commit は (書く先の旧値, 取り込んだ tip) —— 第2親が task の tip なら着地の merge で、第2親の無い着地(tip 自身)とともに取り込みではない
    let second: string | undefined;
    gitAnswers(() => (second = git(named.path, "rev-parse", "--verify", "--quiet", `${landed}^2`)));
    const taken = second === undefined || second === requiredRef(named.path, carried) ? undefined : { tip: second, commit: landed };
    return settleTakenInWorkbench(named, place, target, carried, taken, true);
  } catch {
    return undefined;
  }
}

/** ADR 0053 決定3 / ADR 0103: 承認された purely-local の着地を実行する。
 *
 *  帯域外の判定は ff の成否ではなく**盤面自身の記録との突き合わせ**で下す(決定1)。
 *  盤面が自分で進めた保護ブランチは口の畳みで記録に入っている(ADR 0243)ので記録と一致し、一致しない
 *  位置は帯域外の書き込みだけが作る —— ff が黙って飲み込んでいた巻き戻しもこれで
 *  捕まる。記録に行が無い場合も不一致として扱う(ADR 0064 決定6 と同じ fail-closed)。
 *
 *  記録と一致していれば、非 ff は同一 workspace の正当な直列進行である(決定2)。ff できる場合も含め、盤面は
 *  Tidepool 名義の真の merge commit(第1親が保護ブランチの旧値)で着地させる(ADR 0418 決定1)。タスクブランチは**決して
 *  書き換えない** —— 差分の恒久記録であり系譜判定の土台である(ADR 0053 根拠1)。
 *
 *  保護ブランチに置いた commit を返す —— 回答はこれを執行の記録として根に刻む(ADR 0289 決定1)。作業台を残した取り込みなら、その text C6 も、
 *  作業台を消せなかったならそう言う文も返す。 */
export function mergeTaskToProtected(
  db: Db, workspace: WorkspaceConfig, taskId: string, intake: Omit<IntakeContext, "entry">,
  /** ADR 0482 決定10: conflict を解き手に渡す手(`catchUpTaskBranch` と同じ形)。立てるか待つなら作業台を開かずに回答を拒む。 */
  raiseResolver?: (conflicted: ConflictedPath[]) => RootConflictOutcome,
): { landed: string; kept: string | undefined } {
  if (isRemoteBacked(withRememberedRepoCheck(db, workspace, intake.now))) {
    throw new Error(`workspace ${workspace.name} is remote-backed, not purely-local`);
  }
  const branch = protectedBranch(workspace);
  const ref = `refs/heads/${branch}`;
  const protectedSha = protectedValueAsRecorded(db, workspace);

  const task = taskBranch(taskId);
  // ADR 0401 決定4: 保護ブランチを動かした後・記録の前に死んだ着地の答え直しは ref も event も書かず、この根を持ち込んだ commit を返す
  // (取り込みの後に残った作業台は片付けうる)
  const included = localLandingCommit(workspace, taskId, `refs/heads/${task}`, protectedSha);
  if (included !== undefined) return { landed: included, kept: settleLandedWorkbench(workspace, intake.workbenchBase, branch, `refs/heads/${task}`, included) };
  // ADR 0382 決定4: 決着済み・cancel 済みを含むすべての task のブランチの commit を作業台の tip に許さない —— 答えている task の tip にある
  // commit は数えない。ADR 0371 決定2・4: 作業台に人間の merge があれば、この回答がそれを取り込み、包む commit が着地
  const refusalFor = (branches: string[], at: string) =>
    `the tip of the workbench at ${at} contains commits of ${branches.join(", ")}, and a task's work enters ${branch} only through its own landing. ` +
    mergeOnlyCarried(branch, task, "answer again");
  const taken = takeInExistingWorkbench(db, workspace, branch, `refs/heads/${task}`, taskId, { ...intake, entry: "landing_merge" }, {
    checks: { approved: protectedSha, otherTasks: { range: "every task", refusalFor } },
  });
  if (taken !== undefined) return { landed: taken.commit, kept: taken.kept };
  // #3646 の仕様の完了条件4(landing-4「task のブランチが無ければ、保護ブランチに含まれていると読まない」が固定): ブランチが消えていれば、
  // merge-tree の手前の失敗でなく task のブランチを名指す git の文で拒む
  git(workspace.path, "cat-file", "-e", task);
  // ADR 0418 決定1: ff できる場合も ff しない —— 第1親が旧値の merge commit で、保護ブランチの first-parent の列を着地の並びにする
  const landed = mergeCommit(db, workspace, protectedSha, `refs/heads/${task}`, `Merge ${task} into ${branch}`);
  const outcome = landed === undefined ? raiseResolver?.(conflictedPaths(workspace, requiredRef(workspace.path, `refs/heads/${task}`), protectedSha)) : undefined;
  // ADR 0492 決定5: merge back の受け手が task/<root> を専有している —— 盤面は書かず、その決着の後に答え直させる(着地の門が先に拒むので、今は守りとして残す)
  if (outcome === "held") throw new Error(heldByMergeBackRefusal(db, task, `land it on '${branch}'`, "merge"));
  if (outcome === "resolver raised") {
    // ADR 0482 決定10: 人間の回答は見た内容にだけ効く —— 保留の意思として持たず、解決の後に答え直させる
    throw new Error(
      withDefinitions(
        `${task} does not merge cleanly into '${branch}', so the board raised a conflict resolver to merge ${branch} into ${task}; ` +
          "this answer is refused. Answer `merge` again once the conflict resolver has finished.",
        "conflictResolver",
      ),
    );
  }
  if (landed === undefined) {
    // ADR 0103 決定4: 合わないと分かっただけ —— 回答の拒否であって隔離ではない。捨てる文は無い、もう1つの出口は `hold`(text A3)
    const exit = () => "Then answer `merge` again.";
    throw new Error(workbenchConflict(workspace, intake.workbenchBase, { subject: task, carried: `refs/heads/${task}`, target: branch, exit }, "."));
  }
  // ADR 0064 決定4 / ADR 0356 決定5: a human landing may race with a session, so follow only if HEAD is on this ref.
  advanceBranch(db, workspace, ref, protectedSha, landed, { reason: "landing_merge", taskId, at: intake.now() });
  return { landed, kept: undefined };
}

/** boot 時の一斉検査(ADR 0040)。登録済みの全 workspace に pickup と同じ検査を
 *  掛け、該当を最初から needs-human にする — 「WebUI から実行時に登録できる」以上
 *  boot 一点では取りこぼすので、これは**床ではなく早く騒ぐ側**であり、床は
 *  pickup 側にある(名前の場所は pickup の述語 —— ADR 0377 決定4、task の checkout は spawn の検査)。
 *
 *  **起動そのものは拒まない**: 起動拒否は「人間面は開いたままが復旧経路」
 *  (ADR 0036 の fail-open)と衝突する。列挙自体の失敗(registry の yaml が壊れて
 *  いる、clone が読めない)も同じ線で握り潰してログに落とす — 検査ができなかった
 *  ことで盤面が起動しなくなるほうが、直す手段を人間から奪う。 */
export function sweepBoardStateOverlap(
  db: Db,
  paths: BoardStatePath[],
  listWorkspaces: () => WorkspaceConfig[],
  now: Date,
): void {
  let workspaces: WorkspaceConfig[];
  try {
    workspaces = listWorkspaces();
  } catch (err) {
    // overlap sweep は ADR 0040 の一斉検査
    console.error(
      "[board-state] could not enumerate registered workspaces for the board-state overlap sweep; " +
        `pickup still checks where each task runs (its workspace, or an Interview's room) as it is picked up (${String(err)})`,
    );
    return;
  }
  for (const workspace of workspaces) {
    const overlap = boardStateOverlap(workspace.path, paths);
    if (overlap) quarantineWorkspace(db, workspace.name, new Error(overlap.reason), now);
  }
}
