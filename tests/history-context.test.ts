import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { definitionsOf } from "../src/board-terms.js";
import { registerTask } from "../src/tasks.js";
import {
  api,
  bootTidepool,
  completeIntegrationReviews,
  completionRow,
  HOUR,
  logLine,
  mcpClient,
  registerWork,
  sessionId,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("get_current_task exposes the current task's decisions as a chronological history", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);

  logLine(t, task.id, "sound the western channel before plotting the route");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.history).toEqual([
      {
        id: expect.any(Number),
        decision: "sound the western channel before plotting the route",
        children: [],
      },
    ]);
    expect(payload.children).toBeUndefined();
    expect(payload.decision_log).toBeUndefined();
  } finally {
    await client.close();
  }
});

it("a resumed parent history carries every field of a done question child", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "choose a harbor");
  await t.clock.advance(HOUR);
  const questions = [
    {
      title: "which harbor?",
      detail: "compare shelter as well as distance",
      options: ["north", "south"],
      recommendation: "north",
    },
  ];

  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "escalate",
    arguments: { context: "the route depends on human preference", questions },
  });
  await parentClient.close();
  const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "question" && task.parent_id === parent.id,
  );
  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["south"],
    comment: "the southern harbor has repair facilities",
  });

  const resumedClient = await mcpClient(t.mcpBaseUrl, parent.id);
  try {
    const result: any = await resumedClient.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.history).toEqual([
      {
        id: expect.any(Number),
        child_outside_the_decomposition: {
          id: question.id,
          title: "which harbor?",
          purpose: "the route depends on human preference",
          completion_criteria: "a human answer is recorded",
          status: "done",
          items: questions,
          answer: ["south"],
          comment: "the southern harbor has repair facilities",
        },
      },
    ]);
  } finally {
    await resumedClient.close();
  }
});

it("a child sees every sibling in registration-event order under its decision, including itself as you", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "survey the harbor");
  await t.clock.advance(HOUR);

  t.containers.hold(parent.id);
  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "decompose",
    arguments: {
      reason: "depth and current can be measured independently",
      children: [
        {
          title: "measure depth",
          purpose: "find the safe channel",
          completion_criteria: "depth readings cover every waypoint",
        },
        {
          title: "measure current",
          purpose: "predict vessel drift",
          completion_criteria: "current vectors cover every waypoint",
        },
      ],
    },
  });
  await parentClient.close();

  // 後始末の完走は pickup の契機なので(ADR 0119 決定3)、親の容器を空にする前に並べ替えておく ——
  // さもないと先頭の子が拾われ、「you」が兄弟の先頭と区別できなくなる
  const current = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.title === "measure current",
  );
  await api(t.baseUrl, "POST", `/api/tasks/${current.id}/move`, { after: null });
  t.containers.fireEmpty(String(sessionId(t.db, parent.id)));
  await new Promise((resolve) => setImmediate(resolve));
  const clientTask = t.worker.started.at(-1)!;
  expect(clientTask.title).toBe("measure current");
  const client = await mcpClient(t.mcpBaseUrl, clientTask.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.parent.history).toEqual([
      {
        id: expect.any(Number),
        decision: expect.any(String),
        why: "depth and current can be measured independently",
        children: [
          {
            id: expect.any(String),
            title: "measure depth",
            purpose: "find the safe channel",
            completion_criteria: "depth readings cover every waypoint",
            status: "todo",
          },
          {
            id: current.id,
            title: "measure current",
            purpose: "predict vessel drift",
            completion_criteria: "current vectors cover every waypoint",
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

it("history orders decisions, completion, and children outside decomposition by event id", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "publish the harbor chart");
  await t.clock.advance(HOUR);

  logLine(t, parent.id, "publish soundings in fathoms");
  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await parentClient.close();

  await t.clock.advance(HOUR);
  const review = t.worker.started.at(-1)!;
  const client = await mcpClient(t.mcpBaseUrl, review.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.parent.history).toEqual([
      { id: expect.any(Number), decision: "publish soundings in fathoms", children: [] },
      { id: expect.any(Number), ...completionRow(WORK_COMPLETION) },
      {
        id: expect.any(Number),
        child_outside_the_decomposition: {
          id: review.id,
          title: "review: publish the harbor chart",
          purpose: review.purpose,
          completion_criteria: review.completion_criteria,
          status: "in_progress",
          you: true,
        },
      },
    ]);
    expect(JSON.stringify(payload.parent.history)).not.toContain("created_at");
  } finally {
    await client.close();
  }
});

it("a work child of a done parent receives the parent's task log in its history", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "publish the pilot book");
  await t.clock.advance(HOUR);
  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await parentClient.close();
  await completeIntegrationReviews(t, parent.id);

  const repair = registerTask(
    t.db,
    {
      type: "work",
      title: "repair the pilot book",
      purpose: "correct the objected directions",
      completion_criteria: "the directions reflect the objection",
      parent_id: parent.id,
    },
    t.clock.now(),
    BOARD_ACTOR_ID,
    "webui",
  );

  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, repair.id);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.parent.history).toContainEqual({ id: expect.any(Number), ...completionRow(WORK_COMPLETION) });
  } finally {
    await client.close();
  }
});

