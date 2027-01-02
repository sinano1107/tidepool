import { expect, it } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { type EndingLog, ITEMS_TO_ANSWER, type TaskLogInput } from "../src/task-log.js";
import { assertCompletable, cancelTaskDirectly, completeTask, finishTask, getTask, logDecision, recordTaskLog, registerTask, reportCompletion, type Task, taskHistoryRows, writeNote } from "../src/tasks.js";
import { completionRow, decomposeTaskViaWorker, HUMAN_WEBUI, humanDecomposeTaskViaWebui, markPickedUp, WORK_COMPLETION } from "./harness.js";

// ADR 0551 決定5: history が運ぶ作業記録。応答への載り方は tests/history-context.test.ts、commit の題の読みは tests/commit-subjects.test.ts。

const at = new Date("2026-12-31T00:00:00.000Z");
const id = expect.any(Number);
const COMPLETED = { id, ...completionRow(WORK_COMPLETION) };

const register = (db: Db, title = "chart the harbor") => registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
const split = (db: Db, parent: Task, ...titles: string[]) =>
  decomposeTaskViaWorker(db, getTask(db, parent.id)!, { reason: "split", children: titles.map((title) => ({ title, purpose: "p", completion_criteria: "c" })) }, "deckhand", at);
/** 完了のほかの verb で終わった session。 */
const endedSession = (db: Db, task: Task, log: EndingLog) => {
  markPickedUp(db, task.id, at);
  recordTaskLog(db, getTask(db, task.id)!, log, "deckhand", at, "worker");
};
const records = (db: Db, task: Task, extra: TaskLogInput = {}) => assertCompletable(db, getTask(db, task.id)!, { ...WORK_COMPLETION, ...extra }, ITEMS_TO_ANSWER);
const complete = (db: Db, task: Task, extra: TaskLogInput = {}) => {
  markPickedUp(db, task.id, at);
  finishTask(db, getTask(db, task.id)!, records(db, task, extra), "deckhand", at, "worker");
};
const history = (db: Db, task: Task, reader?: Task) => taskHistoryRows(db, task.id, reader?.id).map(({ entry }) => entry);
const revert = (db: Db, task: Task, commit: string) =>
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "instruction_reverted", commit, paths: ["CLAUDE.md"], question_id: "q" } });

it("指摘への答えは、自分の task の次の session にも、決着した子の分として親にも、最初の指摘の文つきで届く。修理に渡した指示は繰り返さない(ADR 0557 決定3)", () => {
  const db = openDb(":memory:");
  const task = register(db);
  const [child] = split(db, task, "sound the channel");
  endedSession(db, task, { findings: [{ finding: "the key is faded", handling: "left", reason: "legible" }] });
  const first = history(db, task).find((entry) => "finding" in entry)!.id;
  const answered_finding = { id: first, finding: "the key is faded" };
  endedSession(db, child!, { finding_answers: [{ answered: first, handling: "repair", reason: "it is not legible", repair_instruction: "redraw it" }] });
  const again = history(db, child!).find((entry) => "answered_finding" in entry)!.id;
  expect(history(db, child!)).toContainEqual({ id: again, answered_finding, handling: "repair", reason: "it is not legible", repair_instruction: "redraw it" });
  appendEvent(db, { taskId: child!.id, actorId: "deckhand", origin: "worker", at, payload: { kind: "repair_filed", findings: [again] } });
  complete(db, child!);

  expect(history(db, task)).toContainEqual({ id: again, child_id: child!.id, answered_finding, handling: "repair", reason: "it is not legible" });
});

it("どの終わり方の session の作業記録も、書かれた順に1件ずつ全部の欄で並び、基づく判明は行の id で指す", () => {
  const db = openDb(":memory:");
  const task = register(db);
  endedSession(db, task, {
    facts: [{ name: "f1", fact: "the pier moved" }],
    decisions: [{ decision: "Use the low-water datum", why: "the chart does", based_on: ["f1"], rejected: [{ option: "mean", why: "drifts" }], caution: "old charts differ" }],
    findings: [{ finding: "a leak", handling: "tracked", where: "#12" }],
  });
  complete(db, task, { facts: [{ fact: "the light is out", answers: ["known_issues"] }] , nothing_to_report: WORK_COMPLETION.nothing_to_report.filter((item) => item !== "known_issues") });

  // 後ろに続くのは完了時レビューの子
  const rows = history(db, task).slice(0, 5);
  expect(rows).toEqual([
    { id, fact: "the pier moved" },
    { id, decision: "Use the low-water datum", why: "the chart does", based_on: [rows[0]!.id], rejected: [{ option: "mean", why: "drifts" }], caution: "old charts differ", children: [] },
    { id, finding: "a leak", handling: "tracked", where: "#12" },
    { id, fact: "the light is out", answers: ["known_issues"] },
    COMPLETED,
  ]);
});

it("通らなかった完了にはその印が付き、盤面が戻した指示の file はその直前の完了に付く。通らなかった session の判明と指摘も残る", () => {
  const db = openDb(":memory:");
  const task = register(db);
  markPickedUp(db, task.id, at);
  const stopped = { facts: [{ fact: "the buoy drifts" }], findings: [{ finding: "rust", handling: "left" as const, reason: "cosmetic" }] };
  reportCompletion(db, task, records(db, task, stopped), "deckhand", at, "worker");
  revert(db, task, "aaa");
  markPickedUp(db, task.id, at);
  // 起動前の線が戻したもの —— どの完了の後でもない
  revert(db, task, "bbb");
  reportCompletion(db, task, records(db, task), "deckhand", at, "worker");

  const stoppedRows = [
    { id, fact: "the buoy drifts" },
    { id, finding: "rust", handling: "left", reason: "cosmetic" },
    { ...COMPLETED, not_accepted: true, instruction_files_reverted_by_board: { commit: "aaa", paths: ["CLAUDE.md"] } },
  ];
  expect(history(db, task)).toEqual([...stoppedRows, { ...COMPLETED, not_accepted: true }]);

  markPickedUp(db, task.id, at);
  finishTask(db, getTask(db, task.id)!, records(db, task), "deckhand", at, "worker");
  expect(history(db, task).filter((entry) => !("child_outside_the_decomposition" in entry))).toEqual([...stoppedRows, { ...COMPLETED, not_accepted: true }, COMPLETED]);
});

