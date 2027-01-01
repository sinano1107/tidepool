import { expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { HumanTaskLogInput } from "../src/completion-records.js";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { listEvents } from "../src/events.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { assertCompletable, completeTask, completionOutsideHistory, finishTask, getTask, registerTask, taskHistoryRows } from "../src/tasks.js";
import { HUMAN_WEBUI, recordTaskBranchCreated } from "./harness.js";

// 人間の完了が書く作業記録(ADR 0551 帰結 / spec #5662「人間の完了と PR」)。2つの扉の写像は tests/complete-human-task-endpoint.test.ts。

const at = new Date("2026-12-30T00:00:00.000Z");

const LONG = "x".repeat(201);

/** 人間が担当する task を1つ置いた盤面。 */
function board({ type = "work" as "work" | "review", branch = false } = {}) {
  const db = openDb(":memory:");
  const task = registerTask(db, { type, title: "chart the reef", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  if (branch) recordTaskBranchCreated(db, task.id);
  const check = (input: HumanTaskLogInput) => assertCompletable(db, getTask(db, task.id)!, input, ITEMS_TO_ANSWER);
  return { db, task, check };
}

it.each<[string, Parameters<typeof board>[0], HumanTaskLogInput, string | undefined]>([
  ["ブランチの無い work は結論だけで足りる", {}, { conclusion: "charted" }, undefined],
  ["work 以外も結論だけで足りる", { type: "review" }, { conclusion: "looks right" }, undefined],
  ["結論はブランチの無い task でも要る", {}, {}, "completion requires: conclusion"],
  ["work 以外でも結論が要る", { type: "review" }, { conclusion: " \n" }, "completion requires: conclusion"],
  ["ブランチを持つ task は確かめたことも足りる", { branch: true }, { conclusion: "charted", checked: ["read it back"] }, undefined],
  ["200字の上限はどの欄にも掛からない", { branch: true }, { conclusion: LONG, checked: [LONG], not_done: [LONG], answers: { dead_ends: LONG } }, undefined],
  ["空の項目は拒まない", {}, { conclusion: "charted", answers: { dead_ends: "" } }, undefined],
  ["宣言に無い項目は、欠けた欄と一緒に名前で拒む", {}, { answers: { tides: "" } },
    'answers: "tides" is not an item of this task; the items are verification, dead_ends, assumptions, constraints, choices, known_issues, left_out; completion requires: conclusion'],
  ["ブランチを持つ task の欠けは1度に全部名指し、空白だけの項目は確かめたことに数えない", { branch: true }, { checked: [" "] }, "completion requires: conclusion, checked"],
])("人間の完了の検査: %s", (_case, on, input, refusal) => {
  const { check } = board(on);
  if (refusal === undefined) expect(() => check(input)).not.toThrow();
  else expect(() => check(input)).toThrow(new DomainError(refusal));
});

it("答えた項目は項目を名指す判明1件ずつになり、完了を出した記録が最後に来る。確信度は書かず、空の項目は残らない", () => {
  const { db, task, check } = board();
  const answers = { choices: "the low-water datum", dead_ends: " ", verification: "read it back" };
  finishTask(db, task, check({ conclusion: " charted ", checked: ["sounded the bar", " "], not_done: ["the north basin"], answers }), HUMAN_ACTOR_ID, at, "webui");

  expect(listEvents(db, task.id).slice(1).map(({ payload }) => payload)).toEqual([
    { kind: "fact_recorded", fact: "read it back", answers: ["verification"] },
    { kind: "fact_recorded", fact: "the low-water datum", answers: ["choices"] },
    expect.objectContaining({ kind: "completion_reported", completion: { conclusion: "charted", checked: [{ check: "sounded the bar" }], not_done: ["the north basin"] } }),
    { kind: "task_completed" },
  ]);
});

it("人間が完了した、作業記録を書かない種類の task の結論も作業記録の完了として残り、history の行だけが運ぶ", () => {
  const { db, task: parent } = board();
  const task = registerTask(db, { type: "memory_repair", title: "repair", purpose: "p", completion_criteria: "c", parent_id: parent.id, assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  completeTask(db, task, { conclusion: "repaired" }, HUMAN_ACTOR_ID, at, "webui");

  expect(taskHistoryRows(db, task.id).map(({ entry }) => entry)).toEqual([{ id: expect.any(Number), completion: "repaired", checked: [], not_done: [] }]);
  expect(completionOutsideHistory(db, getTask(db, task.id)!)).toEqual({});
});

it("人間が完了したレビューは、直すものがあるかを訊かれていないので、受理の値を持たない", () => {
  const { db, task, check } = board({ type: "review" });
  finishTask(db, task, check({ conclusion: "looks right" }), HUMAN_ACTOR_ID, at, "webui");

  expect(listEvents(db, task.id).find(({ kind }) => kind === "completion_reported")?.payload).not.toHaveProperty("review_outcome");
});
