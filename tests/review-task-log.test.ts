import { expect, it } from "vitest";
import { completionDeclarationOf } from "../src/completion-declaration.js";
import { type Db, openDb } from "../src/db.js";
import { latestEventOfTask, listEvents, taskDecisionLog } from "../src/events.js";
import { type FindingRecord, ITEMS_TO_ANSWER, type TaskLogVerb } from "../src/task-log.js";
import {
  assertEndingLog,
  cancelTaskDirectly,
  completeTask,
  declarePremiseBreach,
  decomposeTask,
  getTask,
  itemsToAnswerOf,
  listChildren,
  moveTask,
  recordTaskLog,
  registerFailureQuestion,
  registerTask,
  repairDecomposition,
  type Task,
  taskHistoryRows,
  taskVerbSwap,
} from "../src/tasks.js";
import {
  abandonRepair,
  answerQuestionViaWebui,
  completeOnTaskBranch,
  endLandingByWorkspaceDeletion,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  markPickedUp,
  REVIEW_COMPLETION,
  recordTaskBranchCreated,
} from "./harness.js";

// レビューの作業記録の検査・修理の task の組み立て・盤面が導く受理の値(ADR 0551 決定6・11 / spec #5662「答える項目」「分解と修理」)。2回の呼び出しと
// 盤面の応答は tests/review-task-log-boundary.test.ts、段階ごとの分解の床は tests/review-stage.test.ts。

const NOW = new Date("2026-10-19T00:00:00.000Z");

/** root work を完了させ、盤面が立てた統合レビューと、人間が同じ親を名指して立てた review 子を返す。 */
function reviewed(db = openDb(":memory:")) {
  const work = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c", workspace: "reef" }, NOW, ...HUMAN_WEBUI);
  completeOnTaskBranch(db, work, "reef-crab", NOW);
  const review = listChildren(db, work.id).find((child) => child.type === "review")!;
  const humanReview = registerTask(db, { type: "review", title: "look again", purpose: "p", completion_criteria: "c", parent_id: work.id }, NOW, ...HUMAN_WEBUI);
  return { db, work, review, humanReview };
}

/** 統合レビューの指摘を修理子に分解する —— 人間の分解なので子を直に cancel できる(setup)。 */
const repairs = (db: Db, review: Task, count: number): Task[] =>
  humanDecomposeTaskViaWebui(
    db,
    getTask(db, review.id)!,
    { reason: "file the findings", children: Array.from({ length: count }, (_, i) => ({ title: `fix ${i}`, purpose: "p", completion_criteria: "c" })) },
    NOW,
  );

const complete = (db: Db, review: Task, log: object = REVIEW_COMPLETION) =>
  completeTask(db, getTask(db, review.id)!, { completion: REVIEW_COMPLETION.completion, ...log }, "fugu", NOW, "worker");
const outcomeOf = (db: Db, review: Task) => latestEventOfTask(db, review.id, "completion_reported")!.payload.review_outcome;

/** 拒否文の違反の行。通れば空。 */
function violations(run: () => unknown): string[] {
  try {
    run();
  } catch (err) {
    return (err as Error).message.split("\n").slice(1);
  }
  return [];
}
/** 完了のほかの verb の2回目の検査(verb 自身の欄は無し)。 */
const ending = (db: Db, review: Task, verb: TaskLogVerb, log: object) => violations(() => assertEndingLog(db, getTask(db, review.id)!, verb, {}, log, []));

/** 統合レビューの完了基準 —— 範囲だけを言う。範囲は reviewed_task_request があればそれ、無ければ親(ADR 0468 決定7 / ADR 0458)。 */
const SCOPE =
  "This review's scope is what the task under review was asked to do — the request in get_current_task's parent.reviewed_task_request " +
  "when there is one, otherwise your parent's: its issue if it references one, otherwise its purpose and completion criteria. " +
  "Findings outside that scope are not repaired.";

it("統合レビューの purpose と完了基準は範囲だけを言い、段階の手順も床が担保する読み取り専用も言わない(ADR 0468 決定7 / ADR 0438 決定1)", () => {
  const { review } = reviewed();

  expect(review).toMatchObject({
    purpose: `review of "ship"'s deliverable, held to what it was asked to do`,
    completion_criteria: SCOPE,
  });
});

