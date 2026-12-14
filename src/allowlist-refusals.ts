import type { Db } from "./db.js";
import { type AllowlistRefusals, listEvents, withCheckoutLocationsHidden } from "./events.js";
import type { AllowlistRefusalSummary } from "./wire-contract.js";

/** ADR 0490 決定5: task の全 session の `worker_exited` を床ごとにまとめた許可リストの拒否。拒否が1件も無ければ null ——
 *  観測していない床だけでは出さない。完了報告の行(`GET /api/log`)と question の注釈が同じこれを読む。文は人間の面の規則で
 *  task の checkout の在り処を伏せる(ADR 0485 決定3)。 */
export function allowlistRefusalSummary(db: Db, taskId: string): AllowlistRefusalSummary | null {
  const summary: AllowlistRefusalSummary = {};
  let refused = false;
  for (const { payload } of withCheckoutLocationsHidden(db, listEvents(db, taskId).filter((e) => e.kind === "worker_exited"))) {
    if (payload.kind !== "worker_exited") continue;
    for (const [floor, refusals] of Object.entries(payload.allowlist_refusals ?? {}) as [keyof AllowlistRefusals, AllowlistRefusals["command"]][]) {
      if (refusals === undefined) continue;
      const shown = (summary[floor] ??= { refusals: [], unobserved: false });
      if (refusals === null) shown.unobserved = true;
      for (const { subject } of refusals ?? []) {
        refused = true;
        const same = shown.refusals.find((r) => r.subject === subject);
        if (same) same.count++;
        else shown.refusals.push({ subject, count: 1 });
      }
    }
  }
  return refused ? summary : null;
}
