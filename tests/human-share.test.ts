import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { getHumanShare, type HumanShare, listHumanShares, setHumanShare } from "../src/human-share.js";
import { setProviderPaceOffset } from "../src/pace-offsets.js";
import type { Provider } from "../src/provider.js";
import { setBoardTimezone, setQuietHours } from "../src/quiet-hours.js";
import { setSpendDown } from "../src/spend-down.js";
import { blockedProviderUsageResources, evaluateProviderWindows, reportProviderUsage } from "../src/throttle.js";

it("取り分の残し方は anthropic の session と openai の primary に1つずつあり、既定は always(ADR 0532 決定1)", () => {
  expect(listHumanShares(openDb(":memory:"))).toEqual([
    { provider: "anthropic", window: "session", kept: "always" },
    { provider: "openai", window: "primary", kept: "always" },
  ]);
});

it("変えた設定はその Provider の窓にだけ効く", () => {
  const db = openDb(":memory:");
  setHumanShare(db, { provider: "anthropic", window: "session", kept: "awake" }, "webui", new Date(0));
  setHumanShare(db, { provider: "anthropic", window: "session", kept: "never" }, "webui", new Date(0));
  expect(getHumanShare(db, "anthropic", "session")).toBe("never");
  expect(getHumanShare(db, "openai", "primary")).toBe("always");
});

it("読めない値は always に倒す", () => {
  const db = openDb(":memory:");
  setHumanShare(db, { provider: "anthropic", window: "session", kept: "sometimes" as HumanShare["kept"] }, "webui", new Date(0));
  expect(getHumanShare(db, "anthropic", "session")).toBe("always");
});

it("設定を持たない窓に行があっても、いつも always(ADR 0532 決定4)", () => {
  const db: Db = openDb(":memory:");
  setHumanShare(db, { provider: "anthropic", window: "week", kept: "never" }, "webui", new Date(0));
  expect(getHumanShare(db, "anthropic", "week")).toBe("always");
});

// --- 使ってよい上限と再開の時刻(ADR 0532)。時刻は盤面のタイムゾーン(Asia/Tokyo)、Quiet hours は既定の 23:00〜07:00、オフセットは 0 ---

const HOUR = 60 * 60 * 1000;
/** 2026-12 の `day` 日 `hhmm`(Asia/Tokyo)。 */
const jst = (day: number, hhmm: string) => new Date(`2026-12-${day}T${hhmm}:00+09:00`);

interface Case {
  now: Date;
  used: number;
  resets: Date;
  kept?: HumanShare["kept"];
  offset?: number;
  provider?: Provider;
  window?: string;
  hours?: number;
}

/** 1つの窓だけを持つ盤面を `now` で読んだときの、その窓の状態。 */
function evaluate(c: Case, db = openDb(":memory:")) {
  const { provider = "anthropic", window = "session", hours = 5 } = c;
  setHumanShare(db, { provider: "anthropic", window: "session", kept: c.kept ?? "awake" }, "webui", new Date(0));
  setProviderPaceOffset(db, { provider, window, offset: c.offset ?? 0 }, "webui", new Date(0));
  return evaluateProviderWindows(
    db,
    { provider, windows: [{ window, model: null, usedPercent: c.used, durationMs: hours * HOUR, resetsAt: c.resets }] },
    c.now,
  )[0]!;
}

