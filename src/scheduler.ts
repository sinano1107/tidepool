import { isDeepStrictEqual } from "node:util";
import { BOARD_ACTOR_ID } from "./actor-id.js";
import { boardHalts } from "./board-halt.js";
import type { BoardState } from "./board-state.js";
import { type CliAuthCheck, quarantineCliAuthForProvider, recordProbeBoardCall } from "./cli-auth.js";
import type { Clock } from "./clock.js";
import { type CodexAppServerProbe, type CodexAppServerProbeResult, codexProbeStop, whyRowUnlisted } from "./codex-app-server.js";
import {
  type ContainmentCheck,
  containmentPickupBlocked,
} from "./containment.js";
import type { Db } from "./db.js";
import { releaseMayCarry } from "./declarations.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { getDisplayLanguage } from "./display-language.js";
import { appendEvent, type EventPayload, latestEventOfTask, type PickupProviderUsage, type RemoteStop, type ResourceStop, rcaMaterialAnchors } from "./events.js";
import {
  type EntryExclusion,
  type ExecutionSetting,
  exclusionsOf,
  type LeftOutEntry,
  type ListAgents,
  loadExecutionSettingTable,
  pinnedTargetStops,
  readExecutionSettings,
  selectable,
  windowMatchesModel,
} from "./execution-setting.js";
import { gitWithoutHistoryOverrides, requiredRef } from "./git.js";
import { type GitHubClient, type Issue, IssueGoneError, type IssueReadRef, IssueRepoMismatchError, type WaitingOn } from "./github.js";
import { type GitHubAuth, workspaceNetworkDestination } from "./github-auth.js";
import { type HarnessContainmentCheck, harnessContainmentPickupBlocked, UnhideableTaskSettingsError } from "./harness-containment.js";
import { judgeSpawnLine, maintainerNames, raiseInstructionStop } from "./instruction-stop.js";
import { type DependencyReads, dependencyLoop, dependencyWaits, type LoopStep, loopExplanation, loopOwners, type MetDependency } from "./issue-dependencies.js";
import type { IssueExpansion } from "./issue-trust.js";
import { blockingRootOf, resolverPickupAwaits } from "./landing.js";
import { causeMessage, createRemoteFailures, extendStreak, type FailureStreak, isPastQuestionLine, type RemoteFailures, type RemoteRecheck } from "./lasting-failures.js";
import { loadEpisodes, loadSeeds, observedInTier, type RoutingEpisode, recordShadow, type Seed, selectorBranch } from "./learner.js";
import { currentDeclarations, type InjectionQuery, injectionQueryText } from "./memory.js";
import { registerDueMetaReviews } from "./meta-review.js";
import { roomForkSource } from "./pickup-predicates.js";
import type { ProcessContainers } from "./process-container.js";
import type { Provider } from "./provider.js";
import { type ProxiedServerReads, proxiedServerStops, releaseRecoveredProxiedServers, stopFaultyServersOf } from "./proxied-mcp.js";
import {
  holdSkillInjection,
  openAllotmentStop,
  openQuarantineQuestion,
  openQuarantineQuestions,
  parseWorkspaceContainmentValue,
  quarantineAgent,
  quarantineExcludedProviders,
  quarantineStops,
  questionRefusedTarget,
  refusedTargetQuestions,
  registerQuarantine,
  registerResourceStop,
  tableRowEffortValue,
  tableRowValue,
} from "./quarantine.js";
import {
  canonicalHarness,
  type Harness,
  isUnresolvableAgentError,
  prBodyFormFor,
  type RegistryAvailabilityCheck,
} from "./registry.js";
import { registryUnreadableOpen } from "./registry-unreadable.js";
import { RegistryUnreadableError } from "./registry-unreadable-error.js";
import { createRegistryWait, type RegistryRemote, type RegistryWait } from "./registry-wait.js";
import { type RetrospectiveCallDeps, refireRetrospectiveCalls } from "./retrospective.js";
import { assertCheckoutInjectionSkills, assertNoSkillNameOverlap, MissingInjectionSkillsError, SkillNameOverlapError, SpawnSkillNameOverlapError } from "./skill-injection.js";
import { type ParentBriefing, REVIEWED_TASK_REQUEST_ABOUT, type Slot, type TaskText } from "./slot.js";
import { expireSpendDown } from "./spend-down.js";
import { isSettled } from "./task-status.js";
import {
  abandonConsequence,
  type BlockingRootOf,
  carriesHumanWords,
  type DependencyOwner,
  dependencyOwners,
  derivedWorkspace,
  escalateTask,
  expandIssue,
  getTask,
  inInterviewRoomTree,
  interviewRootIdOf,
  issueOwnersReadAtPickup,
  isWorkSide,
  nextSlotTask,
  openedPlaceNames,
  owedReleases,
  type PickupStopped,
  parentOrOrigin,
  pickupCandidateIds,
  pickupTask,
  raiseIssueVersionQuestion,
  recordPrTitle,
  registerRepoDisagreementQuestion,
  releasePickup,
  resolverMarkOf,
  resolveTaskAgent,
  reviewTargetOf,
  settleQuestionAsObserved,
  type Task,
  type TaskContent,
  taskCheckoutPath,
  taskIssueRef,
  unrowedExaminees,
  wasOverCopyLimit,
} from "./tasks.js";
import { liveSession, runTeardownSteps, type TeardownAction } from "./teardown.js";
import {
  blockedProviderUsageResources,
  evaluateProviderWindows,
  type ProviderUsageObservation,
  type ProviderUsageWindowState,
  reportProviderUsage,
  usageExclusions,
} from "./throttle.js";
import { type RecordContainerError, TranscriptStore } from "./transcript-store.js";
import type { TranslationClient } from "./translate.js";
import { translateSource } from "./translation.js";
import { type Failure, type ReadResult, settleFailure, tryRead, tryReadAsync } from "./unattended-failure.js";
import { claudeUsageObservation, parseUsage, type UsageSnapshot } from "./usage.js";
import type { PollFailure, ProviderQuestion, ProviderWait, WaitedExecution } from "./wire-contract.js";
import { SpawnWithheldSectionsMismatchError } from "./withheld-sections.js";
import type { SpawnFailure, WorkerAdapter } from "./worker.js";
import {
  arrivedAtForkSource,
  buildWorkspaceResolver,
  type DeclaredRepoMismatchError,
  type EnteredPlace,
  enteredAt,
  type FirstCaptureRefusedError,
  hasOpenFailureQuestion,
  openedCheckoutTree,
  openInterviewRoom,
  pickupEntrance,
  pickupGate,
  prepareReviewInstructions,
  prepareWithheldSections,
  prepareWorkspaceAtPickup,
  quarantineWithRepoAccessGuidance,
  quarantineWorkspace,
  requireDependencyContent,
  resolveOrQuarantine,
  resolveUnlessDrifted,
  resolveWorkspacesBaseDir,
  settleCleanResolverAtPickup,
  taskNamedPlace,
  undeliveredAtStart,
  type WorkspaceConfig,
  type WorkspaceResolver,
} from "./workspace.js";
import { createWorkspaceFetchWaits, type WorkspaceFetchWaits } from "./workspace-fetch-waits.js";

export const HOURLY = 60 * 60 * 1000;

/** candidates を引くのに要る task の断面。queue の行(`BoardTask`)からも引けるので、
 *  pickup のゲートと skipped 表示が同じ関数を共有できる。 */
export type ExecutionCandidateTarget = Pick<Task, "id" | "type" | "assignee" | "tier" | "priority" | "review_tier" | "interview_target_id">;
/** task が走れる候補。候補に入らなかった entry は `leaveOut` が理由つきで受ける(ADR 0543 決定1)—— 渡すのは理由を言う表示だけ。 */
export type TaskExecutionCandidates = (task: ExecutionCandidateTarget, leaveOut?: (entry: LeftOutEntry) => void) => ExecutionSetting[];

/** 開いた workspace の封じ込めの組(ADR 0259 決定1)を、task の候補から外す式。外れるのは、停止の門が task に数える場所のどれか
 *  (`openedPlaceNames`)と行の正準 Harness がどちらも止まった組と一致する行だけ —— poll 全体の除外(`pickupExclusions`)にも task を外す停止(`quarantineStops`)にも
 *  入れないので、同じ head の別の Harness の行も、他の head も残る。scheduler の poll も queue の skipped 表示もこの1本を通る。
 *  断られた行でない Interview の対象(ADR 0199 決定4)の question か、対象に当たる行の Quarantine(ADR 0184 決定2)が
 *  開いていれば、その対象を pin した子の候補は空になる —— 担当の agent を引くのは `leaveOut` を渡す表示だけで、pickup は引かない。外した entry は `leaveOut` が理由つきで受ける。 */
function withoutStopped(
  db: Db,
  candidates: TaskExecutionCandidates,
  defaultWorkspaceName: string | undefined,
): TaskExecutionCandidates {
  const pairs = [...openQuarantineQuestions(db, "workspaceContainment")].map(([value, question_id]) => ({
    kind: "question" as const,
    question_id,
    quarantine: "workspaceContainment" as const,
    ...parseWorkspaceContainmentValue(value!),
  }));
  return (task, leaveOut) => {
    // ADR 0368 決定4: 組も `stoppingSql` と同じ場所の名前と比べる。
    const places = pairs.length === 0 ? [] : openedPlaceNames(db, task.id, defaultWorkspaceName);
    const pairsOf = (provider: Provider): ProviderQuestion[] =>
      pairs.filter((pair) => places.includes(pair.workspace) && pair.harness === canonicalHarness(provider));
    const pinned = pinnedTargetStops(db, task);
    const [refused, ...others] = pinned?.questions ?? [];
    if (pinned && refused) {
      if (!leaveOut) return [];
      const { provider, model } = pinned.target;
      const undeclared: ProviderWait[] = [];
      try {
        candidates(task, (entry) => undeclared.push(...entry.by));
      } catch (error) {
        // ADR 0543 決定8: 落ちた読みの理由だけを載せず、対象の question は言う。agent と registry の故障は、それぞれの停止が言うので黙る
        if (!isUnresolvableAgentError(error) && !(error instanceof RegistryUnreadableError)) console.error(`[scheduler] whether the agent of task ${task.id} declares its target's provider could not be read:`, error);
      }
      leaveOut({ provider, model, by: [refused, ...others, ...undeclared, ...pairsOf(provider)] });
      return [];
    }
    return candidates(task, leaveOut && ((entry) => leaveOut({ ...entry, by: [...entry.by, ...pairsOf(entry.provider)] }))).filter(({ provider, model }) => {
      const [pair, ...more] = pairsOf(provider);
      if (pair) leaveOut?.({ provider, model, by: [pair, ...more] });
      return !pair;
    });
  };
}

/** 外れた entry の全部から、走れるようになる道を並べる(ADR 0543 決定4): 1つの entry の理由は全部が消えないと走れず、entry はどれか1つでよい。
 *  1つの entry を閉じる窓が複数あれば、全部が開く時刻だけを言う。同じ Provider の別の entry がより多くを待たずに走れるなら、その道だけを残す ——
 *  だから枠だけを待つ entry のうち残るのは、最も早く開くもの。並びは Provider ごとにまとめ、読むたびに変わらない。 */
function waysToRun(
  entries: readonly { provider: Provider; model?: string; by: readonly ProviderWait[] }[],
  excluded: readonly EntryExclusion[],
): WaitedExecution["any_of"] {
  const ways = entries.map((entry) => {
    const reasons = [...entry.by, ...exclusionsOf(entry, excluded)];
    const opens_at = reasons.flatMap((reason) => (reason.kind === "window" ? [reason.opens_at] : [])).sort().at(-1);
    const all_of: ProviderWait[] = reasons.filter(({ kind }) => kind !== "window");
    return { provider: entry.provider, all_of: opens_at === undefined ? all_of : [...all_of, { kind: "window" as const, opens_at }] };
  });
  type Way = (typeof ways)[number];
  const endsBy = (reason: ProviderWait, other: ProviderWait) =>
    reason.kind === "window" ? other.kind === "window" && reason.opens_at <= other.opens_at : isDeepStrictEqual(reason, other);
  const waitsNoMore = (way: Way, than: Way) =>
    way.provider === than.provider && way.all_of.every((reason) => than.all_of.some((other) => endsBy(reason, other)));
  const order = ways.map(({ provider }) => provider);
  return ways
    .filter((way, i) => !ways.some((other, j) => j !== i && waitsNoMore(other, way) && (j < i || !waitsNoMore(way, other))))
    .sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider));
}

/** この task の entry が**すべて**除外されているなら、その理由(ADR 0110 決定3 / ADR 0543 決定4)。1つでも走れるなら null。呼ぶのは
 *  人間面の読み(待っている相手の一覧と、それを読む Pickable head)だけで、pickup は呼ばない —— pickup は使用量を測りながら候補を選び直す。ずれないように
 *  共有するのは、除外の集合を組む式(`pickupExclusions`・`usageExclusions`)、組の封じ込めの絞り(`withoutStopped`)、除外を当てる式
 *  (`exclusionsOf`)である。要求ティアの行を持たない entry は候補に入らないので、候補が空なのも全 entry の除外である(ADR 0114 決定3)。 */
function allEntriesExcluded(
  task: ExecutionCandidateTarget,
  excluded: readonly EntryExclusion[],
  candidates: TaskExecutionCandidates,
): WaitedExecution | null {
  const leftOut: LeftOutEntry[] = [];
  let settings: ExecutionSetting[];
  try {
    settings = candidates(task, (entry) => leftOut.push(entry));
  } catch (error) {
    // 定義が成立していない / registry が知らない assignee は、外れたとは言わない(判定できない)。scheduler が同じ例外を自分で捕まえて
    // agent を quarantine し、行はその question を理由に持つ。
    if (isUnresolvableAgentError(error)) return null;
    throw error;
  }
  if (selectable(settings, excluded).length > 0) return null;
  return { kind: "execution", any_of: waysToRun([...settings.map(({ provider, model }) => ({ provider, model, by: [] })), ...leftOut], excluded) };
}

