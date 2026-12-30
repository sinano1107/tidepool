import { expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import type { TaskLogVerb } from "../src/task-log.js";
import { completeTask, continueDecomposition, declarePremiseBreach, escalateTask, getTask, listChildren, logDecision, recordResolverHandoff, redecompose, registerFailureQuestion, registerTask, reportCompletion, returnToQueue, type Task, writeNote } from "../src/tasks.js";
import { boardReaders } from "./board-term-check.js";
import { decomposeTaskViaWorker, HUMAN_WEBUI, markPickedUp, WORK_COMPLETION } from "./harness.js";

// 失敗の質問が、終える verb の1回目だけで終わった session をどう言うか(spec #5662「session を終える verb」)。盤面の再起動をまたぐことは tests/task-log-boundary.test.ts。

const at = new Date("2026-12-30T00:00:00.000Z");
const SAID = "The session had made the first call of complete_task, which returns its notes and the items to answer, but no second call was accepted, so no task log was recorded.";
const spec = (title: string) => ({ title, purpose: "p", completion_criteria: "c" });
const work = (db: Db, title: string) => registerTask(db, { type: "work", ...spec(title), assignee: "deckhand" }, at, ...HUMAN_WEBUI);
const firstCall = (db: Db, task: Pick<Task, "id">, verb: TaskLogVerb = "complete_task") =>
  appendEvent(db, { taskId: task.id, actorId: "tidepool", origin: "board", payload: { kind: "items_to_answer_returned", verb }, at });
/** 拾われて、終える verb の1回目を済ませた work。 */
function afterFirstCall(db = openDb(":memory:"), task = work(db, "chart the shoals"), verb?: TaskLogVerb) {
  markPickedUp(db, task.id, at);
  firstCall(db, task, verb);
  return { db, task: getTask(db, task.id)! };
}
/** 今ここで立てた失敗の質問の本文。 */
function failed(db: Db, task: Pick<Task, "id">): string {
  registerFailureQuestion(db, getTask(db, task.id)!, "it failed", "The reason.", at);
  return listChildren(db, task.id).filter(({ title }) => title === "it failed").at(-1)!.purpose;
}

it.each([[0, "It wrote no notes."], [1, "It left 1 note, which the task's next session reads."], [2, "It left 2 notes, which the task's next session reads."]])(
  "2回目を受け取られずに終わった session を、メモの数(%i)と一緒に言う",
  (count, notes) => {
    const db = openDb(":memory:");
    const task = work(db, "chart the shoals");
    markPickedUp(db, task.id, at);
    for (let i = 0; i < count; i++) writeNote(db, task, `note ${i}`, "deckhand", at, "worker");
    firstCall(db, task);
    expect(failed(db, task)).toContain(`The reason.\n\n${SAID} ${notes}\n\n`);
  },
);

it("1回目を呼んだ verb を名指す", () => {
  const { db, task } = afterFirstCall(undefined, undefined, "escalate");
  expect(failed(db, task)).toContain(SAID.replace("complete_task", "escalate"));
});

it("1回目を済ませていない session と、前の session の1回目は言わない", () => {
  const { db, task } = afterFirstCall();
  markPickedUp(db, task.id, at);
  expect(failed(db, task)).not.toContain("first call");
});

it("途中の log_decision と使用量の上限による中断は session を終える verb ではない —— 中断の後始末の中でも、その後でも言う", () => {
  const { db, task } = afterFirstCall();
  logDecision(db, task, "use the low-water datum", "deckhand", at, "worker");
  returnToQueue(db, task, { kind: "cap_interrupted" }, at);
  db.prepare("UPDATE tasks SET teardown_started_at = ? WHERE id = ?").run(at.toISOString(), task.id); // setup(ADR 0107 決定4)
  expect(failed(db, task)).toContain(SAID);
  db.prepare("UPDATE tasks SET teardown_started_at = NULL WHERE id = ?").run(task.id);
  expect(failed(db, task)).toContain(SAID);
});

/** 分解済みの親と、その子 A。 */
function split(db: Db) {
  const parent = work(db, "parent");
  const [child] = decomposeTaskViaWorker(db, parent, { reason: "split", children: [spec("A")] }, "deckhand", at);
  return { parent, child: child! };
}
const breached = (db: Db) => {
  const { parent, child } = split(db);
  declarePremiseBreach(db, child, "module M is broken", "deckhand", at, "worker");
  return parent;
};

it.each<[string, (db: Db) => Task, (db: Db, task: Task) => unknown]>([
  ["complete_task", (db) => work(db, "t"), (db, task) => completeTask(db, task, WORK_COMPLETION, "deckhand", at, "worker")],
  ["指示の承認を待つ complete_task", (db) => work(db, "t"), (db, task) => reportCompletion(db, task, { completion_report: "done", tree_context: null }, "deckhand", at, "worker")],
  ["escalate", (db) => work(db, "t"), (db, task) => escalateTask(db, task, { context: "c", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] }, "deckhand", at, "worker")],
  ["decompose", (db) => work(db, "t"), (db, task) => decomposeTaskViaWorker(db, task, { reason: "r", children: [spec("A")] }, "deckhand", at)],
  ["子が全部承認待ちの decompose", (db) => work(db, "t"), (db, task) => expect(decomposeTaskViaWorker(db, task, { reason: "r", children: [{ ...spec("A"), assignee: HUMAN_ACTOR_ID }] }, "deckhand", at, { authority: { assignable_to: [] } })).toEqual([])],
  ["declare_premise_breach", (db) => split(db).child, (db, task) => declarePremiseBreach(db, task, "module M is broken", "deckhand", at, "worker")],
  ["continue_decomposition", breached, (db, task) => continueDecomposition(db, task, "M is fine", "deckhand", at, "worker")],
  ["redecompose", breached, (db, task) => redecompose(db, task, { reason: "replan", children: [spec("B")] }, "deckhand", at, undefined, undefined, "worker", {})],
  ["hand_conflict_to_human", (db) => new Map(boardReaders(db, at)).get("conflict resolver")!, (db, task) => recordResolverHandoff(db, task.id, work(db, "question").id, "a".repeat(40), "deckhand", at)],
])("%s で終わった session のことは、後始末の後も次の pickup まで言わない", (_verb, make, end) => {
  const db = openDb(":memory:");
  const { task } = afterFirstCall(db, make(db));
  end(db, task);
  expect(failed(db, task)).not.toContain("first call");
});
