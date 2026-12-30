import { afterEach, expect, it, vi } from "vitest";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { listEventsOfKinds } from "../src/events.js";
import { setHumanShare } from "../src/human-share.js";
import { type ProviderUsageWindow, reportProviderUsage } from "../src/throttle.js";
import { boardCallStream, CLI_ENVELOPE_USAGE, healthyUsageText } from "./fakes.js";
import { api, type BootOptions, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, HOUR, makeIssueWorkspace, questions, queueWork, type Tidepool } from "./harness.js";

/** 人間が待つ Board call(issue の検査・AI 下書き)の使用量の門を、盤面ごと組んで言う(ADR 0530)。門は本物の `ClaudeDraftClient` の中に
 *  あるので、偽の `DraftClient` では通らない。窓の導き方と断る文は tests/derived-window-state.test.ts、読み直す条件は
 *  tests/claude-draft-client.test.ts が言う。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
  vi.restoreAllMocks();
});

const TASK_DRAFT = { title: "drafted", purpose: "p", completion_criteria: "c" };
const PASSED = { ok: true };

/** 本物の `ClaudeDraftClient` を持つ盤面。model は `answer` を返す。`readsAtCall` は、撃った CLI ごとの、その時までに使用量を読んだ回数。 */
async function boot(answer: unknown, options: BootOptions = {}) {
  const readsAtCall: number[] = [];
  t = await bootTidepool({
    ...options,
    boardCallers: ({ db, clock }, rereadUsage) => ({
      draftClient: new ClaudeDraftClient({
        db,
        now: () => clock.now(),
        rereadUsage,
        exec: async () => {
          readsAtCall.push(reads.mock.calls.length);
          return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(answer) });
        },
      }),
    }),
  });
  const reads = vi.spyOn(t.worker, "checkUsage");
  return { reads, readsAtCall };
}

/** issue つきの登録ができる盤面。 */
async function bootWithIssue(answer: unknown, options: BootOptions = {}) {
  const { workspace } = await makeIssueWorkspace("tidepool");
  const board = await boot(answer, { ...options, workspace });
  t.github.scriptIssue(49, { title: "fix the tide chart", body: "steps", comments: [] });
  return board;
}

function record(status: "observed" | "unobservable", windows: ProviderUsageWindow[] = []) {
  reportProviderUsage(t.db, { provider: "anthropic", status, plan: null, cliVersion: null, observedAt: t.clock.now(), windows });
}
const session = (usedPercent: number, resetsAt: Date): ProviderUsageWindow => ({ window: "session", model: null, usedPercent, durationMs: 5 * HOUR, resetsAt });
const fromNow = (ms: number) => new Date(t.clock.now().getTime() + ms);

const registerIssue = () => api(t.baseUrl, "POST", "/api/tasks", { type: "work", github_issue_number: 49, workspace: "tidepool" });
const draft = () => api(t.baseUrl, "POST", "/api/tasks/draft", { dump: "dump" });
const pause = () => api(t.baseUrl, "POST", "/api/pause", { paused: true });
const usageStatus = async () => (await api(t.baseUrl, "GET", "/api/pause")).json.providerUsage[0].status;

it("窓が閉じていれば、issue つきの登録は再開時刻を言って 503 で断られる", async () => {
  await bootWithIssue(PASSED);
  record("observed", [session(100, fromNow(2 * HOUR))]);
  const reopens = fromNow(2 * HOUR).toISOString();

  const refused = await registerIssue();
  expect(refused.status).toBe(503);
  expect(refused.json.error).toContain(`draft not made: the Anthropic window is closed until ${reopens}`);
});

it("queue の skipped と Board call の門は、起きる時刻の線の同じ上限で答える", async () => {
  await boot(TASK_DRAFT);
  // 盤面の 09:00(Asia/Tokyo)は Quiet hours の中。session は 08:00〜13:00 で、今の線は 0%、起きる 11:00 の線は 40%(どちらも既定オフセット 20 込み)
  await api(t.baseUrl, "POST", "/api/settings/quiet-hours", { start: "08:00", end: "11:00" });
  const task = queueWork(t, "waiting");
  record("observed", [session(40, fromNow(4 * HOUR))]);
  const answers = async () => {
    const { tasks, providerUsage } = (await api(t.baseUrl, "GET", "/api/queue")).json;
    return { row: tasks.find((row: { id: string }) => row.id === task.id).status, draft: (await draft()).status, window: providerUsage[0].windows[0] };
  };

  expect(await answers()).toMatchObject({ row: "skipped", draft: 503, window: { limit: 0, limitUntil: null } });
  setHumanShare(t.db, { provider: "anthropic", window: "session", kept: "awake" }, "webui", new Date(0));
  expect(await answers()).toMatchObject({ row: "todo", draft: 200, window: { limit: 40, limitUntil: fromNow(2 * HOUR).toISOString() } });
});

