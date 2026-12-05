import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { DomainError } from "./domain-error.js";
import type { TaskType } from "./tasks.js";
import { whyAssigneeCannotTake } from "./webui-rules.js";

export interface AssigneeDeps {
  agentRegistered?: (name: string) => boolean;
  resolvesToBuiltIn?: (name: string) => boolean;
}

/** 人間の登録・Edit、worker の decompose、triage の修理子、宛先の question の回答が共有する assignee の門。組み込みが取れるのは reviewer 定数の授権で
 *  走れる type だけで、判定は名前ではなく解決の結果を見る —— shadow している間は通る(ADR 0275 決定1 / ADR 0228 決定1)。通らない理由を返す。 */
export function whyAssigneeRefused(deps: AssigneeDeps, assignee: string | undefined, type: TaskType): string | undefined {
  if (assignee === undefined || assignee === HUMAN_ACTOR_ID) return undefined;
  if (deps.agentRegistered && !deps.agentRegistered(assignee)) return `unknown agent: ${assignee}`;
  return whyAssigneeCannotTake(assignee, type, deps.resolvesToBuiltIn?.(assignee) === true);
}

export function assertAssigneeCanTake(
  deps: AssigneeDeps,
  assignee: string | undefined,
  type: TaskType,
): void {
  const reason = whyAssigneeRefused(deps, assignee, type);
  if (reason) throw new DomainError(reason);
}