it("get_current_task describes how to read history in English: its entries (a note only to a task that writes notes), what a missing record does not mean, its rows, then how to read the rest with next", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "read the briefing");
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "get_current_task")?.description).toBe(
      "Fetch the context of the task occupying the slot, reading history from top to bottom " +
        "in chronological order. A decision's children are the tasks registered based on that " +
        "decision. A child_outside_the_decomposition is based on no decomposition decision, " +
        "such as a repair task from a human objection, this task's own escalation, or a " +
        "failure question the board raised when a session failed. " +
        "An interrupted_by_limit is an earlier session of the task whose history lists it, cut off by a limit before it finished: limit is usage for a model usage limit, " +
        "and otherwise names a resource: the session reached the limit the board sets on it for one session, and amount_at_that_time is that limit as it was then, which may have changed since; session_records is the records the board keeps of a session, such as its transcript. " +
        "A note is an open point this task wrote down with the note verb, or how one was answered; notes on another row are the ids of the notes it comes from. " +
        "Each fact, each decision with its why, each finding with its handling, each answer to a finding with the finding it answers (answered_finding: its id and text) and its handling, and each completion with what was checked and what is not_done is a record " +
        "a session wrote when it ended, whether it completed the task or not. repair_instruction is how to fix a finding to repair, on a finding or an answer that no repair task was given. based_on and amends are the ids of the rows a decision rests on or changes. " +
        "commits is the titles of the commits one write to the task's branch put there, one per line, oldest first; one session can leave several such rows; null means the board could not read them. " +
        "A row with child_id belongs to that child, which is done or cancelled; every other row belongs to the task whose history it is in. " +
        "not_accepted marks a completion the board did not let through, and instruction_files_reverted_by_board names the files the board put back after that completion. " +
        "These rows hold only what somebody wrote down: something they do not mention may still have happened, and a problem they do not mention may still be there. " +
        "The histories and github_writes are read in rows: each child of a decision is one row (a decision without children is one row), and every other entry is " +
        "one row; the parent's rows come first, then github_writes, then this task's history. " +
        "github_writes lists the gh_issue_create, gh_issue_comment and gh_issue_edit calls that wrote to an issue or tried a dependency edge: those of this task's earlier sessions; " +
        "for a completion review, also the reviewed task's; for a repair task of a completion review, also that review's and the reviewed task's, and so on up a chain of repairs. " +
        "edits lists each field an issue edit wrote, or failed to write after another field landed, and dependencies each edge a call tried to add or remove (waiting_issue waits for blocking_issue); " +
        "failure is null, or says why the board could not confirm that field or edge: after a timeout it may still have been written. " +
        "This session's own writes are not listed, a number or url the board could not read is null, and a response with no such row has no github_writes. " +
        "A decision whose children continue into the next response repeats its " +
        "fields there, and once the parent's rows are all read a response carries no parent. " +
        "When the rows do not fit in one response, the response carries `next` and `remaining` (how many rows are not returned yet): " +
        "call get_current_task again with only `next` to read the rest, and repeat until a response carries no `next` — then the list is complete. " +
        "The task and the parent's other fields come on the first response only. " +
        "An item too large for one response comes alone in pieces marked `partial` (`id`, the item's id or the key `next` resumes from; `field`, " +
        "empty when the item is itself a string; and `field_bytes`, the field's full size in UTF-8 bytes): join that field across the pieces to get it verbatim. " +
        "When cutting one field is not enough, the longest string fields are cut in turn: each piece carries one field's text, " +
        "and the other fields being cut come as empty strings named in `partial.emptied`. " +
        "When what comes on the first response only is itself too large, it comes first in pieces the same way, before any rows: " +
        "those pieces' `partial` has no `id`, its `field` is the path from the response root, the lists are empty, and `remaining` counts all the rows. " +
        'If the list changes under the read, the call fails with "the list changed since the first get_current_task call: call get_current_task again without next to read it from the start"; read again from the start. ' + definitionsOf("objection", "slot"),
    );
  } finally {
    await client.close();
  }
});
