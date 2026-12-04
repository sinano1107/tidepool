import { afterEach, expect, it } from "vitest";
import { api, bootTidepool, completedWork, divergeOldCompletionRecords, managementMcpClient, STORED_TREE_CONTEXT, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

// ADR 0453 決定1 / #4147: 人間の面の task は完了報告・保存した欄名の木の文脈・PR 本文を見せ、旧い handoff doc を見せない
it.each(["HTTP", "management MCP"])("%s の task は3つの記録を見せ、handoff_doc を見せない", async (surface) => {
  t = await bootTidepool();
  const task = completedWork(t.db, t.clock.now(), "tako");
  divergeOldCompletionRecords(t.db, task.id);
  t.db.prepare("UPDATE tasks SET pr_body = 'declared body' WHERE id = ?").run(task.id);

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

  expect(shown).toMatchObject({ completion_report: "done as specified", tree_context: STORED_TREE_CONTEXT, pr_body: "declared body" });
  expect(shown).not.toHaveProperty("handoff_doc");
});
