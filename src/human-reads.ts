import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import type { Db } from "./db.js";
import { getLogCursor, withCheckoutLocationsHidden } from "./events.js";
import { getTask, passedCompletionId } from "./tasks.js";
import { type LogEntry, listLog } from "./triage.js";
import type { AllowlistRefusalSummary } from "./wire-contract.js";

/** 口が欄を返さないことの出所(ADR 0525 決定1): 省くと決めた ADR の番号か、省くかを決める issue の番号。 */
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
