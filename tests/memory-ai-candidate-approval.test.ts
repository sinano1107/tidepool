import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { listEvents } from "../src/events.js";
import {
  approveMemoryProposal,
  defineMemoryBranch,
  defineMemoryByMetaReview,
  foldMemory,
  HUMAN_AUTHOR,
  invalidateMemoryEntry,
  listMemoryEntries,
  type MemoryAmendment,
  moveMemory,
  proposeMemoryChange,
  readMemory,
  recordKnowledge,
  rejectMemoryProposal,
  restoreMemoryEntry,
} from "../src/memory.js";
import { getTask, logDecision, type MemoryProposal, registerTask, type Task } from "../src/tasks.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { HUMAN_WEBUI } from "./harness.js";

/** AI の Knowledge / Definition の candidate の承認(issue #4067 / ADR 0449 決定2・4・6・7)のドメイン層。回答の扉は Behavior / Exemplar と
 *  共有で、tests/memory-proposal-question.test.ts が言う。 */
const at = new Date("2026-12-10T00:00:00.000Z");
const worker = { activity: "worker_verb" as const, name: "deckhand" };
const metaReview = { activity: "meta_review" as const, name: "auditor" };

function board() {
  const db = openDb(":memory:");
  const task = (title: string, parent?: Task): Task =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent ? { parent_id: parent.id } : { workspace: "charts" }) }, at, ...HUMAN_WEBUI);
  const writer = task("writer", task("parent"));
  const outsider = task("outsider");
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const human = (title: string) =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "charts", path: "tides", title, text: `${title}.`, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  /** worker が保護ブランチの commit を引いて書く —— 種別は record。 */
  const know = (title: string, supersedes?: number[]) =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "charts", path: "tides", title, text: `${title}.`, source: { commit: "0a46a46" }, author: worker, supersedes }, "worker", at, writer.id).entry_id;
  const define = (text: string) => defineMemoryBranch(db, declared, { scope: "charts", path: "tides", text, author: worker }, "worker", at, writer.id).entry_id;
  const defineByHuman = (text: string) => defineMemoryBranch(db, declared, { scope: "charts", path: "tides", text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const propose = (candidate_id: number) => getTask(db, proposeMemoryChange(db, declared, review.id, { op: "approve", candidate_id, rationale: "It holds." }, "auditor", at).question_id)!;
  const approve = (question: Task, amendment?: MemoryAmendment) => approveMemoryProposal(db, declared, question.question_proposal as MemoryProposal, question.id, "webui", at, amendment);
  const reject = (question: Task) => rejectMemoryProposal(db, question.question_proposal as MemoryProposal, question.id, "webui", at);
  const entry = (id: number) => listMemoryEntries(db, {}).find((e) => e.id === id)!;
  /** その task が本文を読めるエントリ。 */
  const readable = (t: Task, ids: number[]) => readMemory(db, declared, { taskId: t.id, scope: "charts", agent: "deckhand" }, { ids }, at).entries.map((e) => e.id);
  return { db, writer, outsider, review, human, know, define, defineByHuman, propose, approve, reject, entry, readable };
}

it("AI の Knowledge の candidate を承認すると、承認の event を版に持つ approved になって部分木の外へ届き、承認を待っていた旧エントリはその superseded になり、出所の種別は変わらない", () => {
  const { outsider, human, know, propose, approve, entry, readable } = board();
  const old = human("The gauge lags");
  const candidate = know("The gauge lags six minutes", [old]);
  expect(readable(outsider, [old, candidate])).toEqual([old]);

  const question = propose(candidate);
  expect(question.question_items![0]!.detail).toContain(`#${old} (scope: charts, addressee: every agent): The gauge lags.`);
  const version = approve(question);

  expect(entry(candidate)).toMatchObject({ state: "approved", version, source_kind: "record", author: worker, invalidation_reason: null });
  expect(entry(old)).toMatchObject({ invalidation_reason: "superseded", successor_id: candidate, invalidated_by: { question_id: question.id } });
  expect(readable(outsider, [candidate])).toEqual([candidate]);
});

it("AI の Knowledge / Definition の candidate の提案の detail は、承認後に読み手が受け取る出所の値と種別を載せる(ADR 0449 決定8)", () => {
  const { db, writer, outsider, define, propose } = board();
  const know = (title: string, event_id: number) =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "charts", path: "tides", title, text: `${title}.`, source: { event_id }, author: worker }, "worker", at, writer.id).entry_id;
  const reasoning = logDecision(db, writer, "the log shows the lag", "deckhand", at, "worker");
  const elsewhere = listEvents(db, outsider.id)[0]!.id;
  const definition = define("What we know about tides.");
  const detail = (id: number) => propose(id).question_items![0]!.detail;

  expect(detail(know("The gauge lags", reasoning))).toContain(`Source: decision ${reasoning} (inference)`);
  expect(detail(know("The tide turns at noon", elsewhere))).toContain(`Source: event ${elsewhere} (record)`);
  expect(detail(definition)).toContain(`Source: event ${definition} (inference)`);
});

