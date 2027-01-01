import { afterEach, expect, it } from "vitest";
import { type EventKind, listEventsOfKinds } from "../src/events.js";
import { api, apiRoutes, bootTidepool, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** 盤面の設定を変える口: 1つの盤面で上から順に撃つ、値を変える要求と、それが残す event の kind(ADR 0550 決定1・4)。event の中身は書き手の
 *  テストが言う。 */
const SETTINGS: Record<string, { body: object; kind: EventKind }> = {
  "POST /pause": { body: { paused: true }, kind: "pause_changed" },
  "POST /spend-down": { body: { provider: "openai", window: "primary", active: true }, kind: "spend_down_changed" },
  "POST /settings/quiet-hours": { body: { start: "22:00", end: "06:30" }, kind: "quiet_hours_changed" },
  "POST /settings/timezone": { body: { tz: "UTC" }, kind: "quiet_hours_changed" },
  "POST /settings/human-shares": { body: { provider: "anthropic", window: "session", kept: "awake" }, kind: "human_share_changed" },
  "POST /settings/provider-pace-offsets": { body: { provider: "anthropic", window: "week", offset: 3 }, kind: "pace_offset_changed" },
  "POST /settings/display-language": { body: { language: "English" }, kind: "display_language_changed" },
  "POST /settings/conversation-text": { body: { setting: null }, kind: "conversation_text_setting_changed" },
  "POST /settings/execution": { body: { setting: "review_priority", value: "cost" }, kind: "execution_settings_changed" },
  "POST /settings/memory": { body: { injection_token_cap: 500 }, kind: "memory_settings_changed" },
  "POST /settings/meta-review": { body: { period_days: 3 }, kind: "meta_review_settings_changed" },
};

/** 盤面の設定を変えない書き込みの口 —— 対象外の理由ごと。 */
const NOT_SETTINGS: Record<string, string[]> = {
  "task を登録するか動かす —— 記録は task の event が持つ": [
    "POST /tasks",
    "PATCH /tasks/:id",
    "POST /tasks/:id/move",
    "POST /tasks/:id/place",
    "POST /tasks/:id/stop",
    "POST /tasks/:id/cancel",
    "POST /tasks/:id/retry",
    "POST /tasks/:id/answer",
    "POST /tasks/:id/complete",
    "POST /tasks/:id/start-work",
    "POST /tasks/:id/take-in",
    "POST /settings/meta-review/first",
  ],
  "registry か workspace の repo を変える —— 盤面の設定ではない": [
    "POST /workspaces",
    "PATCH /workspaces/:name",
    "DELETE /workspaces/:name",
    "POST /workspaces/:name/publish",
    "POST /workspaces/:name/workbench",
    "POST /agents",
    "PATCH /agents/:name",
    "DELETE /agents/:name",
    "POST /profiles",
    "PATCH /profiles/:name",
    "DELETE /profiles/:name",
  ],
  "記憶のエントリを変える —— 設定でなく、記録はエントリの event が持つ": [
    "POST /settings/memory/knowledge",
    "POST /settings/memory/definitions",
    "POST /settings/memory/behaviors",
    "POST /settings/memory/exemplars",
    "POST /settings/memory/entries/:entry_id/invalidate",
    "POST /settings/memory/entries/:entry_id/move",
    "POST /settings/memory/entries/:entry_id/restore",
    "POST /settings/memory/fold",
    "POST /settings/memory/branches/move",
  ],
  "止まった Board call の扱いを決める1回の操作 —— 記録はその操作の event が持つ": [
    "POST /settings/execution/halted-refires/:refire/:target/retry",
    "POST /settings/execution/halted-refires/:refire/:target/dismiss",
  ],
  "model の答えを返すだけ": ["POST /tasks/draft", "POST /tasks/:id/complete/draft", "POST /translate", "POST /conversations/:id/texts"],
  "GitHub に書く": ["POST /issue-comments"],
  "表示済みの記録・異議・Triage の進み —— Triage による停止の始まりと終わりは session の行に残る": [
    "POST /triage/start",
    "POST /triage/scratchpad",
    "POST /triage/objection",
    "POST /conversations/:id/hand-over",
    "POST /triage/displayed",
    "POST /triage/close",
    "DELETE /pending-dumps/:id",
  ],
  "ブラウザ1台の購読で、盤面の動きを変えない": ["POST /push/subscribe", "DELETE /push/subscribe"],
};

it("人間面の API の書き込みの口は、設定を変えるか、対象外の理由があるかのどちらかに分類されている(ADR 0550 決定4)", async () => {
  t = await bootTidepool();
  const writes = apiRoutes(t.db).filter(({ method }) => method !== "GET").map(({ method, path }) => `${method} ${path}`);
  // 新しい口が盤面の設定を変えるなら SETTINGS に、変えないなら NOT_SETTINGS に理由と一緒に足す
  expect(writes.sort()).toEqual([...Object.keys(SETTINGS), ...Object.values(NOT_SETTINGS).flat()].sort());
});

it("設定の口は、値を変える要求ごとに、その設定の event を1件残す(ADR 0550 決定4)", async () => {
  t = await bootTidepool();
  for (const [route, { body, kind }] of Object.entries(SETTINGS)) {
    const [method, path] = route.split(" ") as [string, string];
    const before = listEventsOfKinds(t.db, [kind]).length;
    expect((await api(t.baseUrl, method, `/api${path}`, body)).status, route).toBe(200);
    const after = listEventsOfKinds(t.db, [kind]).length;
    expect(after - before, route).toBe(1);
  }
});
