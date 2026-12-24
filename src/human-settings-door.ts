import type { z } from "zod";
import type { AgentAdmin } from "./agent-create.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { applyExecutionSettingsChange, type ExecutionSettingsChange, readExecutionSettingsWithQuarantine } from "./execution-setting.js";
import { type firstMetaReviewSchema, startFirstMetaReview } from "./meta-review.js";

export interface HumanSettingsDoorDeps {
  db: Db;
  clock: Clock;
  pollNow: () => void;
  /** registry の agent 一覧。Absent → registry の無い盤面。 */
  agentAdmin?: Partial<Pick<AgentAdmin, "list">>;
}

/** 人間の設定の書き込みのうち、書いた後に pickup を促す2つの扉(ADR 0525 決定4)。次の tick を待たずに、変えた設定で判定し直し(issue #296)、
 *  登録した meta-review を拾うため。拒否は例外のまま通し(決定5)、促さない。書いて読み直すだけの設定(記憶、meta-review の周期)は扉にしない。 */
export function humanSettingsDoor({ db, clock, pollNow, agentAdmin }: HumanSettingsDoorDeps, origin: "webui" | "mcp") {
  return {
    changeExecutionSettings: (change: ExecutionSettingsChange) => {
      applyExecutionSettingsChange(db, change, origin, clock.now(), { listAgents: agentAdmin?.list });
      pollNow();
      return readExecutionSettingsWithQuarantine(db);
    },
    startFirstMetaReview: ({ subject }: z.infer<typeof firstMetaReviewSchema>) => {
      const { id } = startFirstMetaReview(db, subject, origin, clock.now(), agentAdmin?.list);
      pollNow();
      return { id };
    },
  };
}
