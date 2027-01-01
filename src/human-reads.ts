import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import { boardHalts } from "./board-halt.js";
import { completionDeclarationOf } from "./completion-declaration.js";
import { conversationRoots } from "./conversations.js";
import type { Db } from "./db.js";
import { getLogCursor, passedCompletionId, withCheckoutLocationsHidden } from "./events.js";
import { githubWrites } from "./github-verbs.js";
import type { HumanSurfaceDeps } from "./human-surface-deps.js";
import { type DependencyReads, type DependencyWait, dependencyWaits, type MetDependency, waitsThrough } from "./issue-dependencies.js";
import { displayWorkspace } from "./issue-view.js";
import { blockingRootOf, landingAnnotation, landingState, landingWait, resolverPickupAwaits, settledByObservation, yetToLand } from "./landing.js";
import { movedPins } from "./memory.js";
import { declaredProtectedBranchRef } from "./pickup-predicates.js";
import { proxiedServerStops } from "./proxied-mcp.js";
import { openQuarantineQuestion, quarantineStops, roomRcaChoice } from "./quarantine.js";
import { questionKindOf } from "./question-kind.js";
import { RegistryUnreadableError } from "./registry-unreadable-error.js";
import { executionWaits } from "./scheduler.js";
import { isSettled } from "./task-status.js";
import { approvalAnnotation, type BoardTask, type DependencyOwner, dependencyOwners, derivedWorkspace, directCancelDiscards, fallingRoots, getTask, heldCheckoutTotals, holdsCheckout, interviewRoomPath, isFixedChoiceQuestion, latestPosedProbe, listBoard, listQueue, listYourTasks, needsComment, optionDescriptions, pickupCandidateIds, placedRoots, presentTask, questionBlocking, questionCancelDiscards, type RecipientRegistry, readsGitHubAtPickup, recipientAnnotation, stopsHolding, type Task, type TaskStop, type TierRef, taskHistoryRows } from "./tasks.js";
import { sessionInTeardown } from "./teardown.js";
import { getProviderUsage } from "./throttle.js";
import { listLog } from "./triage.js";
import { tryRead } from "./unattended-failure.js";
import type { PendingReclaim } from "./watchdog.js";
import type { AllowlistRefusalSummary, WaitedFor, WaitedQuestion, WaitedRemote, WireContract } from "./wire-contract.js";
import { arrivedAtForkSource, buildWorkspaceResolver, dependencyWorkOnItsWay, humanWorkbenchDisplay, resolveWorkspacesBaseDir, undeliveredAtStart, type WorkspaceConfig } from "./workspace.js";

/** 口が欄を返さないこと(ADR 0525 決定1)か、返す欄に説明が無いこと(決定8)の出所: そう決めた ADR の番号か、どうするかを決める issue の番号。 */
export type OmissionSource = { kind: "decided"; adr: string } | { kind: "undecided"; issue: number };

/** 人間面の口が、ある読みから返さない欄の宣言。宣言した欄は計算もされず、行を消せばその欄が応答に載る(ADR 0525 決定1)。 */
export type Omissions<Field extends string> = Readonly<Record<Field, OmissionSource>>;

/** 宣言されていない欄だけを計算する(ADR 0525 決定1)。その行に当たらない条件つきの欄は、宣言でなく `fields` に入れないことで表す。 */
function undeclaredFields<Fields extends { [field: string]: (() => unknown) | undefined }, Omitted extends keyof Fields & string>(fields: Fields, omitted: Omissions<Omitted>) {
  return Object.fromEntries(Object.entries(fields).flatMap(([field, read]) => (read && !(field in omitted) ? [[field, read()]] : []))) as {
    [Field in keyof Fields as Exclude<Field, Omitted>]: ReturnType<NonNullable<Fields[Field]>>;
  };
}

