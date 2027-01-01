import type { AssigneeDeps } from "./assignee.js";
import { conversationRoots } from "./conversation-roots.js";
import type { Db } from "./db.js";
import { causeMessage } from "./lasting-failures.js";
import { attributeObjections, type RetrospectiveCallDeps } from "./retrospective.js";
import { handOverObjections, objectedEntries, unhandedObjections } from "./triage.js";

/** ADR 0552 決定13: 押されなければ、会話の最後の異議からこれだけ経った時に盤面が渡す。 */
export const HAND_OVER_AFTER = 30 * 60 * 1000;

export interface HandOverDeps {
  db: Db;
  calls: RetrospectiveCallDeps;
  now: () => Date;
  assigneeDeps: AssigneeDeps;
  pollNow: () => void;
}

/** 盤面(db)ごとの、判事に訊いている最中の異議と、盤面が渡せなかった会話の最後の時刻。再起動で消えてよい —— 渡したかどうかは記録が持つ。 */
const handingOver = new WeakMap<Db, { asking: Set<number>; failedAt: Map<string, number> }>();
function stateOf(db: Db) {
  let state = handingOver.get(db);
  if (!state) handingOver.set(db, (state = { asking: new Set(), failedAt: new Map() }));
  return state;
}

/** 渡せる異議を会話の根ごとに、打たれた順で。判事に訊いている最中のものは、その1回が渡すので入らない。どの根にも属さない question への異議は、その question だけで1つにする。 */
function waitingObjections(db: Db): Map<string, Array<{ id: number; raised_at: string }>> {
  const waiting = new Map<string, Array<{ id: number; raised_at: string }>>();
  const unclaimed = unhandedObjections(db).filter(({ id }) => !stateOf(db).asking.has(id));
  if (unclaimed.length === 0) return waiting;
  const roots = conversationRoots(db);
  for (const { task_id, ...objection } of unclaimed) {
    const root = roots.get(task_id) ?? task_id;
    waiting.set(root, [...(waiting.get(root) ?? []), objection]);
  }
  return waiting;
}

/** 1つの会話の、渡していない異議を全部修理へ渡し、その数を返す(ADR 0552 決定13)。判事への問いは transaction の外で待つので、渡す異議は待つ前に決める ——
 *  待つ間に打たれた異議は残り、待つ間の2度目の呼び出しは同じ異議を渡さない。`rootId` は会話の根。 */
export async function handOverConversation({ db, calls, now, assigneeDeps, pollNow }: HandOverDeps, rootId: string, origin: "webui" | "board"): Promise<number> {
  const ids = (waitingObjections(db).get(rootId) ?? []).map(({ id }) => id);
  if (ids.length === 0) return 0;
  const { asking } = stateOf(db);
  for (const id of ids) asking.add(id);
  try {
    const pairs = objectedEntries(db, ids);
    const judgments = await attributeObjections(db, calls, pairs, now);
    handOverObjections(db, pairs, judgments, now(), origin, assigneeDeps);
  } finally {
    for (const id of ids) asking.delete(id);
  }
  pollNow();
  return ids.length;
}

/** 最後の異議から `HAND_OVER_AFTER` を過ぎた会話を、押されたのと同じように渡す。期限は記録から引くので、再起動をまたぐ。1つの会話の失敗はほかを止めず、
 *  その会話はもう1度同じだけ待ってからやり直す —— 渡すたびに判事に訊くので、毎回の tick ではやり直さない。 */
export async function handOverOverdue(deps: HandOverDeps): Promise<void> {
  const at = deps.now().getTime();
  const { failedAt } = stateOf(deps.db);
  await Promise.all(
    [...waitingObjections(deps.db)].map(async ([rootId, objections]) => {
      const since = Math.max(Date.parse(objections.at(-1)!.raised_at), failedAt.get(rootId) ?? 0);
      if (at - since < HAND_OVER_AFTER) return;
      try {
        await handOverConversation(deps, rootId, "board");
      } catch (err) {
        failedAt.set(rootId, deps.now().getTime());
        console.error(`[objections] conversation ${rootId} was not handed over to repair: ${causeMessage(err)}`);
      }
    }),
  );
}
