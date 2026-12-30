import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { listTranslationUsage } from "../src/board-call-usage.js";
import { type Db, openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { recordKnowledge } from "../src/memory.js";
import {
  completeTask,
  declarePremiseBreach,
  logDecision,
  registerTask,
} from "../src/tasks.js";
import {
  TranslationTargetError,
  translateLogEntries,
  translateLogEntry,
  translateMemoryEntry,
  translateQuestion,
  translateTreeContext,
} from "../src/translation.js";
import { getCachedTranslation, hashSource } from "../src/translation-cache.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { FakeTranslationClient } from "./fakes.js";
import { bridgedTreeContext, completedWork, decomposeTaskViaWorker, HUMAN_WEBUI, rewriteTreeContext, STORED_TREE_CONTEXT, WORK_COMPLETION } from "./harness.js";
import { tempDir } from "./temp-dir.js";

let db: Db | undefined;
afterEach(() => db?.close());

async function freshDb(): Promise<Db> {
  const dir = await tempDir("tidepool-translation-targets-");
  db = openDb(join(dir, "board.sqlite"));
  return db;
}

const NOW = new Date("2026-07-21T00:00:00Z");

it("decision_logged イベントの line を解決して翻訳する", async () => {
  const db = await freshDb();
  const task = registerTask(
    db,
    { type: "work", title: "t", purpose: "p", completion_criteria: "c" },
    NOW,
    ...HUMAN_WEBUI,
  );
  const eventId = logDecision(db, task, "decided to use approach A", "tako", NOW, "worker");

  const client = new FakeTranslationClient();
  client.scriptTranslation("アプローチAを採用することにした");

  const outcome = await translateLogEntry(db, client, eventId, "Japanese", () => NOW);

  expect(outcome).toEqual({
    status: "translated",
    text: "アプローチAを採用することにした",
    cached: false,
  });
  expect(client.calls).toEqual([{ fragments: ["decided to use approach A"], language: "Japanese" }]);
});

it("completion_reported イベントの完了報告を解決して翻訳する", async () => {
  const db = await freshDb();
  const completed = completedWork(db, NOW, "tako");
  rewriteTreeContext(db, completed.id);
  const event = listEvents(db, completed.id).find((entry) => entry.kind === "completion_reported");

  const client = new FakeTranslationClient();
  client.scriptTranslation("指定どおりに済んだ");

  const outcome = await translateLogEntry(db, client, event!.id, "Japanese", () => NOW);

  expect(outcome).toEqual({ status: "translated", text: "指定どおりに済んだ", cached: false });
  expect(client.calls).toEqual([{ fragments: ["done as specified"], language: "Japanese" }]);
});

// ADR 0015 精密化(同日の追記): 人間が書いた記録はペイロードで、訳さない
it("人間が書いた完了報告は翻訳の対象にならず、何も撃たない", async () => {
  const db = await freshDb();
  const completed = humanCompletion(db);
  const event = listEvents(db, completed.id).find((entry) => entry.kind === "completion_reported");
  const client = new FakeTranslationClient();

  await expect(translateLogEntry(db, client, event!.id, "Japanese", () => NOW)).rejects.toThrow(TranslationTargetError);
  expect(client.calls).toEqual([]);
});

it("premise_breached イベントの宣言の理由を解決して翻訳する", async () => {
  const db = await freshDb();
  const parent = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [child] = decomposeTaskViaWorker(db, parent, { reason: "split", children: [{ title: "a", purpose: "p", completion_criteria: "c" }] }, "tako", NOW);
  declarePremiseBreach(db, child!, "module M is broken", "tako", NOW, "worker");
  const event = listEvents(db, child!.id).find((entry) => entry.kind === "premise_breached");

  const client = new FakeTranslationClient();
  client.scriptTranslation("モジュールMが壊れている");

  const outcome = await translateLogEntry(db, client, event!.id, "Japanese", () => NOW);

  expect(outcome).toEqual({ status: "translated", text: "モジュールMが壊れている", cached: false });
  expect(client.calls).toEqual([{ fragments: ["module M is broken"], language: "Japanese" }]);
});

it("複数の event id は cache に無い断片だけを1回の呼び出しに載せ、id ごとの訳を要求の順で返す(ADR 0296 決定4)", async () => {
  const db = await freshDb();
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const ids = ["line a", "line b", "line c"].map((line) => logDecision(db, task, line, "tako", NOW, "worker"));
  const client = new FakeTranslationClient();
  await translateLogEntry(db, client, ids[1]!, "Japanese", () => NOW);

  const outcome = await translateLogEntries(db, client, ids, "Japanese", () => NOW);

  expect(client.calls.at(-1)).toEqual({ fragments: ["line a", "line c"], language: "Japanese" });
  expect(outcome).toEqual({
    status: "translated",
    entries: [
      { event_id: ids[0], text: "[translated] line a" },
      { event_id: ids[1], text: "[translated] line b" },
      { event_id: ids[2], text: "[translated] line c" },
    ],
  });
});

it("複数の event id に解決できない id が1つでもあれば TranslationTargetError を投げ、何も撃たない", async () => {
  const db = await freshDb();
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const id = logDecision(db, task, "line a", "tako", NOW, "worker");
  const client = new FakeTranslationClient();

  await expect(translateLogEntries(db, client, [id, 999], "Japanese", () => NOW)).rejects.toThrow(TranslationTargetError);
  expect(client.calls).toEqual([]);
  expect(getCachedTranslation(db, hashSource("line a"), "Japanese")).toBeUndefined();
});

it("存在しない event id は TranslationTargetError を投げる", async () => {
  const db = await freshDb();
  const client = new FakeTranslationClient();

  await expect(translateLogEntry(db, client, 999, "Japanese", () => NOW)).rejects.toThrow(
    TranslationTargetError,
  );
});

function humanCompletion(db: Db) {
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", assignee: "human" }, NOW, ...HUMAN_WEBUI);
  return completeTask(db, task, { completion_report: "センサーを付けた", tree_context: { verification: "目で確かめた" } }, "human", NOW, "webui");
}

// ADR 0453 決定4: 欄ごとに本文だけを訳し、保存した欄名はそのまま
it("木の文脈は保存した欄名を訳さず、欄の本文だけを1回の呼び出しで翻訳する", async () => {
  const db = await freshDb();
  const completed = completedWork(db, NOW, "tako");
  rewriteTreeContext(db, completed.id, [
    ...STORED_TREE_CONTEXT,
    { name: "known_issues", title: "Gotchas", text: "## not a heading\nflaky on slow disks" },
  ]);
  const client = new FakeTranslationClient();

  const outcome = await translateTreeContext(db, client, completed.id, "Japanese", () => NOW);

  expect(client.calls).toEqual([
    { fragments: ["checked against the completion criteria", "## not a heading\nflaky on slow disks"], language: "Japanese" },
  ]);
  expect(outcome).toEqual({
    status: "translated",
    doc: "## Checked by hand\n\n[translated] checked against the completion criteria\n\n## Gotchas\n\n[translated] ## not a heading\nflaky on slow disks",
    cached: false,
  });
});

// ADR 0466 決定9: 訳した展開も、盤面が戻した指示の file の節を原文の展開と同じ形で持ち、path と commit は訳さない
it("盤面が報告の後に指示の file を戻した task の木の文脈の訳は、戻した path と commit の節を訳さずに持つ", async () => {
  const db = await freshDb();
  const completed = completedWork(db, NOW, "tako");
  rewriteTreeContext(db, completed.id);
  db.prepare("UPDATE tasks SET instruction_files_reverted_by_board = ? WHERE id = ?").run(JSON.stringify({ commit: "abc123", paths: ["CLAUDE.md"] }), completed.id);
  const client = new FakeTranslationClient();

  const outcome = await translateTreeContext(db, client, completed.id, "Japanese", () => NOW);

  expect(client.calls).toEqual([{ fragments: ["checked against the completion criteria"], language: "Japanese" }]);
  expect(outcome).toMatchObject({
    doc: "## Instruction files reverted by the board\n\n- CLAUDE.md\n\nCommit abc123\n\n## Checked by hand\n\n[translated] checked against the completion criteria",
  });
});

it("人間が書いた木の文脈は翻訳の対象にならず、何も撃たない", async () => {
  const db = await freshDb();
  const completed = humanCompletion(db);
  const client = new FakeTranslationClient();

  await expect(translateTreeContext(db, client, completed.id, "Japanese", () => NOW)).rejects.toThrow(TranslationTargetError);
  expect(client.calls).toEqual([]);
});

// 承認された指示の止まりは盤面の名義で worker の記録を閉じる(src/human-verbs.ts)—— 人間の承認は記録の書き手を人間にしない
it("盤面の名義で閉じた worker の木の文脈は翻訳する", async () => {
  const db = await freshDb();
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", assignee: "tako" }, NOW, ...HUMAN_WEBUI);
  const completed = completeTask(db, task, WORK_COMPLETION, BOARD_ACTOR_ID, NOW, "board");
  const client = new FakeTranslationClient();

  await expect(translateTreeContext(db, client, completed.id, "Japanese", () => NOW)).resolves.toMatchObject({ status: "translated" });
  expect(client.calls).toEqual([{ fragments: bridgedTreeContext(WORK_COMPLETION.completion.checked[0]!.check).map(({ text }) => text), language: "Japanese" }]);
});

it("木の文脈を持たないタスクは TranslationTargetError を投げる", async () => {
  const db = await freshDb();
  const completed = completedWork(db, NOW, "tako");
  rewriteTreeContext(db, completed.id, null);
  const client = new FakeTranslationClient();

  await expect(translateTreeContext(db, client, completed.id, "Japanese", () => NOW)).rejects.toThrow(TranslationTargetError);
});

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

it("断片が上限 20 を超える対象は上限ごとの呼び出しに分けて順に撃ち、呼び出しごとに使用量を1行残す(ADR 0296 決定4)", async () => {
  const db = await freshDb();
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const ids = Array.from({ length: 25 }, (_, i) => logDecision(db, task, `decision ${i + 1}`, "tako", NOW, "worker"));
  const client = new FakeTranslationClient();

  const outcome = await translateLogEntries(db, client, ids, "Japanese", () => NOW);

  expect(client.calls.map((call) => call.fragments.length)).toEqual([20, 5]);
  expect(listTranslationUsage(db).map((record) => record.fragments)).toEqual([20, 5]);
  expect(outcome).toEqual({
    status: "translated",
    entries: ids.map((event_id, i) => ({ event_id, text: `[translated] decision ${i + 1}` })),
  });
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
