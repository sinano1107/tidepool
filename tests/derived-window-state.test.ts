import { expect, it } from "vitest";
import { quarantineCliAuthForProvider } from "../src/cli-auth.js";
import { type Db, openDb } from "../src/db.js";
import { applyExecutionSettingsChange } from "../src/execution-setting.js";
import { setProviderPaceOffset } from "../src/pace-offsets.js";
import { setSpendDown } from "../src/spend-down.js";
import { blockedProviderUsageResources, boardCallRow, getProviderUsage, type ProviderUsageWindow, reportProviderUsage } from "../src/throttle.js";

const HOUR = 60 * 60 * 1000;
const T0 = new Date("2026-12-25T07:00:00.000Z");
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);
const ANTHROPIC = { provider: "anthropic", model: null };

/** T0 の観測: session は2時間前に始まり(経過40%、既定オフセット20で線は20)、リセットは3時間後。 */
function observed(usedPercent: number, more: ProviderUsageWindow[] = []): Db {
  const db = openDb(":memory:");
  reportProviderUsage(db, {
    provider: "anthropic",
    status: "observed",
    plan: null,
    cliVersion: null,
    observedAt: T0,
    windows: [{ window: "session", model: null, usedPercent, durationMs: 5 * HOUR, resetsAt: at(3) }, ...more],
  });
  return db;
}

// --- 窓が閉じているかは読むたびに導く(ADR 0530 決定1) ---

it("ペース線を超えた記録は、時計が再開時刻を過ぎるだけで開く", () => {
  // 30 + 20 = 経過50% の瞬間 = T0 + 0.5h
  const db = observed(30);

  expect(blockedProviderUsageResources(db, at(0.4))).toMatchObject([ANTHROPIC]);
  expect(getProviderUsage(db, at(0.4))[0]!.windows[0]).toMatchObject({ throttled: true, resumesAt: at(0.5).toISOString() });

  expect(blockedProviderUsageResources(db, at(0.6))).toEqual([]);
  expect(getProviderUsage(db, at(0.6))[0]!.windows[0]).toMatchObject({ throttled: false, resumesAt: null });
});

it("閉じた記録は、後から有効にしたその窓の Spend-down で開くが、使用率 100% なら閉じたまま", () => {
  const over = observed(30);
  setSpendDown(over, "anthropic", "session", "webui", at(0.1));
  expect(blockedProviderUsageResources(over, at(0.1))).toEqual([]);

  const full = observed(100);
  setSpendDown(full, "anthropic", "session", "webui", at(0.1));
  expect(blockedProviderUsageResources(full, at(0.1))).toMatchObject([ANTHROPIC]);
});

it("閉じた記録は、後から線の内側になる値へ変えたオフセットで開く", () => {
  const db = observed(30);
  setProviderPaceOffset(db, { provider: "anthropic", window: "session", offset: 10 }, "webui", new Date(0));
  expect(blockedProviderUsageResources(db, T0)).toEqual([]);
});

// --- リセット時刻を過ぎた窓は判定にも表示にも入らない(ADR 0530 決定2) ---

it("使用率 100% の記録は、リセット時刻の直前まで閉じ、リセット時刻ちょうどに判定からも表示からも消える", () => {
  const db = observed(100);

  expect(blockedProviderUsageResources(db, new Date(at(3).getTime() - 1))).toMatchObject([ANTHROPIC]);

  expect(blockedProviderUsageResources(db, at(3))).toEqual([]);
  expect(getProviderUsage(db, at(3))).toMatchObject([{ provider: "anthropic", status: "observed", windows: [] }]);
});

it.each([
  ["もう一方の窓が開いていれば閉じない", at(24), 1, []],
  ["もう一方の窓が閉じていれば閉じる", at(24), 100, [ANTHROPIC]],
  ["もう一方の窓も過ぎていれば閉じない", at(2), 100, []],
])("満杯の窓の reset が過ぎた記録は残りの窓で判定する: %s", (_, resetsAt, usedPercent, blocked) => {
  const db = observed(100, [{ window: "weekly", model: null, usedPercent, durationMs: 7 * 24 * HOUR, resetsAt }]);

  expect(blockedProviderUsageResources(db, at(3))).toMatchObject(blocked);
});

// --- Board call を断る文(ADR 0530 決定4) ---

it("窓が閉じているための拒否は、最も早く開く行の再開時刻を言う", () => {
  // economy の行は sonnet(表の種)と haiku。Provider 全体の窓は0.5時間後、haiku は1時間後、sonnet は2時間後に開く
  const full = (model: string, hours: number) => ({ window: model, model, usedPercent: 100, durationMs: 5 * HOUR, resetsAt: at(hours) });
  const db = observed(30, [full("sonnet", 2), full("haiku", 1)]);
  const haiku = { provider: "anthropic", tier: "economy", model: "claude-haiku-4-5", effort: null, price_in: 1, price_out: 5 } as const;
  applyExecutionSettingsChange(db, { setting: "row", row: haiku }, "webui", T0);

  expect(() => boardCallRow(db, "economy", T0)).toThrow("the Anthropic window is closed until 2026-12-25T08:00:00.000Z");
  expect(boardCallRow(db, "economy", at(1))).toMatchObject({ model: "claude-haiku-4-5" });
});

it("使用量が観測できない記録のための拒否は、窓でなく使用量が読めないことを言う", () => {
  const db = openDb(":memory:");
  reportProviderUsage(db, { provider: "anthropic", status: "unobservable", plan: null, cliVersion: null, observedAt: T0, windows: [] });
  expect(() => boardCallRow(db, "economy", T0)).toThrow("Anthropic usage cannot be read");
});

it("認証の Quarantine が開いていれば、使用量の記録に依らず、その question の回答待ちを言う", () => {
  const db = observed(100);
  quarantineCliAuthForProvider(db, "anthropic", T0);
  expect(() => boardCallRow(db, "economy", T0)).toThrow("the question about anthropic authentication is waiting for an answer");
});
