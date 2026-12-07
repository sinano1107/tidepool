import { afterEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { completeTask, getTask, registerTask } from "../src/tasks.js";
import { api, bootTidepool, HOUR, HUMAN_WEBUI, markPickedUp, mcpClient, type Tidepool } from "./harness.js";

const NOW = new Date("2026-10-19T00:00:00.000Z");

let t: Tidepool;
afterEach(() => t?.stop());

it("complete_task can finish a worker review with its completion report alone", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "review",
      title: "review the sensor choice",
      purpose: "unblock the hardware order",
      completion_criteria: "the choice is confirmed",
    })
  ).json;
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const tool = (await client.listTools()).tools.find(({ name }) => name === "complete_task");
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["completion_report"]);
    const result: any = await client.callTool({
      name: "complete_task",
      arguments: { completion_report: "chose the SEN-0193 capacitive probe" },
    });
    expect(result.isError ?? false).toBe(false);
    const done = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
    expect(done.status).toBe("done");
    const { json: events } = await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`);
    expect(events.find((event: any) => event.kind === "completion_reported").payload).toMatchObject({
      completion_report: "chose the SEN-0193 capacitive probe",
      tree_context: null,
    });
    expect(done.completion_report).toContain("SEN-0193");
  } finally {
    await client.close();
  }
});

// ADR 0453 決定2: work 以外でも complete_task は完了報告を要求する。
for (const type of ["review", "memory_repair", "routing_repair"] as const) {
  it(`an agent ${type} task cannot complete without a completion report`, () => {
    const db = openDb(":memory:");
    const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
    markPickedUp(db, parent.id, NOW);
    const task = registerTask(db, { type, title: `some ${type}`, purpose: "p", completion_criteria: "c", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);

    for (const input of [undefined, { completion_report: "  " }]) {
      expect(() => completeTask(db, task, input, "shako", NOW, "worker")).toThrow("completion requires: completion_report");
    }
    expect(getTask(db, task.id)?.status).not.toBe("done");
    expect(listEvents(db, task.id).map((e) => e.payload.kind)).not.toContain("task_completed");
    expect(listEvents(db, task.id).map((e) => e.payload.kind)).not.toContain("completion_reported");
  });
}

it.each([
  [undefined, null],
  [{ tree_context: { assumptions: "The vendor will call back." } }, [
    { name: "assumptions", title: "Assumptions", text: "The vendor will call back." },
  ]],
] as const)("a human-assignee review can omit its report and verification", (input, tree_context) => {
  const db = openDb(":memory:");
  const review = registerTask(db, { type: "review", title: "eyeball it", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, NOW, ...HUMAN_WEBUI);
  expect(completeTask(db, review, input, HUMAN_ACTOR_ID, NOW, "webui")).toMatchObject({
    status: "done", completion_report: null, tree_context,
  });
});