/** 盤面の一覧の読みが使う依存。 */
type BoardReadDeps = Pick<HumanSurfaceDeps, "db" | "workspace" | "resolveWorkspace" | "registryCandidates" | "defaultAgentName" | "auditorName" | "interviewerName"> &
  Partial<Pick<HumanSurfaceDeps, "landing">>;

/** 閉じた根に塞がれた子(ADR 0265 決定6)の述語。scheduler と同じ1本。registry を読み、読めなければその読み込みが盤面全体の停止を立てる(ADR 0403 決定5)。 */
const blockingRootFor = ({ db, resolveWorkspace, workspace }: Pick<HumanSurfaceDeps, "db" | "resolveWorkspace" | "workspace">) => blockingRootOf(db, buildWorkspaceResolver(resolveWorkspace, workspace));

export type WaitReadDeps = Pick<
  HumanSurfaceDeps,
  "db" | "clock" | "github" | "issueContent" | "workspace" | "resolveWorkspace" | "defaultAgentName" | "auditorName" | "interviewerName" | "queueFailuresJson" | "taskExecutionCandidates" | "agentAdmin" | "proxiedServers" | "proxiedEndpoints"
>;

/** 行ごとでなく盤面で1つの、一覧の入力: pickup の候補になりうる行、開いている停止、実行設定の判定、pickup で GitHub を読む行の全部が待つもの。 */
interface PickupWaits {
  candidates: ReadonlySet<string>;
  stops: TaskStop<WaitedQuestion | WaitedRemote>[];
  /** 代理サーバの停止。registry を読むので、要る行が現れるまで読まない。 */
  proxied: () => ReturnType<typeof proxiedServerStops>;
  execution: ReturnType<typeof executionWaits>;
  gitHub: WaitedFor[];
}
const NO_PICKUP_WAITS: PickupWaits = { candidates: new Set(), stops: [], proxied: () => [], execution: () => null, gitHub: [] };

/** 停止を行に当てる式が、空の workspace と assignee を解く既定。 */
const stopDefaults = ({ workspace, defaultAgentName, auditorName, interviewerName }: WaitReadDeps) => ({ defaultWorkspaceName: workspace?.name, defaultAgentName, auditorName, interviewerName });

/** 落ちている workspace の fetch は、その場所を開く行を外す(ADR 0553 決定3)。issue の読みが落ちている間(ADR 0328 決定7 / ADR 0553 決定3)と「gh の版」の question が開いている間、pickup は GitHub を読む task を拾えない。どちらの question も pickup の門ではなく、
 *  次の poll は1度は試す(ADR 0328 決定3・ADR 0402 決定3)—— 読むのは表示と Pickable head だけである。 */
function pickupWaits(deps: WaitReadDeps, now = deps.clock.now()): PickupWaits {
  const { db, workspace, taskExecutionCandidates } = deps;
  const { issueReads = [], workspaceFetches = [] } = deps.queueFailuresJson();
  let proxied: ReturnType<typeof proxiedServerStops> | undefined;
  const ghVersion = openQuarantineQuestion(db, "ghVersion", null);
  return {
    candidates: pickupCandidateIds(db),
    stops: [...quarantineStops(db), ...workspaceFetches],
    proxied: () => (proxied ??= proxiedServerStops(db, deps, stopDefaults(deps))),
    execution: executionWaits(db, taskExecutionCandidates, workspace?.name, now),
    gitHub: [
      ...(ghVersion ? [{ kind: "question" as const, question_id: ghVersion.id, quarantine: "ghVersion" as const }] : []),
      ...issueReads,
    ],
  };
}

/** `taskId` が待っている依存の一覧(ADR 0528 決定8)。読めない相手は名前が無いので、依存を持つ task ごとの件数にまとめる。同じ issue に着いた相手は
 *  1件にする —— 重複をたどって着いたものも、自分と祖先の両方が待つものも。`waits` は自分の依存が先なので、自分の1件が残る。 */