it("修理子の統合レビューの purpose は、範囲として直近の親でなく統合レビューの段をたどったレビュー対象を名指し、完了基準は同じ範囲の文を持つ(ADR 0461 決定2 / ADR 0458)", () => {
  const { db, review } = reviewed();
  const [fixer] = humanDecomposeTaskViaWebui(db, review, { reason: "the review found a gap", children: [{ title: "fix the gap", purpose: "p", completion_criteria: "c", review_flag: true }] }, NOW);
  recordTaskBranchCreated(db, fixer!.id);
  completeOnTaskBranch(db, getTask(db, fixer!.id)!, "reef-crab", NOW);

  const nested = listChildren(db, fixer!.id).find((child) => child.type === "review")!;

  expect(nested).toMatchObject({ purpose: `review of "fix the gap"'s deliverable, held to what "ship" was asked to do`, completion_criteria: SCOPE });
});

it("統合レビューも人間が立てた review 子も complete_task で完了し、log_decision も専用の完了の verb も持たない(ADR 0551 決定6・9)", () => {
  const { db, review, humanReview } = reviewed();

  // 起草 verb は RCA にだけ見える(ADR 0438 決定1)
  for (const task of [review, humanReview]) expect(taskVerbSwap(db, task.id)).toEqual({ withheld: ["propose_from_material", "log_decision"], added: [] });
});

const REPAIR = { finding: "the parser drops tabs", handling: "repair", repair_instruction: "src/parse.ts: keep a tab inside a quoted field" };
const FILE_IT = 'needs_repair: "yes" does not complete the review; call decompose instead, with handling repair on each finding to repair, and the board files one repair task from them';
const NOT_HERE = "complete_task files no repair; a finding to repair goes in decompose";

it.each<[string, object, string[]]>([
  ["「いいえ」と、範囲外の指摘の扱い", {
    needs_repair: "no",
    findings: [{ finding: "a", handling: "tracked", where: "no such file" }, { finding: "b", handling: "left", reason: "r" }, { finding: "c", handling: "not_a_problem", reason: "r" }],
  }, []],
  ["答えの漏れ", {}, ['- needs_repair: required to complete; pass "yes" or "no". Is there anything within this review\'s scope to repair?']],
  ["「はい」のままの完了", { needs_repair: "yes" }, [`- ${FILE_IT}`]],
  ["「いいえ」なのに直す指摘", { needs_repair: "no", findings: [{ finding: "a", handling: "left", reason: "r" }, REPAIR] }, [
    `- findings[1].handling: ${NOT_HERE}`,
    '- Unrecognized key: "repair_instruction"',
    '- needs_repair: "no" contradicts findings[1], whose handling is repair',
  ]],
  ["追う先と理由の欠け", { needs_repair: "no", findings: [{ finding: "a", handling: "tracked" }, { finding: "b", handling: "left" }, { finding: "c", handling: "not_a_problem" }] }, [
    "- findings[0].where: required when handling is tracked",
    "- findings[1].reason: required when handling is left",
    "- findings[2].reason: required when handling is not_a_problem",
  ]],
  ["修理がまだ無いのに「直った」", { needs_repair: "no", findings: [{ finding: "a", handling: "fixed", reason: "r" }] }, [
    '- findings[0].handling: Invalid option: expected one of "tracked"|"left"|"not_a_problem"',
  ]],
])("初回の完了の検査: %s", (_case, log, expected) => {
  for (const which of ["review", "humanReview"] as const) {
    const { db, ...tasks } = reviewed();
    const task = tasks[which];
    const before = listEvents(db, task.id).length;

    expect(violations(() => complete(db, task, log)).map((line) => line.replace(/findings\[\d\]: (?=Unrecognized)/, ""))).toEqual(expected);
    expect(getTask(db, task.id)!.status).toBe(expected.length === 0 ? "done" : "todo");
    if (expected.length > 0) expect(listEvents(db, task.id)).toHaveLength(before);
  }
});

it("修理子の無いレビューが「直すものが無い」と答えて完了すれば、受理の値は nothing_to_repair", () => {
  const { db, review } = reviewed();

  expect(complete(db, review)).toMatchObject({ status: "done", completion_report: REVIEW_COMPLETION.completion.conclusion });
  expect(outcomeOf(db, review)).toBe("nothing_to_repair");
});

