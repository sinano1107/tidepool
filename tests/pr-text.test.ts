import { beforeEach, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { renderPrBody, renderPrTaskLog } from "../src/pr-text.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { assertCompletable, finishTask, getTask, recordTaskLog, reportCompletion, type Task } from "../src/tasks.js";
import { boardReaders } from "./board-term-check.js";
import { markPickedUp, WORK_COMPLETION, workCompletion } from "./harness.js";

// spec #5662「人間の完了と PR」: 盤面が作業記録から組む PR の文。GitHub に出す加工と、どの task を載せるかは tests/landing-pr-*.test.ts が見る。

const at = new Date("2026-12-31T00:00:00.000Z");
let db: Db;
let task: Task;
beforeEach(() => {
  db = openDb(":memory:");
  task = new Map(boardReaders(db, at)).get("work")!;
});

const current = () => getTask(db, task.id)!;
const checkedLog = (log: object) => assertCompletable(db, current(), { ...WORK_COMPLETION, ...log }, ITEMS_TO_ANSWER);
const pass = (log: object = {}) => finishTask(db, current(), checkedLog(log), "deckhand", at, "worker");

it("結論を先頭に、できていないこと・確かめたこと・決定・指摘を並べ、判明は決定が基づくものだけを決定の下に載せる", () => {
  pass({
    completion: { conclusion: "The harbour is charted.", checked: [{ check: "read it back", confidence: "medium" }], not_done: ["the north basin"], answers: ["verification"] },
    facts: [{ name: "f1", fact: "the pier moved" }, { fact: "the light is out" }],
    decisions: [
      { decision: "Use the low-water datum", why: "the old chart does", based_on: ["f1"], rejected: [{ option: "the mean", why: "it drifts" }], caution: "depths read lower" },
      { decision: "Keep the scale", why: "readers know it" },
    ],
    findings: [
      { finding: "the buoy is adrift", handling: "tracked", where: "docs/buoys.md" },
      { finding: "the rust", handling: "not_a_problem", reason: "it is paint" },
    ],
  });

  expect(renderPrTaskLog(db, current())).toBe(
    "## Conclusion\n\nThe harbour is charted.\n\n" +
      "## Not done\n\n- the north basin\n\n" +
      "## Checked\n\n- read it back (confidence: medium)\n\n" +
      "## Decisions\n\n" +
      "- Use the low-water datum\n  - Why: the old chart does\n  - Based on: the pier moved\n  - Rejected: the mean (it drifts)\n  - Caution: depths read lower\n" +
      "- Keep the scale\n  - Why: readers know it\n\n" +
      "## Findings\n\n" +
      "- the buoy is adrift\n  - Handling: tracked\n  - Where: docs/buoys.md\n" +
      "- the rust\n  - Handling: not a problem\n  - Reason: it is paint",
  );
});

it("完了せずに終わった session の指摘も書いた順に載り、修理への指示とメモは載らない", () => {
  for (const finding of ["the pier leaks", "the pier still leaks"]) {
    markPickedUp(db, task.id, at);
    appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "worker", payload: { kind: "note_written", body: "secret note" }, at });
    recordTaskLog(db, task, { findings: [{ finding, handling: "repair", repair_instruction: "secret instruction" }] }, "deckhand", at, "worker");
  }
  markPickedUp(db, task.id, at);
  pass({ findings: [{ finding: "the pier holds", handling: "fixed", reason: "the seam is closed" }] });

  expect(renderPrTaskLog(db, current())).toBe(
    "## Conclusion\n\ndone as specified\n\n## Checked\n\n- checked against the completion criteria (confidence: high)\n\n" +
      "## Findings\n\n" +
      "- the pier leaks\n  - Handling: repair\n- the pier still leaks\n  - Handling: repair\n- the pier holds\n  - Handling: fixed\n  - Reason: the seam is closed",
  );
});

it("指摘への答えは、元の指摘の文・扱い・理由・追う先を、指摘の後に並べる(ADR 0557 決定3)", () => {
  recordTaskLog(db, task, { findings: [{ finding: "the pier leaks", handling: "repair", repair_instruction: "secret instruction" }] }, "deckhand", at, "worker");
  const answered = listEvents(db, task.id).find(({ kind }) => kind === "finding_recorded")!.id;
  markPickedUp(db, task.id, at);
  recordTaskLog(db, task, { finding_answers: [{ answered, handling: "repair", reason: "the seam still opens", repair_instruction: "secret instruction" }] }, "deckhand", at, "worker");
  markPickedUp(db, task.id, at);
  recordTaskLog(db, task, { finding_answers: [{ answered, handling: "tracked", where: "docs/pier.md" }] }, "deckhand", at, "worker");

  expect(renderPrTaskLog(db, current())).toBe(
    "## Findings\n\n- the pier leaks\n  - Handling: repair\n\n" +
      "## Answers to findings\n\n" +
      "- the pier leaks\n  - Handling: repair\n  - Reason: the seam still opens\n" +
      "- the pier leaks\n  - Handling: tracked\n  - Where: docs/pier.md",
  );
});

it("通らなかった完了の決定と指摘は、そう付けて載せ、その結論は載せない", () => {
  markPickedUp(db, task.id, at);
  recordTaskLog(db, task, { decisions: [{ decision: "Asked first", why: "w" }] }, "deckhand", at, "worker");
  markPickedUp(db, task.id, at);
  const refused = { ...workCompletion("Refused", "c"), decisions: [{ decision: "Stopped", why: "w" }], findings: [{ finding: "leak", handling: "left", reason: "small" }] };
  reportCompletion(db, task, checkedLog(refused), "deckhand", at, "worker");
  markPickedUp(db, task.id, at);
  pass({ decisions: [{ decision: "Passed", why: "w" }] });

  const text = renderPrTaskLog(db, current());
  expect(text).toContain(
    "## Decisions\n\n- Asked first\n  - Why: w\n- Stopped (from a completion that was not accepted)\n  - Why: w\n- Passed\n  - Why: w\n\n" +
      "## Findings\n\n- leak (from a completion that was not accepted)\n  - Handling: left\n  - Reason: small",
  );
  expect(text).not.toContain("Refused");
});

const REVERTED = "## Instruction files reverted by the board\n\n- CLAUDE.md\n- docs/CLAUDE.md\n\nCommit abc123";

it("報告の後に盤面が戻した指示の file の節は、組んだ文では結論の直後に、根が書いた PR 本文ではその後ろに載る(ADR 0453 決定6 / ADR 0466 決定9)", () => {
  pass();
  const reverted = { ...current(), instruction_files_reverted_by_board: { commit: "abc123", paths: ["CLAUDE.md", "docs/CLAUDE.md"] } };

  expect(renderPrBody(db, reverted)).toContain(`## Conclusion\n\ndone as specified\n\n${REVERTED}\n\n## Checked`);
  expect(renderPrBody(db, { ...reverted, pr_body: "Summary." })).toBe(`Summary.\n\n${REVERTED}`);
  expect(renderPrBody(db, { ...current(), pr_body: "Summary." })).toBe("Summary.");
});
