import type { Db } from "../src/db.js";
import { type EventPayload, keptWorktreeRef, listEvents } from "../src/events.js";
import { questionKindOf } from "../src/question-kind.js";
import { listChildren } from "../src/tasks.js";

export type KeptEvent = Extract<EventPayload, { kind: "task_checkout_beyond_branch_kept" }>;

/** task の取り置きの event(ADR 0481 決定4)の payload。 */
export const keptEvents = (db: Db, taskId: string): KeptEvent[] =>
  listEvents(db, taskId).flatMap(({ payload }) => (payload.kind === "task_checkout_beyond_branch_kept" ? [payload] : []));

/** task の子の取り置きの question(ADR 0481 決定5)。 */
export const keptQuestions = (db: Db, taskId: string) => listChildren(db, taskId).filter((child) => child.type === "question" && questionKindOf(child).kind === "kept_work");

/** ADR 0485 決定1: 解放が worktree だけを取り置いた event(項目が `keptWorktreeRef` の1つ)。 */
export const worktreeSetAsides = (db: Db, taskId: string): KeptEvent[] =>
  keptEvents(db, taskId).filter(({ pickup, refs }) => refs.length === 1 && refs[0]!.ref === keptWorktreeRef(taskId, pickup));

/** ADR 0485 決定2: 盤面が checkout を持った event の payload。 */
export const heldEvents = (db: Db, taskId: string) =>
  listEvents(db, taskId).flatMap(({ payload }) => (payload.kind === "task_checkout_held" ? [payload] : []));
