import { afterEach, expect, it, vi } from "vitest";
import { registerTask } from "../src/tasks.js";
import { api, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeWorkspace, managementMcpClient, queueWork, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

/** Completes `id` through one of the two human doors, and gives the refusal text when it refuses. */
async function completeFrom(surface: string, id: string, body: object): Promise<string | undefined> {
  if (surface === "HTTP") {
    const { status, json } = await api(t.baseUrl, "POST", `/api/tasks/${id}/complete`, body);
    expect([200, 409]).toContain(status);
    return status === 200 ? undefined : json.error;
  }
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result: any = await client.callTool({ name: "complete_task", arguments: { task_id: id, ...body } });
    return result.isError ? result.content[0].text : undefined;
  } finally {
    await client.close();
  }
}

// What each field requires and records is said in tests/human-task-log.test.ts.
it.each(["HTTP", "management MCP"])("%s maps the human completion records and review fields, and refuses missing ones by name", async (surface) => {
  t = await bootTidepool({ workspace: await makeWorkspace("complete-review-boundary") });
  const root = queueWork(t, "plan", undefined, "human");
  const child = registerTask(t.db, {
    type: "work", title: "do a slice", purpose: "p", completion_criteria: "c", parent_id: root.id, assignee: "human",
  }, t.clock.now(), ...HUMAN_WEBUI);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${child.id}/start-work`, {})).status).toBe(200);
  const body = {
    conclusion: "Finished the slice.",
    checked: ["Checked the workbench against the criteria."],
    not_done: ["The north basin."],
    answers: { dead_ends: "The hose kinked." },
    review_flag: true,
    review_by: ["reef-crab"],
    review_tier: "standard",
  };

  expect(await completeFrom(surface, child.id, {})).toBe("completion requires: conclusion, checked");
  expect(await completeFrom(surface, child.id, body)).toBeUndefined();

  expect((await api(t.baseUrl, "GET", `/api/tasks/${child.id}`)).json.status).toBe("done");
  const { json: events } = await api(t.baseUrl, "GET", `/api/tasks/${child.id}/events`);
  expect(events.find((event: any) => event.kind === "fact_recorded").payload).toMatchObject({ fact: "The hose kinked.", answers: ["dead_ends"] });
  expect(events.find((event: any) => event.kind === "completion_reported").payload.completion).toEqual({
    conclusion: "Finished the slice.",
    checked: [{ check: "Checked the workbench against the criteria." }],
    not_done: ["The north basin."],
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

  const completed = await api(t.baseUrl, "POST", `/api/tasks/${human.id}/complete`, { conclusion: "mounted" });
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
    conclusion: "o",
  });
  expect(res.status).toBe(409);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${agentTask.id}`)).json.status).toBe("todo");
});

it("work 以外の人間の task も結論だけで完了し、答えた項目は記録に残り、木の文脈は保存されない", async () => {
  t = await bootTidepool();
  const orphan = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "review",
      title: "look over the vendor invoice",
      purpose: "p",
      completion_criteria: "c",
      assignee: "human",
    })
  ).json;

  const completed = await api(t.baseUrl, "POST", `/api/tasks/${orphan.id}/complete`, { conclusion: "the sums hold", answers: { known_issues: "the date is missing" } });
  expect(completed.status).toBe(200);
  expect(completed.json).toMatchObject({ status: "done", completion_report: "the sums hold", tree_context: null });
  const { json: events } = await api(t.baseUrl, "GET", `/api/tasks/${orphan.id}/events`);
  expect(events.find((event: any) => event.kind === "fact_recorded").payload).toMatchObject({ fact: "the date is missing", answers: ["known_issues"] });
});
