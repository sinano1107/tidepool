// 型の負テスト(webui/wire-contract-fixture.ts と同じ形、issue #927)。`npm run typecheck` にだけ効き、
// `.test.ts` ではないので vitest は拾わない。宣言だけで値を持たず、DB には触れない。
import type { Db } from "../src/db.js";
import { appendEvent, getEvent, type HUMAN_FACING_KINDS, listEventsOfKinds, parseEventRow } from "../src/events.js";

declare const db: Db;
declare const at: Date;
{
  // 盤面スコープでない kind は taskId: null で書けない
  // @ts-expect-error
  appendEvent(db, { taskId: null, actorId: "w", origin: "board", payload: { kind: "task_picked_up" }, at });
  // 盤面スコープの kind は task に帰属させて書けない
  // @ts-expect-error
  appendEvent(db, { taskId: "t", actorId: "w", origin: "mcp", payload: { kind: "memory_settings_changed", injection_token_cap: 1 }, at });
  // ADR 0476 決定5: 盤面の版は task に帰属しない —— judge の入力(task の event 列、`listEvents(db, taskId)`)に載らない
  // @ts-expect-error
  appendEvent(db, { taskId: "t", actorId: "tidepool", origin: "board", payload: { kind: "board_started", commit: "c", snapshot: null, untracked: [], node: "v22.0.0" }, at });
  // ADR 0476 決定5: 決定ログ・未読数・push の一覧(HUMAN_FACING_KINDS)に入らない
  // @ts-expect-error
  const humanFacing: (typeof HUMAN_FACING_KINDS)[number] = "board_started";
  void humanFacing;
}

{
  // Historical startup rows predate the Node version; new writes require it.
  const startup = listEventsOfKinds(db, ["board_started"])[0]!;
  // @ts-expect-error
  const node: string = startup.payload.node;
  // @ts-expect-error
  appendEvent(db, { taskId: null, actorId: "tidepool", origin: "board", payload: { kind: "board_started", commit: "c", snapshot: null, untracked: [] }, at });
  for (const row of [getEvent(db, 1), parseEventRow({})]) {
    if (row?.payload.kind === "board_started") {
      // @ts-expect-error
      const version: string = row.payload.node;
      void version;
    }
  }
  void node;
}
