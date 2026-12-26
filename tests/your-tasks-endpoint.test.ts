import { afterEach, expect, it } from "vitest";
import { registerTask } from "../src/tasks.js";
import { api, bootTidepool, HUMAN_WEBUI, makeIssueWorkspace, managementMcpClient, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("GET /api/your-tasks は human 宛てタスクを返し、実行キューには現れない", async () => {
  t = await bootTidepool();

  const human = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "physically water the greenhouse",
      purpose: "the sensor can't do this itself",
      completion_criteria: "soil visibly moist",
      assignee: "human",
    })
  ).json;
  const agent = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "agent-executable todo",
      purpose: "p",
      completion_criteria: "c",
    })
  ).json;

  const yourTasks = await api(t.baseUrl, "GET", "/api/your-tasks");
  expect(yourTasks.status).toBe(200);
  expect(yourTasks.json.map((x: any) => x.id)).toEqual([human.id]);

  const queue = await api(t.baseUrl, "GET", "/api/queue");
  expect(queue.json.tasks.map((x: any) => x.id)).not.toContain(human.id);
  expect(queue.json.tasks.map((x: any) => x.id)).toContain(agent.id);
});

it("GET /api/your-tasks も issue 参照タスクを live 展開する — 他の行と同じ読み口(issue #301)", async () => {
  t = await bootTidepool({ workspace: { name: "tidepool", path: "/fake/path", repo: "acme/tidepool" } });

  const issueBacked = registerTask(
    t.db,
    { type: "work", workspace: "tidepool", github_issue_number: 49, assignee: "human", issue_repo: "acme/tidepool" },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  t.github.scriptIssue(49, { title: "ログイン画面のバグ", body: "b", comments: [] });

  const rows: any[] = (await api(t.baseUrl, "GET", "/api/your-tasks")).json;
  const row = rows.find((r) => r.id === issueBacked.id);
  expect(row.title).toBe("ログイン画面のバグ");
  expect(row.issue_live_state).toBe("live");
  // live 展開は blocking を落とさない
  expect(row.blocking).toBeNull();
});

// ADR 0528 決定8: 事情を見て先に始める判断は人間のもの
it("依存が残る人間担当の task は、your-tasks と詳細のどちらの口でも待つ相手を見せ、書き始められる", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  const { id } = registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: 49, assignee: "human", issue_repo }, t.clock.now(), ...HUMAN_WEBUI);
  t.github.scriptWaitingOn(49, [{ kind: "issue", repo: "acme/widget", number: 1 }]);
  const shown = { id, status: "todo", waiting_on: [{ kind: "issue", reason: "open", repo: "acme/widget", number: 1, task: null }] };

  expect((await api(t.baseUrl, "GET", "/api/your-tasks")).json).toMatchObject([shown]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json).toMatchObject(shown);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const read = async (name: string, args = {}) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
    expect((await read("list_your_tasks")).tasks).toMatchObject([shown]);
    expect(await read("get_task", { task_id: id })).toMatchObject(shown);
  } finally {
    await client.close();
  }

  expect((await api(t.baseUrl, "POST", `/api/tasks/${id}/start-work`, {})).status).toBe(200);
});
