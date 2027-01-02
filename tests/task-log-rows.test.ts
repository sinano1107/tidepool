import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { describeRows, type LogRow, rowText, taskLogRows, withoutNotes } from "../src/task-log-rows.js";
import { finishTask, getTask, logDecision, recordTaskLog, registerTask, reportCompletion } from "../src/tasks.js";
import { HUMAN_WEBUI, markPickedUp, writerTask } from "./harness.js";

const AT = new Date("2026-12-31T00:00:00.000Z");
const REJECTED = [{ option: "Vendoring", why: "It doubles the tree." }];
const COMPLETION = { conclusion: "The build is green on 1.9.", checked: [{ check: "npm test passed.", confidence: "high" as const }], not_done: ["The 2.x upgrade."] };

function writtenLog(db: Db) {
  const task = getTask(db, writerTask(db))!;
  markPickedUp(db, task.id, AT);
  const note = appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "worker", payload: { kind: "note_written", body: "Is 2.x reachable?" }, at: AT });
  const task_log = {
    facts: [{ name: "f1", fact: "The mirror has no 2.x tag." }],
    decisions: [{ decision: "Pinned 1.9.", why: "2.x cannot be fetched.", based_on: ["f1"], rejected: REJECTED, caution: "The task asked for 2.x.", notes: [note] }],
    findings: [{ finding: "The README names 2.x.", handling: "tracked" as const, where: "TODO.md" }],
    completion: COMPLETION,
    nothing_to_report: ["dead_ends"],
  };
  finishTask(db, task, { task_log }, "deckhand", AT, "worker");
  return { task, note };
}

it("a reader gets each record of the task log with its own fields, in the order written, and a one-line row as its line", () => {
  const db = openDb(":memory:");
  const { task, note } = writtenLog(db);
  logDecision(db, task, "kept the flag", "deckhand", AT, "worker");
  const [fact, decision, finding, completion, last] = taskLogRows(db, task.id);
  const id = expect.any(Number);
  expect(fact).toEqual({ id, fact: "The mirror has no 2.x tag." });
  expect(decision).toEqual({ id, decision: "Pinned 1.9.", why: "2.x cannot be fetched.", based_on: [fact!.id], rejected: REJECTED, caution: "The task asked for 2.x.", notes: [note] });
  expect(finding).toEqual({ id, finding: "The README names 2.x.", handling: "tracked", where: "TODO.md" });
  // 「該当なし」は「worker は書かなかった」なので、行に載せない(ADR 0551 決定4)
  expect(completion).toEqual({ id, ...COMPLETION });
  expect(last).toEqual({ id, line: "kept the flag" });
  expect(taskLogRows(db, task.id, decision!.id)).toEqual([fact]);
  expect(withoutNotes([decision!])[0]).not.toHaveProperty("notes");
});

it("a completion of a kind of task that writes no task log reads as one line, and says when it reported nothing", () => {
  const db = openDb(":memory:");
  const review = registerTask(db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, AT, ...HUMAN_WEBUI);
  const id = expect.any(Number);
  for (const [completion_report, line] of [["sound", "completion report: sound"], [null, "completion report: (no outcome recorded)"]] as const) {
    reportCompletion(db, review, { completion_report }, "auditor", AT, "worker");
    expect(taskLogRows(db, review.id).at(-1)).toEqual({ id, line });
  }
});

it("a record reads as labelled text that holds every field but the ids", () => {
  const db = openDb(":memory:");
  const { task } = writtenLog(db);
  expect(taskLogRows(db, task.id).map(rowText)).toEqual([
    "Fact: The mirror has no 2.x tag.",
    "Decision: Pinned 1.9.\nWhy: 2.x cannot be fetched.\nRejected: Vendoring — It doubles the tree.\nCaution: The task asked for 2.x.",
    "Finding (tracked): The README names 2.x.\nWhere: TODO.md",
    "Completion: The build is green on 1.9.\nChecked: npm test passed. (confidence: high)\nNot done: The 2.x upgrade.",
  ]);
  recordTaskLog(db, task, { findings: [{ finding: "f", handling: "repair", repair_instruction: "Fix x.ts." }] }, "deckhand", AT, "worker");
  expect(rowText(taskLogRows(db, task.id).at(-1)!)).toBe("Finding (repair): f\nRepair instruction: Fix x.ts.");
});

