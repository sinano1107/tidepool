/** 盤面の sandbox の verb の呼び出しの記録(`board_sandbox_calls`、ADR 0556)の読み手。書き手は `runBoardSandboxVerb`。 */

import type { BoardSandboxVerb } from "./board-sandbox.js";
import type { Db } from "./db.js";

/** task の盤面の sandbox の verb の呼び出しの記録を、呼んだ順に。`session_id` はその session の `task_picked_up` の event id、`page_url` は答えた時に
 *  ブラウザが見せていたページ(ブラウザの verb だけ)。 */
export function boardSandboxCalls(db: Db, taskId: string) {
  const rows = db
    .prepare(
      `SELECT session_id, verb, arguments, outcome, detail, duration_ms, created_at, url AS page_url
       FROM board_sandbox_calls LEFT JOIN board_sandbox_pages ON call_id = id WHERE task_id = ? ORDER BY id`,
    )
    .all(taskId) as Array<{ session_id: number; verb: BoardSandboxVerb; arguments: string; outcome: "ok" | "refused" | "failed"; detail: string | null; duration_ms: number; created_at: string; page_url: string | null }>;
  return rows.map(({ page_url, ...row }) => ({ ...row, arguments: JSON.parse(row.arguments) as Record<string, unknown>, ...(page_url !== null && { page_url }) }));
}

/** session が盤面の sandbox の verb を呼んだか。拒まれた呼び出しも数える —— 許可リストに無いサイトの browser_open は、盤面の sandbox を作ってから拒まれる。 */
export const calledBoardSandbox = (db: Db, sessionId: number): boolean =>
  db.prepare("SELECT 1 FROM board_sandbox_calls WHERE session_id = ?").get(sessionId) !== undefined;
