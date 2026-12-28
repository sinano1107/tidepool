import { afterEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { editTask, getTask, listBoard, logDecision, pickupTask, registerTask } from "../src/tasks.js";
import { api, bootTidepool, HUMAN_WEBUI, interviewExaminee, queueWork, type Tidepool } from "./harness.js";

// ADR 0516 決定8: 根は「CI の赤を追わない」(`leave_ci_red`)を持てる。既定(null)は追う。workspace の欄と同じく子は持たない。

let t: Tidepool;
afterEach(() => t?.stop());

const content = (title: string) => ({ type: "work", title, purpose: "p", completion_criteria: "c" });

it("登録と Edit の API で、根に leave_ci_red を付け外しでき、変更は人間の名義の task_edited に残る", async () => {
  t = await bootTidepool();
  const plain = await api(t.baseUrl, "POST", "/api/tasks", content("pursued"));
  const marked = await api(t.baseUrl, "POST", "/api/tasks", { ...content("left red"), leave_ci_red: true });

  expect([plain.json.leave_ci_red, marked.json.leave_ci_red]).toEqual([null, 1]);

  const off = await api(t.baseUrl, "PATCH", `/api/tasks/${marked.json.id}`, { leave_ci_red: false });
  expect([off.status, off.json.leave_ci_red]).toEqual([200, null]);
  const on = await api(t.baseUrl, "PATCH", `/api/tasks/${marked.json.id}`, { leave_ci_red: true });
  expect([on.status, on.json.leave_ci_red]).toEqual([200, 1]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${marked.json.id}`)).json.leave_ci_red).toBe(1);

  const events = (await api(t.baseUrl, "GET", `/api/tasks/${marked.json.id}/events`)).json;
  expect(events.filter((e: any) => e.kind === "task_edited").map((e: any) => [e.actor_id, e.payload])).toEqual([
    [HUMAN_ACTOR_ID, { kind: "task_edited", field: "leave_ci_red", from: "true", to: "false" }],
    [HUMAN_ACTOR_ID, { kind: "task_edited", field: "leave_ci_red", from: "false", to: "true" }],
  ]);
});

it("印だけの編集は、実行中の根にも通る", () => {
  const db = openDb(":memory:");
  const now = new Date("2026-12-25T00:00:00Z");
  const root = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI);
  const running = pickupTask(db, root, "worker", now)!;
  expect(running.status).toBe("in_progress");

  expect(editTask(db, running, { leave_ci_red: true }, now, "webui").leave_ci_red).toBe(1);
});

it("印だけの編集は agent が文面を書いた根にも通り、文面の編集は拒まれたまま", () => {
  const db = openDb(":memory:");
  const now = new Date("2026-12-25T00:00:00Z");
  const work = { type: "work" as const, title: "t", purpose: "p", completion_criteria: "c" };
  const origin = registerTask(db, work, now, ...HUMAN_WEBUI);
  const origin_decision = logDecision(db, origin, "place it elsewhere", "worker", now, "worker");
  const placed = registerTask(db, { ...work, origin_task_id: origin.id, origin_decision }, now, ...HUMAN_WEBUI);

  expect(() => editTask(db, placed, { title: "other" }, now, "webui")).toThrow("only a human-authored task can be edited");
  expect(editTask(db, placed, { leave_ci_red: true }, now, "webui").leave_ci_red).toBe(1);
});

it.each([true, false])("PR を開かない根 —— review・Interview・受験者 —— は登録でも Edit でも leave_ci_red(%s)を取らない", (leave_ci_red) => {
  const db = openDb(":memory:");
  const now = new Date("2026-12-25T00:00:00Z");
  const refusal = "only a root work task takes leave_ci_red";
  const review = { type: "review" as const, title: "t", purpose: "p", completion_criteria: "c" };

  expect(() => registerTask(db, { ...review, leave_ci_red }, now, ...HUMAN_WEBUI)).toThrow(refusal);
  const examinee = interviewExaminee(db, now);
  const interview = listBoard(db).find((task) => task.type === "interview")!;
  for (const { id } of [registerTask(db, review, now, ...HUMAN_WEBUI), interview, examinee]) {
    expect(() => editTask(db, getTask(db, id)!, { leave_ci_red }, now, "webui")).toThrow(refusal);
  }
});

it.each([true, false])("子は登録でも Edit でも leave_ci_red(%s)を取らない", async (leave_ci_red) => {
  t = await bootTidepool();
  const root = queueWork(t, "root");
  const child = { ...content("child"), parent_id: root.id, decompose_reason: "split" };

  const refused = await api(t.baseUrl, "POST", "/api/tasks", { ...child, leave_ci_red });
  expect([refused.status, refused.json.error]).toEqual([400, expect.stringContaining("a task with a parent takes no leave_ci_red")]);

  const registered = await api(t.baseUrl, "POST", "/api/tasks", child);
  const edited = await api(t.baseUrl, "PATCH", `/api/tasks/${registered.json.id}`, { leave_ci_red });
  expect([edited.status, edited.json.error]).toEqual([400, expect.stringContaining("a task with a parent takes no leave_ci_red")]);
});