function waitedFor(db: Db, taskId: string, waits: DependencyWait[]): WaitedFor[] {
  const entries = new Map<string, Extract<WaitedFor, { kind: "issue" }>>();
  for (const { on, owner, holder } of waits) {
    const inherited = owner.id === taskId ? {} : { inherited_from: { id: owner.id, repo: owner.issue_repo, number: owner.github_issue_number } };
    if (on.kind === "unreadable") {
      const counted = entries.get(owner.id);
      entries.set(owner.id, { kind: "issue", reason: "unreadable", count: (counted?.reason === "unreadable" ? counted.count : 0) + 1, ...inherited });
      continue;
    }
    const key = `${on.repo}#${on.number}`;
    if (entries.has(key)) continue;
    const task = holder ? { id: holder.id, status: presentTask(db, holder).status, landing_state: landingState(db, holder), yet_to_land: yetToLand(db, holder.id) } : null;
    entries.set(key, { kind: "issue", reason: "open", repo: on.repo, number: on.number, task, ...inherited });
  }
  return [...entries.values()].sort((a, b) => Number(a.reason === "unreadable") - Number(b.reason === "unreadable"));
}

/** 待っている相手を見せる行か —— 決着しておらず走ってもいないもの。 */
const showsWaits = (row: BoardTask): boolean => !["in_progress", "done", "cancelled"].includes(row.status);

/** 依存を持つ task の場所と、相手の成果が届いたかの読み。届いたかを読めなければ、まだ届いていないと見せる —— その workspace を止めるのは pickup である。 */
function waitPlaces({ db, resolveWorkspace, workspace }: WaitReadDeps) {
  const resolve = buildWorkspaceResolver(resolveWorkspace, workspace);
  const placeOf = (owner: Task) => displayWorkspace(resolve, derivedWorkspace(db, owner));
  const arrived: DependencyReads["arrived"] = (owner, holder) => {
    try {
      const place = placeOf(owner);
      return place !== undefined && arrivedAtForkSource(db, place, workspace?.name, owner, holder, declaredProtectedBranchRef(place));
    } catch {
      return false;
    }
  };
  return { placeOf, arrived };
}

/** 1種類の理由を導く。導く読みが途中で落ちれば、そこまでの理由だけを返してログに残す —— 故障は、同じ場所を読む pickup が1回だけ人間に言う(ADR 0543 決定8)。
 *  registry の故障は、その読み込みが盤面全体の停止を立て済みなので黙る(ADR 0403 決定5)。 */
function derivedReasons<Reason extends WaitedFor>(taskId: string, derive: () => Iterable<Reason>): Reason[] {
  const reasons: Reason[] = [];
  try {
    for (const reason of derive()) reasons.push(reason);
  } catch (err) {
    if (!(err instanceof RegistryUnreadableError)) console.error(`[human reads] a reason why task ${taskId} waits could not be derived:`, err);
  }
  return reasons;
}

/** 理由が並ぶ組(ADR 0543 決定3): 人間が動かないと消えないもの、実行設定、待てば消えるもの。 */
const [NEEDS_HUMAN, EXECUTION, PASSES] = [0, 1, 2];
function rankOf(waited: WaitedFor): number {
  switch (waited.kind) {
    case "question":
      return NEEDS_HUMAN;
    case "root":
      return waited.reason === "pr_closed" || waited.reason === "landing_dropped" ? NEEDS_HUMAN : PASSES;
    case "mcp_server":
      return waited.reason === "not_configured" ? NEEDS_HUMAN : PASSES;
    case "execution":
      return EXECUTION;
    case "undelivered":
    case "remote":
      return waited.question_id !== null ? NEEDS_HUMAN : PASSES;
    case "issue":
      return PASSES;
  }
}

/** `row` が待っている相手の一覧を導く(ADR 0543 決定7)。依存のほかは呼んだ時に読み、返す関数が依存の答えを足して並べる(同 決定3)。
 *  pickup の候補でない行(子を待つ blocked、held)には根と依存だけ、人間担当の行には依存だけを載せる(同 決定9)。
 *  待ちは pickup の門と同じ関数を、何も書かず fetch もしない形で読む。 */
