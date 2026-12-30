import { afterEach, expect, it, vi } from "vitest";
import { setHumanShare } from "../src/human-share.js";
import { usagePanelText } from "./fakes.js";
import { api, bootTidepool, HOUR, queueWork, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

const SHARES = "/api/settings/human-shares";
const MIN = 60 * 1000;

it("取り分の残し方は保存されて一覧に出て、queue の画面が読む /api/pause にも出る", async () => {
  t = await bootTidepool();
  const saved = { provider: "openai", window: "primary", kept: "awake" };
  expect(await api(t.baseUrl, "POST", SHARES, saved)).toEqual({ status: 200, json: saved });

  const shares = [{ provider: "anthropic", window: "session", kept: "always" }, saved];
  expect((await api(t.baseUrl, "GET", SHARES)).json).toEqual({ shares });
  expect((await api(t.baseUrl, "GET", "/api/pause")).json.humanShares).toEqual(shares);
});

it.each([
  ["week", { provider: "anthropic", window: "week", kept: "never" }],
  ["secondary", { provider: "openai", window: "secondary", kept: "never" }],
  ["fable", { provider: "anthropic", window: "fable", kept: "never" }],
  ["別の Provider の窓", { provider: "openai", window: "session", kept: "never" }],
  ["知らない値", { provider: "anthropic", window: "session", kept: "sometimes" }],
  ["値の欠落", { provider: "anthropic", window: "session" }],
])("%s への書き込みは 400 で断られ、設定は変わらない", async (_, body) => {
  t = await bootTidepool();
  const before = (await api(t.baseUrl, "GET", SHARES)).json;
  expect((await api(t.baseUrl, "POST", SHARES, body)).status).toBe(400);
  expect((await api(t.baseUrl, "GET", SHARES)).json).toEqual(before);
});

/** 盤面の時計は 09:00(Asia/Tokyo)に始まる。session は 08:00〜13:00 で、10:00 の毎時の poll の線は 20%(経過 40% − 既定オフセット 20)。
 *  使用率 35% はそれを超え、catch-up は 10:45。 */
async function closedBySession(kept: "always" | "awake", quietHours?: { start: string; end: string }) {
  t = await bootTidepool();
  setHumanShare(t.db, { provider: "anthropic", window: "session", kept }, "webui", new Date(0));
  if (quietHours) await api(t.baseUrl, "POST", "/api/settings/quiet-hours", quietHours);
  const task = queueWork(t, "waits behind the session pace line");
  const resetsAt = new Date(t.clock.now().getTime() + 4 * HOUR);
  t.worker.scriptUsage(
    usagePanelText({
      session: { percent: 35, resetsAt },
      week: { percent: 5, resetsAt: new Date(resetsAt.getTime() + 24 * HOUR) },
    }),
  );
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);
  return task;
}

it.each<["always" | "awake", string, string, unknown]>([
  ["always", "取り分の残し方", SHARES, { provider: "anthropic", window: "session", kept: "never" }],
  ["awake", "Quiet hours", "/api/settings/quiet-hours", { start: "09:30", end: "18:00" }],
  // UTC では 01:00 で、既定の 23:00〜07:00 の中
  ["awake", "タイムゾーン", "/api/settings/timezone", { tz: "UTC" }],
])("%s の窓が閉じている間に%sを変えて窓が開けば、毎時の tick を待たずに pickup される", async (kept, _, path, body) => {
  const task = await closedBySession(kept);
  expect((await api(t.baseUrl, "POST", path, body)).status).toBe(200);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([task.id]));
});

it.each<[string, string, unknown]>([
  ["取り分の残し方", SHARES, { provider: "anthropic", window: "session", kept: "always" }],
  ["オフセット", "/api/settings/provider-pace-offsets", { provider: "anthropic", window: "session", offset: 20 }],
  ["Quiet hours", "/api/settings/quiet-hours", { start: "23:00", end: "07:00" }],
  ["タイムゾーン", "/api/settings/timezone", { tz: "Asia/Tokyo" }],
  ["Spend-down の解除(行は無い)", "/api/spend-down", { provider: "anthropic", window: "session", active: false }],
])("%sは、値が変わらない要求でも pickup の契機を撃つ(issue #296)", async (_, path, body) => {
  const task = await closedBySession("always");
  // 次の毎時の tick まで、使用量が下がったことを盤面は知らない
  t.worker.scriptUsage(
    usagePanelText({ session: { percent: 5, resetsAt: new Date(t.clock.now().getTime() + 3 * HOUR) }, week: { percent: 5, resetsAt: new Date(t.clock.now().getTime() + 27 * HOUR) } }),
  );
  expect((await api(t.baseUrl, "POST", path, body)).status).toBe(200);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([task.id]));
});

it("awake の窓が閉じていれば、Quiet hours の始まりに pickup が起き、毎時の tick も catch-up も待たない", async () => {
  const task = await closedBySession("awake", { start: "10:20", end: "18:00" });
  await t.clock.advance(19 * MIN);
  expect(t.worker.started).toEqual([]);
  await t.clock.advance(2 * MIN); // 10:21。catch-up は 10:45、次の tick は 11:00
  expect(t.worker.started.map(({ id }) => id)).toEqual([task.id]);
});
