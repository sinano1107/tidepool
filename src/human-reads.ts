import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import { boardHalts } from "./board-halt.js";
import type { Db } from "./db.js";
import { getLogCursor, withCheckoutLocationsHidden } from "./events.js";
import type { WaitingOn } from "./github.js";
import type { HumanSurfaceDeps } from "./human-surface-deps.js";
import { displayWorkspace } from "./issue-view.js";
import { blockingRootOf, landingAnnotation, landingState, settledByObservation, yetToLand } from "./landing.js";
import { movedPins } from "./memory.js";
import { quarantineStops, roomRcaChoice } from "./quarantine.js";
import { questionKindOf } from "./question-kind.js";
import { entryExclusionPredicate } from "./scheduler.js";
import { approvalAnnotation, type BoardTask, directCancelDiscards, getTask, heldCheckoutTotals, holdsCheckout, interviewRoomPath, isFixedChoiceQuestion, latestPosedProbe, listBoard, listQueue, listYourTasks, needsComment, newestTaskOfIssue, optionDescriptions, passedCompletionId, placedRoots, presentTask, questionBlocking, questionCancelDiscards, type RecipientRegistry, readsDependencies, recipientAnnotation, type Task, type TierRef, taskHistoryRows } from "./tasks.js";
import { sessionInTeardown } from "./teardown.js";
import { getProviderUsage } from "./throttle.js";
import { listLog } from "./triage.js";
import type { PendingReclaim } from "./watchdog.js";
import type { AllowlistRefusalSummary, WaitedFor, WireContract } from "./wire-contract.js";
import { buildWorkspaceResolver, humanWorkbenchDisplay, resolveWorkspacesBaseDir } from "./workspace.js";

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
type BoardReadDeps = Pick<HumanSurfaceDeps, "db" | "workspace" | "resolveWorkspace" | "registryCandidates" | "defaultAgentName" | "auditorName" | "interviewerName">;

/** 閉じた根に塞がれた子(ADR 0265 決定6)の述語。scheduler と同じ1本。registry を読み、読めなければその読み込みが盤面全体の停止を立てる(ADR 0403 決定5)。 */
const blockingRootFor = ({ db, resolveWorkspace, workspace }: Pick<HumanSurfaceDeps, "db" | "resolveWorkspace" | "workspace">) => blockingRootOf(db, buildWorkspaceResolver(resolveWorkspace, workspace));

type WaitReadDeps = Pick<HumanSurfaceDeps, "db" | "clock" | "github" | "issueContent" | "workspace" | "resolveWorkspace">;

/** 待っている相手の一覧(ADR 0528 決定8)。読めない相手は名前が無いので件数にまとめ、重複をたどって同じ issue に着いた相手は1件にする。 */
function waitedFor(db: Db, targets: WaitingOn[]): WaitedFor[] {
  const open = new Map(targets.flatMap((target) => (target.kind === "issue" ? [[`${target.repo}#${target.number}`, target] as const] : [])));
  const count = targets.filter(({ kind }) => kind === "unreadable").length;
  return [
    ...[...open.values()].map(({ repo, number }): WaitedFor => {
      const task = newestTaskOfIssue(db, repo, number);
      return { kind: "issue", reason: "open", repo, number, task: task ? { id: task.id, status: presentTask(db, task).status, landing_state: landingState(db, task), yet_to_land: yetToLand(db, task.id) } : null };
    }),
    ...(count > 0 ? [{ kind: "issue", reason: "unreadable", count } as const] : []),
  ];
}

/** 待っている相手を見せる行か —— 依存を読む task のうち、決着しておらず走ってもいないもの。 */
const showsWaits = <T extends BoardTask>(db: Db, row: T): row is T & { github_issue_number: number } => !["in_progress", "done", "cancelled"].includes(row.status) && readsDependencies(db, row);

/** `showsWaits` の行に、待っている相手の一覧を足す。待たない行には欄を足さない。workspace は最初の await より前に解決する。 */
async function withWaitedFor<T extends BoardTask>(deps: WaitReadDeps, row: T): Promise<T & { waiting_on?: WaitedFor[] }> {
  if (!showsWaits(deps.db, row)) return row;
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  const targets = await deps.issueContent.waitingOn(row, deps.github, () => displayWorkspace(resolve, row.workspace), () => deps.clock.now());
  return targets.length > 0 ? { ...row, waiting_on: waitedFor(deps.db, targets) } : row;
}

