import { afterEach, expect, it, vi } from "vitest";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import type { ExecFn } from "../src/claude-worker.js";
import { type ProviderUsageWindow, reportProviderUsage } from "../src/throttle.js";
import { boardCallStream, CLI_ENVELOPE_USAGE, cliFailureStream } from "./fakes.js";
import { api, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, HOUR, makeIssueWorkspace, questions, type Tidepool } from "./harness.js";

/** 人間が始めた Board call(issue の検査・AI 下書き・画面の翻訳)の使用量の門を、盤面ごと組んで言う(ADR 0554)。門は本物の client と翻訳の
 *  関数の中にあるので、偽の `DraftClient` では通らない。どの窓が止めるかと断る文は tests/derived-window-state.test.ts が言う。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
  vi.restoreAllMocks();
});

/** 本物の下書きと翻訳の client を持ち、issue つきの登録ができる盤面。`readsAtCall` は、撃った CLI ごとの、その時までに使用量を読んだ回数。 */
async function boot(cli: ExecFn) {
  const readsAtCall: number[] = [];
  const exec: ExecFn = (...args) => {
    readsAtCall.push(reads.mock.calls.length);
    return cli(...args);
  };
  const { workspace } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({
    workspace,
    boardCallers: ({ db, clock }) => ({
      draftClient: new ClaudeDraftClient({ db, now: () => clock.now(), exec }),
      translationClient: new ClaudeTranslationClient({ exec }),
    }),
  });
  t.github.scriptIssue(49, { title: "fix the tide chart", body: "steps", comments: [] });
  const reads = vi.spyOn(t.worker, "checkUsage");
  return { readsAtCall };
}
const answering = (answer: unknown): ExecFn => async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(answer) });
const failing = (stdout: string): ExecFn => async () => {
  throw Object.assign(new Error("claude exited with status 1"), { stdout });
};

function record(status: "observed" | "unobservable", windows: ProviderUsageWindow[] = []) {
  reportProviderUsage(t.db, { provider: "anthropic", status, plan: null, cliVersion: null, observedAt: t.clock.now(), windows });
}
/** 2時間後にリセットする session の窓(経過 60%)。 */
const session = (usedPercent: number): ProviderUsageWindow => ({
  window: "session", model: null, usedPercent, durationMs: 5 * HOUR, resetsAt: new Date(t.clock.now().getTime() + 2 * HOUR),
});

const registerIssue = () => api(t.baseUrl, "POST", "/api/tasks", { type: "work", github_issue_number: 49, workspace: "tidepool" });
const draft = () => api(t.baseUrl, "POST", "/api/tasks/draft", { dump: "dump" });
const translate = () => api(t.baseUrl, "POST", "/api/translate", { type: "to_english", text: "潮汐グラフ" });

type Call = { name: string; call: () => Promise<{ status: number; json: any }>; answer: unknown; passes: number };
const REGISTER_AND_DRAFT: Call[] = [
  { name: "issue つきの登録", call: registerIssue, answer: { ok: true }, passes: 201 },
  { name: "AI 下書き", call: draft, answer: { title: "drafted", purpose: "p", completion_criteria: "c" }, passes: 200 },
];
const CALLS: Call[] = [
  ...REGISTER_AND_DRAFT,
  { name: "画面の翻訳", call: translate, answer: { items: [{ id: 0, text: "tide chart" }] }, passes: 200 },
];

it("使用率 100% の窓では、issue つきの登録は再開時刻を言って 503 で断られる", async () => {
  const { readsAtCall } = await boot(answering({ ok: true }));
  const full = session(100);
  record("observed", [full]);

  const refused = await registerIssue();

  expect(refused.status).toBe(503);
  expect(refused.json.error).toContain(`draft not made: the Anthropic window is closed until ${full.resetsAt.toISOString()}`);
  expect(readsAtCall).toEqual([]);
});

it.each(REGISTER_AND_DRAFT)("ペース線を越えた 100% 未満の窓で、$name は通る", async ({ call, answer, passes }) => {
  await boot(answering(answer));
  record("observed", [session(99)]);

  expect(await call()).toMatchObject({ status: passes, json: expect.not.objectContaining({ status: "throttled" }) });
});

it.each(CALLS)("使用量が観測できない記録で、$name は使用量を読み直さずに撃たれて通る", async ({ call, answer, passes }) => {
  const { readsAtCall } = await boot(answering(answer));
  record("unobservable");

  expect((await call()).status).toBe(passes);
  // 登録は pickup の契機なので、後に pickup 自身の読みと翻訳が続きうる
  expect(readsAtCall[0]).toBe(0);
});

it.each(CALLS)("使用量が観測できない記録のまま撃った呼び出し($name)が認証で失敗すれば、認証の question が1枚立ち、開いている間は次を撃たない", async ({ call }) => {
  const { readsAtCall } = await boot(failing(cliFailureStream("authentication_failed", 401)));
  record("unobservable");

  expect((await call()).status).toBe(503);
  await call();

  expect((await questions(t)).map(({ title }) => title)).toEqual([
    "anthropic authentication is unavailable — pickup of anthropic-speaking agents is stopped",
  ]);
  expect(readsAtCall).toEqual([0]);
});

it("撃った検査が 429 で断られたら、登録の応答に Provider の文言が載る", async () => {
  const limit = "You've hit your session limit · resets 3pm";
  await boot(failing(boardCallStream({ is_error: true, api_error_status: 429, result: limit })));

  const refused = await registerIssue();

  expect(refused.status).toBe(503);
  expect(refused.json.error).toContain(limit);
});