function waitsOf(deps: WaitReadDeps, row: BoardTask, { candidates, stops, proxied, execution, gitHub }: PickupWaits, placeOf: (owner: Task) => WorkspaceConfig | undefined) {
  const { db, workspace } = deps;
  const candidate = candidates.has(row.id);
  const stopped = candidate && stops.length > 0 ? stopsHolding(db, row.id, stops, stopDefaults(deps)) : [];
  const onServers = derivedReasons(row.id, () => (candidate ? stopsHolding(db, row.id, proxied(), stopDefaults(deps)) : []));
  const unreadGitHub = candidate && gitHub.length > 0 && readsGitHubAtPickup(db, row.id) ? gitHub : [];
  const root = row.assignee === HUMAN_ACTOR_ID ? null : blockingRootFor(deps)(row);
  const task = getTask(db, row.id)!;
  const excluded = derivedReasons(row.id, () => {
    const waited = candidate ? execution(task) : null;
    return waited ? [waited] : [];
  });
  let place: { named: WorkspaceConfig | undefined } | undefined;
  const derive = <Reason extends WaitedFor>(read: (named: WorkspaceConfig, protectedRef: string) => Iterable<Reason>) =>
    derivedReasons(row.id, function* () {
      if (!candidate) return;
      const { named } = (place ??= { named: placeOf(task) });
      if (named) yield* read(named, declaredProtectedBranchRef(named));
    });
  const overlaps = derive((named) => resolverPickupAwaits(db, named, task));
  const atStart = derive((named, protectedRef) => undeliveredAtStart(db, named, workspace?.name, task, protectedRef));
  return (waits: DependencyWait[], met: MetDependency[]): WaitedFor[] => {
    const onItsWay = met.length > 0 ? derive((named, protectedRef) => dependencyWorkOnItsWay(db, named, task, met, protectedRef)) : [];
    // 同じ成果を下の task と依存の両方として待つなら、依存の側の1件にする
    const undelivered = new Map([...atStart, ...onItsWay].map((work) => [`${work.task_id} ${work.question_id}`, work]));
    return [
      ...stopped,
      ...onServers,
      ...(root ? [{ kind: "root" as const, reason: root.kind, task_id: root.task_id, pr_number: root.pr_number }] : []),
      ...excluded,
      ...unreadGitHub,
      ...overlaps,
      ...undelivered.values(),
      ...waitedFor(db, row.id, waits),
    ].sort((a, b) => rankOf(a) - rankOf(b));
  };
}

/** `showsWaits` の行に、待っている相手の一覧を足す。待たない行には欄を足さない。依存のほかと、最初に読む issue の workspace は、最初の await より前に読む。 */
async function withWaitedFor<T extends BoardTask>(deps: WaitReadDeps, row: T, board = pickupWaits(deps)): Promise<T & { waiting_on?: WaitedFor[] }> {
  if (!showsWaits(row)) return row;
  const { placeOf, arrived } = waitPlaces(deps);
  const listed = waitsOf(deps, row, board, placeOf);
  const answerOf = (owner: DependencyOwner) => deps.issueContent.waitingOn(owner, deps.github, () => placeOf(owner), () => deps.clock.now());
  const met: MetDependency[] = [];
  const waits = await dependencyWaits(deps.db, row, { answerOf, arrived, met: (target) => met.push(target) });
  const waiting_on = listed(waits, met);
  return waiting_on.length > 0 ? { ...row, waiting_on } : row;
}

/** 飛ばされる理由を持つ pickup の候補の id —— Pickable head の判定が候補から外す(ADR 0543 決定6)。同期で、GitHub を読まず、依存は行が最後に見せた答えで判じる
 *  (ADR 0528 決定8)。まだ一度も読んでいない依存は外さない —— poll を撃っても、pickup が自分で読んで飛ばす。 */
