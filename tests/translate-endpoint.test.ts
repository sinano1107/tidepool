import { afterEach, expect, it } from "vitest";
import { recordKnowledge } from "../src/memory.js";
import { logDecision, registerTask } from "../src/tasks.js";
import { reportProviderUsage } from "../src/throttle.js";
import { TRANSLATION_FRAGMENTS_PER_CALL } from "../src/translation.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { FakeTranslationClient } from "./fakes.js";
import { api, bootTidepool, completedWork, HOUR, HUMAN_WEBUI, registerQuestion, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("未配線の場合、POST /api/translate は 503 を返す(LLM unreachable と同じ扱い)", async () => {
  t = await bootTidepool();

  const res = await api(t.baseUrl, "POST", "/api/translate", {
    type: "log_entry",
    event_id: 1,
  });
  expect(res.status).toBe(503);
});

it("decision log の一行を翻訳する(type: log_entry)", async () => {
  const translationClient = new FakeTranslationClient();
  translationClient.scriptTranslation("アプローチAを採用することにした");
  t = await bootTidepool({ translationClient });

  // 扉を通さずに置く —— 扉の登録は pickup の契機で、その pickup も view を訳す(ADR 0175)
  const registered = registerTask(t.db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  const eventId = logDecision(
    t.db,
    registered,
    "decided to use approach A",
    "tako",
    t.clock.now(),
    "worker",
  );

  const res = await api(t.baseUrl, "POST", "/api/translate", { type: "log_entry", event_id: eventId });

  expect(res.status).toBe(200);
  expect(res.json).toEqual({
    status: "translated",
    text: "アプローチAを採用することにした",
    cached: false,
  });
  expect(translationClient.calls).toEqual([{ fragments: ["decided to use approach A"], language: "Japanese" }]);
});

it("decision log の複数行を1リクエストで翻訳し、event id ごとの訳を返す(type: log_entries、ADR 0296 決定4)", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });
  const registered = registerTask(t.db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  const ids = ["line a", "line b"].map((line) => logDecision(t.db, registered, line, "tako", t.clock.now(), "worker"));

  const res = await api(t.baseUrl, "POST", "/api/translate", { type: "log_entries", event_ids: ids });

  expect(res.status).toBe(200);
  expect(res.json).toEqual({
    status: "translated",
    entries: [
      { event_id: ids[0], text: "[translated] line a" },
      { event_id: ids[1], text: "[translated] line b" },
    ],
  });
});

it("log_entries は上限を超える id の配列を 400、解決できない id を含む配列を 404 で断る", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });
  const registered = registerTask(t.db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  const id = logDecision(t.db, registered, "line a", "tako", t.clock.now(), "worker");

  const overLimit = await api(t.baseUrl, "POST", "/api/translate", {
    type: "log_entries",
    event_ids: Array.from({ length: TRANSLATION_FRAGMENTS_PER_CALL + 1 }, () => id),
  });
  const unresolvable = await api(t.baseUrl, "POST", "/api/translate", { type: "log_entries", event_ids: [id, 999] });

  expect(overLimit.status).toBe(400);
  expect(unresolvable.status).toBe(404);
  expect(translationClient.calls).toEqual([]);
});

it("同じ event_id への2回目の翻訳リクエストはキャッシュから返し、クライアントを再度呼ばない", async () => {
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
  const work = completedWork(t.db, now, "tako");
  const lines = ["line a", "line b"].map((line) => logDecision(t.db, work, line, "tako", now, "worker"));
  const question = registerQuestion(t, {
    title: "merge decision",
    purpose: "CI passed, ready to merge?",
    completion_criteria: "answered",
    question: [{ title: "merge now?", options: ["merge", "hold"], recommendation: "merge" }],
  });
  const { entry_id } = recordKnowledge(
    t.db,
    fixtureMemoryWrites(declared),
    { scope: null, path: "build", title: "Use Node 22", text: "Run tests on Node 22.", source: { event_id: lines[0]! }, author: { activity: "worker_verb", name: "deckhand" } },
    "worker",
    now,
  );

  for (const request of [
    { type: "log_entry", event_id: lines[0] },
    { type: "log_entries", event_ids: [lines[1]] },
    { type: "question", task_id: question.id },
    { type: "tree_context", task_id: work.id },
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

it("木の文脈を翻訳する(type: tree_context)", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });
  const completed = completedWork(t.db, t.clock.now(), "tako");

  const res = await api(t.baseUrl, "POST", "/api/translate", { type: "tree_context", task_id: completed.id });

  expect(res.status).toBe(200);
  expect(res.json).toMatchObject({ status: "translated", doc: expect.any(String) });
});

it("存在しない task_id は 404 を返す", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });

  const res = await api(t.baseUrl, "POST", "/api/translate", {
    type: "tree_context",
    task_id: "no-such-task",
  });
  expect(res.status).toBe(404);
});

it("不正なリクエストボディは 400 を返す", async () => {
  const translationClient = new FakeTranslationClient();
  t = await bootTidepool({ translationClient });

  const res = await api(t.baseUrl, "POST", "/api/translate", { type: "bogus" });
  expect(res.status).toBe(400);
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
