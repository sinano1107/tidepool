import { expect, it } from "vitest";
import { BoardCallUsageError, listBoardCalls } from "../src/board-call-usage.js";
import { openDb } from "../src/db.js";
import { type ChildDraftContext, draftCompletion, draftTask } from "../src/draft.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { getTask, registerTask } from "../src/tasks.js";
import { BOARD_CALL_USAGE, FakeDraftClient } from "./fakes.js";
import { HUMAN_WEBUI, recordTaskBranchCreated } from "./harness.js";

const now = new Date("2026-10-22T00:00:00.000Z");

/** 人間担当の work(setup)。 */
const humanWork = (db: ReturnType<typeof openDb>) =>
  registerTask(db, { type: "work", title: "install the sensor", purpose: "p", completion_criteria: "c", assignee: "human" }, now, ...HUMAN_WEBUI);

const CHILD: ChildDraftContext = { parentTitle: "build the toolchain", parentPurpose: "p", parentCompletionCriteria: "c", siblingTitles: [] };

/** 用途ごとの下書きを1回撃つ(`client` が下書きの Board call)。 */
const fire = {
  task_draft: (db: ReturnType<typeof openDb>, client: FakeDraftClient) => draftTask(db, client, { dump: "d", language: "English" }, () => now),
  child_draft: (db: ReturnType<typeof openDb>, client: FakeDraftClient) => draftTask(db, client, { dump: "d", language: "English", context: CHILD }, () => now),
  completion_draft: (db: ReturnType<typeof openDb>, client: FakeDraftClient) => draftCompletion(db, client, { dump: "d", language: "English", task: humanWork(db), items: ITEMS_TO_ANSWER }, () => now),
};

it.each(Object.keys(fire) as (keyof typeof fire)[])("%s の下書きは、撃った行でその用途の行を1つ残す(ADR 0299 決定1)", async (use) => {
  const db = openDb(":memory:");
  const client = new FakeDraftClient();

  await fire[use](db, client);

  expect(listBoardCalls(db)).toEqual([{ use, ...client.setting, fragments: null, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, createdAt: now.toISOString() }]);
});

it.each(Object.keys(fire) as (keyof typeof fire)[])("usage を報告して失敗した %s の下書きも行を残し、失敗は呼び手へ投げる(ADR 0299 決定3)", async (use) => {
  const db = openDb(":memory:");
  const client = new FakeDraftClient();
  const failed = new BoardCallUsageError("answer did not match the schema", client.setting, BOARD_CALL_USAGE);
  client.scriptFailure(failed);
  client.scriptCompletionFailure(failed);

  await expect(fire[use](db, client)).rejects.toBe(failed);

  expect(listBoardCalls(db).map((row) => row.use)).toEqual([use]);
});

// ADR 0453 決定2・4: 起草の補助は完了報告と答える項目を下書きし、完了が拒む欠けた名前を返す —— 何も保存しない
it("完了の下書きは完了報告と、宣言された答える項目ごとの本文を返し、タスクブランチを持つ人間の work では欠けた完了報告を missing に名指す", async () => {
  const db = openDb(":memory:");
  const task = humanWork(db);
  recordTaskBranchCreated(db, task.id);
  const client = new FakeDraftClient();
  client.scriptCompletionDraft({ tree_context: { gotchas: "the glue did not hold" } });
  const items = [
    { item: "proof", question: "What did you run?" },
    { item: "gotchas", question: "What surprised you?" },
  ];

  const draft = await draftCompletion(db, client, { dump: "mounted it", language: "English", task, items }, () => now);

  expect(draft).toEqual({
    tree_context: { gotchas: "the glue did not hold" },
    missing: ["completion_report"],
  });
  expect(getTask(db, task.id)).toMatchObject({ status: "todo", completion_report: null, tree_context: null });
});
