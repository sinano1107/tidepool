import { expect, it } from "vitest";
import { z } from "zod";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { ITEMS_TO_ANSWER, logTextSchema } from "../src/task-log.js";
import { assertEndingLog, completeTask, continueDecomposition, declarePremiseBreach, getTask, logDecision, redecompose, registerTask, type Task, writeNote } from "../src/tasks.js";
import { boardReaders } from "./board-term-check.js";
import { decomposeTaskViaWorker, HUMAN_WEBUI, humanDecomposeTaskViaWebui, markPickedUp, WORK_COMPLETION } from "./harness.js";

// 作業記録の検査と、書く event(ADR 0551 決定1・3・4・11 / spec #5662「記録」「答える項目」「分解と修理」)。2回の呼び出しと盤面の応答は tests/task-log-boundary.test.ts。

const at = new Date("2026-12-30T00:00:00.000Z");
const ALL_ITEMS = ["verification", "dead_ends", "assumptions", "constraints", "choices", "known_issues", "left_out"];

/** 根 → 今の task(子)と、その根の下の別の task・別の木の task に、メモと決定を1つずつ置いた盤面。 */
function board() {
  const db = openDb(":memory:");
  const work = (title: string, parent_id?: string) =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", assignee: "deckhand", ...(parent_id && { parent_id }) }, at, ...HUMAN_WEBUI);
  const root = work("root");
  const [task, sibling, elsewhere] = [work("task", root.id), work("sibling", root.id), work("elsewhere")];
  const records = (of: typeof task) => ({ note: writeNote(db, of, "open point", "deckhand", at, "worker"), decision: logDecision(db, of, "chose the reef", "deckhand", at, "worker") });
  const own = records(task);
  const ids = { ...own, siblings: records(sibling), elsewhere: records(elsewhere) };
  const complete = (log: object) => completeTask(db, getTask(db, task.id)!, log as typeof WORK_COMPLETION, "deckhand", at, "worker");
  return { db, task, ids, complete };
}

const refusal = (run: () => unknown): string[] => {
  try {
    run();
  } catch (err) {
    return (err as Error).message.split("\n").slice(1);
  }
  throw new Error("nothing was refused");
};

const COMPLETION = WORK_COMPLETION.completion;
const long = "x".repeat(201);

it.each<[string, (ids: ReturnType<typeof board>["ids"]) => object, string[]]>([
  ["200字は通り、絵文字は1字に数える", () => ({ facts: [{ fact: "🦀".repeat(200) }] }), []],
  ["201字の欄を、箇条書きでは項目ごとに名指す", () => ({ facts: [{ fact: "f" }, { fact: long }], completion: { ...COMPLETION, not_done: ["n", long] } }), [
    "- facts[1].fact: 201 characters; at most 200 fit. Split it into records or shorten it.",
    "- completion.not_done[1]: 201 characters; at most 200 fit. Split it into records or shorten it.",
  ]],
  ["退けた案の理由にも字数が掛かる", () => ({ decisions: [{ decision: "d", why: "w", rejected: [{ option: "o", why: long }] }] }), ["- decisions[0].rejected[0].why: 201 characters; at most 200 fit. Split it into records or shorten it."]],
  ["空白だけの欄と、決定の理由の欠け", () => ({ facts: [{ fact: " \n" }], decisions: [{ decision: "d" }] }), ["- facts[0].fact: must not be blank", "- decisions[0].why: Invalid input: expected string, received undefined"]],
  ["tracked は where を、ほかの扱いは reason を求める", () => ({
    findings: [{ finding: "a", handling: "tracked", reason: "r" }, { finding: "b", handling: "fixed" }, { finding: "c", handling: "left" }, { finding: "d", handling: "not_a_problem" }, { finding: "e", handling: "tracked", where: "#1" }, { finding: "f", handling: "left", reason: "r" }],
  }), [
    "- findings[0].where: required when handling is tracked",
    "- findings[1].reason: required when handling is fixed",
    "- findings[2].reason: required when handling is left",
    "- findings[3].reason: required when handling is not_a_problem",
  ]],
  ["repair はレビューだけの扱い", () => ({ findings: [{ finding: "a", handling: "repair", reason: "r" }] }), ['- findings[0].handling: Invalid option: expected one of "fixed"|"tracked"|"left"|"not_a_problem"']],
  ["自分のメモと、同じ木の決定は指せる", (ids) => ({
    facts: [{ name: "f1", fact: "f", notes: [ids.note] }],
    decisions: [{ decision: "d", why: "w", based_on: ["f1"], amends: ids.decision }, { decision: "e", why: "w", amends: ids.siblings.decision }],
  }), []],
  ["知らない判明、ほかの task のメモ、別の木の決定、決定でない event を拒む", (ids) => ({
    decisions: [
      { decision: "d", why: "w", based_on: ["f9"], notes: [ids.siblings.note, ids.decision], amends: ids.elsewhere.decision },
      { decision: "e", why: "w", amends: ids.note },
    ],
  }), [
    '- decisions[0].based_on: "f9" is not the name of a fact in this task log',
    "- decisions[0].amends: ELSEWHERE is not the event id of a decision in this task's tree",
    "- decisions[1].amends: NOTE is not the event id of a decision in this task's tree",
    "- decisions[0].notes: SIBLING_NOTE is not the event id of a note of this task",
    "- decisions[0].notes: DECISION is not the event id of a note of this task",
  ]],
  ["2つの判明に同じ名前は付けられない", () => ({ facts: [{ name: "f1", fact: "a" }, { name: "f1", fact: "b" }] }), ['- facts[0].name: "f1" is used for more than one fact', '- facts[1].name: "f1" is used for more than one fact']],
  ["知らない項目と、記録と「該当なし」の両方で答えた項目を拒む", () => ({ facts: [{ fact: "f", answers: ["verfication"] }], nothing_to_report: [...ALL_ITEMS, "tides"] }), [
    `- facts[0].answers: "verfication" is not an item of this task; the items are ${ALL_ITEMS.join(", ")}`,
    "- nothing_to_report: verification is also answered by a record; keep one",
    `- nothing_to_report: "tides" is not an item of this task; the items are ${ALL_ITEMS.join(", ")}`,
  ]],
  ["記録も「該当なし」も無い項目を、名前と問いで名指す", () => ({ nothing_to_report: ALL_ITEMS.slice(3) }), [
    "- these items have no answer; name each in the answers of a record or in nothing_to_report:",
    "  - dead_ends: Did you try something and throw it away? What, and why?",
    "  - assumptions: What does the result rest on that you did not verify?",
  ]],
  ["完了の無い記録と、知らない欄を拒む", () => ({ completion: undefined, nothing_to_report: ALL_ITEMS, completion_report: "done" }), ['- Unrecognized key: "completion_report"', "- completion: required to complete the task"]],
])("作業記録の検査: %s", (_case, log, violations) => {
  const { db, task, ids, complete } = board();
  const given = { ...WORK_COMPLETION, ...log(ids) };
  if (violations.length === 0) {
    expect(complete(given).status).toBe("done");
    return;
  }
  const before = listEvents(db, task.id).length;
  const named = violations.map((line) =>
    line.replace("SIBLING_NOTE", String(ids.siblings.note)).replace("ELSEWHERE", String(ids.elsewhere.decision)).replace("NOTE", String(ids.note)).replace("DECISION", String(ids.decision)));
  expect(refusal(() => complete(given))).toEqual(named);
  expect(listEvents(db, task.id)).toHaveLength(before);
});