/** 「この行は全 entry が除外されているか、なぜか」を答える関数を、保存された記録から今導いた除外集合に対して1つ作る(ADR 0110 決定3)。 */
export function executionWaits(
  db: Db,
  candidates: TaskExecutionCandidates,
  defaultWorkspaceName: string | undefined,
  now: Date,
): (task: ExecutionCandidateTarget) => WaitedExecution | null {
  const excluded = pickupExclusions(db, blockedProviderUsageResources(db, now));
  const pairFiltered = withoutStopped(db, candidates, defaultWorkspaceName);
  return (task) => allEntriesExcluded(task, excluded, pairFiltered);
}

/** **pickup の除外条件を組む1つの式**(ADR 0110 決定3 / issue #544)。scheduler の
 *  ゲートも待っている相手の一覧も Pickable head の判定も、この集合を `exclusionsOf` で当てる。
 *
 *  agent 名ではなく **entry を外す**のが #544 の要点である: provider 認証の
 *  quarantine も Harness の封じ込めも「その Provider では走れない」であって
 *  「この agent は走れない」ではない —— 別の entry を持つ agent はそちらで走る。
 *
 *  `usage` は保存された記録から今導いた除外。scheduler は同じ poll の
 *  中で観測し直すので渡さずに始め、観測のたびにこの集合を育てる。 */
export const pickupExclusions = (db: Db, usage: readonly EntryExclusion[] = []): EntryExclusion[] => [...quarantineExcludedProviders(db), ...usage];

/** 使用量の読みと、評価器がそれから導いた窓の判定を、pickup の event の形に写す(ADR 0550 決定3)。 */
const pickupProviderUsage = ({ provider, status, observedAt, reason }: ProviderUsageObservation, windows: ProviderUsageWindowState[]): PickupProviderUsage => ({
  provider,
  status,
  observed_at: observedAt.toISOString(),
  ...(reason !== undefined && { reason }),
  windows: windows.map(({ window, model, usedPercent, resetsAt, limit, spendDown, throttled }) => ({
    window,
    model,
    used_percent: usedPercent,
    resets_at: resetsAt.toISOString(),
    limit,
    spend_down: spendDown,
    closed: throttled,
  })),
});

/** ADR 0008: usage only matters at the moment of a pickup decision — a fresh
 *  read every time there is a candidate, never a background poll. */
async function readClaudeUsage(
  db: Db,
  clock: Clock,
  worker: WorkerAdapter,
  cliAuth?: CliAuthCheck,
): Promise<UsageSnapshot> {
  const resultText = await worker.checkUsage();
  // `null` is deliberately ambiguous (modal, renderer, marker, auth, …).
  // Preserve fail-closed throttle, and quarantine the provider's authentication
  // only if a second probe produces the definitive structured evidence of an
  // authentication failure (ADR 0070 / ADR 0542 決定1; the halt is resource-scoped since ADR 0098 決定6).
  if (resultText === null && cliAuth) {
    const probe = await tryReadAsync("authProbe", cliAuth);
    if (!probe.ok) console.warn("[cli-auth] usage failure could not be classified", probe.reason);
    else {
      const auth = probe.value;
      try {
        recordProbeBoardCall(db, "cli_auth_probe", auth, clock.now());
        if (auth.status === "unauthorized") quarantineCliAuthForProvider(db, "anthropic", clock.now());
        else if (auth.status === "unknown") {
          console.warn("[cli-auth] usage failure could not be classified", auth.reason);
        }
      } catch (err) {
        settleFailure("authProbeRecord", err, { logged: ({ error }) => console.warn(`[cli-auth] probe result (${auth.status}) could not be recorded`, error) });
      }
    }
  }
  return resultText !== null
    ? parseUsage(resultText, clock.now())
    : { session: null, week: null, fable: null };
}

/** One replace-style timer per Provider/window/model resource. A fresh probe
 * replaces only that window's stale timer, so a second Provider/window cannot
 * erase an earlier catch-up wakeup. */
function createResumeTimers(clock: Clock, onFire: () => void) {
  const timers = new Map<string, () => void>();
  return {
    schedule(resource: string, resumeAt: Date): void {
      timers.get(resource)?.();
      const delay = Math.max(0, resumeAt.getTime() - clock.now().getTime());
      const cancel = clock.setTimeout(() => {
        timers.delete(resource);
        onFire();
      }, delay);
      timers.set(resource, cancel);
    },
    cancel(): void {
      for (const cancel of timers.values()) cancel();
      timers.clear();
    },
  };
}

export interface Scheduler {
  stop: () => void;
  /** Immediate poll, fired by every pickup trigger (GLOSSARY.md「Pickup trigger」/ ADR 0119).
   *  Same poll as the hourly tick: a no-op while the slot is occupied. It first pokes the landing
   *  convergence and judges pickup only after that pass (ADR 0241 決定5). */
  pollNow: () => void;
  /** Settles when no poll is in flight — a convergence pass waits on it so that landing's push never overlaps
   *  pickup's fetch / checkout in the same checkout (GLOSSARY.md「収束」). */
  idle: () => Promise<void>;
  /** 最後の poll の失敗(ADR 0294 決定1): 本体に入った poll が成功するまで残る。memory だけで、再起動で消える。 */
  lastPollFailure: () => PollFailure | undefined;
  /** 続く poll の失敗の question の受理の検査(ADR 0294 決定2): 収束を突き、走っている poll の終わりを待ってから poll を1回撃つ。 */
  rerunPoll: () => Promise<PollOutcome>;
  /** remote の側の失敗の question(ADR 0553 決定9)の確かめ直しのうち、issue の読み。 */
  recheckIssueReads: RemoteRecheck;
  /** registry の remote を待つこと(ADR 0553)。Absent → registry の無い盤面。 */
  registryWait?: RegistryWait;
  /** pickup の workspace の fetch が remote を待つ場所(ADR 0553 決定2)。 */
  workspaceFetches: WorkspaceFetchWaits;
}

/** 読めなかった issue の読み。`head` は読みが止めた task、`owner` は issue を持つ task(head 自身か、その親・レビュー対象・依存の相手の側)。 */
type FailedIssueRead = { head: string; owner: string; dependencies?: true };
type FailedIssueRef = Pick<IssueReadRef, "issueRepo"> & Omit<FailedIssueRead, "head">;

/** Why a gate passes over a head (ADR 0543 決定1). A gate cannot answer without one, so a new wait has to be named here. The `waits_*` ones are what the
 *  row lists in `waiting_on`, derived by the same functions; the others leave a trace of their own. */
type HeadSkip =
  | "waits_for_overlapping_root"
  | "waits_for_undelivered_work"
  | "waits_for_dependency"
  | "waits_for_remote"
  /** A question on the head, or on the task whose text or dependency it needs. */
  | "question_raised"
  /** A stop of the place, or of the task whose repo disagrees. */
  | "stop_recorded"
  | "resolver_cancelled"
  /** The PR of the resolver's root could not be confirmed just before pickup: logged, or the root is stopped. */
  | "resolver_unconfirmed"
  /** A human door changed the head, or a task its question is about, while its gate waited. */
  | "head_changed";

/** A question a gate wants on the board. The heads loop writes it (`raisePickupQuestion`), so a gate cannot skip the recheck of the head. */
type PickupQuestion =
  /** retry / abandon, on the head —— or, for a loop of dependencies, on the first task whose dependencies make it. */
  | { kind: "failure"; context: string; title: string; recommendation: "retry" | "abandon"; loop?: LoopStep[] }
  | { kind: "issueVersion"; owner: Task; issue: Issue; expansion: IssueExpansion; ref: IssueReadRef }
  /** `afterEntrance`: read in an await after the entrance, so the loop keeps the stops it chose this head under. */
  | { kind: "repoDisagreement"; disagreement: string; afterEntrance?: true };

/** task の性質の門の答え(ADR 0328 決定6): 通す / この head を理由つきで外す / question を立てて外す / GitHub が読めなかった —— 外す・計測・log と、
 *  question を書くのは heads ループが行う。drift などの資源の停止は門が記録する。task の repo の食い違いは、入口の読みも、入口の後の await で読んだ
 *  中断も、同じ question の値で返る(ADR 0419 決定1・2)。 */
type GateVerdict<T> = { pass: T } | { skip: "head"; because: HeadSkip } | { skip: "question"; question: PickupQuestion } | { skip: "gitHub"; ref: FailedIssueRef; error: unknown };
/** A gate that reads the head's named place. undefined: it lets the head through. */
type PlaceGate = (named: WorkspaceConfig) => HeadSkip | undefined | Promise<HeadSkip | undefined>;
/** What stopping a place, or waiting for its remote, answers: the stop, or undefined when the session is over. */
type PlaceStop = ResourceStop | RemoteStop | undefined | Promise<ResourceStop | RemoteStop | undefined>;
/** 門を通った head が spawn へ運ぶもの。 */
type TaskGated = { content: Partial<TaskContent>; parentBriefing: ParentBriefing | undefined; entered: EnteredPlace | undefined };

/** poll 1回の結末: 本体に入って投げずに終わった / 投げた / 門で返った(その理由)。 */
export type PollOutcome = { outcome: "succeeded" } | { outcome: "threw"; message: string } | { outcome: "blocked"; reason: string };
const SUCCEEDED: PollOutcome = { outcome: "succeeded" };
const IN_FLIGHT: PollOutcome = { outcome: "blocked", reason: "another poll is in flight" };

/** pickup の失敗のうち、その task だけの失敗で同じ tree の retry が同じ失敗になる型と、その spawn failure の kind(`SpawnFailure.kind`)。
 *  準備の catch は名前の場所を quarantine せずに投げ直し、spawn failure の記録が kind を写す(出口は abandon だけ)。
 *  ADR 0522 決定8: only the pickup's catches read these types, so they are not families. 帰り先の無い系譜 is one, and the table holds it. */
const TASK_FAILURES = [
  [UnhideableTaskSettingsError, "unhideable-task-settings"],
  // ADR 0498 決定4: spawn の時点で worker の版を作る tree の、worker に届けない節の宣言が合わない
  [SpawnWithheldSectionsMismatchError, "withheld-sections-mismatch"],
  // ADR 0498 決定6: spawn の時点で worker の版を作る tree の、`.tidepool/skills/` と checkout の skill の名前の重なり
  [SpawnSkillNameOverlapError, "skill-name-overlap"],
] as const;

const taskFailureKind = (err: unknown): SpawnFailure["kind"] => TASK_FAILURES.find(([type]) => err instanceof type)?.[1];

/** Hourly poll: if the slot is free, hand the pickable head (`nextSlotTask`)
 *  to the worker and mark it in_progress. */
