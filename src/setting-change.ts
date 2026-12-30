import { isDeepStrictEqual } from "node:util";
import { HUMAN_ACTOR_ID } from "./actor-id.js";
import type { Db } from "./db.js";
import { appendEvent, type BoardScopedPayload, type EventOrigin } from "./events.js";

/** 人間面から変わる盤面の設定を、変更後の値を載せた event と同じ transaction で書く(ADR 0550 決定1)。`read` はその設定の実効値を event の
 *  payload の形で読む。実効値(保存値か既定値)が変わらなければ event は書かない。 */
export function changeSetting(db: Db, read: () => BoardScopedPayload, write: () => void, origin: EventOrigin, at: Date): void {
  db.transaction(() => {
    const before = read();
    write();
    const payload = read();
    if (!isDeepStrictEqual(before, payload)) appendEvent(db, { taskId: null, actorId: HUMAN_ACTOR_ID, origin, payload, at });
  })();
}
