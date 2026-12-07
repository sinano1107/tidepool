import { afterEach, expect, it } from "vitest";
import { registerTask } from "../src/tasks.js";
import { api, bootTidepool, HOUR, HUMAN_WEBUI, makeWorkspace, managementMcpClient, queueWork, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it.each(["HTTP", "management MCP"])("%s maps the human completion records and review fields", async (surface) => {
  t = await bootTidepool({ workspace: await makeWorkspace("complete-review-boundary") });
  const root = queueWork(t, "plan", undefined, "human");
  const child = registerTask(t.db, {
    type: "work", title: "do a slice", purpose: "p", completion_criteria: "c", parent_id: root.id, assignee: "human",
  }, t.clock.now(), ...HUMAN_WEBUI);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${child.id}/start-work`, {})).status).toBe(200);
  const body = {
    completion_report: "Finished the slice.",
    tree_context: { verification: "Checked the workbench against the criteria." },
    review_flag: true,
    review_by: ["reef-crab"],
    review_tier: "standard",
  };

  if (surface === "HTTP") {
    const response = await api(t.baseUrl, "POST", `/api/tasks/${child.id}/complete`, body);
    expect(response.status).toBe(200);
  } else {
    const client = await managementMcpClient(t.baseUrl);
    try {
      const result = await client.callTool({ name: "complete_task", arguments: { task_id: child.id, ...body } });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  }

  const done = (await api(t.baseUrl, "GET", `/api/tasks/${child.id}`)).json;
  expect(done).toMatchObject({
    status: "done",
    tree_context: [{ name: "verification", title: "Verification", text: "Checked the workbench against the criteria." }],
  });
  const { json: events } = await api(t.baseUrl, "GET", `/api/tasks/${child.id}/events`);
  expect(events.find((event: any) => event.kind === "completion_reported").payload).toMatchObject({
    completion_report: "Finished the slice.",
    tree_context: [{ name: "verification", title: "Verification", text: "Checked the workbench against the criteria." }],
  });
  const { json: tasks } = await api(t.baseUrl, "GET", "/api/tasks");
  expect(tasks).toContainEqual(expect.objectContaining({ parent_id: child.id, type: "review", raw_assignee: "reef-crab", review_tier: "standard" }));
});

it("人間タスクが親のエージェントタスクを block し、完了で親がアンブロックされ即時ポーリングが走る(issue #13)", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "greenhouse rollout");
  const human = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "physically install the sensor",
      purpose: "the agent can't reach the greenhouse",
      completion_criteria: "sensor mounted and powered",
      assignee: "human",
      parent_id: parent.id,
      decompose_reason: "delegate the physical installation",
    })
  ).json;

  // 親は human 子タスクに block されて動かない
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${parent.id}`)).json.status).toBe("blocked");

  // ドキュメント完全任意で complete できる(AC4)
  const completed = await api(t.baseUrl, "POST", `/api/tasks/${human.id}/complete`, {});
  expect(completed.status).toBe(200);
  expect(completed.json.status).toBe("done");

  // 親がアンブロックされ、clock を進めなくても即時ポーリングでもう pickup 済み(AC2)
  expect((await api(t.baseUrl, "GET", `/api/tasks/${parent.id}`)).json.status).toBe("in_progress");
  expect(t.worker.started.map((x: any) => x.id)).toEqual([parent.id]);
});

it("assignee が human 以外のタスクは /complete で完了できない — MCP の complete_task をバイパスする経路にしない(issue #13 code review)", async () => {
  t = await bootTidepool();
  const agentTask = queueWork(t, "agent-executable todo", undefined, "reef-crab");

  const res = await api(t.baseUrl, "POST", `/api/tasks/${agentTask.id}/complete`, {
    completion_report: "o",
    tree_context: { verification: "checked the result" },
  });
  expect(res.status).toBe(409);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${agentTask.id}`)).json.status).toBe("todo");
});

it("何も block していない孤立した人間タスクはワンタップで閉じられる(ドキュメント完全任意)", async () => {
  t = await bootTidepool();
  const orphan = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "approve the vendor invoice",
      purpose: "p",
      completion_criteria: "c",
      assignee: "human",
    })
  ).json;

  const completed = await api(t.baseUrl, "POST", `/api/tasks/${orphan.id}/complete`, {});
  expect(completed.status).toBe(200);
  expect(completed.json.status).toBe("done");
  expect(completed.json).toMatchObject({ completion_report: null, tree_context: null });
});
