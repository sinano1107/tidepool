import type { Db } from "../src/db.js";
import { type EventPayload, listEvents } from "../src/events.js";
import { questionKindOf } from "../src/question-kind.js";
import { listChildren } from "../src/tasks.js";

export type KeptEvent = Extract<EventPayload, { kind: "task_checkout_beyond_branch_kept" }>;

/** task の取り置きの event(ADR 0481 決定4)の payload。 */
export const keptEvents = (db: Db, taskId: string): KeptEvent[] =>
  listEvents(db, taskId).flatMap(({ payload }) => (payload.kind === "task_checkout_beyond_branch_kept" ? [payload] : []));

/** task の子の取り置きの question(ADR 0481 決定5)。 */
export const keptQuestions = (db: Db, taskId: string) => listChildren(db, taskId).filter((child) => child.type === "question" && questionKindOf(child).kind === "kept_work");
