import { afterEach, expect, it } from "vitest";
import { listEventsOfKinds } from "../src/events.js";
import { api, bootTidepool, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const BOARD_REVISION = { commit: "a".repeat(40), snapshot: "b".repeat(40), untracked: ["notes.txt"] };

it("起動すると、渡された盤面の版を board_started の1行に盤面スコープで書き、決定ログ(未読数を含む)には出さない(ADR 0476 決定1・5)", async () => {
  t = await bootTidepool({ boardRevision: BOARD_REVISION });
  const rows = listEventsOfKinds(t.db, ["board_started"]);
  expect(rows.map(({ task_id, actor_id, origin, payload }) => ({ task_id, actor_id, origin, payload }))).toEqual([
    { task_id: null, actor_id: "tidepool", origin: "board", payload: { kind: "board_started", ...BOARD_REVISION } },
  ]);
  expect((await api(t.baseUrl, "GET", "/api/log")).json.entries).toEqual([]);
});
