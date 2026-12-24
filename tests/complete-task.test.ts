import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { resolveBoardPlaces } from "../src/board-home.js";
import { openDb } from "../src/db.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { appendEvent, listEvents } from "../src/events.js";
import { completeTask, getTask, listChildren, registerTask } from "../src/tasks.js";
import { api, bootTidepool, HOUR, HUMAN_WEBUI, mcpClient, quarantineTestAgent, type Tidepool, WORK_COMPLETION } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("complete_task stores a work task's completion report and ordered tree context", async () => {
  t = await bootTidepool();
  quarantineTestAgent(t.db, DEFAULT_AUDITOR_NAME); // its review would take the slot first (ADR 0524 決定1)
  const first = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "wire the moisture sensor",
      purpose: "get readings flowing",
      completion_criteria: "dashboard shows a live number",
    })
  ).json;
  const second = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "calibrate the sensor",
      purpose: "raw readings are uncalibrated",
      completion_criteria: "reading matches manual probe ±5%",
    })
  ).json;
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, first.id);
  try {
    const incomplete = await client.callTool({
      name: "complete_task",
      arguments: { completion_report: "Moisture reading live on dashboard, matches criteria." },
    });
    expect(incomplete.isError).toBe(true);
    expect((await api(t.baseUrl, "GET", `/api/tasks/${first.id}`)).json.status).toBe("in_progress");

    const ok: any = await client.callTool({
      name: "complete_task",
      arguments: {
        completion_report: "Moisture reading live on dashboard, matches criteria.",
        tree_context: {
          known_issues: "Reading jitters ±2% in rain.",
          dead_ends: "I2C polling locks up under 100ms intervals.",
          verification: "Compared the dashboard to the manual probe.",
        },
      },
    });
    expect(ok.isError ?? false, JSON.stringify(ok.content)).toBe(false);
    const done = (await api(t.baseUrl, "GET", `/api/tasks/${first.id}`)).json;
    expect(done.status).toBe("done");
    expect(done.completion_report).toContain("Moisture reading live on dashboard");
    expect(done.tree_context).toContainEqual(expect.objectContaining({ name: "dead_ends", text: expect.stringContaining("I2C polling") }));
  } finally {
    await client.close();
  }

  // slot was released: the next tick picks up the next task
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([first.id, second.id]);

  await t.stopServer();
  const db = openDb(resolveBoardPlaces({ TIDEPOOL_HOME: t.dir }).dbPath);
  try {
    const stored = getTask(db, first.id)!;
    expect(stored.completion_report).toBe("Moisture reading live on dashboard, matches criteria.");
    expect(stored.tree_context).toEqual([
      { name: "verification", title: "Verification", text: "Compared the dashboard to the manual probe." },
      { name: "dead_ends", title: "Dead ends", text: "I2C polling locks up under 100ms intervals." },
      { name: "known_issues", title: "Known issues", text: "Reading jitters ±2% in rain." },
    ]);
  } finally {
    db.close();
  }
});

it("complete_task exposes exactly the seven tree context guides and rejects unknown fields", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "index the tide charts",
      purpose: "make historical tides searchable",
      completion_criteria: "a query for 2025-06 returns chart rows",
    })
  ).json;

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "complete_task")!;
    const guides = {
      verification: "What you checked, how, against which commit, what you did not check, and your confidence.",
      dead_ends: "What you tried and discarded, and why.",
      assumptions: "Distinguish facts you verified from assumptions and guesses.",
      constraints: "Constraints you found that matter to this task tree.",
      implicit_decisions: "Choices that matter to later work. Reference decisions already in the decision log.",
      known_issues: "Issues that require no action but could mislead later work. Include the locations of deliverables outside the diff.",
      non_goals: "What you intentionally left out.",
    };
    const property = tool.inputSchema.properties?.tree_context as { properties: Record<string, { description: string }>; additionalProperties: boolean };
    expect(property.additionalProperties).toBe(false);
    expect(Object.fromEntries(Object.entries(property.properties).map(([name, value]) => [name, value.description]))).toEqual(guides);
    expect(tool.description).toContain("Do not describe landing state (push / PR / merge) in these records");
    for (const guide of Object.values(guides)) expect(tool.description).not.toContain(guide);

    const invalid = await client.callTool({
      name: "complete_task",
      arguments: { ...WORK_COMPLETION, tree_context: { verification: "checked", invented_field: "made up" } },
    });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toMatch(/Input validation error.*invented_field/);
  } finally {
    await client.close();
  }
});

it.each([{},{ verification: " \n " }])("a work completion is refused when verification is missing or blank (%j)", (tree_context) => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-02T00:00:00.000Z");
  const task = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", assignee: "deckhand" }, at, ...HUMAN_WEBUI);

  expect(() => completeTask(db, task, { completion_report: "Implemented", tree_context }, "deckhand", at, "worker")).toThrow("completion requires: verification");
  expect(listEvents(db, task.id).map(({ kind }) => kind)).not.toContain("task_completed");
  expect(listEvents(db, task.id).map(({ kind }) => kind)).not.toContain("completion_reported");
});

// ADR 0466 決定1・2: 完了を出した記録は完了報告と書いたときの木の文脈を持ち、task が完了した記録は状態の側だけを持つ。普段の完了は両方を続けて書く
it("普段の完了は、出した主体の completion_reported(完了報告と木の文脈)と、状態だけの task_completed を続けて書く", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-02T00:00:00.000Z");
  const task = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", assignee: "deckhand" }, at, ...HUMAN_WEBUI);

  completeTask(db, task, WORK_COMPLETION, "deckhand", at, "worker");

  const [reported, completed] = listEvents(db, task.id).filter((e) => e.kind === "completion_reported" || e.kind === "task_completed");
  expect(reported).toMatchObject({
    actor_id: "deckhand",
    origin: "worker",
    payload: {
      kind: "completion_reported",
      completion_report: WORK_COMPLETION.completion_report,
      tree_context: [{ name: "verification", title: "Verification", text: WORK_COMPLETION.tree_context.verification }],
    },
  });
  expect(completed).toMatchObject({ id: reported!.id + 1, actor_id: "deckhand", origin: "worker", payload: { kind: "task_completed" } });
  expect(completed!.payload).toEqual({ kind: "task_completed" });
});

// ADR 0478 決定5: 出口の名前でなく性質で決める —— タスクブランチを持つ work の完了の記録は、どの出口からも記録の tip を持つ
it("タスクブランチを持つ work の完了は、記録の tip が無ければ拒まれ、何も書かない(ADR 0478 決定5)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-02T00:00:00.000Z");
  const task = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", assignee: "deckhand" }, at, ...HUMAN_WEBUI);
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_created", sha: "a".repeat(40), workspace: "home" }, at });

  expect(() => completeTask(db, task, WORK_COMPLETION, "deckhand", at, "worker")).toThrow("recorded tip");
  expect(listEvents(db, task.id).map(({ kind }) => kind)).not.toContain("task_completed");
  expect(getTask(db, task.id)?.status).not.toBe("done");
});

it("完了時レビューは完了させた agent ではなく盤面の名義・経路で登録される(ADR 0194 決定3)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-02T00:00:00.000Z");
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", assignee: "deckhand" }, at, ...HUMAN_WEBUI);

  completeTask(db, root, WORK_COMPLETION, "deckhand", at, "worker");

  const [review] = listChildren(db, root.id);
  expect(listEvents(db, review!.id).find((e) => e.kind === "task_registered")).toMatchObject({ actor_id: BOARD_ACTOR_ID, origin: "board" });
});
