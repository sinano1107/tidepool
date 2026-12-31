import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { DomainError } from "./domain-error.js";
import { type WaitReadDeps, waitingTaskIds } from "./human-reads.js";
import { type BoardTask, getTask, moveTask, nextSlotTask, presentTask, queueDescendants } from "./tasks.js";

/** 人間の並べ替えの扉(ADR 0525 決定4): `after` の直後、null なら盤面の先頭へ動かし、「run now」のときだけ pickup を促す。
 *  断るのは知らない task と知らない `after` だけで、例外のまま通す(同 決定5)。 */
export function moveThroughHumanDoor(
  deps: WaitReadDeps & { pollNow: () => void },
  taskId: string,
  afterId: string | null,
  origin: "webui" | "mcp",
): { task: BoardTask; poll_fired: boolean } {
  const { db, clock, pollNow, defaultAgentName, auditorName, interviewerName } = deps;
  const task = getTask(db, taskId);
  if (!task) throw new DomainError("task not found");
  const after = afterId === null ? null : getTask(db, afterId);
  if (after === undefined) throw new DomainError("after task not found");
  /** Pickable head(issue #299): slot が実際に歩く述語と同じ歩き方で、飛ばされる理由のある task を候補から外す(ADR 0543 決定6)。 */
  const pickableHead = () => nextSlotTask(db, undefined, undefined, undefined, undefined, waitingTaskIds(deps))?.id;
  // the *pickable* head, not the raw todo head (issue #299): a raw head that could never be picked (a blocked
  // parent, a held row, a quarantined workspace/agent, a row whose every entry is excluded, a row that waits)
  // must not swallow the human's first move to the top. Only a move to the top can fire a poll
  const headBefore = after === null ? pickableHead() : undefined;
  moveTask(db, task, after, clock.now(), HUMAN_ACTOR_ID, origin);
  // A move that changes the pickable head waits for the next natural trigger (ADR 0119) — else every drag would double as a pickup request (ADR 0524 決定5)
  const poll_fired =
    headBefore !== undefined && (headBefore === task.id || queueDescendants(db, task.id).some(({ id }) => id === headBefore)) &&
    pickableHead() === headBefore;
  if (poll_fired) pollNow();
  return { task: presentTask(db, task, defaultAgentName, auditorName, interviewerName), poll_fired };
}
