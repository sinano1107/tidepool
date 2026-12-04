import { afterEach, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { presentTask } from "../src/tasks.js";
import { api, bootTidepool, completedWork, divergeOldCompletionRecords, managementMcpClient, STORED_TREE_CONTEXT, type Tidepool } from "./harness.js";

let t: Tidepool | undefined;
afterEach(() => t?.stop());

// ADR 0453 決定1 / #4147: 単体の task は完了報告・保存した欄名の木の文脈・PR 本文を見せ、旧い handoff doc を見せない
it("presentTask は3つの記録を運び、handoff_doc を運ばない", () => {
  const db = openDb(":memory:");
  const task = completedWork(db, new Date("2026-12-04T00:00:00Z"), "tako");
  divergeOldCompletionRecords(db, task.id);
  db.prepare("UPDATE tasks SET pr_body = 'declared body' WHERE id = ?").run(task.id);

  const shown = presentTask(db, task);

  expect(shown).toMatchObject({ completion_report: "done as specified", tree_context: STORED_TREE_CONTEXT, pr_body: "declared body" });
  expect(shown).not.toHaveProperty("handoff_doc");
});

it.each(["HTTP", "management MCP"])("%s の task の読みは presentTask の記録を運ぶ", async (surface) => {
  t = await bootTidepool();
  const task = completedWork(t.db, t.clock.now(), "tako");

  let shown: any;
  if (surface === "HTTP") {
    shown = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
  } else {
    const client = await managementMcpClient(t.baseUrl);
    try {
      shown = JSON.parse(((await client.callTool({ name: "get_task", arguments: { task_id: task.id } })) as any).content[0].text);
    } finally {
      await client.close();
    }
  }

  expect(shown.tree_context).toEqual(presentTask(t.db, task).tree_context);
});
