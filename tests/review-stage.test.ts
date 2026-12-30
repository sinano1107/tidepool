import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent } from "../src/events.js";
import {
  cancelTaskDirectly,
  completeTask,
  continueDecomposition,
  declarePremiseBreach,
  decomposeTask,
  escalateTask,
  getTask,
  listChildren,
  logDecision,
  redecompose,
  registerTask,
  type Task,
  taskVerbSwap,
} from "../src/tasks.js";
import { abandonRepair, answerQuestionViaWebui, decomposeTaskViaWorker, endLandingByWorkspaceDeletion, HUMAN_WEBUI, humanDecomposeTaskViaWebui, markPickedUp, WORK_COMPLETION } from "./harness.js";

/** 修理子を立てうる review の段階(GLOSSARY.md「レビューの段階」、ADR 0468)—— 修理子1つの床と、完了した修理の回数の床・面。 */

const NOW = new Date("2026-12-07T00:00:00.000Z");
const FIX = { title: "fix", purpose: "p", completion_criteria: "c" };

/** 盤面が立てた統合レビュー。 */
function integrationReview(db: Db): Task {
  const work = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c", workspace: "reef" }, NOW, ...HUMAN_WEBUI);
  completeTask(db, work, WORK_COMPLETION, "reef-crab", NOW, "worker");
  return listChildren(db, work.id).find((child) => child.type === "review")!;
}

