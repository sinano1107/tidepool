import { afterEach, expect, it } from "vitest";
import { recordKnowledge } from "../src/memory.js";
import { logDecision } from "../src/tasks.js";
import { reportProviderUsage } from "../src/throttle.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { FakeTranslationClient } from "./fakes.js";
import { api, bootTidepool, completedWork, HOUR, registerQuestion, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("未配線の場合、POST /api/translate は 503 を返す(LLM unreachable と同じ扱い)", async () => {
  t = await bootTidepool();

  const res = await api(t.baseUrl, "POST", "/api/translate", {
    type: "question",
    task_id: "any",
  });
  expect(res.status).toBe(503);
});

it("同じ question への2回目の翻訳リクエストはキャッシュから返し、クライアントを再度呼ばない", async () => {
  const translationClient = new FakeTranslationClient();
  translationClient.scriptTranslation("訳文");
  t = await bootTidepool({ translationClient });

  const question = registerQuestion(t, {
    title: "merge decision",
    purpose: "CI passed, ready to merge?",
    completion_criteria: "answered",
    question: [{ title: "merge now?", options: ["merge", "hold"], recommendation: "merge" }],
  });

  const first = await api(t.baseUrl, "POST", "/api/translate", {
    type: "question",
    task_id: question.id,
  });
  expect(first.status).toBe(200);
  expect(first.json).toEqual({
    status: "translated",
    purpose: "訳文",
    items: [{ title: "訳文", detail: undefined }],
    cached: false,
  });

  const second = await api(t.baseUrl, "POST", "/api/translate", {
    type: "question",
    task_id: question.id,
  });
  expect(second.json.cached).toBe(true);
  expect(translationClient.calls).toHaveLength(1); // purpose + 1 item title in one call, no repeat
});

it("throttled 中の応答は throttled と区別できる", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });

  const now = t.clock.now();
  reportProviderUsage(t.db, {
    provider: "anthropic",
    status: "observed",
    plan: null,
    cliVersion: null,
    observedAt: now,
    windows: [
      {
        window: "session",
        model: null,
        usedPercent: 100,
        durationMs: 5 * 60 * 60 * 1000,
        resetsAt: new Date(now.getTime() + 60 * 60 * 1000),
      },
    ],
  });

  const question = registerQuestion(t, {
    title: "merge decision",
    purpose: "CI passed, ready to merge?",
    completion_criteria: "answered",
    question: [{ title: "merge now?", options: ["merge", "hold"], recommendation: "merge" }],
  });

  const res = await api(t.baseUrl, "POST", "/api/translate", {
    type: "question",
    task_id: question.id,
  });

  expect(res.status).toBe(200);
  expect(res.json).toEqual({ status: "throttled" });
});

it("ペース線を越えた 100% 未満の窓でも、翻訳の要求はどの type も訳される(ADR 0554 決定1)", async () => {
  t = await bootTidepool({ translationClient: new FakeTranslationClient() });
  const now = t.clock.now();
  const windows = [{ window: "session", model: null, usedPercent: 99, durationMs: 5 * HOUR, resetsAt: new Date(now.getTime() + HOUR) }];
  reportProviderUsage(t.db, { provider: "anthropic", status: "observed", plan: null, cliVersion: null, observedAt: now, windows });
  const cited = logDecision(t.db, completedWork(t.db, now, "tako"), "line a", "tako", now, "worker");
  const question = registerQuestion(t, {
    title: "merge decision",
    purpose: "CI passed, ready to merge?",
    completion_criteria: "answered",
    question: [{ title: "merge now?", options: ["merge", "hold"], recommendation: "merge" }],
  });
  const { entry_id } = recordKnowledge(
    t.db,
    fixtureMemoryWrites(declared),
    { scope: null, path: "build", title: "Use Node 22", text: "Run tests on Node 22.", source: { event_id: cited }, author: { activity: "worker_verb", name: "deckhand" } },
    "worker",
    now,
  );

  for (const request of [
    { type: "question", task_id: question.id },
    { type: "memory_entry", entry_id },
    { type: "to_english", text: "原文" },
    { type: "back_translation", text: "English text" },
  ]) {
    const { json } = await api(t.baseUrl, "POST", "/api/translate", request);
    expect({ type: request.type, status: json.status }).toEqual({ type: request.type, status: "translated" });
  }
});