it.each<[string, Case, { limit: number; limitUntil?: Date; resumesAt?: Date }]>([
  // 起きる前にリセットされる窓(23:00〜04:00)
  ["awake: 起きる前にリセットされる窓は 72% で開いている", { now: jst(26, "02:00"), used: 72, resets: jst(26, "04:00") }, { limit: 100 }],
  ["awake: 同じ窓は 99% でも開いている", { now: jst(26, "02:00"), used: 99, resets: jst(26, "04:00") }, { limit: 100 }],
  ["awake: 同じ窓は 100% ならリセットまで閉じる", { now: jst(26, "02:00"), used: 100, resets: jst(26, "04:00") }, { limit: 100, resumesAt: jst(26, "04:00") }],
  ["awake: リセットがちょうど起きる時刻なら 100% まで", { now: jst(26, "05:30"), used: 99, resets: jst(26, "07:00") }, { limit: 100 }],
  // 起きる時刻をまたぐ窓(05:00〜10:00)
  ["awake: 起きる時刻をまたぐ窓は、起きる時刻の線ちょうどまで開いている", { now: jst(26, "05:30"), used: 40, resets: jst(26, "10:00") }, { limit: 40, limitUntil: jst(26, "07:00") }],
  ["awake: その線を超えれば閉じ、catch-up 時刻に再開する", { now: jst(26, "05:30"), used: 41, resets: jst(26, "10:00") }, { limit: 40, limitUntil: jst(26, "07:00"), resumesAt: jst(26, "07:03") }],
  ["awake: 起きる時刻の線もオフセットを引く(境目の内側)", { now: jst(26, "05:30"), used: 20, resets: jst(26, "10:00"), offset: 20 }, { limit: 20, limitUntil: jst(26, "07:00") }],
  ["awake: 起きる時刻の線もオフセットを引く(境目の外側)", { now: jst(26, "05:30"), used: 21, resets: jst(26, "10:00"), offset: 20 }, { limit: 20, limitUntil: jst(26, "07:00"), resumesAt: jst(26, "07:03") }],
  ["awake: 起きた瞬間に、同じ窓は 40% でも閉じない", { now: jst(26, "07:00"), used: 40, resets: jst(26, "10:00") }, { limit: 40 }],
  ["awake: 起きる時刻の線がまだ負なら、使用率 0% でも閉じる", { now: jst(26, "06:30"), used: 0, resets: jst(26, "11:00"), offset: 30 }, { limit: -10, limitUntil: jst(26, "07:00"), resumesAt: jst(26, "07:30") }],
  ["awake: 上限ちょうどの使用率は、割り切れない割合でも閉じない", { now: jst(26, "05:40"), used: 29, resets: jst(26, "10:33") }, { limit: 29, limitUntil: jst(26, "07:00") }],
  // Quiet hours の外
  ["awake: 起きている間は今の線", { now: jst(26, "12:00"), used: 30, resets: jst(26, "15:00") }, { limit: 40 }],
  ["awake: 閉じた窓は、次の Quiet hours の始まりに上限の内側へ入るなら、catch-up(23:15)より早いその始まりに再開する", { now: jst(26, "22:00"), used: 45, resets: jst(27, "02:00") }, { limit: 20, resumesAt: jst(26, "23:00") }],
  ["awake: 満杯の窓は、次の Quiet hours が来てもリセットまで閉じる", { now: jst(26, "22:00"), used: 100, resets: jst(27, "02:00") }, { limit: 20, resumesAt: jst(27, "02:00") }],
  // never
  ["never: 昼も 100% まで開いている", { kept: "never", now: jst(26, "12:00"), used: 99, resets: jst(26, "16:00"), offset: 20 }, { limit: 100 }],
  ["never: 夜も 100% まで開いている", { kept: "never", now: jst(26, "05:30"), used: 99, resets: jst(26, "10:00"), offset: 20 }, { limit: 100 }],
  ["never: 満杯ならリセットまで閉じる", { kept: "never", now: jst(26, "12:00"), used: 100, resets: jst(26, "16:00") }, { limit: 100, resumesAt: jst(26, "16:00") }],
  // always と、設定の無い窓
  ["always: 夜も今の線で閉じ、Quiet hours の始まりでは開かない", { kept: "always", now: jst(26, "22:00"), used: 45, resets: jst(27, "02:00") }, { limit: 20, resumesAt: jst(26, "23:15") }],
  ["anthropic の session の設定は anthropic の week に効かない", { window: "week", hours: 168, now: jst(26, "02:00"), used: 51, resets: new Date(jst(26, "02:00").getTime() + 84 * HOUR) }, { limit: 50, resumesAt: new Date(jst(26, "02:00").getTime() + 1.68 * HOUR) }],
  ["anthropic の session の設定は openai の primary に効かない", { provider: "openai", window: "primary", now: jst(26, "02:00"), used: 72, resets: jst(26, "04:00") }, { limit: 60, resumesAt: jst(26, "02:36") }],
])("%s", (_, c, { limit, limitUntil = null, resumesAt = null }) => {
  const state = evaluate(c);
  expect(state).toMatchObject({ limitUntil, throttled: resumesAt !== null, resumesAt });
  expect(state.limit).toBeCloseTo(limit, 10);
});

it("閉じた窓は、自分の再開の時刻にちょうど開く —— 整数のどの使用率とオフセットでも", () => {
  const closedAtResume: string[] = [];
  const db = openDb(":memory:");
  for (const offset of [0, 7, 20]) {
    for (let used = 1; used + offset < 100; used++) {
      const window = { kept: "always", used, offset, resets: jst(26, "10:33") } as const;
      const { resumesAt } = evaluate({ ...window, now: jst(26, "05:33") }, db);
      if (evaluate({ ...window, now: resumesAt! }, db).throttled) closedAtResume.push(`${used}% offset ${offset}`);
    }
  }
  expect(closedAtResume).toEqual([]);
});

it("awake: 次の Quiet hours の始まりの上限も超えているなら、catch-up 時刻まで待つ", () => {
  const db = openDb(":memory:");
  setQuietHours(db, { start: "23:00", end: "01:00" }, "webui", new Date(0));
  // 22:00〜03:00 の窓の 23:00 の上限は、起きる 01:00 の線の 60%
  const state = evaluate({ now: jst(26, "22:30"), used: 62, resets: jst(27, "03:00") }, db);
  expect(state).toMatchObject({ throttled: true, resumesAt: jst(27, "01:06") });
});

