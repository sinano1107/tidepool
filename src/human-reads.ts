import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import { boardHalts } from "./board-halt.js";
import type { Db } from "./db.js";
import { getLogCursor, withCheckoutLocationsHidden } from "./events.js";
import type { HumanSurfaceDeps } from "./human-surface-deps.js";
import { blockingRootOf, landingAnnotation, settledByObservation } from "./landing.js";
import { movedPins } from "./memory.js";
import { quarantineStops, roomRcaChoice } from "./quarantine.js";
import { questionKindOf } from "./question-kind.js";
import { entryExclusionPredicate } from "./scheduler.js";
import { approvalAnnotation, type BoardTask, getTask, heldCheckoutTotals, holdsCheckout, isFixedChoiceQuestion, listQueue, needsComment, optionDescriptions, passedCompletionId, questionBlocking, questionCancelDiscards, type RecipientRegistry, recipientAnnotation, type Task, type TierRef } from "./tasks.js";
import { sessionInTeardown } from "./teardown.js";
import { getProviderUsage } from "./throttle.js";
import { type LogEntry, listLog } from "./triage.js";
import type { PendingReclaim } from "./watchdog.js";
import type { AllowlistRefusalSummary, WireContract } from "./wire-contract.js";
import { buildWorkspaceResolver } from "./workspace.js";

/** 口が欄を返さないこと(ADR 0525 決定1)か、返す欄に説明が無いこと(決定8)の出所: そう決めた ADR の番号か、どうするかを決める issue の番号。 */
export type OmissionSource = { kind: "decided"; adr: string } | { kind: "undecided"; issue: number };

/** 人間面の口が、ある読みから返さない欄の宣言。宣言した欄は計算もされず、行を消せばその欄が応答に載る(ADR 0525 決定1)。 */
export type Omissions<Field extends string> = Readonly<Record<Field, OmissionSource>>;

/** 判断ログの行のうち、口が返さないと宣言できる欄。 */
interface OmittableLogFields {
  unread: boolean;
  passed_completion: boolean;
  allowlist_refusals: AllowlistRefusalSummary | null;
}

/** 人間面の判断ログの読み(古い順)と未読カーソル。行の全部の欄をここで組む(ADR 0525 決定1)。同期で、何も書かない。 */
export function readDecisionLog<Omitted extends keyof OmittableLogFields = never>(
  db: Db,
  defaultWorkspaceName: string | undefined,
  omitted: Omissions<Omitted>,
): { entries: (LogEntry & Omit<OmittableLogFields, Omitted>)[]; cursor: number } {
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
  const fields: { [Field in keyof OmittableLogFields]: (entry: LogEntry) => OmittableLogFields[Field] } = {
    // ADR 0065 決定6: a human-authored entry remains in the log and can still be objected
    // to, but it is never new information to that same single human.
    unread: (entry) => entry.actor_id !== HUMAN_ACTOR_ID && entry.id > cursor,
    // ADR 0466 決定6・9: WebUI の完了の行の展開は task の行の通した完了を描くので、task の行が持つ報告の行にだけ出す
    passed_completion: (entry) => entry.payload.kind === "completion_reported" && passedId(entry.task_id) === entry.id,
    // ADR 0490 決定5: 完了報告の行は、その task の全 session の許可リストの拒否を載せる
    allowlist_refusals: (entry) => (entry.payload.kind === "completion_reported" ? allowlistRefusalsOf(entry.task_id) : null),
  };
  const returned = Object.entries(fields).filter(([field]) => !(field in omitted));
  // ADR 0485 決定3: 判断ログは event を人間に出す面 —— task の checkout の在り処を伏せる
  const entries = withCheckoutLocationsHidden(db, listLog(db, defaultWorkspaceName)).map((entry) => ({
    ...entry,
    ...(Object.fromEntries(returned.map(([field, read]) => [field, read(entry)])) as Omit<OmittableLogFields, Omitted>),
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
  const { db, workspace, resolveWorkspace, defaultAgentName, auditorName, interviewerName } = deps;
  return {
    defaultWorkspaceName: workspace?.name,
    defaultAgentName,
    auditorName,
    interviewerName,
    stopped: quarantineStops(db),
    entriesAllExcluded: entryExclusionPredicate(db, deps.taskExecutionCandidates, workspace?.name),
    // 閉じた根に塞がれた子(ADR 0265 決定6): Pickable head とキューの skipped が scheduler と同じ1本を通る
    blockingRoot: blockingRootOf(db, buildWorkspaceResolver(resolveWorkspace, workspace)),
    // issue 展開の一時的失敗が続く間(ADR 0328 決定7): GitHub を読む task を Pickable head から外し、キューでは skipped に見せる —— poll の除外は
    // poll 内の memory なので近似(次の poll は1度は試す)だが、scheduler と同じ引数を通る
    gitHubUnreadable: deps.queueFailuresJson().lastIssueExpansionFailure !== undefined,
  };
}

/** 人間面の queue の読み。枠は盤面がなぜ静かかを言い、行の `skipped` はその行に固有の資源単位の理由だけを言う(ADR 0068 決定3・4)。
 *  同期の1区間で読むので、枠と行は食い違わない(ADR 0068 決定6)。行を先に読む —— 行の塞ぐ根の判定は registry を読み、読めなければ
 *  盤面全体の停止を立てて行には出さない(ADR 0403 決定5)。枠を先に読むと、その停止が同じ応答の `halts` から漏れる。 */
export function readQueue<Omitted extends keyof QueueFrame = never>(
  deps: QueueFrameDeps & PickupInputDeps,
  omitted: Omissions<Omitted>,
): Omit<QueueFrame, Omitted> & { tasks: BoardTask[] } {
  const returned = (Object.keys(QUEUE_FRAME) as (keyof QueueFrame)[]).filter((field) => !(field in omitted));
  const inputs = pickupInputs(deps);
  // 資源単位の skip(開いた quarantine ADR 0137 決定6・全 entry の除外 ADR
  // 0110 決定3)に該当するタスクだけが skipped に見える — 盤面全体の停止は
  // 行に現れず、枠の halts が一度に答える
  const tasks = listQueue(
    deps.db,
    inputs.defaultWorkspaceName,
    inputs.defaultAgentName,
    inputs.auditorName,
    inputs.stopped,
    inputs.entriesAllExcluded,
    inputs.blockingRoot,
    inputs.interviewerName,
    inputs.gitHubUnreadable,
  );
  return { ...(readQueueFrame(deps, returned) as Omit<QueueFrame, Omitted>), tasks };
}

/** question 行が読むときに運ぶ注釈(issue #1179・ADR 0092 決定4・ADR 0179 決定4・issue #1309・#1304・ADR 0265 決定7・ADR 0271 決定4・ADR 0385 決定5・ADR 0456 決定2・ADR 0490 決定5)。HTTP の `GET /api/tasks`・
 *  `GET /api/tasks/:id` と管理MCP の `list_board`・`get_task` がここを広げる。 */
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