export function startScheduler(deps: {
  db: Db;
  clock: Clock;
  slot: Slot;
  worker: WorkerAdapter;
  /** 盤面側 supervisor(ADR 0099 決定2): pickup が worker session の容器を作る。 */
  containers: ProcessContainers;
  /** ADR 0118: `start` が同期で投げた pickup の記録と後始末(`spawnFailureHandler` 製)。 */
  onSpawnFailed: (taskId: string, sessionId: number, failure: SpawnFailure) => void;
  /** ADR 0266 決定3・4: 記録の器が書けない pickup(`start` の中の transcript の open、ADR 0276 決定5)の一撃
   *  (`recordContainerHaltHandler` 製)。 */
  onRecordContainerFailed: (taskId: string, sessionId: number, err: RecordContainerError) => void;
  /** ADR 0274: 資源の Quarantine が worker の起動前に pickup を止めた —— `todo` へ戻して後始末を通す一撃(`queueReturnHandler` 製)。
   *  `start` の中の停止は `WorkerSessions` が同じ一撃を呼ぶ。 */
  onPickupStopped: (taskId: string, sessionId: number, payload: PickupStopped) => void;
  /** ADR 0448 決定1・4: spawn の線が worker の起動前に pickup を止めた —— `raise` の承認 question で task を止めて後始末を通す一撃(`instructionStopHandler` 製)。 */
  onInstructionStop: (taskId: string, sessionId: number, raise: (task: Task, now: Date) => Task) => void;
  workspace?: WorkspaceConfig;
  /** Resolves a task's execution workspace against the registry (issue #26 /
   *  ADR 0009), read fresh every call. Absent → every task runs in the
   *  board's single fixed `workspace` (pre-#26 behavior). */
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** 規約の基点(ADR 0018): interview の root の最初の pickup が面接室を作る場所(ADR 0273 決定1)。
   *  Absent → `resolveWorkspacesBaseDir` 自身の既定(`WorkerSessions` に渡す `workspacesDir` と同じ)。 */
  workspacesDir?: string;
  /** The board's Auditor pointer (GLOSSARY.md / issue #15 layer 2), the
   *  fallback a `review` task's unset assignee resolves to instead of
   *  `worker.id` (issue #42: `nextSlotTask`'s own type-aware gate). Absent →
   *  `DEFAULT_AUDITOR_NAME` — GLOSSARY.md's Auditor never reads as unset. */
  auditorName?: string;
  /** Interview の root の空の assignee が解決する先(ADR 0269 決定2)。Absent → `DEFAULT_INTERVIEWER_NAME`。 */
  interviewerName?: string;
  /** The GitHub seam, for the issue-backed pickup gate (issue #49 / ADR
   *  0016's failure taxonomy): an issue-backed head's content is expanded
   *  before pickup, so an expansion failure never wedges a picked-up task.
   *  Absent → the gate is skipped and issue-backed tasks spawn with their
   *  "#N" placeholder (a board with no GitHub seam at all). */
  github?: GitHubClient;
  issueReadRecorded?: (ref: IssueReadRef) => void;
  /** ADR 0451 決定4: whether the worker can explicitly read the issue in this repo. */
  issueViewVisible?: (task: Task, issueRepo: string) => boolean;
  /** ADR 0098 / issue #454: structured OpenAI subscription observation. */
  openaiUsage?: CodexAppServerProbe;
  /** ADR 0116 決定4: Provider → 資格情報の不在の理由(置かれていれば undefined)。
   *  path の知識は adapter 側にある。載っていない Provider(anthropic)に不在は無い。 */
  credentialAbsence?: Partial<Record<Provider, () => string | undefined>>;
  /** この task が走りうる実行設定を Provider 順位で並べたもの(ADR 0110 決定1/3、
   *  issue #544)。除外は**当てずに**返す —— 除外は同じ poll の中で観測のたびに
   *  育つので、育つたびに selector を引き直すのはこの scheduler の仕事である。
   *  registry なしの盤面も合成の定義1つでこれを持つ(ADR 0140 決定3)。 */
  taskExecutionCandidates: TaskExecutionCandidates;
  /** ADR 0098: candidate-scoped Harness safety check. A failed Harness is
   *  excluded for this poll while another route remains eligible. */
  harnessContainment?: HarnessContainmentCheck;
  /** ADR 0537 決定4: 封じ込めの観測不能の停止を立てた —— 盤面が測り直しを待たせる。 */
  onContainmentUnobservable?: (harness: Harness) => void;
  /** 封じ込め能力の fail-closed ゲート(ADR 0033 / ADR 0036): このホストで
   *  worker の封じ込めが成立しているか。pickup のたびに読み直す(依存の消滅・
   *  AppArmor の変更・認証の脱落を次の poll で拾う)。人間面の自己検査が実 HTTP を
   *  1往復するので非同期。Absent → ゲートそのものを持たない盤面 — 実 CLI を
   *  持たないテストの既定形で、本番の配線(server.ts)は常に実検査を渡す。 */
  containment?: ContainmentCheck;
  /** ADR 0347 決定3: まだ空を観測できていない容器を名乗る一句。停止の列挙の外で pickup を待たせる。 */
  pendingReclaim?: () => string | undefined;
  /** 再起動を越えて残った後始末を見て、撃てるなら再開し、前提検査が落ちるなら盤面全体の Containment question を立てる(Harness Containment question が開いていれば立てない、ADR 0254 決定2)。返すのは pickup を待たせる理由、残りが無ければ undefined。 */
  resumeOwedTeardown?: () => string | undefined;
  /** ADR 0052: refreshes remote main only when a pickup candidate exists. */
  registryAvailability?: RegistryAvailabilityCheck;
  /** ADR 0553 決定4: the registry's remote, asked again while it gives no answer. Absent → the registry has no remote. */
  registryRemote?: RegistryRemote;
  /** ADR 0070: disambiguates a failed usage observation with a live auth probe. */
  cliAuth?: CliAuthCheck;
  /** ADR 0024 / issue #211: 盤面の GitHub 身元。remote 正本を宣言した workspace の
   *  pickup 直前の fetch(ADR 0052 決定2)がこの名義で撃つ。Absent → 盤面が GitHub
   *  身元を持たない宣言なので fetch は匿名で撃つ(ADR 0339 決定2)—— private な remote なら
   *  そこで失敗し、続けば repo の question が人間を呼ぶ(ADR 0553 決定2)。 */
  githubAuth?: GitHubAuth;
  /** ADR 0377 決定4: 盤面の固定点(ADR 0040 の状態パスと registry clone)。pickup の述語が名前の場所との交差を拒み、家の識別子で所属の印を照らす(ADR 0436 決定3)。
   *  Absent → 守る固定点を持たない盤面(テスト盤面の既定形)。 */
  boardState?: BoardState;
  /** registry の agent 一覧(ADR 0410 決定4): routing の due 判定の直前に、agent の段の提案の agent が registry に在るかを照合する。spawn の線は
   *  spawn する agent が指示の保守役かを読む(ADR 0448 決定1)。Absent → registry の無い盤面。 */
  listAgents?: ListAgents;
  /** 代理サーバの付与・定義・上流(ADR 0327 決定7)。Absent → 代理サーバの無い盤面。 */
  proxied?: ProxiedServerReads;
  /** 振り返り Board call(帰責・起草・配分評価、ADR 0172): 発火は poll の sweep だけ。 */
  retrospectiveCalls: RetrospectiveCallDeps;
  /** 着地の収束(ADR 0241 決定5): pickup の契機はまず収束を突き、pickup はその回が終わってから判定する ——
   *  pickup の fetch / checkout が着地の push と同じ checkout で並走しない。**必須**なのは、配線漏れが着地の
   *  撃ち漏れになるからである(ADR 0119 決定3 と同じ理由)。 */
  converge: () => Promise<unknown>;
  /** 表示時翻訳と同じ Board call(ADR 0175 決定1): 注入の関連 leaf を引く英語の view を pickup で作る。 */
  translationClient?: TranslationClient;
  /** ADR 0482 決定4 / ADR 0504 決定3: 解き手の pickup の直前の読み直し(着地の `cancelResolverBeforePickup`)。true は拾わない(盤面が解き手を cancel したか、確かめられ
   *  なかった)。Absent → 読み直さない。 */
  cancelResolverBeforePickup?: (resolver: Task) => Promise<boolean>;
  /** 続く remote の側の失敗の計測と question。着地と同じ1つを渡す —— 同じ repo の question が1枚にまとまる(ADR 0553 決定9)。Absent → 着地を持たない盤面。 */
  remoteFailures?: RemoteFailures;
}): Scheduler {
  const {
    db,
    clock,
    slot,
    worker,
    containers,
    onSpawnFailed,
    onRecordContainerFailed,
    onPickupStopped,
    onInstructionStop,
    workspace,
    resolveWorkspace,
    workspacesDir,
    auditorName = DEFAULT_AUDITOR_NAME,
    interviewerName = DEFAULT_INTERVIEWER_NAME,
    github,
    issueReadRecorded,
    issueViewVisible,
    openaiUsage,
    credentialAbsence,
    taskExecutionCandidates,
    harnessContainment,
    onContainmentUnobservable,
    containment,
    pendingReclaim,
    resumeOwedTeardown,
    registryAvailability,
    registryRemote,
    cliAuth,
    githubAuth,
    boardState,
    listAgents,
    proxied = {},
    retrospectiveCalls,
    translationClient,
    converge,
    cancelResolverBeforePickup,
  } = deps;
  let inFlight = false;
  /** The execution of `logged`: a hand of the pickup that failed is said in the log, and its stage goes on. */
  const loggedAs = (failed: string) => ({ error }: Failure) => console.error(`[scheduler] ${failed}:`, error);
  /** 続く poll の失敗の計測(ADR 0294 決定2)。最後の失敗は行にも出る。 */
  let pollStreak: FailureStreak | undefined;
  /** slot を握る前の想定外の例外: 盤面は落とさず、行に残して次の poll に任せる。後始末の一撃の盤面のバグは runner が落ちた後始末に
   *  する(ADR 0342 決定6)。門の前・門の中の throw も数える —— 門の前で投げ続ける poll も pickup を同じく止めている。 */
  const pollFailed = (err: unknown) => {
    console.error("[scheduler] poll failed; the next poll retries:", err);
    // ADR 0403 決定5: registry の止まりが開いていれば、その故障を行にも計測にも数えない —— question は止まりが持つ
    if (registryUnreadableOpen(db)) return;
    const now = clock.now();
    pollStreak = extendStreak(pollStreak, err, now);
    const { first, latest, count } = pollStreak;
    if (!isPastQuestionLine(pollStreak)) return;
    // question の登録が投げても、`idle` を待つ収束まで倒さない(ADR 0294 決定1)。
    try {
      registerQuarantine(
        db,
        "pollFailure",
        null,
        `the board's poll has thrown ${count} times since ${first.at.toISOString()} with no successful poll in between.\n\n` +
          `First exception: ${first.message}\n\nLatest exception: ${latest.message}`,
        now,
      );
    } catch (questionErr) {
      settleFailure("pollFailureQuestion", questionErr, { logged: loggedAs("could not raise the poll failure question") });
    }
  };
  const pollHands = { pollFailure: ({ error }: Failure) => pollFailed(error) };
  /** 本体に入った poll が投げずに終わった: 行と計測を戻し、開いた question を観測で決着させる(ADR 0184 決定5 の形)。 */
  const pollSucceeded = () => {
    pollStreak = undefined;
    // finally の中で撃つので、決着の失敗は log に留める(ADR 0294 決定1)。
    try {
      const open = openQuarantineQuestion(db, "pollFailure", null);
      if (open) settleQuestionAsObserved(db, open.id, { kind: "quarantine_released", quarantine: "pollFailure", value: null }, clock.now());
    } catch (settleErr) {
      settleFailure("pollFailureQuestion", settleErr, { logged: loggedAs("could not settle the poll failure question") });
    }
  };
  const remoteFailures: RemoteFailures = deps.remoteFailures ?? createRemoteFailures({ db, clock, github, rechecks: () => [recheckIssueReads, workspaceFetches.recheck, ...(registryWait ? [registryWait.recheck] : [])] });
  /** pickup を1回撃つ。走っている poll は、待ちが解ける前の停止を読んでいることがあるので、その終わりの後に自分の1回を撃つ。 */
  const ownPoll = async () => {
    while ((await rerunPoll()) === IN_FLIGHT);
  };
  const workspaceFetches = createWorkspaceFetchWaits({
    db, clock, githubAuth, remoteFailures, defaultWorkspaceName: workspace?.name, pollNow,
    resolve: () => buildWorkspaceResolver(resolveWorkspace, workspace),
    polling: () => inFlight,
    poll: ownPoll,
    stopped: () => stopped,
  });
  /** 候補の最初の1つ: 開いた quarantine も、remote を待つ workspace の fetch も外さない、始められる task。代理サーバの停止は見ない。`blockingRoot` は git を読むので、poll の頭は渡さない。 */
  const startableHead = (blockingRoot?: BlockingRootOf) => nextSlotTask(db, workspace?.name, worker.id, auditorName, placeStops(), undefined, blockingRoot, interviewerName);
  const registryWait = registryAvailability && createRegistryWait({
    db,
    clock,
    availability: registryAvailability,
    remote: registryRemote,
    remoteFailures,
    // 閉じた根に塞がれた子は始められない(ADR 0265 決定6)ので、registry を待つものに数えない
    startable: () => startableHead(blockingRootOf(db, buildWorkspaceResolver(resolveWorkspace, workspace))) !== undefined,
    poll: ownPoll,
    pollNow,
    stopped: () => stopped,
  });
  /** 続く issue の読みの失敗の、読み直す相手。repo ごと(ADR 0553 決定9)。計測は `remoteFailures` が持つ。 */
  const failedIssueReads = new Map<string, FailedIssueRead>();
  /** 計測に数える。本文の失敗を含む連続では、依存の読みの失敗で相手を置き換えない(依存が読めても展開は通っていない)。 */
  const issueReadFailed = (repo: string, read: FailedIssueRead, err: unknown) => {
    const known = failedIssueReads.get(repo);
    failedIssueReads.set(repo, read.dependencies && known ? known : read);
    remoteFailures.failed("issueRead", repo, repo, `The board's reads of the GitHub issues of ${repo} have failed`, err);
  };
  const issueReadHands = (repo: string, read: FailedIssueRead, logged?: (failure: Failure) => void) => ({
    countFailure: (failure: Failure) => {
      logged?.(failure);
      issueReadFailed(repo, read, failure.error);
    },
    // ADR 0402 決定4: 版の不一致は天候ではない —— 計測に数えず、question は「gh の版」が持つ
    raisedStop: () => {},
  });
  /** GitHub が答えた(通った、または `IssueGoneError` —— API が答えた証拠)か、待つ task が無くなった: 計測から外す。返すのは、落ちていたか。 */
  const issueReadOver = (repo: string): boolean => {
    const wasFailing = failedIssueReads.delete(repo);
    remoteFailures.over("issueRead", repo);
    return wasFailing;
  };
  /** issue の読み1つ: 網の結果を値で返し、答えたかの会計を足す。会計の DB 書き込みはどの try の中にも置かない ——
   *  その失敗は poll の throw であって GitHub の失敗に数えない(ADR 0328 決定6)。 */
  async function readGitHub<T>({ issueRepo }: IssueReadRef, running: Promise<T>, checkedWorkspace?: WorkspaceConfig): Promise<ReadResult<T>> {
    const read = await tryReadAsync("issueRead", () => running);
    if (read.ok || read.reason instanceof IssueGoneError) issueReadOver(issueRepo);
    // ADR 0399 決定3・5: a reply can arrive after the task's declaration has changed, including an old repo's Gone result.
    if (checkedWorkspace?.checkDeclaredRepo) tryRead("issueDeclaration", () => workspaceNetworkDestination(checkedWorkspace));
    return read;
  }
  const resumeTimer = createResumeTimers(clock, pollNow);
  /** 代理サーバのほかの、task を外す停止: 開いた quarantine と、remote を待つ workspace の fetch。 */
  const placeStops = () => [...quarantineStops(db), ...workspaceFetches.stops()];
  /** task を外す停止の全部。 */
  const taskStops = () => [
    ...placeStops(),
    ...proxiedServerStops(db, proxied, { defaultWorkspaceName: workspace?.name, defaultAgentName: worker.id, auditorName, interviewerName }),
  ];

  /** 門: pickup を止めているものの理由、通れば undefined。 */
  async function pickupBlocked(): Promise<string | undefined> {
    // **順序の不変条件(ADR 0119 決定5)**: slot は最初の await より前に読み、候補(`nextSlotTask`)
    // は await の後に読む。poll 中に届いた契機は `inFlight` で捨てるが、登録は後ろの候補の読み取りに
    // 間に合うので取りこぼさない。順序を入れ替えると tests/scheduler-poll-order.test.ts が赤くなる。
    // 解放のほうは poll 中にも起きる —— 資源の停止で1度も走らなかった pickup(ADR 0274)は worker の
    // `start()` の中から同期に後始末へ入り、空の容器の回収済み観測は即届くので、`slot.release()` と
    // その契機はこの poll の `inFlight` の間に撃たれる(#2230 / #2252 の観測)。それでも契機が失われないのは
    // `pollNow` の判定が収束の後ろにあり、収束が走っている poll の終わり(`idle`)を待つから(ADR 0241 決定5)。
    if (slot.currentTaskId !== null) return `the slot is held by task ${slot.currentTaskId}`;
    // ADR 0254 決定2: 停止の列挙より前に読む —— 取り分の停止への「走らせない」は名指す task の後始末が済むまで受理されないので、
    // 後ろに置くと停止は後始末を、後始末は停止への回答を待つ
    const owed = resumeOwedTeardown?.();
    if (owed !== undefined) return owed;
    // ADR 0068 決定5: 同期の短絡は列挙から導出する — triage セッション (issue #6)・
    // Pause (issue #34)・封じ込め能力とレジストリ可用性の**開いている確認
    // question**と、registry の remote が答えない間の待ち(ADR 0553)。停止が1つ増えたとき、増えるのは配線ではなく列挙の1行になる。
    const halts = boardHalts(db, registryWait?.holding());
    if (halts.length > 0) return `pickup is stopped: ${halts.map((halt) => halt.kind).join(", ")}`;
    // ADR 0033 / ADR 0036: a worker whose containment is not established is not
    // run at all. Unlike the workspace/agent quarantines below this halts the
    // whole board — containment belongs to the host and to the board's own
    // wiring, so no narrower resource can be halted.
    if (containment && (await containmentPickupBlocked(db, containment, () => clock.now()))) return "worker containment is not established";
    // ADR 0347 決定3: 後始末と同じ「停止ではないが pickup を待たせているもの」で、question を立てない。
    // 最後に読むのは、停止と封じ込めの理由を隠さず、上の await の後の容器の今を読むため
    const unreclaimed = pendingReclaim?.();
    if (unreclaimed !== undefined) return `${unreclaimed} has not been observed empty — pickup waits`;
  }

  /** ADR 0419 決定1・3: the head's pickup entrance, before its issue reads and `pickupTask`. Passes the entrance's comparison (undefined: not compared). */
  async function pickupEntranceOf(head: Task): Promise<GateVerdict<EnteredPlace | undefined>> {
    const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
    if (!resolve) return { pass: undefined };
    try {
      const entrance = await pickupEntrance(db, head, resolve, resolveWorkspacesBaseDir(workspacesDir), () => clock.now(), boardState);
      if (entrance.outcome === "stopped") return { skip: "head", because: "stop_recorded" };
      if (entrance.outcome === "disagrees") return { skip: "question", question: { kind: "repoDisagreement", disagreement: entrance.disagreement } };
      return { pass: entrance.outcome === "compared" ? entrance.entered : undefined };
    } catch (err) {
      await settleFailure("pickupEntrance", err, stopPlace());
      return { skip: "head", because: "stop_recorded" };
    }
  }

  /** ADR 0399 決定3・5: the issue read's place, looked up now, compares the head with the entrance's comparison —— a parent's issue in
   *  another workspace is read there, and the read also compares the head's own place. undefined: the head's name drifted. */
  function issueWorkspaceAtPickup(entered: EnteredPlace | undefined, issueWorkspace: WorkspaceConfig, resolve: WorkspaceResolver): WorkspaceConfig | undefined {
    if (!entered) return issueWorkspace;
    if (entered.name === issueWorkspace.name) return enteredAt(entered, issueWorkspace);
    const own = resolveOrQuarantine(db, resolve, entered.name, clock.now());
    if (!own) return undefined;
    const checked = enteredAt(entered, own);
    return {
      ...issueWorkspace,
      checkDeclaredRepo: (current) => {
        workspaceNetworkDestination(checked);
        issueWorkspace.checkDeclaredRepo?.(current);
      },
    };
  }

  /** ADR 0430 決定2: the ref `taskIssueRef` compared, or its refusal —— the same refusal the GitHub client gives where it spawns, so
   *  each port handles both alike. A refusal is no GitHub answer: it neither settles nor extends the expansion streak.
   *  ADR 0378 決定6・8: the remembered repo is checked first, so a hand-edited `repo:` stays the workspace's stop (it throws
   *  `WorkspaceRepoMismatchError` after the Quarantine) and never becomes each issue task's refusal. */
  function issueRefOrRefusal(task: Task, number: number, place: WorkspaceConfig): IssueReadRef | IssueRepoMismatchError {
    place.checkRememberedRepo?.(place);
    return taskIssueRef(db, task.id, number, place);
  }

  /** The executions of `placeQuarantine`, `guidedPlaceQuarantine` and `waitForRemote`, for every stage of the pickup that names them. They stop the
   *  place the gate's wrapper carries, else `at`, or wait for its remote; with neither, no place failed and the failure goes on to the next catch.
   *  None of them writes once the session is over (`live`, #1973). */
  const stopPlace = (at?: WorkspaceConfig, live: () => boolean = () => true) => {
    const failed = ({ error, place = at }: Failure): WorkspaceConfig => {
      if (!place) throw error;
      return place;
    };
    return {
      placeQuarantine: (failure: Failure): PlaceStop => {
        const place = failed(failure);
        return live() ? quarantineWorkspace(db, place.name, failure.error, clock.now()) : undefined;
      },
      guidedPlaceQuarantine: (failure: Failure): PlaceStop => quarantineWithRepoAccessGuidance(db, github, failed(failure), failure.error, () => clock.now(), live),
      waitForRemote: (failure: Failure): PlaceStop => {
        const place = failed(failure);
        return live() ? workspaceFetches.failed(place, failure.cause) : undefined;
      },
    };
  };

  /** Before the slot: why the head is passed over once `stop` is in place. */
  const skipFor = (stop: ResourceStop | RemoteStop | undefined): HeadSkip => (stop && "waits_for" in stop ? "waits_for_remote" : "stop_recorded");

  /** `setting` は selector が pickup の瞬間に選んだ実行設定(ADR 0110 決定3)。
   *  adapter へそのまま運ぶ —— spawn 側で解決し直すと、除外の文脈を持たない再解決が
   *  scheduler と違う entry を選びうる(温存中の Provider で走る)。
   *
   *  戻り値は worker が1度も走らなかった pickup の後始末の一撃で、呼び手が poll の外で撃つ —— 資源の Quarantine の停止
   *  (registry drift・準備の失敗、ADR 0274)、記録の器が書けない pickup(ADR 0266 決定3)、`pickupTask` が行を返した後から `start` までの想定外の throw(ADR 0118 / ADR 0294 決定3)。
   *  thunk で poll の外へ出す形は #570 のもので、記録された理由は「poll の中で解放すれば契機は捨てられる(ADR 0119 決定5)」
   *  だけである。その理由は ADR 0241 の後では成り立たない —— `WorkerSessions` の同期の枝は `start()` の中から同じ一撃を撃ち、その契機は
   *  `inFlight` の間に届くが、収束が走っている poll の終わりを待つので失われない(ADR 0241 決定5、`pollNow`)。形はそのまま
   *  残している(#2252)。 */
  async function pickup(
    task: Task,
    setting: ExecutionSetting,
    content: Partial<TaskContent>,
    parentBriefing: ParentBriefing | undefined,
    entered: EnteredPlace | undefined,
    providerUsage: PickupProviderUsage[],
    onPicked: (pickupEventId: number) => void,
  ): Promise<(() => void) | void> {
    // resolveTaskAgent is the three-value read GLOSSARY.md's Assignee
    // describes: pre-set name as-is, unspecified review to the Auditor
    // pointer (an Interview root's to the Interviewer pointer, ADR 0269), and unspecified work to the board's default agent. Questions
    // never enter the execution slot. The default reference ends at pickup
    // (ADR 0233): pickupTask writes the derived workspace's name (nearest ancestor with a filled column, else the default —
    // ADR 0372 決定1) and a work (or repair-type —
    // memory_repair / routing_repair, ADR 0272 決定4 / ADR 0279 決定4) task's resolved agent onto empty columns; a review's empty assignee is
    // left as the reference to the Auditor / Interviewer pointer (ADR 0233 決定3).
    const agent = resolveTaskAgent(task, worker.id, auditorName, interviewerName);
    const picked = pickupTask(db, task, agent, clock.now(), {
      assignee: task.type !== "review" && task.type !== "interview" ? agent : undefined,
      workspace: workspace?.name,
    }, providerUsage);
    // await の窓で人間の扉が head を書き換えた(issue #972): slot は空けたまま、次の poll が選び直す
    if (!picked) return;
    // ここから `worker.start` までの await の間に session が終わったら(人間の停止)、継続は何も書かずに終わる ——
    // 記録は停止の要求と後始末が持つ(#1973 / ADR 0305)。各 await の後・次の副作用の前に読む
    const live = liveSession(db, picked.id);
    const sessionId = latestEventOfTask(db, picked.id, "task_picked_up")!.id;
    // slot を握った後の一撃は後始末の手 —— 投げれば落ちた後始末(ADR 0294 決定3 / ADR 0342 決定6)
    const oneShot = (...steps: TeardownAction[]) => () => void runTeardownSteps({ db, clock, slot }, picked.id, ...steps);
    // ADR 0274 / ADR 0553 決定2: 資源の Quarantine か remote の待ちが止めた pickup は失敗にせず、`todo` へ戻して後始末を通す
    // 停止が無い(準備の失敗が session の終わった後に届いた、#1973)なら一撃も無い
    const stopped = (stop: ResourceStop | RemoteStop | undefined) => stop && oneShot(() => onPickupStopped(picked.id, sessionId, { kind: "pickup_stopped", ...stop }));
    let line: { checkout: string; tip: string; passed: Omit<Extract<EventPayload, { kind: "instruction_line_passed" }>, "kind"> } | undefined;
    try {
      // 呼び手には pickupTask が書いた task_picked_up の id を渡す —— shadow 行はこの event に乗る(ADR 0319 決定1)
      onPicked(sessionId);
      const started = { ...picked, ...content };
      slot.occupy(picked.id, sessionId, { title: started.title, purpose: started.purpose, completion_criteria: started.completion_criteria }, parentBriefing);
      // ADR 0099 決定2: 容器は盤面が**先に**作る。spawn に辿り着けな
      // かった pickup でも、force / reclaimed の相手はもう存在している。
      containers.open(String(sessionId), "worker_session");
      // branch discipline is the board's own, not the worker's: by the time
      // the worker starts, the workspace already sits on the task branch
      const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
      if (resolve) {
        let drift: (() => void) | undefined;
        const resolved = resolveOrQuarantine(db, resolve, picked.workspace, clock.now(), (stop) => (drift = stopped(stop)));
        // an unknown workspace name (registry drift) quarantines in place of a
        // thrown error, and the picked task — not itself the failure — returns
        // to todo through teardown, keeping its place, freeing the slot (ADR 0274 / ADR 0333 決定1)
        if (!resolved) return drift;
        // a branch discipline gap (issue #27: the workspace's configured
        // branch doesn't exist in this checkout) is a resource problem, same
        // as registry drift above — the *workspace* is quarantined immediately
        // rather than surfacing only as a console.error, so a human sees an
        // actionable repair question and no other task aimed at this workspace
        // gets picked up meanwhile; the picked task returns to todo the same
        // way (ADR 0274).
        // ADR 0052 / issue #211: remote 正本の宣言と実態のずれも同じ行き先 —— 特定 workspace の性質なので資源単位で止まる。
        // refresh が remote から答えを得られないだけなら止めず、その場所を開く task が待つ(ADR 0553 決定2)
        // ADR 0067 決定2: 失敗した**瞬間**だけが repo アクセスの修復の契機である ——
        // 通れば quarantine すら立たず、直せなければ案内込みで quarantine に落ちる
        // ADR 0329 追記 決定7・8: 走る場所を開く前に、task が開く場所すべての一覧を撃つ。落ちた場所の名前で止まる。
        const base = resolveWorkspacesBaseDir(workspacesDir);
        let checks: Awaited<ReturnType<typeof pickupGate>>;
        try {
          checks = await pickupGate(db, resolved, picked, base, () => clock.now(), boardState, live);
        } catch (err) {
          return stopped(await settleFailure("pickupGate", err, stopPlace(undefined, live)));
        }
        if (!live()) return;
        // ADR 0273 決定1・8: interview の root の最初の pickup は面接室を開く。作れなければ面接室(root id)の quarantine に落ちる
        // ADR 0329 決定10・11: 読む場所も remote の有無で絞らず、同じ一覧の後半で休止させる。
        // ADR 0356 決定1: 名前の場所(Interview の root と受験者は面接室)を準備し、準備の最後に task の checkout が開く
        let place: WorkspaceConfig;
        try {
          if (picked.type === "interview") openInterviewRoom(db, picked, base, clock.now());
          place = taskNamedPlace(db, picked, resolved);
        } catch (err) {
          return stopped(settleFailure("pickupRoom", err, {
            placeQuarantine: ({ error }) => quarantineWorkspace(db, interviewRootIdOf(db, picked)!, error, clock.now()),
          }));
        }
        try {
          await prepareWorkspaceAtPickup(db, entered ? enteredAt(entered, place) : place, picked, {
            githubAuth, live, reads: checks, realEnvironment: picked.type === "interview" ? resolved : undefined,
            workspacesBaseDir: base, area: containers.areaPath, now: () => clock.now(), resolveRegistered: resolveWorkspace, defaultWorkspaceName: workspace?.name,
            // ADR 0448 決定7 / ADR 0497 決定4: 初回に無いものを見つけたら、修理前の版に新しい task branch を固定しない。本文は線の後で読む。
            checkBeforeFixing: picked.type !== "review" && !inInterviewRoomTree(db, picked) && listAgents
              ? (checkout) => assertCheckoutInjectionSkills(checkout, canonicalHarness(setting.provider), { ...listAgents().find((candidate) => candidate.name === agent), prBody: prBodyFormFor(picked, place) })
              : undefined,
          });
        } catch (err) {
          if (err instanceof MissingInjectionSkillsError) {
            return stopped(holdSkillInjection(db, agent, place, err, sessionId, clock.now()));
          }
          // その task だけの失敗(`TASK_FAILURES`)—— 名前の場所を quarantine しない
          if (taskFailureKind(err) !== undefined) throw err;
          // 止めるのは落ちた場所の名前(受験者は root id、ADR 0276 決定3)—— 門の包みが運ばなければ準備していた場所
          return stopped(await settleFailure("pickupPreparation", err, { ...stopPlace(place, live), raisedStop: ({ cause }): PlaceStop => (cause as FirstCaptureRefusedError).stop }));
        }
        if (!live()) return;
        const checkout = taskCheckoutPath(db, picked.id);
        if (checkout === undefined) throw new Error(`the task checkout of ${picked.id} is not open`);
        const maintainers = maintainerNames(listAgents?.() ?? []);
        let instructionTree: string;
        // ADR 0448 決定1・5・8: review は置き換え、他は spawn の線。面接室の木はその信頼の判定の外。
        if (!inInterviewRoomTree(db, picked)) {
          if (picked.type === "review") {
            instructionTree = prepareReviewInstructions(db, place, picked, canonicalHarness(setting.provider), clock.now());
          } else {
            const judged = judgeSpawnLine(db, place, checkout, picked, agent, () => maintainers);
            if (judged.untrusted.length > 0) {
              return oneShot(() => onInstructionStop(picked.id, sessionId, (task, now) => raiseInstructionStop(db, task, place, judged, judged.raisedAt, undefined, now)));
            }
            instructionTree = judged.tip;
            line = { checkout, tip: judged.tip, passed: { base: judged.base, approvals: judged.approvals } };
          }
        } else {
          instructionTree = requiredRef(checkout, "HEAD^{commit}", gitWithoutHistoryOverrides);
        }
        // ADR 0493 決定4・5: 置き換え後の版から節を落とす。受験者は自分の branch が進んでも出題の head を元にする。
        // ADR 0498 決定4: ここで宣言が合わなければ task の失敗(`TASK_FAILURES`)で、workspace は止めない
        // ADR 0531 決定1: 解き手の checkout は merge の途中で開くので、HEAD でなく盤面がそこに開いた tree を読む
        const { tree: checkoutTree, conflicted } = openedCheckoutTree(db, place, picked.id, instructionTree);
        const workerVersion = picked.interview_target_id === null ? checkoutTree : roomForkSource(db, place, picked);
        prepareWithheldSections(db, { ...place, instruction_paths: resolved.instruction_paths }, picked, { checkout, source: maintainers.has(agent) ? undefined : workerVersion, checkoutTree, conflicted }, clock.now());
        // ADR 0498 決定6(決定4 の形): 保護ブランチの門と完了の門を抜けてここで初めて見える skill の名前の重なりも書き手に返せない —— task の失敗。
        // 保守役も止める(写しの元は保守役の spawn でも同じ版)
        try {
          assertNoSkillNameOverlap(place, workerVersion);
        } catch (err) {
          throw err instanceof SkillNameOverlapError ? new SpawnSkillNameOverlapError(err.message, { cause: err }) : err;
        }
      }
      const query = await injectionQuery(started);
      if (!live()) return;
      // ADR 0405 決定3(a): 線が信頼した版 —— worker_spawned と同じく試みの記録で、spawn が続かなくても真
      if (line) {
        if (requiredRef(line.checkout, "HEAD^{commit}", gitWithoutHistoryOverrides) !== line.tip) {
          throw new Error(`task ${picked.id} checkout changed after the instruction line checked ${line.tip}`);
        }
        appendEvent(db, { taskId: picked.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "instruction_line_passed", ...line.passed }, at: clock.now() });
      }
      // ADR 0405 決定3(a): the title this spawn hands the worker, which the PR takes (ADR 0451 決定10) —— the attempt's record, true even
      // when no spawn follows
      if (picked.github_issue_number !== null) recordPrTitle(db, picked.id, started.title);
      worker.start(started, sessionId, setting, query);
    } catch (err) {
      // await の後に届いた想定外の throw(修復の問い合わせの reject など)も、session が終わっていれば何も書かない(#1973)
      if (!live()) return;
      const failure = { error_code: null, message: err instanceof Error ? err.message : String(err) };
      // ADR 0118 / ADR 0294 決定3: worker が1度も走らなかった pickup。観測点がこの event を書き、
      // 記録と後始末は `WorkerSessions` が捕まえる非同期の spawn 失敗と同じ一撃に落とす。event の書き込みも一撃の step(#2036)
      const spawnFailed = (kind?: SpawnFailure["kind"]) => {
        console.error(`[scheduler] worker failed to start ${picked.id}:`, err);
        // ADR 0477 決定6: 置き場を区画に作れなかった pickup は失敗にしない —— `onSpawnFailed` が取り分の停止で `todo` へ戻す
        const reachedLimit = containers.observeAllotmentHit(String(sessionId), err) !== undefined;
        return oneShot(
          () => {
            if (reachedLimit) return;
            appendEvent(db, {
              taskId: picked.id,
              actorId: agent,
              origin: "board",
              payload: { kind: "spawn_failed", ...failure },
              at: clock.now(),
            });
          },
          () => onSpawnFailed(picked.id, sessionId, kind === undefined ? failure : { ...failure, kind }),
        );
      };
      const ownKind = taskFailureKind(err);
      if (ownKind !== undefined) return spawnFailed(ownKind);
      return settleFailure("pickupNeverRan", err, {
        // ADR 0266 決定4: transcript の open が器に書けなかった —— spawn_failed ではなく盤面全体の停止
        recordContainerHalt: ({ cause }) => oneShot(() => onRecordContainerFailed(picked.id, sessionId, cause as RecordContainerError)),
        // ADR 0419 決定1・2・5: the first cut's fork-source comparison (the ordinary route), or a re-registration in an await after the entrance —— the entrance's stop, returned to todo, no spawn_failed event
        repoDisagreement: () => oneShot(() => onSpawnFailed(picked.id, sessionId, { ...failure, kind: "repo-disagreement" })),
        // ADR 0444 決定3: 止まりは読み込みの1点が立て済み —— spawn の失敗にせず `todo` へ戻す
        raisedStop: ({ cause }) => stopped((cause as RegistryUnreadableError).stop),
        noReturnFailure: () => spawnFailed("no-return-lineage"),
        spawnFailed: () => spawnFailed(),
      });
    }
  }

  /** 関連 leaf を何で引くか(ADR 0175 決定2〜4、決定3 は ADR 0194 決定6 で改訂): 人間が登録した task か、登録の記録に
   *  異議の材料を持つ task を、表示言語が English でない盤面でだけ、title / purpose / 完了基準の1つの文面として英語へ訳す。
   *  訳せなければ理由を返し、pickup は止めない —— client の無い盤面は撃たなかったのと同じ throttled。 */
  async function injectionQuery(task: Task): Promise<InjectionQuery | undefined> {
    if (!carriesHumanWords(db, task.id) || getDisplayLanguage(db) === "English") return undefined;
    if (!translationClient) return { reason: "throttled" };
    const read = await tryReadAsync("injectionView", () => translateSource(db, translationClient, injectionQueryText(task), "English", () => clock.now(), "board"));
    if (!read.ok) return { reason: "failed", message: read.reason instanceof Error ? read.reason.message : String(read.reason) };
    return read.value.status === "translated" ? { view: read.value.text } : { reason: "throttled" };
  }

  // ADR 0528 決定1・7: remember only the heads skipped for dependencies, never the edges.
  let waiting = new Set<string>();
  /** What the issues read in this poll wait for, so that no poll reads one issue's dependencies twice. */
  let dependencyAnswers = new Map<string, WaitingOn[]>();

  /** Answers are shared across the poll, but each head accounts for its own reads and failures. */
  function dependencyReads(client: GitHubClient, answers: typeof dependencyAnswers, mode: "pickup" | "watch", entered?: EnteredPlace) {
    const state: { ref?: FailedIssueRef; place?: WorkspaceConfig; drifted?: boolean; answered: Set<string> } = { answered: new Set() };
    // ADR 0363 決定2: only pickup registers the stop. The watch keeps the head waiting.
    const placeOf = (owner: DependencyOwner) => {
      const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
      if (!resolve) return undefined;
      const name = derivedWorkspace(db, owner);
      const named = mode === "pickup" ? resolveOrQuarantine(db, resolve, name, clock.now()) : resolveUnlessDrifted(resolve, name);
      const place = named && issueWorkspaceAtPickup(entered, named, resolve);
      if (!place) state.drifted = true;
      return place;
    };
    const reads: DependencyReads = {
      async answerOf(owner) {
        const checked = placeOf(owner);
        const ref = checked && issueRefOrRefusal(owner, owner.github_issue_number, checked);
        if (!ref || ref instanceof IssueRepoMismatchError) return [];
        const key = `${ref.issueRepo}#${ref.number}`;
        state.answered.add(ref.issueRepo);
        const known = answers.get(key);
        if (known) return known;
        const read = await tryReadAsync("issueRead", () => client.waitingOn(ref));
        if (checked.checkDeclaredRepo) tryRead("issueDeclaration", () => workspaceNetworkDestination(checked));
        // A closed, missing or re-registered issue holds nothing back; its own task's text read says so
        if (!read.ok && !(read.reason instanceof IssueGoneError || read.reason instanceof IssueRepoMismatchError)) {
          state.ref = { issueRepo: ref.issueRepo, owner: owner.id, dependencies: true };
          throw read.reason;
        }
        const answer = read.ok ? read.value : [];
        answers.set(key, answer);
        return answer;
      },
      arrived(owner, holder) {
        state.place = placeOf(owner);
        const arrived = state.place !== undefined && arrivedAtForkSource(db, state.place, workspace?.name, owner, holder, () => clock.now());
        state.place = undefined;
        return arrived;
      },
    };
    return { reads, state };
  }

  /** ADR 0528 決定5: skips a head that waits for a dependency, before its text is read. A wait that can never end is asked about once, on the first of
   *  the tasks whose dependencies make it; while any of them has a failure question open, the others only wait. */
  async function dependencyGate(head: Task, entered: EnteredPlace | undefined): Promise<GateVerdict<undefined>> {
    if (!github) return { pass: undefined };
    const { reads, state } = dependencyReads(github, dependencyAnswers, "pickup", entered);
    try {
      const met: MetDependency[] = [];
      const waits = await dependencyWaits(db, head, { ...reads, met: (target) => met.push(target) });
      if (state.drifted) return { skip: "head", because: "stop_recorded" };
      const loop = waits.length ? await dependencyLoop(db, head, waits, reads) : undefined;
      if (state.drifted) return { skip: "head", because: "stop_recorded" };
      // ADR 0328 決定3: only an answered body read ends a streak with a body failure in it. A head that goes on to its own body leaves its repo to that read.
      const bodyNext = waits.length === 0 ? dependencyOwners(db, head.id).find(({ id }) => id === head.id)?.issue_repo : undefined;
      for (const repo of state.answered) if (repo !== bodyNext && failedIssueReads.get(repo)?.dependencies) issueReadOver(repo);
      if (waits.length === 0) {
        const because = met.length ? await skipAtPickupPlace(head, entered, async (named) => {
          const delivery = await requireDependencyContent(db, named, head, met, githubAuth, () => clock.now());
          if (delivery === "recorded") pollNow();
          return delivery === "clear" ? undefined : "waits_for_undelivered_work";
        }) : undefined;
        return because ? { skip: "head", because } : { pass: undefined };
      }
      const owners = loop && loopOwners(loop);
      if (owners && !owners.some(({ id }) => hasOpenFailureQuestion(db, id))) {
        return {
          skip: "question",
          question: {
            kind: "failure",
            context: `${loopExplanation(loop)}\n\nRemove one of these blocked-by dependencies on GitHub, then answer "retry": the board reads the dependencies again and starts the tasks in order. `,
            title: `dependencies that can never be met: ${owners[0]!.title}`,
            recommendation: "retry",
            loop,
          },
        };
      }
      waiting.add(head.id);
      return { skip: "head", because: "waits_for_dependency" };
    } catch (err) {
      if (state.ref) return { skip: "gitHub", ref: state.ref, error: err };
      return { skip: "head", because: skipFor(await settleFailure("pickupPlaceRead", err, stopPlace(state.place))) };
    }
  }

  /** The issue-backed pickup gate (issue #49 §5 / ADR 0016): an issue-backed
   *  head's content is expanded *before* pickupTask, so a dead or unreachable
   *  reference never wedges an in_progress task. A 一時的失敗 (network,
   *  GitHub outage) comes back as the `gitHub` verdict — environmental, no
   *  human is called; the heads loop takes every task that reads GitHub out
   *  of this poll (ADR 0328 決定2). Ordinary tasks pass straight through with
   *  `{}`. Passes the expanded content the spawn carries (spawn is a
   *  use-moment of the issue expansion — the "#N" placeholder never reaches the
   *  worker or its memory injection). The gone-branch skips the head with
   *  its failure question. */
  async function issuePickupGate(head: Task, entered: EnteredPlace | undefined): Promise<GateVerdict<Partial<TaskContent>>> {
    const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
    // resolver が無ければ GitHub は読まれず、spawn は行の保存済みの文面(`#N`)を運ぶ —— 答えた会計に数えない
    if (head.github_issue_number == null || !github || !resolve) return { pass: {} };
    // board-driven async workspace use: registry drift quarantines the name
    // (ADR 0009) and the loop re-reads the stops before the next head
    const resolved = resolveOrQuarantine(db, resolve, derivedWorkspace(db, head), clock.now());
    const checked = resolved && issueWorkspaceAtPickup(entered, resolved, resolve);
    if (!checked) return { skip: "head", because: "stop_recorded" };
    const ref = issueRefOrRefusal(head, head.github_issue_number, checked);
    if (ref instanceof IssueRepoMismatchError) return unreadOwnIssue(head, ref);
    const read = await readGitHub(ref, github.getIssue(ref), checked);
    // 文面の導出は読みの分類の外(ADR 0328 決定6)
    if (read.ok) return issueVersionGate(head, head, read.value, ref, (expansion) => ({ pass: expansion.content }));
    const err = read.reason;
    if (err instanceof IssueRepoMismatchError) return unreadOwnIssue(head, err);
    if (!(err instanceof IssueGoneError)) return { skip: "gitHub", ref: { issueRepo: ref.issueRepo, owner: head.id }, error: err };
    // 確定的失敗 (ADR 0016): the reference is dead for good, not this
    // cycle's weather
    return {
      skip: "question",
      question: {
        kind: "failure",
        context:
          `the GitHub issue this task references is gone ` +
          `(${err.reason === "closed" ? "already closed" : "not found"}) — ` +
          `its content cannot be expanded for spawn.\n\n` +
          `"retry" re-reads the issue and restarts this task from the queue head — ` +
          `pick it after reopening or restoring the issue. `,
        title: `issue reference is gone: ${head.title}`,
        recommendation: "retry",
      },
    };
  }

  /** ADR 0430 決定2 / #3885 の spec 決定2: the own issue is not read —— a task with no record (registered without a GitHub read, or before
   *  the record existed), or a re-registration in the read's await; a hand-edited `repo:` stops the workspace first
   *  (`issueRefOrRefusal`). It takes ADR 0016's failure-question shape. Without a record retry can never read it: the record is written
   *  only at registration. */
  function unreadOwnIssue(head: Task, err: IssueRepoMismatchError): GateVerdict<never> {
    const exit = err.recorded === null
      ? `"retry" cannot make it readable: the board records an issue's repo only when the issue is registered, so abandon this task and register the issue again as a new task. `
      : `"retry" restarts this task from the queue head, and reads the issue only if the workspace declares ${err.recorded} again. `;
    return {
      skip: "question",
      question: {
        kind: "failure",
        context: `${err.message} — the board does not read it, so its content cannot be expanded for spawn.\n\n${exit}`,
        title: `issue reference is not read: ${head.title}`,
        recommendation: err.recorded === null ? "abandon" : "retry",
      },
    };
  }

  const workspaceNameOf = (task: Task) => derivedWorkspace(db, task) ?? workspace?.name;

  /** ADR 0328 決定6: the one place that writes a question a gate asked for. An await separated the gate's read from this write, so what a human door
   *  changed meanwhile is read again in the write's own transaction: a head that is no longer as it was selected (`workspaceName`: where it ran
   *  then), or a loop that may have come apart, leaves nothing written and the next poll reads again (issue #973). */
  function raisePickupQuestion(head: Task, workspaceName: string | undefined, question: PickupQuestion): HeadSkip {
    const written = db.transaction((): { versionRaised?: boolean } | undefined => {
      const row = getTask(db, head.id);
      if (row?.status !== "todo" || row.assignee !== head.assignee || workspaceNameOf(row) !== workspaceName) return undefined;
      const now = clock.now();
      switch (question.kind) {
        case "issueVersion":
          return { versionRaised: raiseIssueVersionQuestion(db, question.owner, question.issue, question.expansion, now) };
        case "repoDisagreement":
          registerRepoDisagreementQuestion(db, row, question.disagreement, now);
          return {};
        case "failure": {
          const target = question.loop ? loopQuestionTarget(question.loop) : row;
          if (!target) return undefined;
          // registerFailureQuestion's retry/abandon shape, minus the teardown: nothing was acquired yet. While it is open, `nextSlotTask` holds the task out
          escalateTask(
            db,
            target,
            {
              context: question.context + abandonConsequence(db, target),
              questions: [{ title: question.title, options: ["retry", "abandon"], recommendation: question.recommendation }],
              question_kind: { kind: "failure", cancel_option: "abandon" },
            },
            BOARD_ACTOR_ID,
            now,
            "board",
          );
          return {};
        }
      }
    })();
    if (!written) return "head_changed";
    // Not a record: it drops the cached text of the issue, so it follows the commit
    if (question.kind === "issueVersion" && written.versionRaised) issueReadRecorded?.(question.ref);
    return "question_raised";
  }

  /** The task that takes the question about `loop`, as it is now. undefined: it is not todo, a task of the loop settled after the loop was read
   *  (one that was already done stays in it —— its work is on its way), or a failure question is open on the loop (ADR 0528 決定5). */
  function loopQuestionTarget(loop: LoopStep[]): Task | undefined {
    const tasks = loop.flatMap((step): Task[] => [step.kind === "dependency" ? step.owner : step.from, step.to]);
    if (tasks.some(({ id, status }) => !isSettled(status) && isSettled(getTask(db, id)?.status))) return undefined;
    const owners = loopOwners(loop);
    if (owners.some(({ id }) => hasOpenFailureQuestion(db, id))) return undefined;
    const target = getTask(db, owners[0]!.id);
    return target?.status === "todo" ? target : undefined;
  }

  /** 入口を通った head の名前の場所で `read` を読み、head を外すならその理由を返す。名前が registry から消えていればその名前を Quarantine にして外す。
   *  読めなければ、入口の他の項と同じく修復案内つきの workspace の Quarantine にして外す —— 内容を比べられないのは名前の場所の資源の故障で
   *  (ADR 0492 決定1)、盤面全体の pickup を止めない。remote の側の失敗なら、Quarantine にせずその場所を待つ(ADR 0553 決定2)。どの失敗がそうなるかは表の `pickupPlaceRead`。 */
  async function skipAtPickupPlace(head: Task, entered: EnteredPlace | undefined, read: PlaceGate): Promise<HeadSkip | undefined> {
    const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
    if (!resolve) return undefined;
    const named = resolveOrQuarantine(db, resolve, derivedWorkspace(db, head), clock.now());
    if (!named) return "stop_recorded";
    try {
      return await read(entered ? enteredAt(entered, named) : named);
    } catch (err) {
      return skipFor(await settleFailure("pickupPlaceRead", err, stopPlace(named)));
    }
  }

  /** 解き手の head だけを、入口を通った名前の場所で `read` に読ませる(`skipAtPickupPlace`)。解き手でなければ外さない。 */
  const resolverSkipAtPickupPlace = async (head: Task, entered: EnteredPlace | undefined, read: PlaceGate) =>
    resolverMarkOf(db, head.id) === undefined ? undefined : skipAtPickupPlace(head, entered, read);

  /** ADR 0482 決定7: 根の解き手は、path が重なり人間を待たずに着地へ進む根か、path が重なる先の解き手がある間は外す —— 待つ間は相手側を引き直さず、
   *  merge も試さない。 */
  const resolverAwaitsOverlap = (head: Task, entered: EnteredPlace | undefined) =>
    resolverSkipAtPickupPlace(head, entered, (named) => (resolverPickupAwaits(db, named, head).next().done ? undefined : "waits_for_overlapping_root"));

  /** ADR 0482 決定6: 入口を通った解き手の merge が clean なら、盤面が書く先を進めて解き手を盤面の名義で cancel する —— session を始めない。
   *  外すのは、settle したか、名前の場所を Quarantine にしたとき。 */
  const resolverSettledCleanly = (head: Task, entered: EnteredPlace | undefined) =>
    resolverSkipAtPickupPlace(head, entered, async (named) => ((await settleCleanResolverAtPickup(db, named, head, githubAuth, () => clock.now())) ? "resolver_cancelled" : undefined));

  /** ADR 0492 決定6 / ADR 0528 決定3: 出発点にまだ届いていない成果がある head は外す。 */
  const belowContentFloor = async (head: Task, entered: EnteredPlace | undefined) =>
    // A new root starts from the protected branch: its place is first looked up after the pickup
    entered === undefined && head.parent_id === null ? undefined : skipAtPickupPlace(head, entered, (named) => (undeliveredAtStart(db, named, workspace?.name, head, () => clock.now()).length > 0 ? "waits_for_undelivered_work" : undefined));

  /** task の性質の門を順に通す: 入口の読み → 依存 → issue の展開 → 親の文面 → 代理サーバ。 */
  async function taskGates(head: Task): Promise<GateVerdict<TaskGated>> {
    try {
      const entrance = await pickupEntranceOf(head);
      if (!("pass" in entrance)) return entrance;
      const entered = entrance.pass;
      // ADR 0504 決定3 / ADR 0482 決定4: 解き手の (書く先, 運ばれる側) がもう導かれないか、根の PR を読み直して外の push・merge・close なら、盤面が cancel して拾わない
      if (await cancelResolverBeforePickup?.(head)) {
        return { skip: "head", because: getTask(db, head.id)?.status === "cancelled" ? "resolver_cancelled" : "resolver_unconfirmed" };
      }
      const because = (await resolverAwaitsOverlap(head, entered)) ?? (await resolverSettledCleanly(head, entered)) ?? (await belowContentFloor(head, entered));
      if (because) return { skip: "head", because };
      const dependencies = await dependencyGate(head, entered);
      if (!("pass" in dependencies)) return dependencies;
      const content = await issuePickupGate(head, entered);
      if (!("pass" in content)) return content;
      const parentBriefing = await parentBriefingAtPickup(head, entered);
      if (!("pass" in parentBriefing)) return parentBriefing;
      // ADR 0327 決定7: 最後に撃つ —— ほかの理由で走らない行のために上流を叩かず、spawn の直前の上流を見る
      if (await stopFaultyServersOf(db, proxied, resolveTaskAgent(head, worker.id, auditorName, interviewerName), () => clock.now())) return { skip: "head", because: "stop_recorded" };
      return { pass: { content: content.pass, parentBriefing: parentBriefing.pass, entered } };
    } catch (err) {
      return settleFailure<"pickupTaskGates", GateVerdict<TaskGated>>("pickupTaskGates", err, {
        // ADR 0419 決定2: a re-registration in an await after the entrance aborts the read; it is the entrance's own question
        repoDisagreement: ({ cause }) => ({ skip: "question", question: { kind: "repoDisagreement", disagreement: (cause as DeclaredRepoMismatchError).message, afterEntrance: true } }),
        skipHead: () => ({ skip: "head", because: "stop_recorded" }),
      });
    }
  }

  /** 親の issue の死は子の失敗ではない。文面を読める closed は保持し、not_found だけ空にする(ADR 0321 決定3・5)。
   *  分解元つきの根は分解元を親として読む(ADR 0384 決定4・5)。統合レビューを挟む読み手は、レビュー対象の頼まれたことを別の欄で
   *  受ける(ADR 0458 決定2〜4)。 */
  async function parentBriefingAtPickup(head: Task, entered: EnteredPlace | undefined): Promise<GateVerdict<ParentBriefing | undefined>> {
    const parentId = parentOrOrigin(head).taskId;
    const parent = parentId && getTask(db, parentId);
    if (!parent) return { pass: undefined };
    // RCA は判事と同じ session の task 固有の文面を逐語で読む。記録が無ければ null、再構成しない(ADR 0321 決定1・2)。
    const anchors = head.type === "review"
      ? [...new Map(rcaMaterialAnchors(db, head.id).map((material) => [material.anchor.id, material])).values()].sort((a, b) => a.anchor.id - b.anchor.id)
      : [];
    const byText = new Map<string | null, { text: string | null; for: number[] }>();
    const transcripts = retrospectiveCalls.recordDir === undefined ? undefined : new TranscriptStore(retrospectiveCalls.recordDir);
    for (const { anchor, spawned } of anchors) {
      if (!spawned) continue;
      const text = transcripts?.readPrompt(parent.id, spawned.id)?.task ?? null;
      const bundle = byText.get(text);
      if (bundle) bundle.for.push(anchor.id);
      else byText.set(text, { text, for: [anchor.id] });
    }
    const briefing: ParentBriefing = byText.size > 0 ? { briefing_as_spawned: [...byText.values()] } : {};
    if (anchors.length > 0) {
      if (anchors.every(({ spawned }) => spawned)) return { pass: briefing };
      // ADR 0321 決定4: 実行前の親への判断には揃える worker session が無い。混在ならその材料にだけ今の3欄を添える。
      briefing.briefing_note = "no worker session preceded the judged decision; this is the parent as it stood at your pickup";
    }
    const parentText = await taskTextAtPickup(parent, head, entered);
    if (!("pass" in parentText)) return parentText;
    const target = reviewTargetOf(db, head);
    if (!target) return { pass: { ...briefing, ...parentText.pass } };
    const targetText = await taskTextAtPickup(target, head, entered);
    if (!("pass" in targetText)) return targetText;
    return { pass: { ...briefing, ...parentText.pass, reviewed_task_request: { about: REVIEWED_TASK_REQUEST_ABOUT, id: target.id, ...targetText.pass } } };
  }

  /** `owner`'s text as `reader` reads it at its own pickup: its issue through the trust gate (ADR 0451) when it references one,
   *  else its three stored fields. A dead or unread issue reaches the reader as its state, without text (ADR 0321 決定3・5 /
   *  ADR 0430 決定3). */
  async function taskTextAtPickup(owner: Task, reader: Task, entered: EnteredPlace | undefined): Promise<GateVerdict<TaskText>> {
    const stored = { title: owner.title, purpose: owner.purpose, completion_criteria: owner.completion_criteria };
    if (owner.github_issue_number === null || !github) return { pass: stored };
    const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
    if (!resolve) return { pass: stored };
    const resolved = resolveOrQuarantine(db, resolve, derivedWorkspace(db, owner), clock.now());
    const checked = resolved && issueWorkspaceAtPickup(entered, resolved, resolve);
    if (!checked) return { skip: "head", because: "stop_recorded" };
    const ref = issueRefOrRefusal(owner, owner.github_issue_number, checked);
    // ADR 0430 決定3: an issue the board does not read reaches the reader in not_found's shape, and the reader is not stopped
    const unread = (err: IssueRepoMismatchError) => ({ pass: { issue: { number: err.number, state: "unreadable" as const, repo: err.recorded } } });
    if (ref instanceof IssueRepoMismatchError) return unread(ref);
    const read = await readGitHub(ref, github.getIssueWithState(ref), checked);
    if (!read.ok) {
      const err = read.reason;
      if (err instanceof IssueRepoMismatchError) return unread(err);
      if (err instanceof IssueGoneError && err.reason === "not_found") return { pass: { issue: { number: ref.number, state: "not_found" } } };
      return { skip: "gitHub", ref: { issueRepo: ref.issueRepo, owner: owner.id }, error: err };
    }
    const issue = read.value;
    // 文面の導出は読みの分類の外 —— その失敗を GitHub の失敗に数えない(ADR 0328 決定6)
    return issueVersionGate<TaskText>(owner, reader, issue, ref, ({ content }) => ({ pass: { ...content, issue: { number: ref.number, state: issue.state } } }));
  }

  /** ADR 0451 決定6 / ADR 0458 決定5: an untrusted, unapproved title or body of `owner`'s issue stops the head —— `owner` itself, or a
   *  reader of its text —— on the one question it raises under `owner`, settled or not; the readers then wait held. */
  function issueVersionGate<T>(owner: Task, reader: Task, issue: Issue, ref: IssueReadRef, pass: (expansion: IssueExpansion) => GateVerdict<T>): GateVerdict<T> {
    const readerWorkspace = derivedWorkspace(db, reader) ?? workspace?.name ?? null;
    const expansion = expandIssue(db, issue, ref, owner.id, issueViewVisible?.({ ...reader, workspace: readerWorkspace }, ref.issueRepo));
    if (!expansion.texts.some(({ awaiting_approval }) => awaiting_approval)) return pass(expansion);
    return { skip: "question", question: { kind: "issueVersion", owner, issue, expansion, ref } };
  }

  async function observeProviderUsage(provider: Provider): Promise<ProviderUsageObservation> {
    // 不在は question を立てず、observed 以外の除外にそのまま畳まれる(ADR 0116 決定4)。
    // openai では probe より手前 —— 未ログインの盤面で App Server を起動しない。
    // moonshot は読めて空でない鍵の有無のほかに観測するものが無い。どちらも保存する —— queue の skipped
    // 表示は保存された観測を読むので、鍵が置かれたら absent を上書きしなければならない
    const absence = credentialAbsence?.[provider]?.();
    if (absence !== undefined || provider === "moonshot") {
      const observation: ProviderUsageObservation = {
        provider,
        status: absence === undefined ? "observed" : "absent",
        plan: null,
        cliVersion: null,
        ...(absence !== undefined && { reason: absence }),
        observedAt: clock.now(),
        windows: [],
      };
      reportProviderUsage(db, observation);
      return observation;
    }
    if (provider === "openai") {
      const result: CodexAppServerProbeResult = openaiUsage
        ? await openaiUsage()
        : {
            status: "unobservable",
            provider: "openai",
            cliVersion: null,
            reason: "no OpenAI App Server probe is configured",
          };
      // ADR 0404 決定1・2: 観測の時刻と資源の停止は probe が答えた後に1回読み、この同期区間の記録が共有する
      const now = clock.now();
      if (result.status !== "observed") {
        const observation: ProviderUsageObservation = {
          provider,
          status: result.status,
          plan: null,
          cliVersion: result.cliVersion,
          reason: result.reason,
          observedAt: now,
          windows: [],
        };
        reportProviderUsage(db, observation);
        const stop = codexProbeStop(result);
        if (stop) registerResourceStop(db, stop.quarantine, stop.value, stop.reason, now);
        return observation;
      }
      // ADR 0184 決定3: 観測のたびに表の openai の行すべてを一覧と照合する —— 選ばれていない行も外れる。
      // 一覧にある model の行は effort も照合し、広告されない行だけを外す(ADR 0218 決定2)
      for (const row of loadExecutionSettingTable(db)) {
        if (row.provider !== "openai") continue;
        const unlisted = whyRowUnlisted(result, row.model, row.effort ?? undefined);
        if (unlisted?.unit === "model") {
          registerQuarantine(db, "tableRow", tableRowValue("openai", row.model), unlisted.reason, now);
        } else if (unlisted?.unit === "effort") {
          const value = tableRowEffortValue("openai", row.model, row.effort);
          registerQuarantine(db, "tableRowEffort", value, unlisted.reason, now);
        }
      }
      // 行でない Interview の対象も、未決着の受験者が待つものを同じ一覧で照合し、spawn の前に対象の question を立てる
      // (ADR 0199 決定4 / ADR 0218 決定2)。question が開いている対象はもう走らないので照合しない
      for (const { task, target } of unrowedExaminees(db)) {
        if (task.status !== "todo" || target.provider !== "openai" || refusedTargetQuestions(db, target).length > 0) continue;
        const unlisted = whyRowUnlisted(result, target.model, target.effort ?? undefined);
        if (!unlisted) continue;
        const refusal = { ...target, worker_spawned_event_id: null, cause: unlisted.unit === "model" ? "model_not_listed" : "effort_not_advertised" } as const;
        // ADR 0405 決定2: target_refused は question が立たなければ偽になる —— 同じ transaction で
        db.transaction(() => {
          questionRefusedTarget(db, task, refusal, `was not picked up: ${unlisted.reason}`, now);
          appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "target_refused", ...refusal }, at: now });
        })();
      }
      return reportProviderUsage(db, {
        provider,
        status: "observed",
        plan: result.plan,
        cliVersion: result.cliVersion,
        observedAt: now,
        // 使用率 0% の窓は未開始(Idle)—— 観測できた不在で、ペース線を持たず絞らない。
        // 判別は使用率だけで reset 時刻は見ない(ADR 0128 決定1・2)。
        windows: result.windows.filter((window) => window.usedPercent !== 0).map((window) => ({
          window: window.name,
          model: window.model,
          usedPercent: window.usedPercent,
          durationMs: window.durationMs,
          resetsAt: new Date(window.resetsAt),
        })),
      });
    }
    const snapshot = await readClaudeUsage(db, clock, worker, cliAuth);
    return reportProviderUsage(db, { provider, plan: null, cliVersion: null, observedAt: clock.now(), ...claudeUsageObservation(snapshot) });
  }

  async function readUsage(provider: Provider): Promise<ProviderUsageObservation> {
    const observation = await observeProviderUsage(provider);
    // Spend-down (ADR 0260) は Provider ごとの観測で、結んだ窓と別の窓の対象を失効させ、未確定の対象を結ぶ
    expireSpendDown(db, observation, clock.now());
    return observation;
  }

  async function poll(): Promise<PollOutcome> {
    if (inFlight) return IN_FLIGHT;
    // **`inFlight` は `pickupBlocked` より手前で立てる。** 封じ込め能力の検査が
    // 実 HTTP を1往復するようになった時点(issue #154)で、ここに await 点が
    // できた — 後で立てると、hourly tick と `POST /tasks/:id/move` が同時に
    // ゲートを抜けて二重に pickup し、確認 question も2枚立つ。
    inFlight = true;
    let afterPoll: (() => void) | void;
    // 成功 = 門を越えて本体(候補の読み)に入り、投げずに終わった poll —— 本体に入った時点で立て、投げれば下ろす。
    // 門で返った poll は行を触らない(ADR 0294 決定1)。空の queue は本体の読みで返るので成功に数える
    let succeeded = false;
    try {
      // ADR 0120 決定2 / ADR 0119: 周期 meta-review の登録は poll の中なので pickup 契機で、候補の
      // 読み取りより前なので同じ pass で拾われる。slot 占有・halt より手前。主題の初回は登録しない —— 人間が扉で起こす(ADR 0300 決定2)。
      // **同期**に保つ —— ADR 0119 決定5 の「最初の await より前に slot を読む」を崩さない。
      registerDueMetaReviews(db, clock.now(), listAgents);
      // ADR 0164 決定4 / ADR 0169 / ADR 0172: 振り返り Board call の sweep も同じく同期で相乗りし、Board call は待たない
      refireRetrospectiveCalls(db, retrospectiveCalls, () => clock.now());
      // ADR 0369 決定4 / ADR 0119 決定5: 次の pickup で済んでいない解放が受理から見えなくなる。slot 占有・halt で返る前に同期で Quarantine を戻す。
      const allotmentStop = openAllotmentStop(db);
      for (const { task, place } of owedReleases(db, workspace?.name, releaseMayCarry(db, currentDeclarations({ resolveWorkspace, workspace })))) {
        // ADR 0477 決定6: 写しの上限を超えた解放は名前の場所の故障でなく、開いている取り分の停止への回答がやり直す
        if (allotmentStop && wasOverCopyLimit(db, task.id, releasePickup(db, task.id))) continue;
        quarantineWorkspace(db, place, `The release of task ${task.id} is unfinished and answering this question retries it`, clock.now());
      }
      const blocked = await pickupBlocked();
      if (blocked) return { outcome: "blocked", reason: blocked };
      succeeded = true;
      waiting = new Set();
      dependencyAnswers = new Map();
      await releaseRecoveredProxiedServers(db, proxied, () => clock.now());
      // the candidate read is keyed on each candidate's own execution workspace (issue
      // #26 / ADR 0009) and assignee (ADR 0012 / issue #36) — a quarantined
      // workspace or agent keeps its own tasks out of the candidates, never the
      // whole board. The slot is one (ADR 0001), so this holds only because a
      // pickup such a quarantine stopped before its worker ran returns to todo
      // through teardown and frees the slot (ADR 0274).
      // 代理サーバの停止は見ない: 下の歩きが registry の検査まで連れて行く行で、行が無い盤面では付与(registry)も読まない
      if (!startableHead()) return SUCCEEDED;
      // agent 名で外れるのは、定義が成立しない agent(quarantineAgent、ADR 0110 決定3 / issue #544)と、使えない代理サーバを付与された
      // agent(proxiedServerStops、ADR 0327 決定7)である。
      let stopped = taskStops();
      // ADR 0110 決定3: 除外が当たるのは**その task の entry**であって agent では
      // ない —— 要求ティアが task ごとに違う以上、agent を丸ごと外すと別のモデルで
      // 走るはずの兄弟まで止まり、別の Provider を持つ entry まで道連れになる。
      const excludedTasks: string[] = [];
      // GitHub が読めなかった poll は、GitHub を読む task をこの poll の残りから外す —— 失敗は task でなく API の性質(ADR 0328 決定2)
      let gitHubUnreadable = false;
      // Harness の検査を通らなかった entry の理由は検査そのもの —— 表示が読むのは、検査が立てた停止の question
      let entryExcluded: EntryExclusion<ProviderWait | { kind: "harness_check"; harness: Harness }>[] = pickupExclusions(db);
      const pairFiltered = withoutStopped(db, taskExecutionCandidates, workspace?.name);
      // 閉じた根に塞がれた子は、走っても閉じた根のブランチへ帰るだけなので飛ばす(ADR 0265 決定6)
      const blockingRoot = blockingRootOf(db, buildWorkspaceResolver(resolveWorkspace, workspace));
      // Registry availability は盤面全体の資源なので poll で1回だけ検査する(ADR 0328 決定5)
      let registryChecked = false;
      const headUnder = (stops: ReturnType<typeof taskStops>) =>
        nextSlotTask(db, workspace?.name, worker.id, auditorName, stops, excludedTasks, blockingRoot, interviewerName, gitHubUnreadable);
      /** この poll で head を進める1手。走れる行が尽きても registry が未検査なら、代理サーバだけが外す行を歩かせる —— 停止の元の付与は、検査が
       *  fetch するまで古い。普通の head と同じ順(Throttle の観測 → registry)で着き、検査の後にまだ外れていれば拾わない。 */
      const nextHead = () => headUnder(stopped) ?? (registryWait && !registryChecked ? headUnder(placeStops()) : undefined);
      let head = nextHead();
      const observedProviders = new Map<Provider, ProviderUsageObservation>();
      // Provider ごとの、この poll の最後の判定(ADR 0550 決定3)。選んだ Provider の最後の判定は、通した判定になる
      const judgedUsage = new Map<Provider, PickupProviderUsage>();
      let gated: TaskGated | undefined;
      let chosen: ExecutionSetting | undefined;
      let candidates: ExecutionSetting[] = [];
      let selectedWorkspaceName: string | undefined;
      const workspaceStillSelected = (task: Task) => {
        const current = getTask(db, task.id);
        return current !== undefined && workspaceNameOf(current) === selectedWorkspaceName;
      };
      // 学習器の分岐(ADR 0110 決定4 / ADR 0150 決定3): 除外を当てた候補から、走る設定と shadow 行の組を決める。
      // フラグは poll ごとに1度読み(判定者の task は分岐しない)、episode と種は分岐が要るときに1度だけ読む。集計は候補の段ごとに
      // 違うので pickup ごとに作る(ADR 0210 決定2)
      const promoted = readExecutionSettings(db).learnerPromoted;
      let episodes: RoutingEpisode[] | undefined;
      let seeds: Seed[] | undefined;
      const branch = (pool: ExecutionSetting[]) => {
        episodes ??= loadEpisodes(db, currentDeclarations({ resolveWorkspace, workspace }));
        seeds ??= loadSeeds(db);
        // 完了タスクは pickup で祖先か既定の名前に焼き込まれる(ADR 0233 / ADR 0372 決定1)ので、未着手の空のタスクも同じ導出で照合する
        return selectorBranch({ promoted, candidates: pool, ...observedInTier(episodes, seeds, pool[0]!.tier_id, selectedWorkspaceName ?? null) });
      };
      let branched: ReturnType<typeof branch> | undefined;
      /** 1手の選択: 昇格中の work 側の task(`isWorkSide`)は学習器の選択、それ以外は表の先頭。どちらも下の観測 → 除外 →
       *  引き直しを通るので、昇格しても Throttle / Spend-down / Provider 認証の除外は同じく効く。判定者(review / interview)は分岐しない
       *  (ADR 0111 決定3 / ADR 0272 決定4 の追記) */
      const pick = (task: Task): ExecutionSetting | null => {
        const pool = selectable(candidates, entryExcluded);
        branched = undefined;
        // Interview の子は pin で走り、学習器は選ばない —— 出所 interview を learner で上書きしない(ADR 0199 決定2)
        if (promoted && isWorkSide(task.type) && task.interview_target_id === null && pool.length > 0) {
          // 学習器が倒れたら表の先頭で走る —— 出所は表のままなので記録は偽らず、盤面も止まらない
          const choice = tryRead("learnerChoice", () => branch(pool));
          if (choice.ok) branched = choice.value;
          else console.error(`[scheduler] learner failed for ${task.id}; running the table's choice:`, choice.reason);
        }
        return branched?.chosen ?? pool[0] ?? null;
      };
      /** 候補を引く唯一の口。解決できない assignee は agent 名の quarantine に落として stop 集合に加え、false を返す
       *  —— 呼び手はその head を飛ばす(ADR 0097 決定1/3)。引き直し(ADR 0184 決定3)も同じ口を通る(issue #1713) */
      const loadCandidates = (task: Task): boolean => {
        try {
          candidates = pairFiltered(task);
          return true;
        } catch (err) {
          settleFailure("pickupCandidates", err, {
            agentQuarantine: ({ error }) => {
              quarantineAgent(db, resolveTaskAgent(task, worker.id, auditorName, interviewerName), error, clock.now());
              stopped = taskStops();
            },
          });
          return false;
        }
      };
      heads: while (head) {
        // ADR 0372 決定1: 列が空の子の行き先は、候補を選んだ後の親の Edit でも変わる(#3436)
        selectedWorkspaceName = workspaceNameOf(head);
        if (!loadCandidates(head)) {
          head = nextHead();
          continue;
        }
        let setting = pick(head);
        while (setting) {
          if (
            harnessContainment &&
            (await harnessContainmentPickupBlocked(
              db,
              canonicalHarness(setting.provider),
              harnessContainment,
              () => clock.now(),
              onContainmentUnobservable,
            ))
          ) {
            // 前の周回で読んだ Provider もここで外れる —— 理由は検査の question が持つ(ADR 0550 決定3)
            judgedUsage.delete(setting.provider);
            entryExcluded = [...entryExcluded, { provider: setting.provider, model: null, by: { kind: "harness_check", harness: canonicalHarness(setting.provider) } }];
            setting = pick(head);
            continue;
          }
          const read = observedProviders.get(setting.provider);
          const observation = read ?? (await readUsage(setting.provider));
          const windows = evaluateProviderWindows(db, observation, clock.now());
          judgedUsage.set(setting.provider, pickupProviderUsage(observation, windows));
          if (!read) {
            observedProviders.set(setting.provider, observation);
            if (setting.provider === "openai" && observation.status === "observed") {
              // 候補はこの観測の前に引いたもの —— 照合で外れた行(ADR 0184 決定3)を落として選び直す
              if (!workspaceStillSelected(head)) return SUCCEEDED;
              if (!loadCandidates(head)) {
                head = nextHead();
                continue heads;
              }
              setting = pick(head);
              continue;
            }
          }
          // 下の callback に non-null の型で渡すための束縛(`setting` は loop の末尾で選び直す)
          const current = setting;
          const relevant = windows.filter(
            // provider 全体の窓(model === null)は常に関係する。model 固有の窓の
            // 照合は除外を当てる側と同じ1つの式を通す(`windowMatchesModel`、main の model だけ —— ADR 0489 決定1)——
            // ここに別の式を書くと、保存された観測を読む skipped 表示と同じ poll
            // で観測し直すゲートが、非 fable の model 名で黙ってズレる。
            (window) => windowMatchesModel(window.model, current.model),
          );
          if (observation.status === "observed" && !relevant.some((window) => window.throttled)) break;
          for (const window of relevant) {
            if (window.throttled && window.resumesAt) {
              resumeTimer.schedule(
                `${setting.provider}:${window.window}:${window.model ?? ""}`,
                window.resumesAt,
              );
            }
          }
          entryExcluded = [...entryExcluded, ...usageExclusions(observation, relevant)];
          setting = pick(head);
        }
        if (setting === null) {
          // 全 entry が除外されて初めて、この task は候補から落ちる(ADR 0110 決定3)
          excludedTasks.push(head.id);
          head = nextHead();
          continue;
        }
        // 盤面全体の資源の門だけが poll 全体で返り、task の性質の門はこの head だけを外す(ADR 0328 決定5)。
        // 順序は Throttle の観測 → registry → issue のまま(GLOSSARY.md「Registry availability」)
        if (registryWait && !registryChecked) {
          registryChecked = true;
          if (await registryWait.stopsPickup()) return SUCCEEDED;
          // 検査が fetch した付与で、代理サーバの question と停止を引き直す。この head が外れたか、前の行が戻れば、そちらへ移る
          await releaseRecoveredProxiedServers(db, proxied, () => clock.now());
          stopped = taskStops();
          const current = nextHead();
          if (current?.id !== head.id) {
            head = current;
            continue;
          }
        }
        const verdict = await taskGates(head);
        if ("pass" in verdict) {
          if (!workspaceStillSelected(head)) return SUCCEEDED;
          gated = verdict.pass;
          chosen = setting;
          break;
        }
        // 外す・計測・log と、門の question を書くのはここだけ(ADR 0328 決定6)。drift は workspace を quarantine したので止まった資源を引き直す
        excludedTasks.push(head.id);
        if (verdict.skip === "gitHub") {
          gitHubUnreadable = true;
          const { issueRepo, ...read } = verdict.ref;
          const { id } = head;
          settleFailure("issueExpansion", verdict.error, issueReadHands(issueRepo, { head: id, ...read }, ({ error }) =>
            console.error(`[scheduler] issue expansion failed for ${id}; tasks that read GitHub sit out this poll:`, error)));
        } else {
          if (verdict.skip === "question") raisePickupQuestion(head, selectedWorkspaceName, verdict.question);
          // 入口の後の食い違いはこの task だけの止まりで、次の head は選んだときの停止のまま選ぶ
          if (!(verdict.skip === "question" && verdict.question.kind === "repoDisagreement" && verdict.question.afterEntrance)) stopped = taskStops();
        }
        head = nextHead();
      }
      if (!head || !chosen || !gated) return SUCCEEDED;
      const { content, parentBriefing, entered } = gated;
      // 学習器の shadow 行(ADR 0110 決定4 と Status 追記): work 側の task の pickup ごとに、走る設定の反対側(昇格前は学習器の
      // 推薦、昇格後は表の先頭)を並べて1行残す。判定者(review / interview)は学習器を参照しない(ADR 0111 決定3 / ADR 0272 決定4 の追記)。
      // 昇格前の記録は選択に介入しない —— 学習器が倒れても pickup は進む
      // 昇格中に学習器が倒れた pickup は shadow の組が無いので残さない
      // 行は pickup が成立してから書く —— await の窓で取りやめた pickup(issue #972)に shadow を残さない。
      // pin で走る Interview の子は選ぶ余地を持たないので残さない
      const recordShadowRow = (pickupEventId: number) => {
        if (!isWorkSide(head.type) || head.interview_target_id !== null || !(branched || !promoted)) return;
        try {
          recordShadow(db, head.id, (branched ?? branch(selectable(candidates, entryExcluded))).shadow, clock.now(), pickupEventId);
        } catch (err) {
          settleFailure("shadowRow", err, { logged: loggedAs(`learner shadow row failed for ${head.id}`) });
        }
      };
      afterPoll = await pickup(head, chosen, content, parentBriefing, entered, [...judgedUsage.values()], recordShadowRow);
    } catch (err) {
      succeeded = false;
      settleFailure("poll", err, pollHands);
      return { outcome: "threw", message: causeMessage(err) };
    } finally {
      inFlight = false;
      if (succeeded) pollSucceeded();
    }
    // 一撃の盤面のバグは runner が落ちた後始末にする(ADR 0342 決定6)
    try {
      afterPoll?.();
    } catch (err) {
      settleFailure("poll", err, pollHands);
    }
    return SUCCEEDED;
  }

  let stopped = false;
  // 走っている poll の終わり。収束の回はこれを待つ(`idle`、ADR 0241 決定5)。
  // 待つのは終わりで結果ではない —— reject は log に出して飲む。飲まなければ一度の reject を以後の `idle` がすべて受け取り、
  // 収束と pickup が再起動まで止まる(#3711)
  let polling: Promise<void> = Promise.resolve();
  const loggedEnd = (run: Promise<unknown>): Promise<void> =>
    run.then(
      () => undefined,
      (err: unknown) => console.error("[scheduler] poll rejected; the next trigger polls again:", err),
    );
  function pollNow(): void {
    // 収束の側は契機を捨てない(列が束ねる)。捨てるのは poll の側の inFlight だけ(ADR 0119 決定5)。
    // 収束を待つ間に盤面が止まれば、閉じた DB を読まない
    void converge().then(() => {
      if (stopped || inFlight) return;
      polling = loggedEnd(poll());
      return polling;
    }).catch((err) => {
      console.error("[scheduler] pickup trigger failed:", err);
    });
  }

  async function rerunPoll(): Promise<PollOutcome> {
    await converge();
    await polling;
    if (stopped) return { outcome: "blocked", reason: "the board is stopping" };
    // 待つ間に契機の poll が走り出していれば、その promise を置き換えない —— `idle` が走っている poll を見失う(`pollNow` と同じ判定)
    if (inFlight) return IN_FLIGHT;
    const rerun = poll();
    polling = loggedEnd(rerun);
    return rerun;
  }

  /** ADR 0553 決定4: `repo` の issue の読みを poll の外でやり直し、通れば計測から外す。相手は最後に落ちた読み。その task がもう待っていないか、今の宣言の下で
   *  読まれなければ、今待つ候補が読む別の issue。どれも無ければ、待つものが無いので計測から外す(同 決定10)。 */
  const recheckIssueReads: RemoteRecheck = async (repo, fell) => {
    const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
    if (!github || !resolve) return;
    const known = failedIssueReads.get(repo);
    const waited = issueOwnersReadAtPickup(db, repo);
    const last = known && (waited.includes(known.owner) || pickupCandidateIds(db).has(known.head)) ? [known.owner] : [];
    owners: for (const owner of new Set([...last, ...waited])) {
      const task = getTask(db, owner)!;
      const place = resolveUnlessDrifted(resolve, derivedWorkspace(db, task));
      const declared = tryRead("recheckedIssueDeclaration", () => place && issueRefOrRefusal(task, task.github_issue_number!, place));
      const ref = declared.ok ? declared.value : undefined;
      if (!ref || ref instanceof IssueRepoMismatchError) continue;
      // 起動し直した盤面は、どちらの読みが落ちていたかを知らない
      for (const dependencies of known ? [known.dependencies] : [true as const, undefined]) {
        // 読みは撃つ直前に宣言を比べ直すので、待つ間に変わった宣言はここで投げる
        const compared = await tryReadAsync("recheckedIssueDeclaration", () =>
          tryReadAsync<unknown>("issueRead", () => (dependencies ? github.waitingOn(ref) : github.getIssueWithState(ref))));
        // 黙って返れば、呼び手は通ったと読む
        if (stopped) throw new Error("the board is stopping");
        if (!compared.ok) continue owners;
        const read = compared.value;
        if (read.ok || read.reason instanceof IssueGoneError) continue;
        // ADR 0430 決定2: a reference the declaration no longer reads cannot show whether GitHub answers. The next recheck picks another.
        if (!(read.reason instanceof IssueRepoMismatchError)) {
          settleFailure("issueExpansion", read.reason, issueReadHands(repo, owner === known?.owner ? known : { head: owner, owner, dependencies }));
        }
        return fell(new Error(`the board still cannot read issue #${ref.number} of ${repo}: ${causeMessage(read.reason)}`));
      }
      break;
    }
    // 外す時点で落ちていれば撃つ —— 読みを待つ間に落ちた poll も、GitHub を読む task を全部外している(ADR 0328 決定2)
    if (issueReadOver(repo)) pollNow();
  };

  let rechecking = false;
  /** 落ちている issue の読みと、起動の時に確かめ直せなかった repo。 */
  async function recheckRemoteFailures() {
    if (rechecking) return;
    rechecking = true;
    try {
      await remoteFailures.resume();
      for (const repo of [...failedIssueReads.keys()]) {
        if (stopped) return;
        try {
          await recheckIssueReads(repo, () => {});
        } catch (error) {
          settleFailure("loggedHand", error, { logged: loggedAs(`could not check the issue reads of ${repo} again`) });
        }
      }
    } finally {
      rechecking = false;
    }
  }

  let askingRegistry = false;
  async function recheckRegistry() {
    if (askingRegistry) return;
    askingRegistry = true;
    try {
      await registryWait?.tick();
    } finally {
      askingRegistry = false;
    }
  }

  let watching = false;
  async function watchDependencies() {
    if (!github || watching || inFlight || !waiting.size) return;
    watching = true;
    try {
      const heads = waiting;
      const answers = new Map<string, WaitingOn[]>();
      for (const id of heads) {
        if (stopped || inFlight || heads !== waiting) break;
        const task = getTask(db, id);
        if (task?.status !== "todo") {
          waiting.delete(id);
          continue;
        }
        try {
          const { reads, state } = dependencyReads(github, answers, "watch");
          if ((await dependencyWaits(db, task, reads)).length || state.drifted) continue;
        } catch (err) {
          console.error(`[scheduler] dependency read failed for ${id}:`, err);
          continue;
        }
        if (!stopped && heads === waiting && waiting.delete(id)) {
          // The poll rereads every head it reaches, so the later reads of this round must not delay it.
          pollNow();
          break;
        }
      }
    } finally {
      watching = false;
    }
  }

  const everyMinute = (name: string, run: () => Promise<void>) =>
    clock.setInterval(() => void run().catch((err) => console.error(`[scheduler] ${name} failed:`, err)), 60_000);
  const cancelWatch = everyMinute("dependency watch", watchDependencies);
  const cancelRecheck = everyMinute("recheck of failed GitHub reads", recheckRemoteFailures);
  const cancelRegistryRecheck = everyMinute("recheck of the registry remote", recheckRegistry);
  // issue の読みと別の間隔にする —— 答えない remote を待つ間も、読み直しは遅れない
  const cancelFetchRecheck = everyMinute("recheck of failed workspace fetches", workspaceFetches.recheckAll);
  const cancel = clock.setInterval(pollNow, HOURLY);
  return {
    stop: () => {
      stopped = true;
      cancel();
      cancelRegistryRecheck();
      cancelWatch();
      cancelRecheck();
      cancelFetchRecheck();
      resumeTimer.cancel();
    },
    pollNow,
    idle: async () => void (await polling),
    lastPollFailure: () => pollStreak && { at: pollStreak.latest.at.toISOString(), message: pollStreak.latest.message },
    rerunPoll,
    recheckIssueReads,
    registryWait,
    workspaceFetches,
  };
}