it.each<[string, () => Promise<unknown>]>([
  ["候補の無い", async () => {}],
  ["Pause 中の", pause],
  [
    "slot が使用中の",
    async () => {
      const busy = queueWork(t, "busy");
      await t.clock.advance(HOUR);
      expect(t.worker.started.map(({ id }) => id)).toEqual([busy.id]);
    },
  ],
])("使用量が観測できなかった記録を持つ%s盤面で、issue つきの登録は使用量を1回読み直してから検査を撃ち、通る", async (_, arrange) => {
  const { reads, readsAtCall } = await bootWithIssue(PASSED);
  await arrange();
  record("unobservable");
  reads.mockClear();

  expect((await registerIssue()).status).toBe(201);

  expect(readsAtCall).toEqual([1]);
  expect(await usageStatus()).toBe("observed");
});

it("読み直しが 401 を確定したら、認証の question が1枚立ち、登録はその回答待ちを言って 503 で断られる", async () => {
  await bootWithIssue(PASSED, { cliAuth: async () => ({ status: "unauthorized", reason: "API returned 401" }) });
  t.worker.scriptUsage(null);
  record("unobservable");

  const refused = await registerIssue();

  expect(refused.status).toBe(503);
  expect(refused.json.error).toContain("the question about anthropic authentication is waiting for an answer");
  expect(await questions(t)).toHaveLength(1);
});

it("下書きの読み直しと pickup の読みが重なれば、使用量の画面は1回しか起きず、両方がその答えで進む", async () => {
  const { reads } = await boot(TASK_DRAFT);
  record("unobservable");
  let answer!: (screen: string) => void;
  reads.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const waiting = queueWork(t, "waiting");
  await t.clock.advance(HOUR);
  expect(reads).toHaveBeenCalledTimes(1);

  const drafted = draft();
  // 下書きが進行中の読みに加わるのを待つ —— 加わったことは境界から見えない
  await new Promise((resolve) => setTimeout(resolve, 50));
  answer(healthyUsageText(t.clock.now()));

  expect((await drafted).status).toBe(200);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([waiting.id]));
  expect(reads).toHaveBeenCalledTimes(1);
});

it("読みが失敗しても残らず、次の下書きは新しく読む", async () => {
  const { reads } = await boot(TASK_DRAFT);
  record("unobservable");
  reads.mockRejectedValueOnce(new Error("the usage screen crashed"));

  expect(await draft()).toMatchObject({ status: 503, json: { error: "draft not made: the usage screen crashed" } });
  expect((await draft()).status).toBe(200);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("読み直しも、別の窓になった Spend-down を失効させ、未確定の Spend-down を観測した窓に結び、どちらも盤面名義の event に残す", async () => {
  await boot(TASK_DRAFT);
  record("observed", [session(10, fromNow(HOUR))]);
  for (const window of ["session", "week"]) await api(t.baseUrl, "POST", "/api/spend-down", { provider: "anthropic", window, active: true });
  record("unobservable");
  await t.clock.advance(2 * HOUR);

  expect((await draft()).status).toBe(200);

  // 観測した week のリセットは2日後(`healthyUsageText`)
  expect((await api(t.baseUrl, "GET", "/api/pause")).json.spendDown.anthropic).toEqual({
    session: null,
    week: { activatedAt: expect.any(String), resetsAt: fromNow(48 * HOUR).toISOString() },
  });
  const byBoard = listEventsOfKinds(t.db, ["spend_down_changed"]).filter(({ actor_id, origin }) => actor_id === "tidepool" && origin === "board");
  expect(byBoard.map(({ created_at, payload: { window, change } }) => ({ created_at, window, change }))).toEqual([
    { created_at: t.clock.now().toISOString(), window: "session", change: "expired" },
    { created_at: t.clock.now().toISOString(), window: "week", change: "bound" },
  ]);
});

it.each<[string, () => Promise<{ status: number }>, unknown, number]>([
  ["AI 下書き", draft, TASK_DRAFT, 200],
  ["検査で断られた登録", registerIssue, { ok: false, missing: "criteria", suggested_comment: "add them" }, 422],
])("観測不能で候補が待つ盤面で、%s の読み直しが観測できれば、毎時のティックを待たずに候補が拾われる", async (_, call, answer, status) => {
  await bootWithIssue(answer);
  const waiting = queueWork(t, "waiting");
  t.worker.scriptUsage(null);
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);
  t.worker.scriptUsage(healthyUsageText(t.clock.now()));

  expect((await call()).status).toBe(status);

  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([waiting.id]));
});
