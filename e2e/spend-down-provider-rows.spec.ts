import type { Page } from "@playwright/test";
import { setHumanShare } from "../src/human-share.js";
import { type ProviderUsageWindow, reportProviderUsage } from "../src/throttle.js";
import { api, type Tidepool } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// 盤面の時計は 1970-01-01 00:00 UTC。ブラウザの時刻帯を UTC に固定し、画面の時刻を文字で言う
test.use({ timezoneId: "UTC" });

const H = 60 * 60 * 1000;

/** anthropic の観測。どの窓も `resetsInHours` 後にリセットされる。 */
function observeAnthropic(t: Tidepool, windows: Array<{ window: string; usedPercent: number; resetsInHours: number }>) {
  const now = t.clock.now();
  reportProviderUsage(t.db, {
    provider: "anthropic",
    status: "observed",
    plan: null,
    cliVersion: null,
    observedAt: now,
    windows: windows.map(({ window, usedPercent, resetsInHours }): ProviderUsageWindow => ({
      window,
      model: window === "fable" ? "fable" : null,
      usedPercent,
      durationMs: (window === "session" ? 5 : 168) * H,
      resetsAt: new Date(now.getTime() + resetsInHours * H),
    })),
  });
}

function reportUnobservable(t: Tidepool, provider: "anthropic" | "openai") {
  reportProviderUsage(t.db, {
    provider,
    status: "unobservable",
    plan: null,
    cliVersion: null,
    reason: "probe failed",
    observedAt: t.clock.now(),
    windows: [],
  });
}

async function openQueue(page: Page, t: Tidepool) {
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Queue" }).click();
}

const spendDown = async (t: Tidepool) => (await api(t.baseUrl, "GET", "/api/pause")).json.spendDown;

/** 1つの窓の行(押すと下に開く)と、開いた所の Spend-down のボタン。 */
const row = (page: Page, provider: string, window: string) =>
  page.getByTestId(`provider-usage-${provider}`).getByRole("button", { name: new RegExp(`^${window}\\b`) });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("窓の行を開いて Provider × 窓を arm / cancel でき、idle の窓には次の窓への入口が出る", async ({ boot, page }) => {
  const t = await boot();
  // week は Idle —— 観測に現れない窓
  observeAnthropic(t, [{ window: "session", usedPercent: 40, resetsInHours: 2 }, { window: "fable", usedPercent: 30, resetsInHours: 2 }]);
  // 観測不能の Provider には行も入口も足さない
  reportUnobservable(t, "openai");

  await openQueue(page, t);
  const anthropic = page.getByTestId("provider-usage-anthropic");
  await expect(anthropic.getByRole("button")).toHaveText([/^fable 30%on pace$/, /^session 40%on pace$/, /^weekidle$/]);
  await expect(row(page, "anthropic", "session").getByTestId("usage-limit")).toHaveCount(1);
  await expect(page.getByTestId("provider-usage-openai").getByText("probe failed")).toBeVisible();
  await expect(page.getByTestId("provider-usage-openai").getByRole("button")).toHaveCount(0);

  // 入口は anthropic の session と Idle の week の2つ(fable には無い)
  for (const window of ["session", "fable", "week"]) await row(page, "anthropic", window).click();
  await expect(anthropic.getByRole("button", { name: /spend.down/ })).toHaveCount(2);

  await button(page, "spend down anthropic session").click();
  await expect(row(page, "anthropic", "session")).toContainText("spend-down until 02:00");
  await button(page, "spend down next window anthropic week").click();
  await expect(row(page, "anthropic", "week")).toContainText("spend-down · next window");
  expect(await spendDown(t)).toEqual({
    anthropic: {
      session: { activatedAt: expect.any(String), resetsAt: "1970-01-01T02:00:00.000Z" },
      week: { activatedAt: expect.any(String), resetsAt: null },
    },
    openai: { primary: null, secondary: null },
  });

  await button(page, "cancel spend-down anthropic week").click();
  await expect(row(page, "anthropic", "week")).toContainText("idle");
  await button(page, "cancel spend-down anthropic session").click();
  await expect(row(page, "anthropic", "session")).toContainText("on pace");
  expect(await spendDown(t)).toMatchObject({ anthropic: { session: null, week: null } });
});

test("week の Spend-down は fable の行にも出る。20時間より先の時刻には曜日が付く", async ({ boot, page }) => {
  const t = await boot();
  observeAnthropic(t, [{ window: "week", usedPercent: 10, resetsInHours: 72 }, { window: "fable", usedPercent: 90, resetsInHours: 72 }]);
  await page.clock.setFixedTime(t.clock.now());

  await openQueue(page, t);
  await expect(row(page, "anthropic", "fable")).toContainText("waits until Sun 00:00");
  await row(page, "anthropic", "week").click();
  await button(page, "spend down anthropic week").click();
  await expect(row(page, "anthropic", "week")).toContainText("spend-down until Sun 00:00");
  await expect(row(page, "anthropic", "fable")).toContainText("spend-down until Sun 00:00");
});

