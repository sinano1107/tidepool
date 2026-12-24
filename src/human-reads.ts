import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import type { Db } from "./db.js";
import { getLogCursor, withCheckoutLocationsHidden } from "./events.js";
import { landingAnnotation, settledByObservation } from "./landing.js";
import { movedPins } from "./memory.js";
import { roomRcaChoice } from "./quarantine.js";
import { questionKindOf } from "./question-kind.js";
import { approvalAnnotation, type BoardTask, getTask, heldCheckoutTotals, holdsCheckout, isFixedChoiceQuestion, needsComment, optionDescriptions, passedCompletionId, questionBlocking, questionCancelDiscards, type RecipientRegistry, recipientAnnotation, type Task, type TierRef } from "./tasks.js";
import { type LogEntry, listLog } from "./triage.js";
import type { AllowlistRefusalSummary } from "./wire-contract.js";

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