export function waitingTaskIds(deps: WaitReadDeps): string[] {
  const { placeOf, arrived } = waitPlaces(deps);
  const board = pickupWaits(deps);
  return listBoard(deps.db).flatMap((row) => {
    if (!board.candidates.has(row.id)) return [];
    const met: MetDependency[] = [];
    const waits = dependencyOwners(deps.db, row.id).flatMap((owner) =>
      waitsThrough(deps.db, row, owner, deps.issueContent.lastWaitingOn(owner, () => placeOf(owner)), arrived, (target) => met.push(target)));
    return waitsOf(deps, row, board, placeOf)(waits, met).length > 0 ? [row.id] : [];
  });
}

/** 人間担当の未決着の task の読み。依存は止めずに見せるだけなので、status は変えない(ADR 0528 決定8)。 */
export const readYourTasks = (deps: WaitReadDeps) => Promise.all(listYourTasks(deps.db).map((row) => withWaitedFor(deps, row, NO_PICKUP_WAITS)));

/** 人間面の盤面の一覧の読み。行の全部の欄をここで組む(ADR 0525 決定1)—— task 1件の読みだけの欄は足さない。同期で、`blockingRootFor` と積み残しの場所の registry の読みのほかは何も書かない。
 *  宣言は行の種類で分ける: `discards` は question の注釈にもあり、question でない行の宣言が question の行の欄を落とさない。 */
export function readBoard<Omitted extends "landing_state" | "landing_wait" | "discards" | "falling_roots" = never>(deps: BoardReadDeps, omitted: { nonQuestion: Omissions<Omitted> }) {
  const { db } = deps;
  const blockingRoot = blockingRootFor(deps);
  const roots = conversationRoots(db);
  const rows = listBoard(db, deps.defaultAgentName, deps.auditorName, deps.interviewerName).map((row) => ({ ...row, conversation_id: roots.get(row.id) ?? null }));
  return rows.map((row) =>
    row.type === "question"
      ? { ...row, ...questionAnnotations(db, row, deps) }
      : {
          ...row,
          ...undeclaredFields(
            {
              landing_state: () => landingState(db, row),
              landing_wait: () => landingWait(db, row, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace), deps.landing),
              // 直接の cancel が倒す未決着の根(ADR 0384 決定4)
              falling_roots: () => fallingRoots(db, row, blockingRoot),
              // 直接の cancel が捨てる成果(ADR 0271 決定5)。その門は保存された行で判定する —— 応答の行の status と assignee は表示用に導いた値
              discards: () => directCancelDiscards(db, getTask(db, row.id)!, blockingRoot),
            },
            omitted.nonQuestion,
          ),
        },
  );
}

/** task 1件の読みが使う依存。 */
export type TaskReadDeps = BoardReadDeps & WaitReadDeps & Pick<HumanSurfaceDeps, "workspacesDir" | "workspaceEntryAt">;

function declaredCompletionOf(deps: TaskReadDeps, task: Task): Pick<WireContract["GET /api/tasks/:id"], "items_to_answer" | "pr_body_form"> {
  const read = tryRead("completionDeclaration", () => completionDeclarationOf(deps, task));
  if (!read.ok) return { items_to_answer: null };
  const { items, prBody } = read.value;
  return { items_to_answer: items, ...(prBody && { pr_body_form: prBody }) };
}

/** 人間面の task 1件の読み。`task` は保存された行で、注釈と条件はこれで判定する —— 応答の行の status と assignee は表示用に導いた値である。
 *  全部の欄をここで組む(ADR 0525 決定1)。盤面は同期の1区間で読み、待っている依存だけを GitHub から後で足す。`blockingRootFor` と
 *  積み残しの場所と完了の宣言の registry の読みのほかは何も書かない。無い task を断るのは口。 */
