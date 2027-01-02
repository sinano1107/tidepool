import type { Db } from "./db.js";
import { type EventRowOf, parseEventRow, withCheckoutLocationsHidden } from "./events.js";
import type { AllowlistRefusalSummary } from "./wire-contract.js";

const FLOORS = ["command", "domain", "board_sandbox"] as const;

/** ADR 0490 決定5: task の全 session の `worker_exited` を床ごとにまとめた許可リストの拒否。拒否が1件も無ければ null ——
 *  観測していない床だけでは出さない。会話の完了と question の注釈が同じこれを読む。文は人間の面の規則で
 *  task の checkout の在り処を伏せる(ADR 0485 決定3)。 */
export function allowlistRefusalSummary(db: Db, taskId: string): AllowlistRefusalSummary | null {
  const exits = db
    .prepare("SELECT * FROM events WHERE task_id = ? AND kind = 'worker_exited' ORDER BY id")
    .all(taskId)
    .map((row) => parseEventRow(row) as EventRowOf<"worker_exited">);
  if (!exits.some(({ payload }) => FLOORS.some((floor) => payload.allowlist_refusals?.[floor]?.length))) return null;
  const summary: AllowlistRefusalSummary = {};
  for (const { payload } of withCheckoutLocationsHidden(db, exits)) {
    for (const floor of FLOORS) {
      const subjects = payload.allowlist_refusals?.[floor];
      if (subjects === undefined) continue;
      const shown = (summary[floor] ??= { refused: [], unobserved: false });
      if (subjects === null) shown.unobserved = true;
      if (floor === "board_sandbox" && payload.allowlist_refusals?.board_sandbox_cut) shown.cut = true;
      for (const { subject, count = 1 } of subjects ?? []) {
        const same = shown.refused.find((r) => r.subject === subject);
        if (same) same.count += count;
        else shown.refused.push({ subject, count });
      }
    }
  }
  return summary;
}
