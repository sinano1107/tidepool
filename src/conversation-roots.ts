import type { Db } from "./db.js";
import { questionKindOf } from "./question-kind.js";
import { getTask, namedTaskOf } from "./tasks.js";

type Step = { id: string; type: string; above: string | null };
const STEP_SQL = "SELECT id, type, COALESCE(parent_id, (SELECT task_id FROM interview_targets WHERE interview_targets.id = tasks.interview_target_id)) AS above FROM tasks";

/** 会話の中で1つ上の task(ADR 0552 決定1): 親、受験者は Interview の root、親を持たずに task を名指す question は名指す task。 */
const stepUp = (db: Db, { id, type, above }: Step): string | undefined => above ?? (type === "question" ? namedTaskOf(questionKindOf(getTask(db, id)!)) : undefined);

/** `taskId` が `topId` 自身か、上へたどって `topId` に着くか。 */
export function isUnder(db: Db, taskId: string, topId: string): boolean {
  const read = db.prepare(`${STEP_SQL} WHERE id = ?`);
  for (let id: string | undefined = taskId; id !== undefined; ) {
    if (id === topId) return true;
    id = stepUp(db, read.get(id) as Step);
  }
  return false;
}

/** 会話に居る task → その会話の根(ADR 0552 決定1)。上がった先が question で終わるものは、どの根にも属さないので入らない(決定9)。task の登録順。 */
export function conversationRoots(db: Db): Map<string, string> {
  const rows = db.prepare(`${STEP_SQL} ORDER BY rowid`).all() as Step[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const known = new Map<string, string | undefined>();
  const rootOf = (id: string): string | undefined => {
    if (known.has(id)) return known.get(id);
    const step = byId.get(id)!;
    const up = stepUp(db, step);
    const root = up !== undefined ? rootOf(up) : step.type === "question" ? undefined : id;
    known.set(id, root);
    return root;
  };
  const roots = new Map<string, string>();
  for (const { id } of rows) {
    const root = rootOf(id);
    if (root !== undefined) roots.set(id, root);
  }
  return roots;
}
