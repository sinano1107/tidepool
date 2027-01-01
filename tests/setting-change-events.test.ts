import { expect, it } from "vitest";
import { setConversationTextSetting } from "../src/conversation-text-setting.js";
import { type Db, openDb } from "../src/db.js";
import { setDisplayLanguage } from "../src/display-language.js";
import { type EventKind, isDecisionLogEntry, listEventsOfKinds } from "../src/events.js";
import { setHumanShare } from "../src/human-share.js";
import { changeMemorySettings } from "../src/memory.js";
import { changeMetaReviewSettings } from "../src/meta-review.js";
import { setProviderPaceOffset } from "../src/pace-offsets.js";
import { isPaused, setPaused } from "../src/pause.js";
import { setBoardTimezone, setQuietHours } from "../src/quiet-hours.js";
import { setSpendDown } from "../src/spend-down.js";

const at = new Date("2026-12-30T00:00:00.000Z");

const KINDS = [
  "pause_changed",
  "pace_offset_changed",
  "human_share_changed",
  "quiet_hours_changed",
  "display_language_changed",
  "conversation_text_setting_changed",
  "memory_settings_changed",
  "meta_review_settings_changed",
] as const satisfies readonly EventKind[];
const changes = (db: Db) => listEventsOfKinds(db, KINDS).map(({ task_id, actor_id, origin, created_at, payload }) => ({ task_id, actor_id, origin, created_at, payload }));
const byHuman = (payload: object) => ({ task_id: null, actor_id: "human", origin: "webui", created_at: at.toISOString(), payload });

// 記憶と meta-review の event の形は tests/memory-injection.test.ts と tests/meta-review-settings.test.ts が言う
it.each<[string, (db: Db) => void, object]>([
  ["Pause", (db) => setPaused(db, true, "webui", at), { kind: "pause_changed", paused: true }],
  [
    "オフセット",
    (db) => setProviderPaceOffset(db, { provider: "openai", window: "primary", offset: 5 }, "webui", at),
    { kind: "pace_offset_changed", provider: "openai", window: "primary", offset: 5 },
  ],
  [
    "取り分の残し方",
    (db) => setHumanShare(db, { provider: "anthropic", window: "session", kept: "awake" }, "webui", at),
    { kind: "human_share_changed", provider: "anthropic", window: "session", kept: "awake" },
  ],
  [
    "Quiet hours",
    (db) => setQuietHours(db, { start: "22:00", end: "06:30" }, "webui", at),
    { kind: "quiet_hours_changed", start: "22:00", end: "06:30", tz: "Asia/Tokyo" },
  ],
  [
    "タイムゾーンだけ",
    (db) => setBoardTimezone(db, "America/New_York", "webui", at),
    { kind: "quiet_hours_changed", start: "23:00", end: "07:00", tz: "America/New_York" },
  ],
  ["表示言語", (db) => setDisplayLanguage(db, "English", "webui", at), { kind: "display_language_changed", language: "English" }],
  ["会話の文を作る設定", (db) => setConversationTextSetting(db, null, "webui", at), { kind: "conversation_text_setting_changed", setting: null }],
])("%sを変えると、変更後の値を持つ盤面スコープの event が人間名義で1件残り、同じ値をもう一度書いても増えない(ADR 0550 決定1)", (_, change, payload) => {
  const db = openDb(":memory:");
  change(db);
  change(db);
  expect(changes(db)).toEqual([byHuman(payload)]);
});

it.each<[string, (db: Db) => void]>([
  ["Pause", (db) => setPaused(db, false, "webui", at)],
  ["オフセット", (db) => setProviderPaceOffset(db, { provider: "anthropic", window: "week", offset: 10 }, "webui", at)],
  ["取り分の残し方", (db) => setHumanShare(db, { provider: "openai", window: "primary", kept: "always" }, "webui", at)],
  ["Quiet hours", (db) => setQuietHours(db, { start: "23:00", end: "07:00" }, "webui", at)],
  ["タイムゾーン", (db) => setBoardTimezone(db, "Asia/Tokyo", "webui", at)],
  ["表示言語", (db) => setDisplayLanguage(db, "Japanese", "webui", at)],
  ["会話の文を作る設定", (db) => setConversationTextSetting(db, { provider: "anthropic", model: "sonnet", effort: "low" }, "webui", at)],
  ["記憶の設定", (db) => changeMemorySettings(db, { injection_token_cap: 2000 }, "webui", at)],
  ["meta-review の設定", (db) => changeMetaReviewSettings(db, { period_days: 7 }, "mcp", at)],
])("%sに既定と同じ値を保存しても、実効値は変わらないので event は残らない", (_, save) => {
  const db = openDb(":memory:");
  save(db);
  expect(changes(db)).toEqual([]);
});

it("設定と Spend-down の event は決定ログの行ではない —— 決定ログ・push の未読数・judge の入力は同じ述語で絞る(ADR 0550 決定1)", () => {
  const db = openDb(":memory:");
  setPaused(db, true, "webui", at);
  setProviderPaceOffset(db, { provider: "openai", window: "primary", offset: 5 }, "webui", at);
  setHumanShare(db, { provider: "anthropic", window: "session", kept: "awake" }, "webui", at);
  setBoardTimezone(db, "America/New_York", "webui", at);
  setDisplayLanguage(db, "English", "webui", at);
  setSpendDown(db, "anthropic", "week", "webui", at);
  const events = listEventsOfKinds(db, [...KINDS, "spend_down_changed"]);
  expect(events).toHaveLength(6);
  expect(events.filter(isDecisionLogEntry)).toEqual([]);
});

it("event を書けなければ、値の変更も残らない", () => {
  const db = openDb(":memory:");
  db.exec("CREATE TRIGGER no_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  expect(() => setPaused(db, true, "webui", at)).toThrow("disk is full");
  expect(isPaused(db)).toBe(false);
});
