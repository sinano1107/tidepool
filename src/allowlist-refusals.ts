import type { Db } from "./db.js";
import { type EventRowOf, parseEventRow, withCheckoutLocationsHidden } from "./events.js";
import type { AllowlistRefusalSummary } from "./wire-contract.js";

/** ADR 0490 決定5: task の全 session の `worker_exited` を床ごとにまとめた許可リストの拒否。拒否が1件も無ければ null ——
 *  観測していない床だけでは出さない。完了報告の行(`GET /api/log`)と question の注釈が同じこれを読む。文は人間の面の規則で
 *  task の checkout の在り処を伏せる(ADR 0485 決定3)。 */
export function allowlistRefusalSummary(db: Db, taskId: string): AllowlistRefusalSummary | null {
  const exits = db
    .prepare("SELECT * FROM events WHERE task_id = ? AND kind = 'worker_exited' ORDER BY id")
    .all(taskId)
    .map((row) => parseEventRow(row) as EventRowOf<"worker_exited">);
  if (!exits.some(({ payload }) => Object.values(payload.allowlist_refusals ?? {}).some((subjects) => subjects?.length))) return null;
  const summary: AllowlistRefusalSummary = {};
  for (const { payload } of withCheckoutLocationsHidden(db, exits)) {
    for (const [floor, subjects] of Object.entries(payload.allowlist_refusals ?? {}) as [keyof AllowlistRefusalSummary, { subject: string }[] | null | undefined][]) {
      if (subjects === undefined) continue;
      const shown = (summary[floor] ??= { refused: [], unobserved: false });
      if (subjects === null) shown.unobserved = true;
      for (const { subject } of subjects ?? []) {
        const same = shown.refused.find((r) => r.subject === subject);
        if (same) same.count++;
        else shown.refused.push({ subject, count: 1 });
      }
    }
  }
  return summary;
}
