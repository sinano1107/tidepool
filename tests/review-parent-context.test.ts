import { afterEach, expect, it } from "vitest";
import {
  api,
  bootTidepool,
  divergeOldCompletionRecords,
  HOUR,
  mcpClient,
  queueWork,
  STORED_TREE_CONTEXT_RENDERED,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("review タスクの get_current_task に、親(レビュー対象)の history と、保存した欄名で描いた木の文脈が含まれる", async () => {
  t = await bootTidepool();
  const reviewed = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "ship the tide widget",
      purpose: "purpose",
      completion_criteria: "criteria",
    })
  ).json;
  await t.clock.advance(HOUR); // reviewed task picked up
  const client = await mcpClient(t.mcpBaseUrl, reviewed.id);
  await client.callTool({ name: "log_decision", arguments: { line: "kept the API surface small" } });
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  divergeOldCompletionRecords(t.db, reviewed.id);

  const list = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const review = list.find((x: any) => x.type === "review");
  expect(review.parent_id).toBe(reviewed.id);

  await t.clock.advance(HOUR); // review picked up
  const reviewClient = await mcpClient(t.mcpBaseUrl, review.id);
  try {
    const result: any = await reviewClient.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.parent.tree_context).toBe(STORED_TREE_CONTEXT_RENDERED);
    expect(payload.parent.history[0]).toEqual({
      id: expect.any(Number),
      decision: "kept the API surface small",
      children: [],
    });
    expect(payload.parent.history[1]).toEqual({ id: expect.any(Number), completion: WORK_COMPLETION.completion_report });
    expect(payload.parent.decision_log).toBeUndefined();
  } finally {
    await reviewClient.close();
  }
});

it("review でない子にも親の history / 木の文脈が同じ形で含まれる", async () => {
  t = await bootTidepool();
  // 扉を通すと登録の契機(ADR 0119 決定2)で親が slot に入り、人間 decompose できなくなる
  const parent = queueWork(t, "parent 3");
  const child = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "child 3",
      purpose: "purpose",
      completion_criteria: "criteria",
      parent_id: parent.id,
      decompose_reason: "split the context child",
    })
  ).json;
  await t.clock.advance(HOUR); // child picked up (parent blocked) — 登録の契機で既に入っている

  const client = await mcpClient(t.mcpBaseUrl, child.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.parent.decision_log).toBeUndefined();
    expect(payload.parent.tree_context).toBeNull();
    expect(payload.parent.history).toEqual([
      {
        id: expect.any(Number),
        decision: "split the context child",
        children: [
          {
            id: child.id,
            title: "child 3",
            purpose: "purpose",
            completion_criteria: "criteria",
            status: "in_progress",
            you: true,
          },
        ],
      },
    ]);
  } finally {
    await client.close();
  }
});