export async function readTask<Omitted extends "landing_state" | "landing_wait" | "yet_to_land" | "human_stops" | "placed_roots" | "github_writes" | "interview_room" | "posed_head" = never>(
  deps: TaskReadDeps,
  task: Task,
  omitted: Omissions<Omitted>,
) {
  const { db } = deps;
  const blockingRoot = blockingRootFor(deps);
  const row = presentTask(db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName);
  return withWaitedFor(deps, {
    ...row,
    conversation_id: conversationRoots(db).get(task.id) ?? null,
    ...(task.type === "question" ? questionAnnotations(db, task, deps) : { discards: directCancelDiscards(db, task, blockingRoot), falling_roots: fallingRoots(db, task, blockingRoot) }),
    ...undeclaredFields(
      {
        human_stops: () => taskHistoryRows(db, task.id).flatMap(({ id, entry }) => ("stopped_by_human" in entry ? [{ id, ...entry.stopped_by_human }] : [])),
        // ADR 0384 決定3: 分解元の側から、ここから別の workspace に置いた根を辿る(根の側は origin_task_id)
        placed_roots: () => placedRoots(db, task.id),
        github_writes: () => githubWrites(db, task.id),
        ...(task.type !== "question" && {
          landing_state: () => landingState(db, task),
          landing_wait: () => landingWait(db, task, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace), deps.landing),
          // ADR 0516 決定8: 完了した根でも、着地が終わるまでは「CI の赤を追わない」を編集できる
          yet_to_land: () => yetToLand(db, task.id),
        }),
        // 見えないことだけが穴(ADR 0082 の線): Interview の root の面接室のホスト上の在り処と、受験者が分岐する出題の head(ADR 0273 決定1・3)
        ...(task.type === "interview" && {
          interview_room: () => interviewRoomPath(db, task.id) ?? null,
          posed_head: () => latestPosedProbe(db, task.id)?.head ?? null,
        }),
      },
      omitted,
    ),
    // ADR 0374 決定2: 人間担当の work 自身の作業台の在り処(完了の dialog が text C4 で言う)と、開いている間のコマンド
    ...(row.has_task_branch && humanWorkbenchDisplay(resolveWorkspacesBaseDir(deps.workspacesDir), task)),
    // ADR 0453 決定4: 人間担当の未決着の task の完了が照らされる欄と、着地する根なら PR 本文の形。宣言が不正か読めなければ null —— 宣言の要る完了と書き始めが理由を言って拒む
    ...(task.assignee === HUMAN_ACTOR_ID && task.type !== "question" && !isSettled(task.status) && declaredCompletionOf(deps, task)),
  });
}

/** 流し読みの行(古い順)と未読カーソル。読むのは WebUI の流し読みだけで、会話の読み(conversations.ts)に置き換わる(#5678)。同期で、何も書かない。 */
export function readDecisionLog(db: Db, defaultWorkspaceName: string | undefined) {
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
  const entries = withCheckoutLocationsHidden(db, listLog(db, defaultWorkspaceName)).map((entry) => ({
    ...entry,
    // ADR 0065 決定6: a human-authored entry remains in the log and can still be objected
    // to, but it is never new information to that same single human.
    unread: entry.actor_id !== HUMAN_ACTOR_ID && entry.id > cursor,
    // ADR 0466 決定6・9: WebUI の完了の行の展開は task の行の通した完了を描くので、task の行が持つ報告の行にだけ出す
    passed_completion: entry.payload.kind === "completion_reported" && passedId(entry.task_id) === entry.id,
    // ADR 0490 決定5: 完了報告の行は、その task の全 session の許可リストの拒否を載せる
    allowlist_refusals: entry.payload.kind === "completion_reported" ? allowlistRefusalsOf(entry.task_id) : null,
  }));
  return { entries, cursor };
}

