import { expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, latestEventOfTask } from "../src/events.js";
import { listPrecedents } from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { completeReportedTask, evidenceHistoryRows, finishTask, getTask, registerTask, reportCompletion, type Task } from "../src/tasks.js";
import { listLog } from "../src/triage.js";
import { attributedObjection, HUMAN_WEBUI, markPickedUp, QUIET_EXIT, WORKER_SPAWNED } from "./harness.js";

// ADR 0466 決定6・9: task の行が持つ通した完了 —— 最後の完了を出した記録の後に盤面が戻した指示の file を写す規則と、task の行の通した完了を
// 付ける完了の行。盤面境界の流れ(#4350 の再現)は tests/completion-reported.test.ts。

const AT = new Date("2026-12-07T00:00:00.000Z");
const FIRST = { completion_report: "changed the house rules", tree_context: [{ name: "verification", title: "Verification", text: "first session" }] };
const SECOND = { completion_report: "left the house rules alone", tree_context: [{ name: "verification", title: "Verification", text: "second session" }] };
const REVERTED = { commit: "abc123", paths: ["CLAUDE.md"] };

function pickedUpWork(db: Db): Task {
  const task = registerTask(db, { type: "work", title: "tidy the docs", purpose: "p", completion_criteria: "c" }, AT, ...HUMAN_WEBUI);
  markPickedUp(db, task.id, AT, "tako");
  return getTask(db, task.id)!;
}
const report = (db: Db, task: Task, records = FIRST) => reportCompletion(db, task, records, "tako", AT, "worker");
const revert = (db: Db, task: Task) =>
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: AT, payload: { kind: "instruction_reverted", ...REVERTED, question_id: "q" } });
const passBy = (db: Db, task: Task, records = FIRST) => completeReportedTask(db, task, records, BOARD_ACTOR_ID, AT, "board");

it("報告の後に盤面が戻した指示の file は、完了を通すときに task の行へ写る(revert and continue)", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  report(db, task);
  revert(db, task);

  passBy(db, task);

  expect(getTask(db, task.id)).toMatchObject({ status: "done", completion_report: FIRST.completion_report, instruction_files_reverted_by_board: REVERTED });
});

it.each([
  ["rework: 戻した後の session が報告を書いた", (db: Db, task: Task) => { report(db, task); revert(db, task); report(db, task, SECOND); passBy(db, task, SECOND); }],
  ["spawn の線: 報告の前に戻した", (db: Db, task: Task) => { revert(db, task); finishTask(db, task, SECOND, "tako", AT, "worker"); }],
  ["戻すものが無く commit を作らなかった", (db: Db, task: Task) => { report(db, task); passBy(db, task); }],
])("報告の後に戻していなければ task の行に戻した指示の file は写らない —— %s", (_, steps) => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);

  steps(db, task);

  expect(getTask(db, task.id)).toMatchObject({ status: "done", instruction_files_reverted_by_board: null });
});

/** 根拠の task を持つ Interview の root。 */
function interviewOver(db: Db, evidence: Task): Task {
  return registerTask(
    db,
    { type: "interview", title: "interview", hypothesis: "h", tier: "standard", evidence_task_ids: [evidence.id], interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }] as never },
    AT,
    ...HUMAN_WEBUI,
  );
}

const completionRows = (db: Db, root: Task, task: Task) =>
  evidenceHistoryRows(db, root.id, task.id).flatMap(({ entry }) => ("completion" in entry ? [entry] : []));

it("根拠の history は task の行の通した完了を、task の行が持つ報告の完了の行にだけ付ける —— 止まっている間はどの行にも付かず、rework の前の報告の行にも付かない", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  const root = interviewOver(db, task);
  report(db, task);
  revert(db, task);

  expect(completionRows(db, root, task)).toEqual([{ id: expect.any(Number), completion: FIRST.completion_report }]);

  report(db, task, SECOND);
  passBy(db, task, SECOND);

  expect(completionRows(db, root, task)).toEqual([
    { id: expect.any(Number), completion: FIRST.completion_report },
    { id: expect.any(Number), completion: SECOND.completion_report, tree_context: "## Verification\n\nsecond session" },
  ]);
});

it("流し読みの完了の行は、task の行が持つ報告の行だけが passed_completion —— 止まっている間と rework の前の報告の行は違う", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  const passed = () => listLog(db).filter((e) => e.kind === "completion_reported").map((e) => e.passed_completion);
  report(db, task);

  expect(passed()).toEqual([false]);

  report(db, task, SECOND);
  passBy(db, task, SECOND);

  expect(passed()).toEqual([false, true]);
});

/** 完了の門が止めた session: spawn の窓の中で完了を出し、exit の後に盤面が戻して完了を通す。返すのは完了を出した記録の id。 */
function stoppedAndRevertedSession(db: Db, task: Task): number {
  const spawned = appendEvent(db, { taskId: task.id, actorId: "tako", origin: "board", at: AT, payload: WORKER_SPAWNED });
  report(db, task);
  const reported = latestEventOfTask(db, task.id, "completion_reported")!.id;
  appendEvent(db, {
    taskId: task.id,
    actorId: "tako",
    origin: "board",
    at: AT,
    payload: { kind: "worker_exited", advisor: null, model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: spawned, output_closed: true, usage: null },
  });
  revert(db, task);
  passBy(db, task);
  return reported;
}

it("完了の門が止めた session の完了の行への異議は、meta-review の材料(list_precedents)の行に完了報告を持ち、task の行の戻した指示の file は持たない(ADR 0466 決定1・9)", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  const reported = stoppedAndRevertedSession(db, task);
  attributedObjection(db, task.id, reported, AT);
  const reader = { taskId: registerMetaReview(db, "memory", AT).id, agent: "auditor" };

  const { precedents } = listPrecedents(db, reader, {}, AT);

  expect(precedents).toEqual([
    expect.objectContaining({ decision_event_id: reported, agent: "tako", completed: { completion_report: FIRST.completion_report, tree_context_present: true } }),
  ]);
  expect(JSON.stringify(precedents)).not.toContain("instruction_files_reverted_by_board");
});