// ADR 0063 決定2: 床が30秒で諦めた答えは throttled ではなく既存の 503 に乗り、
// 理由の文がそのまま人間まで届く —— WebUI 側の `error` 状態(TpTranslationNote が
// `result.message` を描く)に乗るのがその文である。UI に新しい状態は作らない。
it("床が待ちを諦めたときは 503 で返り、理由の文が message として届く(ADR 0063 決定2)", async () => {
  const translationClient = new FakeTranslationClient();
  translationClient.scriptFailure(
    new Error(
      "waited 30s for the translation floor to clear and gave up — the translations ahead of it are still running or waiting for other Board calls to finish",
    ),
  );
  t = await bootTidepool({ translationClient });

  const question = registerQuestion(t, {
    title: "merge decision",
    purpose: "CI passed, ready to merge?",
    completion_criteria: "answered",
    question: [{ title: "merge now?", options: ["merge", "hold"], recommendation: "merge" }],
  });

  const res = await api(t.baseUrl, "POST", "/api/translate", {
    type: "question",
    task_id: question.id,
  });

  expect(res.status).toBe(503);
  expect(res.json.error).toContain("waited 30s for the translation floor to clear");
});

it("存在しない task_id は 404 を返す", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });

  const res = await api(t.baseUrl, "POST", "/api/translate", {
    type: "question",
    task_id: "no-such-task",
  });
  expect(res.status).toBe(404);
});

it("知らない対象は 400 を返す。判断ログの行と木の文脈はもう対象でない(#5678)", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });

  const task_id = completedWork(t.db, t.clock.now(), "tako").id;
  for (const request of [{ type: "bogus" }, { type: "log_entry", event_id: 1 }, { type: "log_entries", event_ids: [1] }, { type: "tree_context", task_id }]) {
    expect({ type: request.type, status: (await api(t.baseUrl, "POST", "/api/translate", request)).status }).toEqual({ type: request.type, status: 400 });
  }
  expect(translationClient.calls).toEqual([]);
});

it("GET /api/translate/usage は翻訳の呼び出し1回を1件として返し、測れない費用は null のまま届く(ADR 0296 決定5)", async () => {
  const translationClient = new FakeTranslationClient();
  translationClient.scriptUsage({
    input_tokens: 120,
    output_tokens: 40,
    cache_read_tokens: 3,
    cache_creation_tokens: 0,
    estimated_cost_usd: null,
  });
  t = await bootTidepool({ translationClient });

  const question = registerQuestion(t, {
    title: "merge decision",
    purpose: "CI passed, ready to merge?",
    completion_criteria: "answered",
    question: [{ title: "merge now?", options: ["merge", "hold"], recommendation: "merge" }],
  });
  await api(t.baseUrl, "POST", "/api/translate", { type: "question", task_id: question.id });

  const res = await api(t.baseUrl, "GET", "/api/translate/usage");

  expect(res.status).toBe(200);
  expect(res.json.records).toEqual([
    {
      provider: "anthropic",
      model: "haiku",
      fragments: 2,
      usage: {
        input_tokens: 120,
        output_tokens: 40,
        cache_read_tokens: 3,
        cache_creation_tokens: 0,
        estimated_cost_usd: null,
      },
      createdAt: expect.any(String),
    },
  ]);
});

it("人間の原文は type: to_english で英語へ、英語は type: back_translation で表示言語へ訳す —— client 不在なら 503(issue #593)", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });

  const toEnglish = await api(t.baseUrl, "POST", "/api/translate", { type: "to_english", text: "テストは Node 22 が要る" });
  const back = await api(t.baseUrl, "POST", "/api/translate", { type: "back_translation", text: "Tests need Node 22." });

  expect(toEnglish.json).toEqual({ status: "translated", text: "[translated] テストは Node 22 が要る", cached: false });
  expect(back.json).toEqual({ status: "translated", text: "[translated] Tests need Node 22.", cached: false });
  expect(translationClient.calls).toEqual([
    { fragments: ["テストは Node 22 が要る"], language: "English" },
    { fragments: ["Tests need Node 22."], language: "Japanese" },
  ]);

  await t.stop();
  t = await bootTidepool();
  expect((await api(t.baseUrl, "POST", "/api/translate", { type: "to_english", text: "原文" })).status).toBe(503);
});
