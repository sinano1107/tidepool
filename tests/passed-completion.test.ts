import { expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, latestEventOfTask, passedCompletionId } from "../src/events.js";
import { listPrecedents } from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { completeReportedTask, completionOutsideHistory, evidenceHistoryRows, finishTask, getTask, registerTask, reportCompletion, type Task } from "../src/tasks.js";
import { attributedObjection, HUMAN_WEBUI, markPickedUp, QUIET_EXIT, WORKER_SPAWNED } from "./harness.js";

// ADR 0466 決定6・9: 通した完了 —— 最後の完了を出した記録の後に盤面が戻した指示の file を task の行へ写す規則と、それを付ける完了の行。盤面境界の流れ(#4350 の再現)は tests/completion-reported.test.ts。

const AT = new Date("2026-12-07T00:00:00.000Z");
const FIRST = { task_log: { completion: { conclusion: "changed the house rules", checked: [], not_done: [] } } };
const SECOND = { task_log: { completion: { conclusion: "left the house rules alone", checked: [], not_done: [] } } };
const REVERTED = { commit: "abc123", paths: ["CLAUDE.md"] };

function pickedUpWork(db: Db): Task {
  const task = registerTask(db, { type: "work", title: "tidy the docs", purpose: "p", completion_criteria: "c" }, AT, ...HUMAN_WEBUI);
  markPickedUp(db, task.id, AT, "tako");
  return getTask(db, task.id)!;
}
const report = (db: Db, task: Task, records = FIRST) => reportCompletion(db, task, records, "tako", AT, "worker");
const revert = (db: Db, task: Task) =>
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: AT, payload: { kind: "instruction_reverted", ...REVERTED, question_id: "q" } });
const passBy = (db: Db, task: Task) => completeReportedTask(db, task, {}, BOARD_ACTOR_ID, AT, "board");

it("報告の後に盤面が戻した指示の file は、完了を通すときに task の行へ写る(revert and continue)", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  report(db, task);
  revert(db, task);

  passBy(db, task);

  expect(getTask(db, task.id)).toMatchObject({ status: "done", instruction_files_reverted_by_board: REVERTED });
});

it.each([
  ["rework: 戻した後の session が報告を書いた", (db: Db, task: Task) => { report(db, task); revert(db, task); report(db, task, SECOND); passBy(db, task); }],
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
  evidenceHistoryRows(db, root.id, task.id).flatMap(({ entry }) => ("conclusion" in entry ? [entry] : []));

it("根拠の history は、報告の後に盤面が戻した指示の file を、通した完了の行にだけ付ける —— 止まっている間はどの行にも付かず、通らなかった完了の行にも付かない", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  const root = interviewOver(db, task);
  report(db, task);
  revert(db, task);

  const first = { id: expect.any(Number), ...FIRST.task_log.completion, not_accepted: true };
  expect(completionRows(db, root, task)).toEqual([first]);

  report(db, task, SECOND);
  revert(db, task);
  passBy(db, task);

  expect(completionRows(db, root, task)).toEqual([first, { id: expect.any(Number), ...SECOND.task_log.completion, instruction_files_reverted_by_board: REVERTED }]);
});

it("作業記録を書かない種類の task の根拠の行と親の欄は、通した完了報告と、その後に盤面が戻した指示の file を一緒に持つ(決定9)", () => {
  const db = openDb(":memory:");
  const review = registerTask(db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, AT, ...HUMAN_WEBUI);
  const root = interviewOver(db, review);
  reportCompletion(db, review, { completion_report: "sound" }, "auditor", AT, "worker");
  revert(db, review);
  completeReportedTask(db, review, { completion_report: "sound" }, BOARD_ACTOR_ID, AT, "board");

  expect(evidenceHistoryRows(db, root.id, review.id).map(({ entry }) => entry)).toEqual([{ id: expect.any(Number), completion: "sound", instruction_files_reverted_by_board: REVERTED }]);
  expect(completionOutsideHistory(db, getTask(db, review.id)!)).toEqual({ completion_report: "sound", instruction_files_reverted_by_board: REVERTED });
});

it("通した完了は done の task の最新の completion_reported —— 止まっている間は無く、rework の後は後の完了", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  report(db, task);

  expect(passedCompletionId(db, getTask(db, task.id)!)).toBeUndefined();

  report(db, task, SECOND);
  passBy(db, task);

  expect(passedCompletionId(db, getTask(db, task.id)!)).toBe(latestEventOfTask(db, task.id, "completion_reported")!.id);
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
    payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: spawned, output_closed: true, usage: null },
  });
  revert(db, task);
  passBy(db, task);
  return reported;
}

it("完了の門が止めた session の完了の行への異議は、meta-review の材料(list_precedents)の行に作業記録の完了を持ち、task の行の戻した指示の file は持たない(ADR 0466 決定1・9)", () => {
  const db = openDb(":memory:");
  const task = pickedUpWork(db);
  const reported = stoppedAndRevertedSession(db, task);
  attributedObjection(db, task.id, reported, AT);
  const reader = { taskId: registerMetaReview(db, "memory", AT).id, agent: "auditor" };

  const { precedents } = listPrecedents(db, reader, {}, AT);

  expect(precedents).toEqual([
    expect.objectContaining({ decision_event_id: reported, agent: "tako", task_log: [{ id: reported, ...FIRST.task_log.completion }] }),
  ]);
  expect(JSON.stringify(precedents)).not.toContain("instruction_files_reverted_by_board");
});
