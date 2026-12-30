import { expect, it } from "vitest";
import { passedCompletionView } from "../src/completion-records.js";
import { openDb } from "../src/db.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { bridgedCompletion, decisionLine, withBridgedDecisions } from "../src/task-log-bridge.js";
import { assertCompletable, completeTask, finishTask, getTask, recordTaskLog, reportCompletion, taskHistoryRows } from "../src/tasks.js";
import { boardReaders } from "./board-term-check.js";
import { decomposeTaskViaWorker, markPickedUp, WORK_COMPLETION } from "./harness.js";

// BRIDGE(#5682): まだ移っていない読み手へ、作業記録から描く文。#5682 が file ごと消す。

it("決定は、理由・退けた案・注意まで1行になる", () => {
  expect(decisionLine({ decision: "Use the low-water datum", why: "the chart does." })).toBe("Use the low-water datum. Why: the chart does.");
  expect(decisionLine({ decision: "d", why: "w", rejected: [{ option: "mean", why: "drifts" }, { option: "high", why: "unsafe" }], caution: "Old charts differ" })).toBe(
    "d. Why: w. Rejected: mean (drifts). Rejected: high (unsafe). Caution: Old charts differ.",
  );
});

it("完了は結論が完了報告に、ほかは種類ごとの欄になり、空の種類と決定と「該当なし」は出ない", () => {
  const completion = { conclusion: "Charted.", checked: [{ check: "read it back", confidence: "medium" as const }], not_done: [] };
  expect(bridgedCompletion({ completion, decisions: [{ decision: "d", why: "w" }], nothing_to_report: ["dead_ends"] })).toEqual({
    completion_report: "Charted.",
    tree_context: [{ name: "checked", title: "Checked", text: "- read it back (confidence: medium)" }],
  });
  expect(bridgedCompletion({
    completion: { ...completion, checked: [], not_done: ["the north basin"] },
    facts: [{ fact: "the pier moved" }],
    findings: [{ finding: "leak", handling: "tracked", where: "#12" }, { finding: "rust", handling: "left", reason: "cosmetic" }],
  }).tree_context).toEqual([
    { name: "not_done", title: "Not done", text: "- the north basin" },
    { name: "facts", title: "Facts", text: "- the pier moved" },
    { name: "findings", title: "Findings", text: "- leak (tracked: #12)\n- rust (left: cosmetic)" },
  ]);
  expect(bridgedCompletion({ completion: { ...completion, checked: [] } }).tree_context).toBeNull();
});

it("親が読む子の成果には決定も載り、その task 自身の history では決定は1行として1度だけ載る", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-12-30T00:00:00.000Z");
  const parent = new Map(boardReaders(db, at)).get("work")!;
  const [child] = decomposeTaskViaWorker(db, parent, { reason: "split", children: [{ title: "slice", purpose: "p", completion_criteria: "c" }] }, "deckhand", at);
  completeTask(db, getTask(db, child!.id)!, { ...WORK_COMPLETION, decisions: [{ decision: "Use the low-water datum", why: "the chart does" }] }, "deckhand", at, "worker");

  const line = "Use the low-water datum. Why: the chart does.";
  expect(JSON.stringify(taskHistoryRows(db, parent.id)).split(line)).toHaveLength(2);
  expect(taskHistoryRows(db, child!.id).map(({ entry }) => entry)).toEqual([
    { id: expect.any(Number), decision: line, children: [] },
    { id: expect.any(Number), completion: WORK_COMPLETION.completion.conclusion },
  ]);
});

it("通らなかった完了の決定は残し、通らなかったと付ける", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-12-30T00:00:00.000Z");
  const parent = new Map(boardReaders(db, at)).get("work")!;
  const [child] = decomposeTaskViaWorker(db, parent, { reason: "split", children: [{ title: "slice", purpose: "p", completion_criteria: "c" }] }, "deckhand", at);
  const completion = (decision: string) => assertCompletable(db, getTask(db, child!.id)!, { ...WORK_COMPLETION, decisions: [{ decision, why: "w" }] }, ITEMS_TO_ANSWER);
  reportCompletion(db, child!, completion("Stopped"), "deckhand", at, "worker");
  finishTask(db, getTask(db, child!.id)!, completion("Passed"), "deckhand", at, "worker");

  const { tree_context } = passedCompletionView(withBridgedDecisions(db, getTask(db, child!.id)!));
  expect(tree_context).toContain("## Decisions\n\n- Stopped. Why: w. (From a completion that was not accepted.)\n- Passed. Why: w.");
  expect(tree_context!.match(/not accepted/g)).toHaveLength(1);
});

it("質問や分解で終わった session の決定は、後の session の完了が通らなくても、通らなかった完了のものとは言わない", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-12-30T00:00:00.000Z");
  const task = new Map(boardReaders(db, at)).get("work")!;
  const completion = () => assertCompletable(db, getTask(db, task.id)!, WORK_COMPLETION, ITEMS_TO_ANSWER);
  recordTaskLog(db, task, { decisions: [{ decision: "Asked first", why: "w" }] }, "deckhand", at, "worker");
  markPickedUp(db, task.id, at);
  reportCompletion(db, task, completion(), "deckhand", at, "worker");
  markPickedUp(db, task.id, at);
  reportCompletion(db, task, completion(), "deckhand", at, "worker");

  expect(passedCompletionView(withBridgedDecisions(db, getTask(db, task.id)!)).tree_context).toBe("## Decisions\n\n- Asked first. Why: w.");
});