it("成果が捨てられて分解の verb を持たないレビューは「はい」のまま完了でき、直す扱いは選べず、受理の値は repair_not_completed(ADR 0551 決定6 / ADR 0301)", () => {
  const { db, work, review } = reviewed();
  endLandingByWorkspaceDeletion(db, work.id, "reef", NOW);
  expect(taskVerbSwap(db, review.id).withheld).toEqual(expect.arrayContaining(["decompose", "redecompose"]));

  const nowhere = "this review can file no repair, because its result has nowhere to go. Choose tracked and say where, or left.";
  expect(violations(() => complete(db, review, { needs_repair: "yes", findings: [{ finding: "a", handling: "repair" }, { finding: "b", handling: "left", reason: "r" }] }))).toEqual([`- findings[0].handling: ${nowhere}`]);

  const unsaid = '- needs_repair: "yes" requires at least one finding with handling tracked or left, so that what needs repair is recorded';
  for (const findings of [[], [{ finding: "a", handling: "not_a_problem", reason: "r" }]]) {
    expect(violations(() => complete(db, review, { needs_repair: "yes", findings }))).toEqual([unsaid]);
  }
  expect(complete(db, review, { needs_repair: "yes", findings: [{ finding: "a", handling: "tracked", where: "#12" }] }).status).toBe("done");
  expect(outcomeOf(db, review)).toBe("repair_not_completed");
});

it.each<[string, TaskLogVerb, object, string[]]>([
  ["分解は、直す指摘に指示を求め、「はい」と答えなくてもよい", "decompose", { findings: [REPAIR, { finding: "b", handling: "repair" }] }, ["- findings[1].repair_instruction: required when handling is repair"]],
  ["分解は、字数の上限を指示に掛けない", "decompose", { findings: [{ ...REPAIR, repair_instruction: "x".repeat(201) }], needs_repair: "yes" }, []],
  ["直す指摘でない指摘の指示は拒む", "decompose", { findings: [REPAIR, { finding: "b", handling: "left", reason: "r", repair_instruction: "src/b.ts: fix it" }] }, [
    "- findings[1].repair_instruction: only for handling repair",
  ]],
  ["直す指摘の無い分解は拒む", "decompose", { findings: [{ finding: "a", handling: "left", reason: "r" }] }, [
    "- findings: at least one finding with handling repair is required, because the board writes the repair task from those findings",
  ]],
  ["直す指摘を渡しながら「いいえ」と答えた分解は拒む", "decompose", { findings: [REPAIR], needs_repair: "no" }, ['- needs_repair: "no" contradicts findings[0], whose handling is repair']],
  ["質問は、答えの無い項目があっても、直す指摘を記録に残せる", "escalate", { findings: [REPAIR] }, []],
  ["質問は、記録が無くてもよい", "escalate", {}, []],
])("初回の、完了のほかの終わり方の検査: %s", (_case, verb, log, expected) => {
  const { db, review } = reviewed();

  expect(ending(db, review, verb, log)).toEqual(expected);
});

/** worker の分解(MCP の口と同じ順: 作業記録、修理の task の組み立て、分解)。 */
function fileRepair(db: Db, review: Task, findings: FindingRecord[], shared_premise?: string): Task {
  const current = getTask(db, review.id)!;
  markPickedUp(db, current.id, NOW, "fugu");
  recordTaskLog(db, current, { findings }, "fugu", NOW, "worker");
  const input = repairDecomposition(db, current, { repair: { title: "fix the parser", tier: "standard" }, ...(shared_premise !== undefined && { shared_premise }) });
  return decomposeTask(db, current, input, "fugu", NOW, undefined, undefined, "worker", {})[0]!;
}
const TABS = { finding: "the parser drops tabs", handling: "repair" as const, repair_instruction: "src/parse.ts: keep a tab inside a quoted field" };
const EOF = { finding: "the last line is lost", handling: "repair" as const, repair_instruction: "src/read.ts: read a last line that has no newline" };
const ELSEWHERE = { finding: "the docs name the old flag", handling: "tracked" as const, where: "#12" };

