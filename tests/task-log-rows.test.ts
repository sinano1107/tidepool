import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { describeRows, rowText, taskLogRows, withoutNotes } from "../src/task-log-rows.js";
import { getTask, logDecision, recordTaskLog, reportCompletion } from "../src/tasks.js";
import { markPickedUp, writerTask } from "./harness.js";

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
  reportCompletion(db, task, { completion_report: "bridge", tree_context: null, task_log }, "deckhand", AT, "worker");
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