test("取り分を残さない窓には arm の入口が無いが、残った arm は取り消せる", async ({ boot, page }) => {
  const t = await boot();
  for (const provider of ["anthropic", "openai"] as const) {
    setHumanShare(t.db, { provider, window: provider === "anthropic" ? "session" : "primary", kept: "never" });
  }
  observeAnthropic(t, [{ window: "session", usedPercent: 90, resetsInHours: 2 }]);
  await api(t.baseUrl, "POST", "/api/spend-down", { provider: "openai", window: "primary", active: true });

  await openQueue(page, t);
  await expect(row(page, "anthropic", "session")).toContainText("free to 100%");
  await expect(row(page, "anthropic", "session").getByTestId("usage-limit")).toHaveCount(0);
  await row(page, "anthropic", "session").click();
  await expect(page.getByText("a spend-down would change nothing", { exact: false })).toBeVisible();
  await expect(button(page, "spend down anthropic session")).toHaveCount(0);

  await row(page, "openai", "primary").click();
  await button(page, "cancel spend-down openai primary").click();
  await expect(page.getByTestId("provider-usage-openai")).toHaveCount(0);
});

test("観測の無い Provider の arm 済み窓にも行と cancel が出て、取り消せる(arm の無い窓には出ない)", async ({ boot, page }) => {
  const t = await boot();
  // 観測済みの間に session を arm してから、観測不能に落ちる(arm は残る —— ADR 0260 決定5)
  observeAnthropic(t, [{ window: "session", usedPercent: 40, resetsInHours: 2 }]);
  await api(t.baseUrl, "POST", "/api/spend-down", { provider: "anthropic", window: "session", active: true });
  reportUnobservable(t, "anthropic");
  // openai は観測が一度も無いまま次の窓に arm する
  await api(t.baseUrl, "POST", "/api/spend-down", { provider: "openai", window: "primary", active: true });

  await openQueue(page, t);
  const anthropic = page.getByTestId("provider-usage-anthropic");
  const openai = page.getByTestId("provider-usage-openai");
  // 行は arm の残る窓だけで、arm の無い窓(week / secondary)には行も入口も出ない
  await expect(anthropic.getByRole("button")).toHaveText([/^sessionspend-down until 02:00$/]);
  await expect(openai.getByRole("button")).toHaveText([/^primaryspend-down · next window$/]);
  // 観測が無いので状態の色文字は出さない
  await expect(openai.getByText(/observed|unobservable/)).toHaveCount(0);

  await row(page, "anthropic", "session").click();
  await button(page, "cancel spend-down anthropic session").click();
  await expect(anthropic.getByRole("button")).toHaveCount(0);
  await row(page, "openai", "primary").click();
  await button(page, "cancel spend-down openai primary").click();
  await expect(openai).toHaveCount(0);
  expect(await spendDown(t)).toEqual({ anthropic: { session: null, week: null }, openai: { primary: null, secondary: null } });
});

test("providerUsage が空でも arm があれば provider usage の欄を描く", async ({ boot, page }) => {
  const t = await boot();
  await api(t.baseUrl, "POST", "/api/spend-down", { provider: "openai", window: "primary", active: true });
  expect((await api(t.baseUrl, "GET", "/api/pause")).json.providerUsage).toBeUndefined();

  await openQueue(page, t);
  await expect(row(page, "openai", "primary")).toContainText("spend-down · next window");
  await expect(page.getByTestId("provider-usage-anthropic")).toHaveCount(0);
  await row(page, "openai", "primary").click();
  await button(page, "cancel spend-down openai primary").click();
  await expect(page.getByTestId("provider-usage")).toHaveCount(0);
});

test("settings で取り分の残し方を選んで保存でき、awake は実際の Quiet hours を言う", async ({ boot, page }) => {
  const t = await boot();
  await api(t.baseUrl, "POST", "/api/settings/quiet-hours", { start: "22:30", end: "06:15" });
  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("settings-section-board").click();
  await page.getByText("provider pace", { exact: true }).locator("..").getByRole("button", { name: "Edit" }).click();

  const session = page.getByRole("group", { name: "keep my share of anthropic session" });
  await expect(session.getByRole("button", { name: "always" })).toHaveAttribute("aria-pressed", "true");
  await session.getByRole("button", { name: "awake" }).click();
  await expect(page.getByText("in quiet hours (22:30–06:15)", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Save provider pace" }).click();

  // 保存の後は読み取り表示に戻り、選んだ値の説明が残る
  await expect(session).toHaveCount(0);
  await expect(page.getByText("in quiet hours (22:30–06:15)", { exact: false })).toBeVisible();
  expect((await api(t.baseUrl, "GET", "/api/settings/human-shares")).json.shares).toEqual([
    { provider: "anthropic", window: "session", kept: "awake" },
    { provider: "openai", window: "primary", kept: "always" },
  ]);
});
