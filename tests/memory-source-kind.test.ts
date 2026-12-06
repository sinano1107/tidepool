import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import {
  approveMemoryProposal,
  buildMemoryInjection,
  buildMetaReviewMaterial,
  createBehaviorCandidate,
  defineMemoryBranch,
  HUMAN_AUTHOR,
  invalidateMemoryEntry,
  listMemoryEntries,
  type MemoryWriteDeps,
  moveMemory,
  proposeMemoryChange,
  readMemory,
  rebuildMemoryIndex,
  recordBehavior,
  recordKnowledge,
  repairReplace,
} from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { answerQuestion, escalateTask, getTask, listChildren, logDecision, registerTask, type Task } from "../src/tasks.js";
import { commitTriage, listLog, raiseObjection } from "../src/triage.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { approveCandidateForTest, HUMAN_WEBUI, markPickedUp } from "./harness.js";

/** 出所の種別は誰が保証しているかの3値(issue #4065 / ADR 0449 決定2)のドメイン層。worker MCP の写像は tests/mcp-memory-pull.test.ts と
 *  tests/mcp-record-knowledge.test.ts が言う。 */
const at = new Date("2026-12-03T00:00:00.000Z");
const worker = { activity: "worker_verb" as const, name: "deckhand" };

function board() {
  const db = openDb(":memory:");
  const task = (title: string, parent?: Task): Task =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent ? { parent_id: parent.id } : { workspace: "charts" }) }, at, ...HUMAN_WEBUI);
  /** writer の task として worker が record_knowledge で書く。 */
  const write = (writer: Task, source: { event_id: number } | { commit: string }, title = "Tide gauge quirk") =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "charts", path: "tides", title, text: "The tide gauge lags by one minute.", source, author: worker }, "worker", at, writer.id).entry_id;
  /** 読み手 reader の read_memory が返す出所の種別。 */
  const kindOf = (reader: Task, id: number) =>
    readMemory(db, declared, { taskId: reader.id, scope: "charts", agent: "deckhand" }, { ids: [id] }, at).entries.find((e) => e.id === id)?.source_kind;
  return { db, task, write, kindOf };
}

/** worker が task に書いた記録(pickup の event)—— その task の系譜が書いたもの。 */
const worked = (db: Db, t: Task) => markPickedUp(db, t.id, at);

it.each([["landed", "record"] as const, ["unlanded", "inference"] as const])("AI の commit の出所が %s なら %s", (classification, kind) => {
  const { db, task, kindOf } = board();
  const writer = task("writer");
  const commit = "0a46a46";
  const writeDeps: MemoryWriteDeps = { declarations: declared, classifyCommitSource: (scope, ref) => scope === "charts" && ref === commit ? classification : "missing" };

  const { entry_id } = recordKnowledge(db, writeDeps, { scope: "charts", path: "tides", title: "Tide gauge", text: "The gauge lags.", source: { commit }, author: worker }, "worker", at, writer.id);

  expect(kindOf(writer, entry_id)).toBe(kind);
});

it("実在しない commit を出所とする AI の書き込みは拒まれ、エントリも書き込みの記録も残らない", () => {
  const { db, task } = board();
  const writer = task("writer");
  const commit = "0a46a46";
  const writeDeps = { declarations: declared, classifyCommitSource: () => "missing" as const };

  expect(() => recordKnowledge(db, writeDeps, { scope: "charts", path: "tides", title: "Tide gauge", text: "The gauge lags.", source: { commit }, author: worker }, "worker", at, writer.id)).toThrow(`no commit ${commit}`);
  expect(listMemoryEntries(db, {})).toEqual([]);
  expect(listEvents(db, writer.id).some((event) => event.kind === "memory_written")).toBe(false);
});