it("文字列でない pr_body は型の違いとして、作業記録の違反と一緒に拒む —— 書かなかったとも、足りないとも扱わない", () => {
  const { db, task } = board();
  for (const demand of ["required", "optional"] as const) {
    const given = { ...WORK_COMPLETION, facts: [{ fact: " " }], pr_body: ["Summary."] as unknown as string };
    expect(refusal(() => completeTask(db, task, given, "deckhand", at, "worker", undefined, demand))).toEqual(["- facts[0].fact: must not be blank", "- pr_body must be a string"]);
  }
});

it("完了のほかの終わり方は、答えの無い項目があっても通り、完了の記録を拒み、verb の欄と記録の違反を一緒に返す", () => {
  const { db, task } = board();
  const shape = { reason: logTextSchema, children: z.array(z.object({ title: z.string() })) };
  const ending = (input: object) => assertEndingLog(db, task, "decompose", shape, input, ITEMS_TO_ANSWER);
  const valid = { reason: "r", children: [{ title: "north" }], facts: [{ fact: "f" }] };
  expect(ending(valid)).toEqual(valid);
  expect(refusal(() => ending({ ...valid, completion: COMPLETION }))).toEqual(['- Unrecognized key: "completion"']);
  expect(refusal(() => ending({ reason: long, facts: [{ fact: " " }], findings: [{ finding: "a", handling: "left" }] }))).toEqual([
    "- reason: 201 characters; at most 200 fit. Split it into records or shorten it.",
    "- children: Invalid input: expected array, received undefined",
    "- facts[0].fact: must not be blank",
    "- findings[0].reason: required when handling is left",
  ]);
});

const spec = (title: string) => ({ title, purpose: "p", completion_criteria: "c" });
const decisionsOf = (db: Db, taskId: string) => listEvents(db, taskId).filter(({ kind }) => kind === "decision_logged");