it("修理の task の本文は、この呼び出しの直す指摘だけを渡した順に指示つきで並べ、共通の前提を先に言う。題とティアは渡したまま", () => {
  const { db, review } = reviewed();
  // 前の session が質問で終わる時に残した「直す」は、この修理に渡したものではない
  recordTaskLog(db, review, { findings: [{ ...TABS, finding: "an earlier session's finding" }] }, "fugu", NOW, "worker");

  const repair = fileRepair(db, review, [EOF, ELSEWHERE, TABS], "The places refer to commit 0a46a46.");

  expect(repair).toMatchObject({
    title: "fix the parser",
    tier: "standard",
    purpose:
      'Repair these findings of the review "review: ship".\n\n' +
      "True for all of them: The places refer to commit 0a46a46.\n\n" +
      "1. the last line is lost\nRepair: src/read.ts: read a last line that has no newline\n\n" +
      "2. the parser drops tabs\nRepair: src/parse.ts: keep a tab inside a quoted field",
    completion_criteria: "Each finding in the purpose is fixed as its repair instruction says, or declined with a reason that can be checked.",
  });
});

/** 完了の拒否の違反の行。項目は、work の完了の扉がどれも渡す宣言から引く。 */
const repairViolations = (db: Db, repair: Task, log: object) => {
  const { completion } = REVIEW_COMPLETION;
  const items = completionDeclarationOf({ db }, repair).items;
  return violations(() => completeTask(db, getTask(db, repair.id)!, { completion, ...log }, "reef-crab", NOW, "worker", items));
};
const SEVEN = ITEMS_TO_ANSWER.map(({ item }) => item);
const itemOf = (db: Db, review: Task, finding: string) =>
  `finding_${listEvents(db, review.id).reverse().find(({ payload }) => payload.kind === "finding_recorded" && payload.finding === finding)!.id}`;

it("修理の答える項目は、7つの問いの後に、渡された指摘だけを渡した順に1件ずつ並べる(ADR 0551 決定4)", () => {
  const { db, review } = reviewed();
  const repair = fileRepair(db, review, [EOF, ELSEWHERE, TABS]);

  expect(completionDeclarationOf({ db }, repair).items.map(({ item, question }) => [item, question]).slice(7)).toEqual([
    [itemOf(db, review, EOF.finding), "What did you do about this finding you were given to repair: the last line is lost"],
    [itemOf(db, review, TABS.finding), "What did you do about this finding you were given to repair: the parser drops tabs"],
  ]);
  expect(completionDeclarationOf({ db }, repair).items.slice(0, 7)).toEqual(ITEMS_TO_ANSWER);
});

it("修理の完了は、渡された指摘の答えの漏れと「該当なし」を拒み、1つの記録が複数に、複数の記録が1つに答えられる", () => {
  const { db, review } = reviewed();
  const repair = fileRepair(db, review, [EOF, TABS]);
  const [eof, tabs] = [itemOf(db, review, EOF.finding), itemOf(db, review, TABS.finding)];

  expect(repairViolations(db, repair, { nothing_to_report: [...SEVEN, tabs], findings: [{ finding: "a", handling: "fixed", reason: "r", answers: [eof] }] })).toEqual([
    `- nothing_to_report: ${tabs} is a finding; answer it with a record`,
  ]);
  expect(repairViolations(db, repair, { nothing_to_report: SEVEN, facts: [{ fact: "f", answers: [eof] }] })).toEqual([
    "- these findings have no answer; name each in the answers of a record:",
    `  - ${tabs}: What did you do about this finding you were given to repair: the parser drops tabs`,
  ]);
  expect(repairViolations(db, repair, {
    nothing_to_report: SEVEN,
    decisions: [{ decision: "read both through one reader", why: "one cause", answers: [eof, tabs] }],
    findings: [{ finding: "a", handling: "fixed", reason: "r", answers: [tabs] }],
  })).toEqual([]);
});