it("AI の event の出所は、系譜(書き手自身・祖先・子孫)の task が書いた記録なら inference、系譜の外の記録・人間が書いた記録なら record —— 書いた task の分からない記録・decision は inference", () => {
  const { db, task, write, kindOf } = board();
  const root = task("root");
  const parent = task("parent", root);
  const writer = task("writer", parent);
  const ownChild = task("own child", writer);
  const sibling = task("sibling", parent);
  const uncle = task("uncle", root);
  const cousin = task("cousin", uncle);
  const otherRoot = task("other root");
  // task の無い event: 人間が書いたエントリの作成 event
  const human = recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "charts", path: "tides", title: "Human note", text: "x", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  // 書き手自身が前に書いたエントリの作成 event(task を持たず、書き込みの記録が書き手を持つ)
  const ownEarlier = write(writer, { event_id: human }, "Earlier note");
  // task も書き込みの記録も無い AI の店の event: AI のエントリの無効化
  const dropped = invalidateMemoryEntry(db, { entry_id: write(writer, { event_id: human }, "Dropped note"), reason: "environment" }, "deckhand", "worker", at);
  // 書き手の escalation への人間の答え —— 系譜の task(書き手の子の question)の上の、人間が書いた記録
  const question = escalateTask(db, writer, { context: "c", questions: [{ title: "which gauge?", options: ["a", "b"], recommendation: "a" }] }, "deckhand", at, "worker");
  answerQuestion(db, question, ["a"], at, undefined, undefined, undefined, "webui");

  const sources = {
    own: { event_id: worked(db, writer) },
    parent: { event_id: worked(db, parent) },
    root: { event_id: worked(db, root) },
    ownChild: { event_id: worked(db, ownChild) },
    sibling: { event_id: worked(db, sibling) },
    cousin: { event_id: worked(db, cousin) },
    otherRoot: { event_id: worked(db, otherRoot) },
    humanRegistration: { event_id: listEvents(db, writer.id)[0]!.id },
    humanAnswer: { event_id: listEvents(db, question.id).find((e) => e.kind === "question_answered")!.id },
    humanStoreEvent: { event_id: human },
    ownEarlierEntry: { event_id: ownEarlier },
    unresolvedStoreEvent: { event_id: dropped },
    ownDecision: { event_id: logDecision(db, writer, "chose tsc", "deckhand", at, "worker") },
  };

  expect(Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, kindOf(writer, write(writer, source))]))).toEqual({
    own: "inference",
    parent: "inference",
    root: "inference",
    ownChild: "inference",
    sibling: "record",
    cousin: "record",
    otherRoot: "record",
    humanRegistration: "record",
    humanAnswer: "record",
    humanStoreEvent: "record",
    ownEarlierEntry: "inference",
    unresolvedStoreEvent: "inference",
    ownDecision: "inference",
  });
});

/** 人間と meta-review の面の一覧が返す出所の種別(id → 種別)。 */
const kinds = (db: Db) => Object.fromEntries(listMemoryEntries(db, {}).map((e) => [e.id, e.source_kind]));

it("人間の書き込み(Knowledge・Definition・事例を引く Behavior・AI のエントリを置き換える人間名義の後継)は human、AI の Definition は inference", () => {
  const { db, task, write } = board();
  const writer = task("writer");
  const human = { scope: "charts", path: "tides", author: HUMAN_AUTHOR };
  const knowledge = recordKnowledge(db, fixtureMemoryWrites(declared), { ...human, title: "Human note", text: "x" }, "webui", at).entry_id;
  const definition = defineMemoryBranch(db, declared, { ...human, path: "gauges", text: "Gauge notes." }, "webui", at).entry_id;
  const behavior = recordBehavior(db, declared, { ...human, title: "Check gauges", text: "y", addressee: null, source_event_id: logDecision(db, writer, "chose tsc", "deckhand", at, "worker") }, "webui", at).entry_id;
  const ai = write(writer, { event_id: worked(db, task("other root")) });
  approveCandidateForTest(db, ai, [], at);
  const successor = recordKnowledge(db, fixtureMemoryWrites(declared), { ...human, title: "Tide gauge quirk", text: "Vouched by a human.", supersedes: [ai] }, "webui", at).entry_id;
  const aiDefinition = defineMemoryBranch(db, declared, { scope: "charts", path: "buoys", text: "Buoy notes.", author: worker }, "worker", at, writer.id).entry_id;

  expect(kinds(db)).toMatchObject({ [knowledge]: "human", [definition]: "human", [behavior]: "human", [ai]: "record", [successor]: "human", [aiDefinition]: "inference" });
});

