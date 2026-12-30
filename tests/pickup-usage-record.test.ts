import { afterEach, expect, it, vi } from "vitest";
import type { CodexAppServerProbeResult } from "../src/codex-app-server.js";
import type { HarnessContainmentCheck } from "../src/harness-containment.js";
import { setSpendDown } from "../src/spend-down.js";
import { listedOpenaiModels, usagePanelText } from "./fakes.js";
import { api, type BootOptions, bootTidepool, executionSetting, HOUR, queueWork, type Tidepool } from "./harness.js";

/** pickup の event が運ぶ、その poll が読んだ使用量と判定(ADR 0550 決定3)。盤面の時計は 0 時に始まり、毎時の poll は1時間後に走る。 */
let t: Tidepool;
afterEach(() => t?.stop());

const at = (hours: number) => new Date(hours * HOUR);
const iso = (hours: number) => at(hours).toISOString();
const pickedUp = async (id: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json.find((event: any) => event.kind === "task_picked_up").payload;
const POLLED = iso(1);

it("poll で始まった task の task_picked_up は、選ばれた Provider の窓ごとの使用率・上限・Spend-down の有無を持ち、後の設定と使用量の変更で変わらない", async () => {
  t = await bootTidepool({ taskExecutionCandidates: () => [executionSetting("anthropic", "claude-opus-4-1")] });
  await api(t.baseUrl, "POST", "/api/spend-down", { provider: "anthropic", window: "session", active: true });
  // 1時間後の経過は session 40%、week と fable 50%。オフセットは既定の 20 と 10
  t.worker.scriptUsage(
    usagePanelText({ session: { percent: 30, resetsAt: at(4) }, week: { percent: 5, resetsAt: at(85) }, fable: { percent: 60, resetsAt: at(85) } }),
  );
  const task = queueWork(t, "judged on usage");
  await t.clock.advance(HOUR);

  const recorded = {
    provider: "anthropic",
    status: "observed",
    observed_at: POLLED,
    windows: [
      { window: "session", model: null, used_percent: 30, resets_at: iso(4), limit: 100, spend_down: true, closed: false },
      { window: "week", model: null, used_percent: 5, resets_at: iso(85), limit: 40, spend_down: false, closed: false },
      // 別の model の窓が閉じていても、opus の task は止まらない
      { window: "fable", model: "fable", used_percent: 60, resets_at: iso(85), limit: 40, spend_down: false, closed: true },
    ],
  };
  expect((await pickedUp(task.id)).provider_usage).toEqual([recorded]);

  await api(t.baseUrl, "POST", "/api/spend-down", { provider: "anthropic", window: "session", active: false });
  await api(t.baseUrl, "POST", "/api/settings/provider-pace-offsets", { provider: "anthropic", window: "week", offset: 0 });
  t.worker.scriptUsage(usagePanelText({ session: { percent: 90, resetsAt: at(4) }, week: { percent: 90, resetsAt: at(85) } }));
  await t.clock.advance(HOUR);
  expect((await pickedUp(task.id)).provider_usage).toEqual([recorded]);
});

const CODEX = "codex-cli 0.147.0";
const primary = (usedPercent: number) => ({ name: "primary" as const, model: null, usedPercent, durationMs: 5 * HOUR, resetsAt: iso(4) });
const observed = (usedPercent: number, models = listedOpenaiModels): CodexAppServerProbeResult => ({
  status: "observed",
  provider: "openai",
  cliVersion: CODEX,
  plan: "plus",
  models,
  windows: [primary(usedPercent)],
});
const recordedPrimary = (used_percent: number, closed: boolean) => ({
  window: "primary",
  model: null,
  used_percent,
  resets_at: iso(4),
  limit: 20,
  spend_down: false,
  closed,
});

it.each<[string, CodexAppServerProbeResult, object]>([
  ["窓が閉じていて", observed(50), { status: "observed", windows: [recordedPrimary(50, true)] }],
  [
    "観測不能で",
    { status: "unobservable", provider: "openai", cliVersion: CODEX, reason: "schema drifted" },
    { status: "unobservable", reason: "schema drifted", windows: [] },
  ],
  // 読んだ一覧に行の model が無く、窓を見る前に候補から外れた
  ["読んだ後に行が外れて", observed(10, new Map()), { status: "observed", windows: [recordedPrimary(10, false)] }],
])("1つ目の Provider が%s2つ目で走った pickup は、両方の Provider の記録を持つ", async (_, openai, recorded) => {
  let read = false;
  t = await bootTidepool({
    openaiUsage: async () => {
      read = true;
      return openai;
    },
    taskExecutionCandidates: () => [
      ...(read && openai.status === "observed" && openai.models.size === 0 ? [] : [executionSetting("openai", "gpt-6.2-sol")]),
      executionSetting("anthropic", "claude-opus-4-1"),
    ],
  });
  t.worker.scriptUsage(usagePanelText({ session: { percent: 10, resetsAt: at(4) }, week: { percent: 5, resetsAt: at(85) } }));
  const task = queueWork(t, "runs on the second provider");
  await t.clock.advance(HOUR);

  expect((await pickedUp(task.id)).provider_usage).toEqual([
    { provider: "openai", observed_at: POLLED, ...recorded },
    {
      provider: "anthropic",
      status: "observed",
      observed_at: POLLED,
      windows: [
        { window: "session", model: null, used_percent: 10, resets_at: iso(4), limit: 20, spend_down: false, closed: false },
        { window: "week", model: null, used_percent: 5, resets_at: iso(85), limit: 40, spend_down: false, closed: false },
      ],
    },
  ]);
});

/** openai の使用量は `usedPercent` 10 で、その後の Codex の封じ込めの検査は `afterRead` が答える盤面。openai は観測の後に候補を引き直すので、
 *  最初に読んだ poll は窓を2回判定し、間に検査を挟む。 */
async function checkedAfterReading(afterRead: HarnessContainmentCheck, options: BootOptions) {
  let read = false;
  t = await bootTidepool({
    ...options,
    openaiUsage: async () => {
      read = true;
      return observed(10);
    },
    harnessContainment: async (harness) => (read && harness === "codex" ? afterRead(harness) : { available: true }),
  });
  const task = queueWork(t, "checked again after the read");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([task.id]));
  expect(read).toBe(true);
  return (await pickedUp(task.id)).provider_usage;
}

it("使用量を読んだ後に封じ込めの検査で外れた Provider は、記録に載らない", async () => {
  const usage = await checkedAfterReading(async () => ({ available: false, reason: "sandbox is off" }), {
    taskExecutionCandidates: () => [executionSetting("openai", "gpt-6.2-sol"), executionSetting("anthropic", "claude-opus-4-1")],
  });
  expect(usage.map(({ provider }: { provider: string }) => provider)).toEqual(["anthropic"]);
});

it("1つの poll の中で判定が変われば、最後の判定が残る", async () => {
  const armBetweenJudgements = async () => {
    setSpendDown(t.db, "openai", "primary", "webui", t.clock.now());
    return { available: true } as const;
  };
  const usage = await checkedAfterReading(armBetweenJudgements, { taskExecutionCandidates: () => [executionSetting("openai", "gpt-6.2-sol")] });
  expect(usage).toEqual([
    { provider: "openai", status: "observed", observed_at: POLLED, windows: [{ ...recordedPrimary(10, false), limit: 100, spend_down: true }] },
  ]);
});
