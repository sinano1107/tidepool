import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { resolveBoardPlaces } from "../src/board-home.js";
import { openDb } from "../src/db.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { appendEvent, listEvents } from "../src/events.js";
import { completeTask, getTask, listChildren, registerTask } from "../src/tasks.js";
import { bootTidepool, bridgedTreeContext, callAsTask, HOUR, HUMAN_WEBUI, quarantineTestAgent, registerWork, type Tidepool, WORK_COMPLETION, workCompletion } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("work を完了すると slot が空いて次の task を拾い、完了の記録は盤面を閉じた後も残る", async () => {
  t = await bootTidepool();
  quarantineTestAgent(t.db, DEFAULT_AUDITOR_NAME); // its review would take the slot first (ADR 0524 決定1)
  const [first, second] = [await registerWork(t, "wire the moisture sensor"), await registerWork(t, "calibrate the sensor")];
  await t.clock.advance(HOUR);

  const ok = await callAsTask(t, first.id, "complete_task", workCompletion("The dashboard shows the live reading.", "Compared the dashboard to the manual probe."));
  expect(ok.isError ?? false, JSON.stringify(ok.content)).toBe(false);
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([first.id, second.id]);

  await t.stopServer();
  const db = openDb(resolveBoardPlaces({ TIDEPOOL_HOME: t.dir }).dbPath);
  try {
    expect(getTask(db, first.id)).toMatchObject({
      status: "done",
      completion_report: "The dashboard shows the live reading.",
      tree_context: bridgedTreeContext("Compared the dashboard to the manual probe."),
    });
  } finally {
    db.close();
  }
});

// ADR 0466 決定1・2: 完了を出した記録は完了報告と木の文脈を持ち、task が完了した記録は状態の側だけを持つ。普段の完了は両方を続けて書く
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
      completion_report: WORK_COMPLETION.completion.conclusion,
      tree_context: bridgedTreeContext(WORK_COMPLETION.completion.checked[0]!.check),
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