it("an answer to a finding comes with the first finding's id and text, also when it answers an earlier answer, and reads as text that holds them (ADR 0557 決定3)", () => {
  const db = openDb(":memory:");
  const task = getTask(db, writerTask(db))!;
  recordTaskLog(db, task, { findings: [{ finding: "Tabs are dropped.", handling: "repair", repair_instruction: "Fix x.ts." }] }, "deckhand", AT, "worker");
  const first = taskLogRows(db, task.id)[0]!.id;
  recordTaskLog(db, task, { finding_answers: [{ answered: first, handling: "repair", reason: "Quoted tabs still are.", repair_instruction: "Fix y.ts." }] }, "deckhand", AT, "worker");
  const again = taskLogRows(db, task.id)[1]!.id;
  recordTaskLog(db, task, { finding_answers: [{ answered: again, handling: "tracked", where: "#12", notes: [7] }] }, "deckhand", AT, "worker");

  const answered_finding = { id: first, finding: "Tabs are dropped." };
  const rows = taskLogRows(db, task.id).slice(1);
  expect(rows).toEqual([
    { id: again, answered_finding, handling: "repair", reason: "Quoted tabs still are.", repair_instruction: "Fix y.ts." },
    { id: expect.any(Number), answered_finding, handling: "tracked", where: "#12", notes: [7] },
  ]);
  expect(rows.map(rowText)).toEqual([
    "Answer (repair) to the finding: Tabs are dropped.\nReason: Quoted tabs still are.\nRepair instruction: Fix y.ts.",
    "Answer (tracked) to the finding: Tabs are dropped.\nWhere: #12",
  ]);
  const described = describeRows(rows);
  expect(described).toContain("answered_finding is");
  expect(described).toContain("handling is");
  expect(described).not.toContain("finding is a problem found");
});

it("the description of the rows explains only the kinds the input holds, and that what a log leaves out may still have happened", () => {
  expect(describeRows("any")).toContain("notes names by id");
  expect(describeRows("without_notes")).not.toContain("notes");
  const line = describeRows([{ id: 3, line: "kept the flag" }]);
  expect(line).toContain("entry 3 means the row whose id is 3");
  expect(line).not.toContain("handling");
  expect(line).not.toContain("it was not written down");
  const finding = describeRows([{ id: 3, finding: "f", handling: "left", reason: "r" }]);
  expect(finding).toContain("handling");
  expect(finding).not.toContain("A row's line");
  expect(finding).toContain("it was not written down, which does not mean that it did not happen");
});

it("an optional field of a record is explained only when a row holds it, and always before the rows are known", () => {
  const decision = { id: 3, decision: "d", why: "w" };
  const finding = { id: 4, finding: "f", handling: "left" as const };
  const bare = describeRows([decision, finding]);
  const OPTIONAL: Array<[meaning: string, row: LogRow]> = [
    ["based_on names", { ...decision, based_on: [1] }],
    ["rejected lists", { ...decision, rejected: REJECTED }],
    ["caution is", { ...decision, caution: "c" }],
    ["amends names", { ...decision, amends: 1 }],
    ["where is", { ...finding, where: "TODO.md" }],
    ["reason says", { ...finding, reason: "r" }],
    ["repair_instruction tells", { ...finding, repair_instruction: "Fix x.ts." }],
  ];
  for (const [meaning, row] of OPTIONAL) {
    expect(bare).not.toContain(meaning);
    expect(describeRows([decision, finding, row])).toContain(meaning);
    expect(describeRows("without_notes")).toContain(meaning);
  }
});

it("a completion the board did not let through is marked, and the one that completed the task is not", () => {
  const db = openDb(":memory:");
  const task = getTask(db, writerTask(db))!;
  markPickedUp(db, task.id, AT);
  const records = { task_log: { completion: COMPLETION } };
  const marks = () => taskLogRows(db, task.id).map((row) => "not_accepted" in row);
  reportCompletion(db, task, records, "deckhand", AT, "worker");
  expect(marks()).toEqual([true]);
  finishTask(db, task, records, "deckhand", AT, "worker");
  expect(marks()).toEqual([true, false]);
});
