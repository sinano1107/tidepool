import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { cancelTaskDirectly, joinHistory, registerTask, taskHistoryRows } from "../src/tasks.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  makeWorkspace,
  mcpClient,
  registerWork,
  rewriteTreeContext,
  STORED_TREE_CONTEXT_RENDERED,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const MIN = 60 * 1000;
const WORK_LIMIT = 90 * MIN;

const escalation = {
  context: "two viable providers, out of my authority",
  questions: [{ title: "which provider?", options: ["a", "b"], recommendation: "a" }],
};

it("get_current_task の history に、回答済み question 子タスクの items/answer が含まれる", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR); // parent picked up
  const escalateClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await escalateClient.callTool({ name: "escalate", arguments: escalation });
  await escalateClient.close();

  const list = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const question = list.find((x: any) => x.type === "question");
  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["b"] });

  // answering with a free slot resumes the parent at once (escalate.test.ts's
  // own "answering unblocks the parent... picks it up at once" behavior)
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.history).toEqual([
      {
        id: expect.any(Number),
        child_outside_the_decomposition: {
          id: question.id,
          title: escalation.questions[0]!.title,
          purpose: escalation.context,
          completion_criteria: "a human answer is recorded",
          status: "done",
          items: escalation.questions,
          answer: ["b"],
          comment: null,
        },
      },
    ]);
  } finally {
    await client.close();
  }
});

it("get_current_task の history に、完了済み work 子タスクの完了報告と、保存した欄名で描いた木の文脈が含まれる(統合復帰)", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "toolchain");
  await t.clock.advance(HOUR); // parent picked up
  const decomposeClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await decomposeClient.callTool({
    name: "decompose",
    arguments: {
      reason: "split into one child",
      children: [{ title: "lexer", purpose: "purpose", completion_criteria: "criteria" }],
    },
  });
  await decomposeClient.close();

  const list = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const child = list.find((x: any) => x.title === "lexer");
  await t.clock.advance(HOUR); // child picked up
  const completeClient = await mcpClient(t.mcpBaseUrl, child.id);
  await completeClient.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await completeClient.close();
  rewriteTreeContext(t.db, child.id);

  // the sole child settled — the parent unblocks and resumes on the next tick
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.history).toEqual([
      {
        id: expect.any(Number),
        decision: expect.stringContaining("split into one child"),
        children: [
          {
            id: child.id,
            title: "lexer",
            purpose: "purpose",
            completion_criteria: "criteria",
            status: "done",
            completion_report: WORK_COMPLETION.completion.conclusion,
            tree_context: STORED_TREE_CONTEXT_RENDERED,
          },
        ],
      },
    ]);
  } finally {
    await client.close();
  }
});

it("get_current_task の history に、cancelled 子タスクの発端 question の title/answer/comment が含まれる(abandon 後の再計画)", async () => {
  const grace = 30 * MIN;
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws, watchdog: { timeLimits: { work: WORK_LIMIT }, grace } });

  const plan = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "plan",
      purpose: "plan purpose",
      completion_criteria: "plan criteria",
    })
  ).json;
  await t.clock.advance(HOUR); // plan picked up
  const decomposeClient = await mcpClient(t.mcpBaseUrl, plan.id);
  await decomposeClient.callTool({
    name: "decompose",
    arguments: {
      reason: "split into two children based on the same decision",
      children: [
        { title: "will fail", purpose: "purpose", completion_criteria: "criteria" },
        { title: "sibling", purpose: "purpose", completion_criteria: "criteria" },
      ],
    },
  });
  await decomposeClient.close();

  await t.clock.advance(HOUR); // "will fail" picked up
  writeFileSync(join(checkoutOf(t.db, t.worker.started.at(-1)!.id), "draft.txt"), "stuck work\n");
  await t.clock.advance(90 * MIN); // SIGTERM
  await t.clock.advance(grace); // SIGKILL — failure question registered

  const board1 = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const question = board1.find((x: any) => x.type === "question");

  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["abandon"] });

  // abandon resumes the plan (parent) at once — same free-slot pickup as the
  // question-answer path
  const client = await mcpClient(t.mcpBaseUrl, plan.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    const failingChild = payload.history[0].children.find((c: any) => c.title === "will fail");
    const siblingChild = payload.history[0].children.find((c: any) => c.title === "sibling");
    expect(failingChild).toEqual({
      id: expect.any(String),
      title: "will fail",
      purpose: "purpose",
      completion_criteria: "criteria",
      status: "cancelled",
      origin_question: { title: question.title, answer: ["abandon"], comment: null },
    });
    expect(siblingChild).toEqual({
      id: expect.any(String),
      title: "sibling",
      purpose: "purpose",
      completion_criteria: "criteria",
      status: "cancelled",
      origin_question: { title: question.title, answer: ["abandon"], comment: null },
    });
  } finally {
    await client.close();
  }
});

it("get_current_task の history に、未決着(todo)の兄弟も含まれる", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "toolchain 2");
  await t.clock.advance(HOUR); // parent picked up, still holds the slot

  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "decompose",
    arguments: {
      reason: "split the two independent parts",
      children: [
        { title: "first part", purpose: "first purpose", completion_criteria: "first criteria" },
        { title: "second part", purpose: "second purpose", completion_criteria: "second criteria" },
      ],
    },
  });
  await parentClient.close();
  await t.clock.advance(HOUR);

  const current = t.worker.started.at(-1)!;
  const client = await mcpClient(t.mcpBaseUrl, current.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.parent.history[0].children.map((child: any) => child.status)).toEqual([
      "in_progress",
      "todo",
    ]);
  } finally {
    await client.close();
  }
});

// ドメイン層(ADR 0107): 人間 decompose で足した子を直接 cancel する。reason は任意なので null も運ぶ。
it.each(["もう要らない", null])("reason %s で直接 cancel された子は、親の history で origin_direct_cancel にその reason を運び、origin_question を持たない", (reason) => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-08T00:00:00.000Z");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "purpose", completion_criteria: "criteria" }, at, ...HUMAN_WEBUI);
  const [child] = humanDecomposeTaskViaWebui(db, parent, { reason: "human split", children: [{ title: "A", purpose: "purpose", completion_criteria: "criteria" }] }, at);
  cancelTaskDirectly(db, child!, reason, at, {}, "webui");

  expect(joinHistory(taskHistoryRows(db, parent.id))).toEqual([
    {
      id: expect.any(Number),
      decision: "human split",
      children: [{ id: child!.id, title: "A", purpose: "purpose", completion_criteria: "criteria", status: "cancelled", origin_direct_cancel: { reason } }],
    },
  ]);
  db.close();
});
