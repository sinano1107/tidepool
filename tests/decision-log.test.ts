import { afterEach, expect, it } from "vitest";
import { api, bootTidepool, HOUR, mcpClient, registerWork, type Tidepool, workCompletion } from "./harness.js";
import { rca } from "./releasing-verb-arrangements.js";

let t: Tidepool;
afterEach(() => t?.stop());

const decomposition = {
  reason: "the parser and the printer are independent; splitting them derisks both",
  children: [
    {
      title: "build the lexer",
      purpose: "tokens for the parser",
      completion_criteria: "lexer passes the token fixtures",
    },
    {
      title: "build the printer",
      purpose: "render the tree back to text",
      completion_criteria: "round-trips the fixtures",
    },
  ],
};

it("decompose queues the children in order behind the parent, blocks the parent, and releases the slot", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "build the toolchain");
  await t.clock.advance(HOUR); // parent picked up into the slot
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  const res: any = await client.callTool({ name: "decompose", arguments: decomposition });
  expect(res.isError ?? false).toBe(false);
  await client.close();

  // children joined the queue in the given order, linked to the parent
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.map((x: any) => x.title)).toEqual([
    "build the toolchain",
    "build the lexer",
    "build the printer",
  ]);
  const children = board.filter((x: any) => x.parent_id === parent.id);
  expect(children).toHaveLength(2);
  expect(children.every((x: any) => x.type === "work")).toBe(true);

  // the parent is blocked (derived), so the freed slot goes to the first child —
  // without a tick: the decompose teardown freeing the slot is a pickup trigger (ADR 0119 決定3)
  expect(board[0].status).toBe("blocked");
  expect(children.map((x: any) => x.status)).toEqual(["in_progress", "todo"]);
  expect(t.worker.started.map((x) => x.title)).toEqual([
    "build the toolchain",
    "build the lexer",
  ]);
});

it("decompose stamps each child with the registering worker and the decision it rests on", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "build the toolchain");
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  await client.callTool({ name: "decompose", arguments: decomposition });
  await client.close();

  // the reason itself is a decision-log entry on the parent
  const decisions = (await api(t.baseUrl, "GET", `/api/tasks/${parent.id}/events`)).json.filter((e: any) => e.kind === "decision_logged");
  expect(decisions).toHaveLength(1);
  expect(decisions[0].payload.decision.why).toBe(decomposition.reason);

  // every child records who registered it and which decision it rests on
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const children = board.filter((x: any) => x.parent_id === parent.id);
  expect(children).toHaveLength(2);
  for (const child of children) {
    const events = (await api(t.baseUrl, "GET", `/api/tasks/${child.id}/events`)).json;
    const registered = events.filter((e: any) => e.kind === "task_registered");
    expect(registered).toHaveLength(1);
    expect(registered[0].actor_id).toBe("fake-worker");
    expect(registered[0].payload.based_on_decision).toBe(decisions[0].id);
  }
});

/** Complete the slot task via MCP with a task log. */
async function completeVia(t: Tidepool, taskId: string, deliverables = "the code") {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  const res: any = await client.callTool({
    name: "complete_task",
    arguments: workCompletion("criteria met", `checked ${deliverables}`),
  });
  await client.close();
  return res;
}