it("修理が基づく決定は人間の判断ログに出ず、レビューの history では修理を子に持つ。修理に渡した指示は history で繰り返さない(ADR 0551 決定11)", () => {
  const { db, review } = reviewed();
  const repair = fileRepair(db, review, [TABS, ELSEWHERE]);

  expect(repair.based_on_decision).toEqual(expect.any(Number));
  const tabs = listEvents(db, review.id).find(({ payload }) => payload.kind === "finding_recorded" && payload.finding === TABS.finding)!;
  expect(listEvents(db, review.id).find(({ id }) => id === repair.based_on_decision)!.payload).toEqual({ kind: "repair_filed", findings: [tabs.id] });
  expect(taskDecisionLog(db, review.id)).toEqual([]);
  expect(taskHistoryRows(db, review.id).map(({ entry }) => entry)).toEqual([
    { id: expect.any(Number), finding: "the parser drops tabs (repair)" },
    { id: expect.any(Number), finding: "the docs name the old flag (tracked: #12)" },
    { id: repair.based_on_decision, decision: "Filed the findings to repair as one repair task.", children: [expect.objectContaining({ id: repair.id })] },
  ]);
});

it("質問で終わった session が残した直す指摘は、次の session の history に修理への指示つきで載る", () => {
  const { db, review } = reviewed();
  recordTaskLog(db, review, { findings: [TABS] }, "fugu", NOW, "worker");

  expect(taskHistoryRows(db, review.id).map(({ entry }) => entry)).toEqual([
    { id: expect.any(Number), finding: "the parser drops tabs (repair)", repair_instruction: TABS.repair_instruction },
  ]);
});

const completeRepair = (db: Db, repair: Task) => completeOnTaskBranch(db, repair, "reef-crab", NOW);
/** 見届けと、修理子が完了せずに決着した段階の答える項目。 */
const reviewItems = (db: Db, review: Task) => itemsToAnswerOf(db, getTask(db, review.id)!, []).map(({ item, question }) => [item, question]);
const GIVEN = "What became of this finding, which this review gave to its last repair task";

it("見届けの答える項目は、最後の修理に渡した指摘だけ —— 初回に残す・別で追うとした指摘も、1回目の修理にだけ渡した指摘も入らない", () => {
  const { db, review } = reviewed();
  completeRepair(db, fileRepair(db, review, [TABS, ELSEWHERE, EOF]));
  expect(reviewItems(db, review)).toEqual([TABS, EOF].map(({ finding }) => [itemOf(db, review, finding), `${GIVEN}: ${finding}`]));

  completeRepair(db, fileRepair(db, review, [{ ...EOF, finding: "the last line is still lost" }, { ...TABS, finding: "TABS", handling: "left", reason: "r" }]));
  expect(reviewItems(db, review)).toEqual([[itemOf(db, review, "the last line is still lost"), `${GIVEN}: the last line is still lost`]]);
});

it.each<[string, (db: Db, repair: Task) => void, string]>([
  ["見届け", completeRepair, "repaired"],
  ["修理子が完了せずに決着した段階", (db, repair) => abandonRepair(db, repair, NOW), "repair_not_completed"],
])("%s の完了は、渡した指摘の1件ずつに、扱いを持つ指摘の記録で答えさせ、直す指摘があれば分解で終えさせる", (_, settle, outcome) => {
  const { db, review } = reviewed();
  settle(db, fileRepair(db, review, [TABS, EOF]));
  const [tabs, eof] = [itemOf(db, review, TABS.finding), itemOf(db, review, EOF.finding)];

  expect(violations(() => complete(db, review, { facts: [{ fact: "f", answers: [tabs] }], nothing_to_report: [eof] }))).toEqual([
    `- facts[0].answers: ${tabs} is a finding; answer it with a record in findings, which gives its handling`,
    `- nothing_to_report: ${eof} is a finding; answer it with a record in findings, which gives its handling`,
    "- these findings have no answer; name each in the answers of a record in findings, which gives its handling:",
    `  - ${tabs}: ${GIVEN}: ${TABS.finding}`,
  ]);
  expect(violations(() => complete(db, review, { findings: [{ finding: TABS.finding, handling: "repair", answers: [tabs, eof] }] }))).toEqual([
    "- findings[0].handling: complete_task files no repair; a finding to repair goes in decompose",
  ]);
  expect(ending(db, review, "decompose", { findings: [{ ...TABS, answers: [tabs] }, { ...TABS, finding: "the repair dropped spaces" }] })).toEqual([]);
  const answers = [{ finding: TABS.finding, handling: "fixed", reason: "a test covers it", answers: [tabs] }, { finding: EOF.finding, handling: "tracked", where: "#12", answers: [eof] }];
  expect(complete(db, review, { findings: answers }).status).toBe("done");
  expect(outcomeOf(db, review)).toBe(outcome);
});

