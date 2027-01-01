import type { Db } from "./db.js";
import { questionKindOf } from "./question-kind.js";
import { getTask, namedTaskOf } from "./tasks.js";

/** 会話に居る task → その会話の根(ADR 0552 決定1)。親をたどり、受験者は Interview の root へ、親を持たずに task を名指す question は名指す task へ上がる。
 *  上がった先が question で終わるものは、どの根にも属さないので入らない(決定9)。task の登録順。 */
export function conversationRoots(db: Db): Map<string, string> {
  const rows = db
    .prepare("SELECT id, type, COALESCE(parent_id, (SELECT task_id FROM interview_targets WHERE interview_targets.id = tasks.interview_target_id)) AS above FROM tasks ORDER BY rowid")
    .all() as Array<{ id: string; type: string; above: string | null }>;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const known = new Map<string, string | undefined>();
  const rootOf = (id: string): string | undefined => {
    if (known.has(id)) return known.get(id);
    const { type, above } = byId.get(id)!;
    const up = above ?? (type === "question" ? namedTaskOf(questionKindOf(getTask(db, id)!)) : undefined);
    const root = up !== undefined ? rootOf(up) : type === "question" ? undefined : id;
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