it("承認は種別を変えない —— 修正値つきの承認が作る人間名義のエントリも candidate の種別を継ぐ", () => {
  const { db, task } = board();
  const review = task("review");
  const candidate = (title: string) =>
    createBehaviorCandidate(
      db,
      fixtureMemoryWrites(declared),
      { scope: "charts", path: "tides", title, text: "z", addressee: null, source: { event_id: worked(db, task("other root")) }, author: { activity: "rca", name: "fugu" }, writerTask: review.id },
      "worker",
      at,
    ).entry_id;
  const approve = (candidate_id: number, amendment?: { text: string }) =>
    approveMemoryProposal(db, declared, { kind: "memory", op: "approve", candidate_id, replaces: [] }, "question-1", "webui", at, amendment);
  const asWorded = candidate("As worded");
  const amended = candidate("Amended");
  expect(kinds(db)).toMatchObject({ [asWorded]: "record", [amended]: "record" });

  approve(asWorded);
  const reworded = approve(amended, { text: "Reworded by a human." });

  expect(kinds(db)).toMatchObject({ [asWorded]: "record", [reworded]: "record" });
});

it("注入の行・read_memory・meta-review の材料・rebuild・移動の複製が同じ保存された種別を返す", () => {
  const { db, task, write, kindOf } = board();
  const writer = task("writer");
  const id = write(writer, { event_id: worked(db, task("other root")) });
  const review = registerMetaReview(db, "memory", at);

  const section = buildMemoryInjection(db, { ...writer, title: "tide gauge" }, declared("charts"), "deckhand").section!;
  expect(section).toContain(`- #${id} Tide gauge quirk (path: tides, source: record) — unapproved, written by task ${writer.id}`);
  expect(kindOf(writer, id)).toBe("record");
  const material = buildMetaReviewMaterial(db, review.id, declared);
  expect(material?.subject === "memory" && material.parts.candidates.find((c) => c.id === id)?.source_kind).toBe("record");

  rebuildMemoryIndex(db, "human", "mcp", at);
  expect(kinds(db)[id]).toBe("record");
  const copy = moveMemory(db, declared, { entry_id: id, scope: "charts", path: "gauges", mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  expect(kinds(db)[copy]).toBe("record");
});

it("記憶の修理子の置き換えも書き手の系譜で決まる —— 異議された task(修理子の親)の event は inference、系譜の外の event は record", () => {
  const { db, task, write } = board();
  const outside = worked(db, task("other root"));
  /** writer の書き込みに異議し、その修理子が event_id を出所に置き換えた後継。 */
  const repaired = (writer: Task, event_id: number) => {
    const wrote = write(writer, { commit: "0a46a46" });
    raiseObjection(db, listLog(db).find((e) => e.task_id === writer.id)!.id, "the gauge does not lag", at);
    commitTriage(db, at);
    const repair = listChildren(db, writer.id).find((c) => c.type === "memory_repair")!;
    return repairReplace(db, fixtureMemoryWrites(declared), { taskId: repair.id, agent: "deckhand" }, { entry_id: wrote, title: "Tide gauge timing", text: "On time.", source: { event_id } }, at).entry_id;
  };
  const objectedWriter = task("objected writer");

  const objected = repaired(objectedWriter, worked(db, objectedWriter));
  const foreignWriter = task("another writer");
  worked(db, foreignWriter);
  const foreign = repaired(foreignWriter, outside);

  expect(kinds(db)).toMatchObject({ [objected]: "inference", [foreign]: "record" });
});

it("meta-review の統合の新 candidate は LLM が合成した本文なので、置き換える Behavior が揃って持つ事例の出所を継いでも、揃わず meta-review の decision でも inference", () => {
  const { db, task } = board();
  const episode = logDecision(db, task("worked"), "split the migration", "deckhand", at, "worker");
  const behavior = (title: string, source_event_id?: number) =>
    recordBehavior(db, declared, { scope: "charts", path: "habits", title, text: title, addressee: null, source_event_id, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const review = registerMetaReview(db, "memory", at);
  const consolidate = (replaces: number[]) =>
    proposeMemoryChange(
      db,
      declared,
      review.id,
      {
        op: "consolidate",
        rationale: "r",
        replaces,
        based_on_decision: logDecision(db, review, "they say the same thing", "auditor", at, "worker"),
        text: { scope: "charts", path: "habits", title: "One concern per commit", text: "Keep each commit to one concern.", addressee: null },
      },
      "auditor",
      at,
    );
  const candidateOf = ({ question_id }: { question_id: string }) => (getTask(db, question_id)!.question_proposal as { candidate_id: number }).candidate_id;
  const shared = candidateOf(consolidate([behavior("Split A", episode), behavior("Split B", episode)]));
  const unshared = candidateOf(consolidate([behavior("Split C"), behavior("Split D")]));

  expect(kinds(db)).toMatchObject({ [shared]: "inference", [unshared]: "inference" });
});