it("2回に達した見届けは、どの verb でも「直す」を選べず、拒否文が、人間の答えで立てられるようになることを言う(ADR 0551 決定6)", () => {
  const { db, review } = reviewed();
  completeRepair(db, fileRepair(db, review, [TABS]));
  completeRepair(db, fileRepair(db, review, [TABS]));

  for (const verb of ["complete_task", "escalate"] as const) {
    const [line] = ending(db, review, verb, { findings: [{ finding: "a", handling: "repair" }] });
    expect(line).toBe(
      "- findings[0].handling: this review can file no more repair now: 2 of its repair tasks have completed, and no human has answered a question of this review between them or since. " +
        "Choose tracked and say where, or left. If a defect that should stop the landing remains, ask a human with escalate; after the answer, this review can file repairs again.",
    );
  }
});

it("破綻の判断待ちでは項目に答えを求めず、分解し直しは初回と同じ形で修理を立て直し、続行は直す指摘を取らない", () => {
  const { db, review } = reviewed();
  const repair = fileRepair(db, review, [TABS]);
  declarePremiseBreach(db, repair, "the parser is generated", "reef-crab", NOW, "worker");

  expect(ending(db, review, "redecompose", { findings: [TABS] })).toEqual([]);
  expect(ending(db, review, "redecompose", {})).toEqual(["- findings: at least one finding with handling repair is required, because the board writes the repair task from those findings"]);
  expect(ending(db, review, "continue_decomposition", {})).toEqual([]);
  expect(ending(db, review, "continue_decomposition", { findings: [{ finding: "a", handling: "repair" }] })).toEqual([
    "- findings[0].handling: continue_decomposition files no repair; a finding to repair goes in redecompose",
  ]);
});

it.each([
  ["唯一の修理子が cancelled", 1],
  ["2本目が cancelled", 2],
])("%s なら、答えを問わずに done になり、受理の値は repair_not_completed(ADR 0278 Status 追記)", (_, count) => {
  const { db, review } = reviewed();
  const children = repairs(db, review, count);
  if (count === 2) completeOnTaskBranch(db, children[0]!, "reef-crab", NOW);
  cancelTaskDirectly(db, children.at(-1)!, null, NOW, {}, "webui");

  expect(complete(db, review, {}).status).toBe("done");
  expect(outcomeOf(db, review)).toBe("repair_not_completed");
});

it.each([false, true])("最後に登録した修理子が done なら受理の値は repaired(先に abandon した子を盤面で後ろへ移す: %s)", (afterAbandon) => {
  const { db, review } = reviewed();
  let abandoned: Task | undefined;
  if (afterAbandon) {
    const [failed] = repairs(db, review, 1);
    registerFailureQuestion(db, failed!, "worker failed", "the worker exceeded its time limit", NOW);
    answerQuestionViaWebui(db, listChildren(db, failed!.id)[0]!, ["abandon"], NOW);
    abandoned = getTask(db, failed!.id)!;
  }
  const [fixed] = repairs(db, review, 1);
  completeOnTaskBranch(db, fixed!, "reef-crab", NOW);
  if (abandoned) moveTask(db, abandoned, fixed!, NOW, ...HUMAN_WEBUI);

  complete(db, review, {});

  expect(outcomeOf(db, review)).toBe("repaired");
});

it("分解でない付帯子の work(異議の修理など)は修理子に数えず、受理の値は答えから導く", () => {
  const { db, review } = reviewed();
  registerTask(db, { type: "work", title: "attached fix", purpose: "p", completion_criteria: "c", parent_id: review.id }, NOW, ...HUMAN_WEBUI);

  complete(db, review);

  expect(outcomeOf(db, review)).toBe("nothing_to_repair");
});

it("未決着の修理子があれば完了は拒まれ、何も記録されない", () => {
  const { db, review } = reviewed();
  repairs(db, review, 1);
  const before = listEvents(db, review.id).length;

  expect(() => complete(db, review, {})).toThrow("unfinished children");
  expect(listEvents(db, review.id)).toHaveLength(before);
});