/** queue の枠の欄:「今なぜ pickup が起きないか」。型は wire の契約から —— 口は枠を spread で応答に合成するので、ここで照らさないと
 *  欄の改名が `satisfies` をすり抜ける(spread された欄は excess property 検査の外)。pause も spread するので、
 *  pause の行が宣言する欄はその行にも照らす(`teardown` は宣言に無い)。 */
type QueueFrame = Omit<WireContract["GET /api/queue"], "tasks"> & Pick<WireContract["GET /api/pause"], "halts" | "pendingReclaim" | "providerUsage">;

type QueueFrameDeps = Pick<HumanSurfaceDeps, "db" | "clock" | "queueFailuresJson"> & { reclaim?: Pick<PendingReclaim, "pendingReclaim"> };

/** 枠の欄の全部(ADR 0525 決定3)。undefined の欄は載らない。 */
const QUEUE_FRAME: { [Field in keyof QueueFrame]-?: (deps: QueueFrameDeps, now: Date) => QueueFrame[Field] } = {
  // 盤面全体の停止は列挙が1回で答える(ADR 0068 決定3)。throttle は資源単位なので
  // 列挙に居ず、Provider ごとの使用量(providerUsage)が言う(ADR 0140 決定4)
  halts: ({ db, queueFailuresJson }) => boardHalts(db, queueFailuresJson().registryWait),
  // ADR 0109 決定2 / GLOSSARY.md「後始末」: 「今なぜ pickup が起きないか」に答える
  // 読み口は、盤面全体の停止の列挙と**並べて**後始末を報せる。想定どおり走っている
  // 後始末は停止ではなく slot がまだ空いていないだけなので、列挙には入らない —— 人間から
  // 見れば「タスクは done なのに次が始まらない」であり、説明が無ければ古い停止と
  // 誤読される。**落ちた**後始末だけは列挙の側にも `failedTeardown` として現れ
  // (ADR 0112 決定1)、同じ session について2つが同時に出る —— このフィールドが言う
  // のは「いつ後始末に入ったか」、列挙が言うのは「止まっている」で、別の事実である
  // (把握して受け入れた重複)。
  teardown: ({ db }) => sessionInTeardown(db),
  // ADR 0347 決定3: 後始末の欄と同じく停止の列挙の外で、門が読む一句と同じ。question が開いていれば question とこの欄の両方が出る(把握して受け入れた重複)
  pendingReclaim: ({ reclaim }) => reclaim?.pendingReclaim(),
  lastPollFailure: ({ queueFailuresJson }) => queueFailuresJson().lastPollFailure,
  providerUsage: ({ db }, now) => {
    const providerUsage = getProviderUsage(db, now);
    return providerUsage.length === 0 ? undefined : providerUsage;
  },
};

/** 枠のうち `fields` の欄。同期で、何も書かない(行の読みは書きうる —— `readQueue`)。 */
export function readQueueFrame<Field extends keyof QueueFrame>(deps: QueueFrameDeps, fields: readonly Field[], now = deps.clock.now()): Pick<QueueFrame, Field> {
  return Object.fromEntries(fields.map((field) => [field, QUEUE_FRAME[field](deps, now)]).filter(([, value]) => value !== undefined)) as Pick<QueueFrame, Field>;
}

/** 人間面の queue の読み。枠は盤面がなぜ静かかを言い、行の `skipped` はその行に固有の理由だけを言う(ADR 0068 決定3・4)。
 *  同期の1区間で読むので、枠と行は食い違わない(ADR 0068 決定6)。行を先に読む —— 行の塞ぐ根の判定は registry を読み、読めなければ
 *  盤面全体の停止を立てて行には出さない(ADR 0403 決定5)。枠を先に読むと、その停止が同じ応答の `halts` から漏れる。依存の答えだけは
 *  枠の後に届く —— 待っている相手のある行は skipped になる(ADR 0528 決定8 / ADR 0543 決定2)。blocked と held はそのまま。 */