/** 依存を待つ task の id —— Pickable head の判定が、行が最後に見せた答えで候補から外す(ADR 0528 決定8)。同期で、GitHub を読まない。まだ一度も
 *  読んでいない依存は外さない —— poll を撃っても、pickup が自分で読んで飛ばす。 */
export function waitingTaskIds(deps: WaitReadDeps): string[] {
  const resolve = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace);
  return listBoard(deps.db).flatMap((row) =>
    showsWaits(deps.db, row) && deps.issueContent.lastWaitingOn(row, () => displayWorkspace(resolve, row.workspace)).length > 0 ? [row.id] : [],
  );
}

/** 人間担当の未決着の task の読み。依存は止めずに見せるだけなので、status は変えない(ADR 0528 決定8)。 */
export const readYourTasks = (deps: WaitReadDeps) => Promise.all(listYourTasks(deps.db).map((row) => withWaitedFor(deps, row)));

/** 人間面の盤面の一覧の読み。行の全部の欄をここで組む(ADR 0525 決定1)—— task 1件の読みだけの欄は足さない。同期で、`blockingRootFor` の registry の読みのほかは何も書かない。
 *  宣言は行の種類で分ける: `discards` は question の注釈にもあり、question でない行の宣言が question の行の欄を落とさない。 */
export function readBoard<Omitted extends "landing_state" | "discards" = never>(deps: BoardReadDeps, omitted: { nonQuestion: Omissions<Omitted> }) {
  const { db } = deps;
  const blockingRoot = blockingRootFor(deps);
  return listBoard(db, deps.defaultAgentName, deps.auditorName, deps.interviewerName).map((row) =>
    row.type === "question"
      ? { ...row, ...questionAnnotations(db, row, deps) }
      : {
          ...row,
          ...undeclaredFields(
            {
              landing_state: () => landingState(db, row),
              // 直接の cancel が捨てる成果(ADR 0271 決定5)。その門は保存された行で判定する —— 応答の行の status と assignee は表示用に導いた値
              discards: () => directCancelDiscards(db, getTask(db, row.id)!, blockingRoot),
            },
            omitted.nonQuestion,
          ),
        },
  );
}

/** task 1件の読みが使う依存。 */
export type TaskReadDeps = BoardReadDeps & WaitReadDeps & Pick<HumanSurfaceDeps, "workspacesDir">;

/** 人間面の task 1件の読み。`task` は保存された行で、注釈と条件はこれで判定する —— 応答の行の status と assignee は表示用に導いた値である。
 *  全部の欄をここで組む(ADR 0525 決定1)。盤面は同期の1区間で読み、待っている相手だけを GitHub から後で足す。`blockingRootFor` の
 *  registry の読みのほかは何も書かない。無い task を断るのは口。 */
export async function readTask<Omitted extends "landing_state" | "human_stops" | "placed_roots" | "blocking_root" | "interview_room" | "posed_head" = never>(
  deps: TaskReadDeps,
  task: Task,
  omitted: Omissions<Omitted>,
) {
  const { db } = deps;
  const blockingRoot = blockingRootFor(deps);
  const row = presentTask(db, task, deps.defaultAgentName, deps.auditorName, deps.interviewerName);
  return withWaitedFor(deps, {
    ...row,
    ...(task.type === "question" ? questionAnnotations(db, task, deps) : { discards: directCancelDiscards(db, task, blockingRoot) }),
    ...undeclaredFields(
      {
        human_stops: () => taskHistoryRows(db, task.id).flatMap(({ id, entry }) => ("stopped_by_human" in entry ? [{ id, ...entry.stopped_by_human }] : [])),
        // ADR 0384 決定3: 分解元の側から、ここから別の workspace に置いた根を辿る(根の側は origin_task_id)
        placed_roots: () => placedRoots(db, task.id),
        ...(task.type !== "question" && { landing_state: () => landingState(db, task) }),
        // ADR 0413 決定3: 塞ぐ根の理由は、保存された status が todo の task に返す(キューは todo / skipped と見える行に当てる)。キューに載らない
        // 人間担当の task は走らせる側が盤面でないので返さない(`listQueue` と同じ線)。question には述語が当たらない
        ...(task.status === "todo" && task.assignee !== HUMAN_ACTOR_ID && { blocking_root: () => blockingRoot(task) ?? undefined }),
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
  });
}

/** 人間面の判断ログの読み(古い順)と未読カーソル。行の全部の欄をここで組む(ADR 0525 決定1)。同期で、何も書かない。 */
export function readDecisionLog<Omitted extends "unread" | "passed_completion" | "allowlist_refusals" = never>(
  db: Db,
  defaultWorkspaceName: string | undefined,
  omitted: Omissions<Omitted>,
) {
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
    ...undeclaredFields(
      {
        // ADR 0065 決定6: a human-authored entry remains in the log and can still be objected
        // to, but it is never new information to that same single human.
        unread: () => entry.actor_id !== HUMAN_ACTOR_ID && entry.id > cursor,
        // ADR 0466 決定6・9: WebUI の完了の行の展開は task の行の通した完了を描くので、task の行が持つ報告の行にだけ出す
        passed_completion: () => entry.payload.kind === "completion_reported" && passedId(entry.task_id) === entry.id,
        // ADR 0490 決定5: 完了報告の行は、その task の全 session の許可リストの拒否を載せる
        allowlist_refusals: () => (entry.payload.kind === "completion_reported" ? allowlistRefusalsOf(entry.task_id) : null),
      },
      omitted,
    ),
  }));
  return { entries, cursor };
}