it("AI の Knowledge の candidate を reject すると、書き手の部分木の中からも消え、置き換えるはずだった旧エントリは中でも外でも生きる", () => {
  const { writer, outsider, human, know, propose, reject, entry, readable } = board();
  const old = human("The gauge lags");
  const candidate = know("The gauge lags six minutes", [old]);
  expect(readable(writer, [old, candidate])).toEqual([candidate]);

  reject(propose(candidate));

  expect(entry(candidate)).toMatchObject({ state: "candidate", invalidation_reason: "rejected" });
  for (const reader of [writer, outsider]) expect(readable(reader, [old, candidate])).toEqual([old]);
});

it("承認は、candidate を書いた後に移された旧エントリを移した先の複製で無効化し、先に落ちた旧エントリには触らない", () => {
  const { db, human, know, propose, approve, entry } = board();
  const [relocated, dropped] = [human("The gauge lags"), human("The gauge is late")];
  const candidate = know("The gauge lags six minutes", [relocated, dropped]);
  const copy = moveMemory(db, declared, { entry_id: relocated, scope: "charts", path: "gauges", mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  invalidateMemoryEntry(db, { entry_id: dropped, reason: "environment" }, "human", "webui", at);

  approve(propose(candidate));

  expect([copy, dropped, candidate].map(entry)).toMatchObject([
    { invalidation_reason: "superseded", successor_id: candidate },
    { invalidation_reason: "environment", successor_id: null },
    { state: "approved", invalidation_reason: null },
  ]);
});

it("AI の Definition の candidate の承認は、candidate より後に人間が同じ枝に書いた定義も question に載せて置き換え、枝の approved の定義は1つのまま", () => {
  const { db, define, defineByHuman, propose, approve } = board();
  const candidate = define("Tide gauge readings and their quirks.");
  const later = defineByHuman("What the charts team files about tides.");

  const question = propose(candidate);
  expect(question.question_items![0]!.detail).toContain(`#${later} (scope: charts, addressee: every agent): What the charts team files about tides.`);
  approve(question);

  expect(listMemoryEntries(db, { kind: "definition" }).map((e) => [e.id, e.state, e.invalidation_reason, e.successor_id])).toEqual([
    [candidate, "approved", null, null],
    [later, "approved", "superseded", candidate],
  ]);
});

it("question を出した後に人間が同じ枝を定義すると、question が見せていない置き換えになるので承認は拒まれて何も変わらず、reject は通る", () => {
  const { db, define, defineByHuman, propose, approve, reject, entry } = board();
  const candidate = define("Tide gauge readings and their quirks.");
  const question = propose(candidate);
  const later = defineByHuman("What the charts team files about tides.");
  const before = listMemoryEntries(db, {});

  expect(() => approve(question)).toThrow(`approving entry ${candidate} would replace #${later}, which this question does not show`);
  expect(() => approve(question, { text: "Tide gauges." })).toThrow(/does not show/);
  expect(listMemoryEntries(db, {})).toEqual(before);

  reject(question);
  expect([candidate, later].map(entry)).toMatchObject([{ invalidation_reason: "rejected" }, { invalidation_reason: null }]);
});

it("修正値つきの承認は、Knowledge も Definition も同じ種別の人間名義の approved を同じ置き場に書き、candidate と旧エントリをその superseded にし、出所の種別は candidate から継ぐ", () => {
  const { human, know, define, defineByHuman, propose, approve, entry } = board();
  const old = human("The gauge lags");
  const candidate = know("The gauge lags six minutes", [old]);
  const oldDefinition = defineByHuman("What the charts team files about tides.");
  const definition = define("Tide gauge readings and their quirks.");

  const amended = approve(propose(candidate), { text: "The gauge lags five minutes." });
  const redefined = approve(propose(definition), { text: "Tide gauge readings." });

  expect([amended, redefined].map(entry)).toMatchObject([
    { kind: "knowledge", state: "approved", scope: "charts", path: "tides", title: "The gauge lags six minutes", text: "The gauge lags five minutes.", author: HUMAN_AUTHOR, source: { kind: "commit" }, source_kind: "record", addressee: null },
    { kind: "definition", state: "approved", scope: "charts", path: "tides", title: "Tide gauge readings.", text: "Tide gauge readings.", author: HUMAN_AUTHOR, source_kind: "inference", addressee: null },
  ]);
  expect([candidate, old].map(entry)).toMatchObject([{ successor_id: amended }, { successor_id: amended }]);
  expect([definition, oldDefinition].map(entry)).toMatchObject([{ successor_id: redefined }, { successor_id: redefined }]);
});

it.each([
  ["Knowledge の宛先", "knowledge", { addressee: "deckhand" }],
  ["Knowledge の注釈", "knowledge", { annotations: [{ anchor: "whole", polarity: "avoid", text: "x" }] }],
  ["Definition の title", "definition", { title: "Tides" }],
  ["Definition の複数行の本文", "definition", { text: "Tide gauges.\nAnd tables." }],
] as const)("修正値つきの承認は %s を黙って捨てず拒み、何も書かない", (_, kind, amendment) => {
  const { db, know, define, propose, approve } = board();
  const question = propose(kind === "knowledge" ? know("The gauge lags") : define("Tide gauge readings."));
  const before = listMemoryEntries(db, {});

  expect(() => approve(question, amendment as unknown as MemoryAmendment)).toThrow(DomainError);
  expect(listMemoryEntries(db, {})).toEqual(before);
});

it("meta-review の新しい後継への畳みは、書くと同時に後継の承認の提案 question を立て(理由は based_on_decision の行)、承認で畳まれた旧エントリが後継の superseded になる", () => {
  const { db, review, human, approve, entry } = board();
  const replaces = [human("The gauge lags"), human("The gauge is late")];
  const based_on_decision = logDecision(db, review, "the two notes say the same", "auditor", at, "worker");

  const fold = foldMemory(db, fixtureMemoryWrites(declared), review.id, { scope: "charts", path: "tides", title: "Gauge delay", text: "The gauge is late.", replaces, based_on_decision, author: metaReview }, "worker", at);

  const question = getTask(db, fold.question_id!)!;
  expect(question).toMatchObject({ parent_id: review.id, purpose: "the two notes say the same", question_proposal: { op: "approve", candidate_id: fold.entry_id } });
  expect(question.question_items![0]!.detail).toContain(`#${replaces[1]} (scope: charts, addressee: every agent): The gauge is late.`);
  approve(question);
  expect([fold.entry_id, ...replaces].map(entry)).toMatchObject([
    { state: "approved", source_kind: "inference", author: metaReview },
    { invalidation_reason: "superseded", successor_id: fold.entry_id },
    { invalidation_reason: "superseded", successor_id: fold.entry_id },
  ]);
});

it.each(["approve", "reject"] as const)("meta-review が candidate を新しい後継へ畳むと、その candidate が承認を待っていた置き換えも後継が継いで question に載り、%s で決まる —— 移された旧エントリは複製へたどり、先に落ちたものは継がない", (answer) => {
  const { db, review, human, know, approve, reject, entry } = board();
  const [relocated, dropped] = [human("The gauge lags"), human("The gauge is late")];
  const candidate = know("The gauge lags six minutes", [relocated, dropped]);
  const copy = moveMemory(db, declared, { entry_id: relocated, scope: "charts", path: "gauges", mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  invalidateMemoryEntry(db, { entry_id: dropped, reason: "environment" }, "human", "webui", at);
  const based_on_decision = logDecision(db, review, "every workspace reads the gauge", "auditor", at, "worker");

  const fold = foldMemory(db, fixtureMemoryWrites(declared), review.id, { scope: null, path: "tides", title: "Gauge delay", text: "The gauge lags six minutes.", replaces: [candidate], based_on_decision, author: metaReview }, "worker", at);

  const question = getTask(db, fold.question_id!)!;
  expect(question.question_items![0]!.detail).toContain(`#${copy} (scope: charts, addressee: every agent): The gauge lags.`);
  (answer === "approve" ? approve : reject)(question);
  const settled = answer === "approve" ? { invalidation_reason: "superseded", successor_id: fold.entry_id } : { invalidation_reason: null };
  expect([candidate, copy, dropped].map(entry)).toMatchObject([settled, settled, { invalidation_reason: "environment" }]);
});

it("meta-review が approved のエントリを新しい後継へ畳んでも、それが前に置き換えて人間が復元したエントリは継がず、承認の後も生きる", () => {
  const { db, review, human, know, propose, approve, entry } = board();
  const old = human("The gauge lags");
  const approved = know("The gauge lags six minutes", [old]);
  approve(propose(approved));
  invalidateMemoryEntry(db, { entry_id: approved, reason: "environment" }, "human", "webui", at);
  const restore = (entry_id: number) => restoreMemoryEntry(db, declared, { entry_id, restorer: HUMAN_AUTHOR }, "webui", at).entry_id;
  const [oldAgain, approvedAgain] = [restore(old), restore(approved)];
  const based_on_decision = logDecision(db, review, "say it once", "auditor", at, "worker");

  const fold = foldMemory(db, fixtureMemoryWrites(declared), review.id, { scope: "charts", path: "tides", title: "Gauge delay", text: "Six minutes.", replaces: [approvedAgain], based_on_decision, author: metaReview }, "worker", at);
  approve(getTask(db, fold.question_id!)!);

  expect([approvedAgain, oldAgain].map(entry)).toMatchObject([{ successor_id: fold.entry_id }, { invalidation_reason: null }]);
});

it("meta-review の定義の改訂は、書くと同時に承認の提案 question を立て、盤面全体の定義の承認は supersedes の workspace の定義を無効化する", () => {
  const { db, review, defineByHuman, approve, entry } = board();
  const old = defineByHuman("What the charts team files about tides.");

  const revised = defineMemoryByMetaReview(db, declared, { scope: null, path: "tides", text: "What every workspace files about tides.", supersedes: [old], author: metaReview }, "worker", at, review.id);

  const question = getTask(db, revised.question_id)!;
  expect(question).toMatchObject({ parent_id: review.id, question_proposal: { op: "approve", candidate_id: revised.entry_id } });
  expect(entry(old).invalidation_reason).toBeNull();
  approve(question);
  expect([revised.entry_id, old].map(entry)).toMatchObject([{ state: "approved" }, { invalidation_reason: "superseded", successor_id: revised.entry_id }]);
});