it("awake の窓に Spend-down が当たっていれば、Quiet hours の中で起きる時刻をまたぐ窓でも上限は 100%", () => {
  const db = openDb(":memory:");
  setSpendDown(db, "anthropic", "session", "webui", jst(26, "05:30"));
  expect(evaluate({ now: jst(26, "05:30"), used: 99, resets: jst(26, "10:00") }, db)).toMatchObject({
    limit: 100,
    limitUntil: null,
    spendDown: true,
    throttled: false,
  });
});

it.each<[string, Case, boolean]>([
  ["never", { kept: "never", now: jst(26, "05:30"), used: 40, resets: jst(26, "10:00"), offset: 5 }, false],
  ["awake の Quiet hours の中", { now: jst(26, "05:30"), used: 40, resets: jst(26, "10:00"), offset: 5 }, false],
  ["Spend-down", { kept: "always", now: jst(26, "05:30"), used: 40, resets: jst(26, "10:00"), offset: 5 }, true],
])("上限がペース線から外れていても、今の時刻のペース線を返す: %s", (_, c, armed) => {
  const db = openDb(":memory:");
  if (armed) setSpendDown(db, "anthropic", "session", "webui", c.now);
  const state = evaluate(c, db);
  // 経過 10% − 5
  expect(state.paceLine).toBeCloseTo(5, 10);
  expect(state.limit).toBeGreaterThan(state.paceLine);
});

it("Quiet hours の開始と終了が同じなら、awake は always と同じに動く", () => {
  const night = { now: jst(26, "02:00"), used: 72, resets: jst(26, "04:00") };
  const states = (["awake", "always"] as const).map((kept) => {
    const db = openDb(":memory:");
    setQuietHours(db, { start: "23:00", end: "23:00" }, "webui", new Date(0));
    return evaluate({ ...night, kept }, db);
  });
  expect(states[0]).toMatchObject({ throttled: true, resumesAt: jst(26, "02:36") });
  expect(states[0]).toEqual(states[1]);
});

it("起きる時刻は盤面のタイムゾーンの壁時計で決まる", () => {
  const db = openDb(":memory:");
  setBoardTimezone(db, "America/New_York", "webui", new Date(0));
  // 05:30 EST。窓は 05:00〜10:00 EST
  const state = evaluate({ now: new Date("2026-12-26T10:30:00.000Z"), used: 40, resets: new Date("2026-12-26T15:00:00.000Z") }, db);
  expect(state).toMatchObject({ limitUntil: new Date("2026-12-26T12:00:00.000Z"), throttled: false });
});

it("session が never でも、week の線が閉じていれば Provider は閉じる", () => {
  const db = openDb(":memory:");
  const now = jst(26, "12:00");
  setHumanShare(db, { provider: "anthropic", window: "session", kept: "never" }, "webui", new Date(0));
  const observe = (week: number) =>
    reportProviderUsage(db, {
      provider: "anthropic",
      status: "observed",
      plan: null,
      cliVersion: null,
      observedAt: now,
      windows: [
        { window: "session", model: null, usedPercent: 99, durationMs: 5 * HOUR, resetsAt: jst(26, "16:00") },
        // 経過 50%、既定オフセット 10 で線は 40
        { window: "week", model: null, usedPercent: week, durationMs: 168 * HOUR, resetsAt: new Date(now.getTime() + 84 * HOUR) },
      ],
    });
  observe(40);
  expect(blockedProviderUsageResources(db, now)).toEqual([]);
  observe(41);
  expect(blockedProviderUsageResources(db, now)).toMatchObject([{ provider: "anthropic", model: null }]);
});

it("week の Spend-down は、その線が一緒に外れる fable の窓にも出て、session には出ない(issue #1984)", () => {
  const db = openDb(":memory:");
  const now = jst(26, "12:00");
  const weekResets = new Date(now.getTime() + 84 * HOUR);
  const windows = [
    { window: "session", model: null, usedPercent: 10, durationMs: 5 * HOUR, resetsAt: jst(26, "14:00") },
    { window: "week", model: null, usedPercent: 10, durationMs: 168 * HOUR, resetsAt: weekResets },
    { window: "fable", model: "fable", usedPercent: 90, durationMs: 168 * HOUR, resetsAt: weekResets },
  ];
  reportProviderUsage(db, { provider: "anthropic", status: "observed", plan: null, cliVersion: null, observedAt: now, windows });
  setSpendDown(db, "anthropic", "week", "webui", now);
  expect(evaluateProviderWindows(db, { provider: "anthropic", windows }, now)).toMatchObject([
    { window: "session", spendDown: false },
    { window: "week", spendDown: true, limit: 100 },
    { window: "fable", spendDown: true, limit: 100, throttled: false },
  ]);
});