export async function readQueue<Omitted extends keyof QueueFrame = never>(
  deps: QueueFrameDeps & WaitReadDeps,
  omitted: Omissions<Omitted>,
): Promise<Omit<QueueFrame, Omitted> & { tasks: (BoardTask & { waiting_on?: WaitedFor[] })[] }> {
  const returned = (Object.keys(QUEUE_FRAME) as (keyof QueueFrame)[]).filter((field) => !(field in omitted));
  // 行の skipped と枠の使用量は同じ時刻で導く —— 窓が開く瞬間をまたいでも食い違わない(ADR 0068 決定6)
  const now = deps.clock.now();
  // skipped に見えるのは、待っている相手の一覧(ADR 0543 決定2)を持つ行だけ。盤面全体の停止は行に現れず、
  // 枠の halts が一度に答える
  const board = pickupWaits(deps, now);
  const rows = listQueue(deps.db, deps.defaultAgentName, deps.auditorName, deps.interviewerName).map(async (task) => {
    const row = await withWaitedFor(deps, task, board);
    return row.waiting_on && row.status === "todo" ? { ...row, status: "skipped" as const } : row;
  });
  const frame = readQueueFrame(deps, returned, now) as Omit<QueueFrame, Omitted>;
  return { ...frame, tasks: await Promise.all(rows) };
}

/** question 行が読むときに運ぶ注釈(issue #1179・ADR 0092 決定4・ADR 0179 決定4・issue #1309・#1304・ADR 0265 決定7・ADR 0271 決定4・ADR 0385 決定5・ADR 0456 決定2・ADR 0490 決定5)。`readBoard` と
 *  `readTask` がここを広げる。 */
export function questionAnnotations(
  db: Db,
  task: Task | BoardTask,
  /** 宛先の question の候補を読む registry(ADR 0459 決定5)と、着地 question の積み残しを読む workspace の解決。Absent → registry の無い盤面の候補で、
   *  積み残しは読まない。 */
  deps: RecipientRegistry & Partial<Pick<BoardReadDeps, "workspace" | "resolveWorkspace">> = {},
) {
  // ADR 0456 決定2: 人間にだけ見せる Interview の文は、親が受験者という事実から示す —— purpose には入れない
  const examineeParent = task.parent_id !== null && getTask(db, task.parent_id)?.interview_target_id != null;
  return {
    only_this_target: examineeParent,
    cancel_may_end_interview: examineeParent && task.question_cancel_option !== null,
    landing: landingAnnotation(db, task, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)),
    approval: approvalAnnotation(db, task),
    moved: movedPins(db, task.question_proposal),
    blocking: questionBlocking(db, task.id),
    needs_comment: needsComment(task),
    free_text: !isFixedChoiceQuestion(task),
    settled_by_observation: settledByObservation(db, task),
    discards: questionCancelDiscards(db, task),
    falling_roots: fallingRoots(db, task),
    room_rca_choice: roomRcaChoice(db, task),
    option_descriptions: optionDescriptions(db, task),
    recipient: recipientAnnotation(task, deps),
    // ADR 0485 決定3: 取り置きの question の欄が、盤面が持つ checkout の数と大きさを出す
    held_checkout: task.question_kept_pickup !== null ? { held: holdsCheckout(db, task.parent_id!, task.question_kept_pickup), board: heldCheckoutTotals(db) } : null,
    allowlist_refusals: questionAllowlistRefusals(db, task),
  };
}

/** ADR 0490 決定5: worker の session を持つ task についての question は、結ばれた task(停止の理由は止められた task、ほかは親)の許可リストの拒否を載せる。 */
function questionAllowlistRefusals(db: Db, task: Task | BoardTask): AllowlistRefusalSummary | null {
  const kind = questionKindOf<TierRef>(task);
  if (kind.kind === "stop_reason") return allowlistRefusalSummary(db, kind.task_id);
  return (kind.kind === "escalation" || kind.kind === "failure" || kind.kind === "premise_breach") && task.parent_id !== null ? allowlistRefusalSummary(db, task.parent_id) : null;
}