/** 人間が立てた親の無い独立監査。 */
const independentAudit = (db: Db): Task => registerTask(db, { type: "review", title: "audit", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);

const REVIEWS = [
  ["統合レビュー", integrationReview],
  ["独立監査", independentAudit],
] as const;

const decompose = (db: Db, review: Task, children: Parameters<typeof decomposeTaskViaWorker>[2]["children"]) =>
  decomposeTaskViaWorker(db, getTask(db, review.id)!, { reason: "file the findings", children }, "fugu", NOW);

it.each(REVIEWS)("%s の agent の分解は子2つを拒み、拒否文は修理子1つと修理子自身の分解を言う(ADR 0468 決定3)", (_, make) => {
  const db = openDb(":memory:");
  const review = make(db);

  expect(() => decompose(db, review, [FIX, { ...FIX, title: "fix 2" }])).toThrow(DomainError);
  expect(() => decompose(db, review, [FIX, { ...FIX, title: "fix 2" }])).toThrow("as one repair task");
  expect(listChildren(db, review.id)).toEqual([]);
});

it.each(REVIEWS)("%s の agent の分解は別の workspace への根を拒み、拒否文は人間が立てることを言う(ADR 0468 決定3)", (_, make) => {
  const db = openDb(":memory:");
  const review = make(db);

  expect(() => decompose(db, review, [{ ...FIX, place_in_workspace: "reef" }])).toThrow("a repair in another workspace is filed by a human");
  expect(listChildren(db, review.id)).toEqual([]);
});

it.each(REVIEWS)("%s の2回目の分解は、修理子が未決着なら拒まれ、拒否文はその修理子を名指して決着を待てと言う(ADR 0468 決定3)", (_, make) => {
  const db = openDb(":memory:");
  const review = make(db);
  const [repair] = decompose(db, review, [FIX]);

  expect(() => decompose(db, review, [FIX])).toThrow(`a review files one repair task at a time, and this review already has repair task ${repair!.id} (todo): wait for it to settle`);
  expect(listChildren(db, review.id)).toHaveLength(1);
});

it("人間が立てた修理子が完了し最後の修理子が cancelled でも、完了した修理が1回なら agent はもう1度修理を立てられる(ADR 0551 決定6)", () => {
  const db = openDb(":memory:");
  const review = integrationReview(db);
  const [fixed, dropped] = humanDecomposeTaskViaWebui(db, review, { reason: "file the findings", children: [FIX, { ...FIX, title: "fix 2" }] }, NOW);
  completeTask(db, fixed!, WORK_COMPLETION, "reef-crab", NOW, "worker");
  cancelTaskDirectly(db, dropped!, null, NOW, {}, "webui");

  expect(decompose(db, review, [FIX])).toHaveLength(1);
});

it.each(REVIEWS)("%s の分解は、修理子を承認待ちの question があるあいだ拒まれ、却下された後は初回として通る(ADR 0468 決定3)", (_, make) => {
  const db = openDb(":memory:");
  const review = make(db);
  decompose(db, review, [{ ...FIX, risk_flag: true }]);
  const question = listChildren(db, review.id).find((child) => child.type === "question")!;

  expect(() => decompose(db, review, [FIX])).toThrow(`question ${question.id} would register this review's repair task: wait for it to settle`);
  answerQuestionViaWebui(db, question, ["reject"], NOW, { comment: "not this way" });
  expect(decompose(db, review, [FIX])).toHaveLength(1);
});

it("統合レビューの分解は、写した担い手が修理子を取れず立った宛先の question があるあいだ拒まれる(ADR 0468 決定3)", () => {
  const db = openDb(":memory:");
  const work = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  markPickedUp(db, work.id, NOW, "kani");
  completeTask(db, work, WORK_COMPLETION, "kani", NOW, "worker");
  const review = listChildren(db, work.id).find((child) => child.type === "review")!;
  markPickedUp(db, review.id, NOW, "fugu");
  // kani は組み込みに解決される —— 写した名前が修理子を取れない
  const registry = { agentRegistered: () => true, resolvesToBuiltIn: (name: string) => name === "kani", defaultAgentName: "tako" };
  const viaRegistry = () => decomposeTask(db, getTask(db, review.id)!, { reason: "fix", children: [FIX] }, "fugu", NOW, undefined, undefined, "worker", registry);
  viaRegistry();
  expect(listChildren(db, review.id).map((child) => child.type)).toEqual(["question"]);

  expect(viaRegistry).toThrow("would register this review's repair task: wait for it to settle");
});

it.each(REVIEWS)("%s の分解は初回に通り、最後の修理子が cancelled なら立て直せる(ADR 0468 決定5)", (_, make) => {
  const db = openDb(":memory:");
  const review = make(db);
  abandonRepair(db, decompose(db, review, [FIX])[0]!, NOW);

  expect(decompose(db, review, [FIX])).toHaveLength(1);
});

it("RCA の分解は今のまま修理子を複数立てる(ADR 0468 決定3 —— RCA は段階を持たない)", () => {
  const db = openDb(":memory:");
  const work = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  markPickedUp(db, work.id, NOW, "deckhand");
  const entryId = logDecision(db, work, "kept the old index", "deckhand", NOW, "worker");
  const objection = appendEvent(db, { taskId: work.id, actorId: HUMAN_WEBUI[0], origin: "webui", at: NOW, payload: { kind: "objection_raised", entry_id: entryId, comment: "why?", session_id: 0 } });
  const rca = registerTask(db, { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: work.id, opened_on_event_ids: [objection] }, NOW, ...HUMAN_WEBUI);

  expect(decompose(db, rca, [FIX, { ...FIX, title: "fix 2" }])).toHaveLength(2);
});

/** 修理子が前提の破綻を宣言し、review が破綻の判断待ちになる。 */
function breached(db: Db, review: Task): Task {
  const [repair] = decompose(db, review, [FIX]);
  declarePremiseBreach(db, repair!, "the premise is false", "reef-crab", NOW, "worker");
  return getTask(db, repair!.id)!;
}

const redecomposeViaWorker = (db: Db, review: Task, children: Parameters<typeof redecompose>[2]["children"]) =>
  redecompose(db, getTask(db, review.id)!, { reason: "replace the repair", children }, "fugu", NOW, undefined, undefined, "worker", {});

it.each(REVIEWS)("%s の破綻の判断待ちでは redecompose が破綻した修理子を cancel して修理子1つを立て直す(ADR 0468 決定3)", (_, make) => {
  const db = openDb(":memory:");
  const review = make(db);
  const repair = breached(db, review);

  const [replacement] = redecomposeViaWorker(db, review, [FIX]);

  expect(getTask(db, repair.id)!.status).toBe("cancelled");
  expect(replacement!.parent_id).toBe(review.id);
});

it.each([
  ["子2つ", [FIX, { ...FIX, title: "fix 2" }], "as one repair task"],
  ["別の workspace への根", [{ ...FIX, place_in_workspace: "reef" }], "filed by a human"],
] as const)("redecompose が %s で拒まれると、破綻した修理子の cancel も巻き戻り破綻は開いたまま(ADR 0468 決定3)", (_, children, refusal) => {
  const db = openDb(":memory:");
  const review = integrationReview(db);
  const repair = breached(db, review);

  expect(() => redecomposeViaWorker(db, review, [...children])).toThrow(refusal);
  expect(getTask(db, repair.id)!.status).not.toBe("cancelled");
  expect(() => decompose(db, review, [FIX])).toThrow("a child's premise breach is open");
});


const SPLIT_VERBS = ["decompose", "redecompose", "continue_decomposition"] as const;

/** review が修理を1つ立て、それが完了する。 */
function repairOnce(db: Db, review: Task): void {
  completeTask(db, decompose(db, review, [FIX])[0]!, WORK_COMPLETION, "reef-crab", NOW, "worker");
}
const withheldSplitVerbs = (db: Db, review: Task) => SPLIT_VERBS.filter((verb) => taskVerbSwap(db, review.id).withheld.includes(verb));

it.each(REVIEWS)("%s の見届けは、完了した修理が2回に達するまで修理を立てられ、達したら分解の verb 3つが伏せられて、呼び出しは回数を言う文で拒まれる(ADR 0551 決定6 / ADR 0468 決定4)", (_, make) => {
  const db = openDb(":memory:");
  const review = make(db);
  repairOnce(db, review);
  expect(withheldSplitVerbs(db, review)).toEqual([]);

  repairOnce(db, review);
  expect(withheldSplitVerbs(db, review)).toEqual(SPLIT_VERBS);
  const refusal = (verb: string) =>
    "this review can file no more repair now: 2 of its repair tasks have completed, and no human has answered a question of this review between them or since, " +
    `so ${verb} is refused. If a defect that should stop the landing remains, ask a human with escalate; after the answer, this review can file repairs again. ` +
    "Otherwise give each finding of the last repair task its handling (fixed, tracked, left or not_a_problem) and complete the review.";
  const current = getTask(db, review.id)!;
  // 開いた破綻が無いので、redecompose と continue_decomposition は回数の床が無くても拒まれる —— 文で回数の床を確かめる
  expect(() => decompose(db, review, [FIX])).toThrow(refusal("decompose"));
  expect(() => redecomposeViaWorker(db, review, [FIX])).toThrow(refusal("redecompose"));
  expect(() => continueDecomposition(db, current, "keep it", "fugu", NOW, "worker")).toThrow(refusal("continue_decomposition"));
  expect(listChildren(db, review.id).filter(({ type }) => type === "work")).toHaveLength(2);
});

it("人間が取りやめた修理は回数に数えない(ADR 0551 決定6)", () => {
  const db = openDb(":memory:");
  const review = integrationReview(db);
  repairOnce(db, review);
  abandonRepair(db, decompose(db, review, [FIX])[0]!, NOW);
  expect(withheldSplitVerbs(db, review)).toEqual([]);

  repairOnce(db, review);
  expect(withheldSplitVerbs(db, review)).toEqual(SPLIT_VERBS);
});

it("2回に達した review の質問に人間が答えると、そこからまた2回まで修理を立てられる(ADR 0551 決定6)", () => {
  const db = openDb(":memory:");
  const review = integrationReview(db);
  repairOnce(db, review);
  repairOnce(db, review);
  const question = escalateTask(db, getTask(db, review.id)!, { context: "c", questions: [{ title: "repair again?", options: ["yes", "no"], recommendation: "yes" }] }, "fugu", NOW, "worker");
  expect(withheldSplitVerbs(db, review)).toEqual(SPLIT_VERBS);

  answerQuestionViaWebui(db, question, ["yes"], NOW);
  repairOnce(db, review);
  expect(withheldSplitVerbs(db, review)).toEqual([]);
  repairOnce(db, review);
  expect(withheldSplitVerbs(db, review)).toEqual(SPLIT_VERBS);
});

it("破綻の判断待ちでは redecompose と continue_decomposition が開いたまま(ADR 0468 決定4)", () => {
  const db = openDb(":memory:");
  const review = integrationReview(db);
  breached(db, review);

  expect(taskVerbSwap(db, review.id).withheld).not.toContain("redecompose");
  expect(taskVerbSwap(db, review.id).withheld).not.toContain("continue_decomposition");
});

it("修理子が完了せずに決着した review は、帰り先があれば分解の verb を伏せず、帰り先が無ければ今どおり decompose と redecompose を伏せる(ADR 0468 決定5)", () => {
  const db = openDb(":memory:");
  const review = integrationReview(db);
  abandonRepair(db, decompose(db, review, [FIX])[0]!, NOW);
  expect(taskVerbSwap(db, review.id).withheld).toEqual(["propose_from_material", "log_decision"]);

  // 削除の扉が、到達の記録の無い被レビュー task の着地を終えた —— 帰り先の無い系譜(ADR 0421 決定3)
  endLandingByWorkspaceDeletion(db, review.parent_id!, "reef", NOW);

  expect(taskVerbSwap(db, review.id).withheld).toEqual(["decompose", "redecompose", "propose_from_material", "log_decision"]);
});

it("人間の扉の分解は、完了した修理の回数の床を通らない —— 人間が立てた修理子が2つ完了した後も、人間はもう一度分解できる(ADR 0468 決定6)", () => {
  const db = openDb(":memory:");
  const review = integrationReview(db);
  const repairs = humanDecomposeTaskViaWebui(db, review, { reason: "file the findings", children: [FIX, { ...FIX, title: "fix 2" }] }, NOW);
  for (const repair of repairs) completeTask(db, repair, WORK_COMPLETION, "reef-crab", NOW, "worker");

  expect(humanDecomposeTaskViaWebui(db, getTask(db, review.id)!, { reason: "one more fix", children: [{ ...FIX, title: "fix 3" }] }, NOW)).toHaveLength(1);
});