it("when every child is done the parent resumes and completes by decomposition", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "build the toolchain");
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  await client.callTool({ name: "decompose", arguments: decomposition });
  await client.close();
  const other = await registerWork(t, "unrelated work"); // queued behind the children

  // the children run in order while the parent stays blocked
  await t.clock.advance(HOUR);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const [lexer, printer] = board.filter((x: any) => x.parent_id === parent.id);
  await completeVia(t, lexer.id);
  await t.clock.advance(HOUR);
  await completeVia(t, printer.id);

  // the last child's completion unblocks the parent, which resumes ahead of
  // later-registered work for integration
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.title)).toEqual([
    "build the toolchain",
    "build the lexer",
    "build the printer",
    "build the toolchain",
  ]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${other.id}`)).json.status).toBe("todo");

  // decompose-completion: the child list + reason land in the task log
  const res = await completeVia(
    t,
    parent.id,
    `decomposed into: build the lexer, build the printer — ${decomposition.reason}`,
  );
  expect(res.isError ?? false).toBe(false);
  const done = (await api(t.baseUrl, "GET", `/api/tasks/${parent.id}`)).json;
  expect(done.status).toBe("done");
  const { json: events } = await api(t.baseUrl, "GET", `/api/tasks/${parent.id}/events`);
  expect(events.find((e: any) => e.kind === "completion_reported").payload.completion.checked).toEqual([expect.objectContaining({ check: expect.stringContaining("build the lexer") })]);
});

it("a task with an unfinished child cannot complete — completion criteria cover the whole", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "build the toolchain");
  await t.clock.advance(HOUR); // parent picked up into the slot
  // a child appears via the assignee's own decompose judgment mid-session
  // (issue #129: a human can no longer inject a child into an in-progress,
  // non-human-assigned task through the plain registration door — see
  // tests/human-decompose-reject.test.ts)
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  await client.callTool({
    name: "decompose",
    arguments: {
      reason: "found an edge case that needs handling first",
      children: [
        {
          title: "handle the edge case first",
          purpose: "found while reviewing",
          completion_criteria: "edge case covered",
        },
      ],
    },
  });
  await client.close();

  const res = await completeVia(t, parent.id);
  expect(res.isError).toBe(true);

  // decompose already released the slot and returned the parent to 'todo'
  // (derived 'blocked' — its child is still unsettled); the failed
  // completion attempt changes none of that
  expect((await api(t.baseUrl, "GET", `/api/tasks/${parent.id}`)).json.status).toBe("blocked");
});

it("decompose refuses an empty child list and leaves the parent in the slot", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "build the toolchain");
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  const res: any = await client.callTool({
    name: "decompose",
    arguments: { reason: "no children at all", children: [] },
  });
  expect(res.isError).toBe(true);
  await client.close();

  // nothing was logged or registered, and the parent kept the slot
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${parent.id}/events`)).json;
  expect(events.filter((e: any) => e.kind === "decision_logged")).toEqual([]);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board).toHaveLength(1);
  expect(board[0].status).toBe("in_progress");
});

// log_decision を持つのは、作業記録を書かない種類の task(ADR 0551 決定9)—— slot に載った RCA で言う
it("log_decision records a one-line decision that appears in the conversation", async () => {
  t = await bootTidepool({ auditorName: "keeper" });
  const task = await rca(t);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "log_decision",
    arguments: { line: "chose recursive descent over a parser generator: no new build dep" },
  });
  expect(res.isError ?? false).toBe(false);
  await client.close();

  const { entries } = (await api(t.baseUrl, "GET", `/api/conversations/${task.id}`)).json;
  expect(entries.filter((e: any) => e.task_id === task.id)).toEqual([
    expect.objectContaining({ actor_id: "keeper", kind: "line", line: "chose recursive descent over a parser generator: no new build dep" }),
  ]);
});

it("log_decision returns the id of the event it appended, distinct per call", async () => {
  t = await bootTidepool();
  const task = await rca(t);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  // the same line twice: the id is what tells the two apart, not the text
  const first: any = await client.callTool({
    name: "log_decision",
    arguments: { line: "kept the grammar LL(1)" },
  });
  const second: any = await client.callTool({
    name: "log_decision",
    arguments: { line: "kept the grammar LL(1)" },
  });
  await client.close();

  // the id the worker sees in its transcript is the board-issued event id
  // (ADR 0083): it matches the record exactly, so a later reader can join on it
  const results = [first, second].map((r) => JSON.parse(r.content[0].text));
  expect(results.map((r) => r.logged)).toEqual([true, true]);
  expect(results.map((r) => r.event_id)).toEqual((await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json.filter((e: any) => e.kind === "decision_logged").map((e: any) => e.id));
  expect(results[0].event_id).not.toBe(results[1].event_id);
});