/** queue の枠の欄:「今なぜ pickup が起きないか」。型は wire の契約から —— 口は枠を spread で応答に合成するので、ここで照らさないと
 *  欄の改名が `satisfies` をすり抜ける(spread された欄は excess property 検査の外)。pause も spread するので、
 *  pause の行が宣言する欄はその行にも照らす(`teardown` は宣言に無い)。 */
type QueueFrame = Omit<WireContract["GET /api/queue"], "tasks"> & Pick<WireContract["GET /api/pause"], "halts" | "pendingReclaim" | "providerUsage">;

type QueueFrameDeps = Pick<HumanSurfaceDeps, "db" | "queueFailuresJson"> & { reclaim?: Pick<PendingReclaim, "pendingReclaim"> };

/** 枠の欄の全部(ADR 0525 決定3)。undefined の欄は載らない。 */
const QUEUE_FRAME: { [Field in keyof QueueFrame]-?: (deps: QueueFrameDeps) => QueueFrame[Field] } = {
  // 盤面全体の停止は列挙が1回で答える(ADR 0068 決定3)。throttle は資源単位なので
  // 列挙に居ず、Provider ごとの使用量(providerUsage)が言う(ADR 0140 決定4)
  halts: ({ db }) => boardHalts(db),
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
  lastIssueExpansionFailure: ({ queueFailuresJson }) => queueFailuresJson().lastIssueExpansionFailure,
  providerUsage: ({ db }) => {
    const providerUsage = getProviderUsage(db);
    return providerUsage.length === 0 ? undefined : providerUsage;
  },
};

/** 枠のうち `fields` の欄。同期で、何も書かない(行の読みは書きうる —— `readQueue`)。 */
export function readQueueFrame<Field extends keyof QueueFrame>(deps: QueueFrameDeps, fields: readonly Field[]): Pick<QueueFrame, Field> {
  return Object.fromEntries(fields.map((field) => [field, QUEUE_FRAME[field](deps)]).filter(([, value]) => value !== undefined)) as Pick<QueueFrame, Field>;
}

type PickupInputDeps = Pick<
  HumanSurfaceDeps,
  "db" | "workspace" | "resolveWorkspace" | "defaultAgentName" | "auditorName" | "interviewerName" | "taskExecutionCandidates" | "queueFailuresJson"
>;

/** 人間面が queue の行と Pickable head の判定に渡す pickup の入力(ADR 0525 決定3)。scheduler のゲートと同じ式から組む(ADR 0110 決定3)。
 *  呼んだ時点の停止と除外を持つので、読むたびに組む。 */
