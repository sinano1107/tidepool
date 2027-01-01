import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { listTranslationUsage } from "../src/board-call-usage.js";
import { type Db, openDb } from "../src/db.js";
import { recordKnowledge } from "../src/memory.js";
import { registerTask } from "../src/tasks.js";
import {
  TranslationTargetError,
  translateMemoryEntry,
  translateQuestion,
} from "../src/translation.js";
import { getCachedTranslation, hashSource } from "../src/translation-cache.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { FakeTranslationClient } from "./fakes.js";
import { HUMAN_WEBUI } from "./harness.js";
import { tempDir } from "./temp-dir.js";

let db: Db | undefined;
afterEach(() => db?.close());

async function freshDb(): Promise<Db> {
  const dir = await tempDir("tidepool-translation-targets-");
  db = openDb(join(dir, "board.sqlite"));
  return db;
}

const NOW = new Date("2026-07-21T00:00:00Z");

it("question の purpose と各 item の title/detail を1回の呼び出しで翻訳する(選択肢ラベルは対象外)", async () => {
  const db = await freshDb();
  const task = registerTask(
    db,
    {
      type: "question",
      title: "merge decision",
      purpose: "CI passed, ready to merge?",
      completion_criteria: "answered",
      question: [
        {
          title: "merge now?",
          detail: "CI is green on the latest commit",
          options: ["merge", "hold"],
          recommendation: "merge",
        },
        { title: "notify who?", options: ["nobody", "everyone"], recommendation: "nobody" },
      ],
    },
    NOW,
    ...HUMAN_WEBUI,
  );

  const client = new FakeTranslationClient();
  const JA: Record<string, string> = {
    "CI passed, ready to merge?": "CIが通った、mergeしていい?",
    "merge now?": "今mergeする?",
    "CI is green on the latest commit": "最新コミットでCIはgreen",
    "notify who?": "誰に通知する?",
  };
  client.scriptTranslation((source) => JA[source] ?? `[??] ${source}`);

  const outcome = await translateQuestion(db, client, task.id, "Japanese", () => NOW);

  expect(outcome).toEqual({
    status: "translated",
    purpose: "CIが通った、mergeしていい?",
    items: [
      { title: "今mergeする?", detail: "最新コミットでCIはgreen" },
      { title: "誰に通知する?", detail: undefined },
    ],
    cached: false,
  });
  // options/recommendation never reach the translation client (GLOSSARY.md
  // scope exclusion: 選択肢ラベル is never a translation target)
  expect(client.calls).toEqual([
    {
      fragments: ["CI passed, ready to merge?", "merge now?", "CI is green on the latest commit", "notify who?"],
      language: "Japanese",
    },
  ]);
});

function registerQuestionWith(db: Db, purpose: string, titles: string[]) {
  return registerTask(
    db,
    {
      type: "question",
      title: "q",
      purpose,
      completion_criteria: "answered",
      question: titles.map((title) => ({ title, options: ["a", "b"], recommendation: "a" })),
    },
    NOW,
    ...HUMAN_WEBUI,
  );
}

it("キャッシュ済みの断片は呼び出しに載らず、未訳の断片だけが1回で撃たれる", async () => {
  const db = await freshDb();
  const client = new FakeTranslationClient();
  await translateQuestion(db, client, registerQuestionWith(db, "shared purpose", ["first?"]).id, "Japanese", () => NOW);

  const outcome = await translateQuestion(db, client, registerQuestionWith(db, "shared purpose", ["first?", "second?"]).id, "Japanese", () => NOW);

  expect(client.calls.at(-1)).toEqual({ fragments: ["second?"], language: "Japanese" });
  expect(outcome).toMatchObject({ purpose: "[translated] shared purpose", cached: false });
});

it("呼び出しが失敗した対象は、どの断片もキャッシュせず使用量の行も残さない(ADR 0296 決定4)", async () => {
  const db = await freshDb();
  const task = registerQuestionWith(db, "purpose", ["item?"]);
  const client = new FakeTranslationClient();
  client.scriptFailure(new Error("translation answer ids do not match the request"));

  await expect(translateQuestion(db, client, task.id, "Japanese", () => NOW)).rejects.toThrow("ids");
  expect(getCachedTranslation(db, hashSource("purpose"), "Japanese")).toBeUndefined();
  expect(listTranslationUsage(db)).toEqual([]);
});

it("work タスク(question ではない)の翻訳は TranslationTargetError を投げる", async () => {
  const db = await freshDb();
  const task = registerTask(
    db,
    { type: "work", title: "t", purpose: "p", completion_criteria: "c" },
    NOW,
    ...HUMAN_WEBUI,
  );
  const client = new FakeTranslationClient();

  await expect(translateQuestion(db, client, task.id, "Japanese", () => NOW)).rejects.toThrow(
    TranslationTargetError,
  );
});

it("記憶のエントリは title と text の両方を1回の呼び出しで翻訳する(ADR 0015 五度目の精密化)", async () => {
  const db = await freshDb();
  // setup のみ: agent 由来の出所 event_id: 1 を実在させる
  registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const { entry_id } = recordKnowledge(
    db,
    fixtureMemoryWrites(declared),
    { scope: null, path: "build", title: "Use Node 22", text: "Run tests on Node 22.", source: { event_id: 1 }, author: { activity: "worker_verb", name: "deckhand" } },
    "worker",
    NOW,
  );

  const client = new FakeTranslationClient();

  expect(await translateMemoryEntry(db, client, entry_id, "Japanese", () => NOW)).toEqual({
    status: "translated",
    title: "[translated] Use Node 22",
    text: "[translated] Run tests on Node 22.",
    cached: false,
  });
  expect(client.calls).toEqual([{ fragments: ["Use Node 22", "Run tests on Node 22."], language: "Japanese" }]);
});