it("実装の分解は、子の題から組んだ決めたことと、理由を「なぜ」に持つ決定1件になり、子はその id を持つ。分解し直しは破綻した決定を改める", () => {
  const { db, task } = board();
  const before = decisionsOf(db, task.id).length;
  const current = () => getTask(db, task.id)!;
  const [north, south] = decomposeTaskViaWorker(db, current(), { reason: "the basins share nothing", children: [spec("north basin"), spec("south basin")] }, "deckhand", at);
  declarePremiseBreach(db, north!, "a channel joins them", "deckhand", at, "worker");
  const [whole] = redecompose(db, current(), { reason: "the channel joins them", children: [spec("harbor")] }, "deckhand", at, undefined, undefined, "worker", {});

  const written = decisionsOf(db, task.id).slice(before);
  expect(written.map(({ payload }) => payload)).toEqual([
    {
      kind: "decision_logged",
      line: 'Split the remaining work into 2 tasks: "north basin", "south basin". Why: the basins share nothing.',
      decision: { decision: 'Split the remaining work into 2 tasks: "north basin", "south basin"', why: "the basins share nothing" },
    },
    {
      kind: "decision_logged",
      line: 'Split the remaining work into 1 task: "harbor". Why: the channel joins them.',
      decision: { decision: 'Split the remaining work into 1 task: "harbor"', why: "the channel joins them", amends: written[0]!.id },
    },
  ]);
  expect([north, south, whole].map((child) => child!.based_on_decision)).toEqual([written[0]!.id, written[0]!.id, written[1]!.id]);
});

it("人間の分解・RCA の分解・続行の判断は、書いた文の1行のまま残る", () => {
  const db = openDb(":memory:");
  const work = (title: string) => registerTask(db, { type: "work", ...spec(title), assignee: "deckhand" }, at, ...HUMAN_WEBUI);
  const byHuman = work("split by a human");
  humanDecomposeTaskViaWebui(db, byHuman, { reason: "two basins", children: [spec("north basin")] }, at);
  const rca = new Map(boardReaders(db, at)).get("auditor rca")!;
  markPickedUp(db, rca.parent_id!, at);
  decomposeTaskViaWorker(db, rca, { reason: "repair the chart", children: [spec("repair")] }, "auditor", at);
  const continued = work("continued");
  const [child] = decomposeTaskViaWorker(db, continued, { reason: "r", children: [spec("north basin")] }, "deckhand", at);
  declarePremiseBreach(db, child!, "a channel joins them", "deckhand", at, "worker");
  continueDecomposition(db, getTask(db, continued.id)!, "the channel is dry", "deckhand", at, "worker");

  const last = ({ id }: Task) => decisionsOf(db, id).at(-1)!.payload;
  expect([byHuman, rca, continued].map(last)).toEqual(["two basins", "repair the chart", "the channel is dry"].map((line) => ({ kind: "decision_logged", line })));
});

it("この session の記憶の書き込みは制約の問いに答えたものと数え、前の session のものは数えない", () => {
  const { db, task, complete } = board();
  const log = { ...WORK_COMPLETION, nothing_to_report: ALL_ITEMS.filter((item) => item !== "verification" && item !== "constraints") };
  const wrote = () => appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "worker", payload: { kind: "memory_written", line: "wrote a memory", created: [1], invalidated: [] }, at });
  wrote();
  appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: { kind: "task_picked_up" }, at });
  expect(refusal(() => complete(log))[1]).toContain("constraints: ");
  wrote();
  expect(complete(log).status).toBe("done");
});

it("記録1件が event 1つになり、決定の直前にそれが基づく判明を置く順で、完了を出した記録が最後に来る。based_on は判明の event の id になる", () => {
  const { db, task, ids, complete } = board();
  const before = listEvents(db, task.id).at(-1)!.id;
  complete({
    facts: [{ name: "f1", fact: "shared" }, { name: "f2", fact: "second" }, { fact: "loose" }],
    decisions: [{ decision: "d1", why: "w", based_on: ["f1"] }, { decision: "d2", why: "w", based_on: ["f2", "f1"], amends: ids.decision, notes: [ids.note] }],
    findings: [{ finding: "leak", handling: "tracked", where: "#12" }],
    completion: COMPLETION,
    nothing_to_report: WORK_COMPLETION.nothing_to_report,
  });

  const written = listEvents(db, task.id).filter(({ id }) => id > before);
  const id = (fact: string) => written.find(({ payload }) => payload.kind === "fact_recorded" && payload.fact === fact)!.id;
  expect(written.map(({ payload }) => payload)).toEqual([
    { kind: "fact_recorded", fact: "loose" },
    { kind: "fact_recorded", name: "f1", fact: "shared" },
    { kind: "decision_logged", line: "d1. Why: w.", decision: { decision: "d1", why: "w", based_on: [id("shared")] } },
    { kind: "fact_recorded", name: "f2", fact: "second" },
    { kind: "decision_logged", line: "d2. Why: w.", decision: { decision: "d2", why: "w", based_on: [id("second"), id("shared")], amends: ids.decision, notes: [ids.note] } },
    { kind: "finding_recorded", finding: "leak", handling: "tracked", where: "#12" },
    expect.objectContaining({ kind: "completion_reported", completion: COMPLETION, nothing_to_report: WORK_COMPLETION.nothing_to_report }),
    { kind: "task_completed" },
  ]);
});