it("決着した子の作業記録は、取りやめた子の分も含めて子の id つきで session の順に並び、決着していない子の分は並ばない", () => {
  const db = openDb(":memory:");
  const parent = register(db);
  const [done, dropped, open] = humanDecomposeTaskViaWebui(db, parent, { reason: "split", children: ["north", "south", "east"].map((title) => ({ title, purpose: "p", completion_criteria: "c" })) }, at) as [Task, Task, Task];
  endedSession(db, done, { decisions: [{ decision: "Ask about the datum", why: "two are in use" }] });
  endedSession(db, open, { facts: [{ fact: "still open" }] });
  endedSession(db, dropped, { facts: [{ fact: "the south is silted" }] });
  cancelTaskDirectly(db, getTask(db, dropped.id)!, null, at, {}, "webui");
  complete(db, done);

  const rows = history(db, parent);
  expect(rows[0]).toMatchObject({ decision: expect.any(String) });
  expect(rows.slice(-3)).toEqual([
    { id, child_id: done.id, decision: "Ask about the datum", why: "two are in use" },
    { id, child_id: dropped.id, fact: "the south is silted" },
    { ...COMPLETED, child_id: done.id },
  ]);
  expect(JSON.stringify(rows)).not.toContain("still open");
  // 兄弟が親の history で読むのも同じ行
  expect(history(db, parent, open).slice(-3)).toEqual(rows.slice(-3));
});

it("記録が指すメモの id は書いた task の session にだけ届き、親の history を読む子にも、子の記録を読む親にも届かない", () => {
  const db = openDb(":memory:");
  const parent = register(db);
  const noted = (task: Task) => {
    markPickedUp(db, task.id, at);
    const note = writeNote(db, getTask(db, task.id)!, "Which datum?", "deckhand", at, "worker");
    recordTaskLog(db, getTask(db, task.id)!, { facts: [{ fact: `${task.title} uses low water`, notes: [note] }] }, "deckhand", at, "worker");
    return note;
  };
  const note = noted(parent);
  const [first, second] = split(db, parent, "north", "south") as [Task, Task];
  noted(first);
  complete(db, first);

  const facts = (reader?: Task) => history(db, parent, reader).filter((entry) => "fact" in entry || "note" in entry);
  expect(facts()).toEqual([
    { id: note, note: "Which datum?" },
    { id, fact: "chart the harbor uses low water", notes: [note] },
    { id, child_id: first.id, fact: "north uses low water" },
  ]);
  expect(facts(second).map((entry) => "notes" in entry)).toEqual([false, false]);
});

it("commit の題は、work が自身のブランチに運んだ書き込みごとに session の記録と並び、読めなければ null になる。子の仕事を運ぶ merge と、commit の無い書き込みの行は無い", () => {
  const db = openDb(":memory:");
  const parent = register(db);
  const wrote = (task: Task, branch: Task, value: string, reason: "completion_gate" | "release" | "merge_back") =>
    appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "ref_written", workspace: "harbor", ref: `refs/heads/task/${branch.id}`, old: "old", new: value, reason } });
  const titles: Record<string, string | null> = { asked: "draft the chart", lost: null, empty: "", north: "chart the north" };
  endedSession(db, parent, { facts: [{ fact: "two datums" }] });
  wrote(parent, parent, "asked", "release");
  const [child] = split(db, parent, "north") as [Task];
  wrote(child, child, "north", "completion_gate");
  complete(db, child);
  wrote(child, parent, "merged", "merge_back");
  wrote(parent, parent, "lost", "release");
  wrote(parent, parent, "empty", "release");

  const rows = taskHistoryRows(db, parent.id, undefined, ({ new: value }) => titles[value]!).map(({ entry }) => entry);
  expect(rows.filter((entry) => !("decision" in entry))).toEqual([
    { id, fact: "two datums" },
    { id, commits: "draft the chart" },
    { id, child_id: child.id, commits: "chart the north" },
    { ...COMPLETED, child_id: child.id },
    { id, commits: null },
  ]);
});

it("人間の完了も同じ形の行になり、答えは項目の名前つきの判明で、確信度を持たない", () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  completeTask(db, task, { conclusion: "Charted.", checked: ["read it back"], answers: { choices: "none" } }, HUMAN_ACTOR_ID, at, "webui");

  expect(history(db, task).slice(0, 2)).toEqual([
    { id, fact: "none", answers: ["choices"] },
    { id, completion: "Charted.", checked: [{ check: "read it back" }], not_done: [] },
  ]);
});

it("作業記録を書かない種類の task の行は、判断の文と完了報告だけで並ぶ", () => {
  const db = openDb(":memory:");
  const review = registerTask(db, { type: "review", title: "audit", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  logDecision(db, review, "read the chart first", "auditor", at, "worker");
  finishTask(db, getTask(db, review.id)!, { completion_report: "sound" }, "auditor", at, "worker");

  expect(history(db, review)).toEqual([{ id, decision: "read the chart first", children: [] }, { id, completion: "sound" }]);
});