export function pickupInputs(deps: PickupInputDeps) {
  const { db, workspace, defaultAgentName, auditorName, interviewerName } = deps;
  return {
    defaultWorkspaceName: workspace?.name,
    defaultAgentName,
    auditorName,
    interviewerName,
    stopped: quarantineStops(db),
    entriesAllExcluded: entryExclusionPredicate(db, deps.taskExecutionCandidates, workspace?.name),
    blockingRoot: blockingRootFor(deps),
    // issue 展開の一時的失敗が続く間(ADR 0328 決定7): GitHub を読む task を Pickable head から外し、キューでは skipped に見せる —— poll の除外は
    // poll 内の memory なので近似(次の poll は1度は試す)だが、scheduler と同じ引数を通る
    gitHubUnreadable: deps.queueFailuresJson().lastIssueExpansionFailure !== undefined,
  };
}

/** 人間面の queue の読み。枠は盤面がなぜ静かかを言い、行の `skipped` はその行に固有の理由だけを言う(ADR 0068 決定3・4)。
 *  同期の1区間で読むので、枠と行は食い違わない(ADR 0068 決定6)。行を先に読む —— 行の塞ぐ根の判定は registry を読み、読めなければ
 *  盤面全体の停止を立てて行には出さない(ADR 0403 決定5)。枠を先に読むと、その停止が同じ応答の `halts` から漏れる。依存の答えだけは
 *  枠の後に届く —— 待つ行は、ほかに理由が無くても skipped になる(ADR 0528 決定8)。blocked と held はそのまま。 */
export async function readQueue<Omitted extends keyof QueueFrame = never>(
  deps: QueueFrameDeps & PickupInputDeps & WaitReadDeps,
  omitted: Omissions<Omitted>,
): Promise<Omit<QueueFrame, Omitted> & { tasks: (BoardTask & { waiting_on?: WaitedFor[] })[] }> {
  const returned = (Object.keys(QUEUE_FRAME) as (keyof QueueFrame)[]).filter((field) => !(field in omitted));
  const inputs = pickupInputs(deps);
  // skipped に見えるのは、その行に固有の理由を持つタスクだけ — 資源単位の skip(開いた
  // quarantine ADR 0137 決定6・全 entry の除外 ADR 0110 決定3)・塞ぐ根・読めない GitHub は
  // listQueue が、依存の待ち(ADR 0528 決定8)はその後に当てる。盤面全体の停止は行に現れず、
  // 枠の halts が一度に答える
  const rows = listQueue(
    deps.db,
    inputs.defaultWorkspaceName,
    inputs.defaultAgentName,
    inputs.auditorName,
    inputs.stopped,
    inputs.entriesAllExcluded,
    inputs.blockingRoot,
    inputs.interviewerName,
    inputs.gitHubUnreadable,
  ).map(async (task) => {
    const row = await withWaitedFor(deps, task);
    return row.waiting_on && row.status === "todo" ? { ...row, status: "skipped" as const } : row;
  });
  const frame = readQueueFrame(deps, returned) as Omit<QueueFrame, Omitted>;
  return { ...frame, tasks: await Promise.all(rows) };
}

/** question 行が読むときに運ぶ注釈(issue #1179・ADR 0092 決定4・ADR 0179 決定4・issue #1309・#1304・ADR 0265 決定7・ADR 0271 決定4・ADR 0385 決定5・ADR 0456 決定2・ADR 0490 決定5)。`readBoard` と
 *  `readTask` がここを広げる。 */
export function questionAnnotations(
  db: Db,
  task: Task | BoardTask,
  /** 宛先の question の候補を読む registry(ADR 0459 決定5)。Absent → registry の無い盤面の候補。 */
  registry: RecipientRegistry = {},
) {
  // ADR 0456 決定2: 人間にだけ見せる Interview の文は、親が受験者という事実から示す —— purpose には入れない
  const examineeParent = task.parent_id !== null && getTask(db, task.parent_id)?.interview_target_id != null;
  return {
    only_this_target: examineeParent,
    cancel_may_end_interview: examineeParent && task.question_cancel_option !== null,
    landing: landingAnnotation(db, task),
    approval: approvalAnnotation(db, task),
    moved: movedPins(db, task.question_proposal),
    blocking: questionBlocking(db, task.id),
    needs_comment: needsComment(task),
    free_text: !isFixedChoiceQuestion(task),
    settled_by_observation: settledByObservation(db, task),
    discards: questionCancelDiscards(db, task),
    room_rca_choice: roomRcaChoice(db, task),
    option_descriptions: optionDescriptions(db, task),
    recipient: recipientAnnotation(task, registry),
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
