import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import {
  approvedMemoryEntries,
  approveMemoryProposal,
  buildMemoryInjection,
  buildMetaReviewMaterial,
  createBehaviorCandidate,
  defineMemoryBranch,
  HUMAN_AUTHOR,
  invalidateMemoryEntry,
  listMemoryEntries,
  memoryWriteDeps,
  moveMemory,
  proposeMemoryChange,
  readMemory,
  rebuildMemoryIndex,
  recordBehavior,
  recordKnowledge,
  repairReplace,
  restoreMemoryEntry,
} from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { answerQuestion, escalateTask, getTask, listChildren, logDecision, registerTask, type Task } from "../src/tasks.js";
import { commitTriage, listLog, raiseObjection } from "../src/triage.js";
import { taskCheckoutCommit } from "../src/workspace.js";
import { declared, FIXTURE_COMMIT_OID, fixtureMemoryWrites } from "./declared.js";
import { approveCandidateForTest, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeRemoteBackedWorkspace, makeWorkspace, markPickedUp, tempDirSync } from "./harness.js";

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

it.each([["landed", "record"], ["task-only", "inference"], ["purely local", "record"]] as const)("%s の commit 引用は %s として完全 ID と解いた repo の記録を持つ", async (caseName, sourceKind) => {
  const { db, task } = board();
  const writer = task("writer");
  const workspace = caseName === "purely local" ? await makeWorkspace("charts") : (await makeRemoteBackedWorkspace("charts")).workspace;
  const declarations = (name: string) => name === workspace.name ? workspace : undefined;
  const protectedTip = git(workspace.path, "rev-parse", "main");
  let citedOid = protectedTip;
  let writeDeps = memoryWriteDeps(declarations);
  if (caseName === "task-only") {
    const path = tempDirSync("tidepool-memory-citation-");
    git(workspace.path, "clone", "--no-local", "--quiet", workspace.path, path);
    git(path, "checkout", "-b", `task/${writer.id}`);
    commitWork(path, "tides.txt", "chart\n");
    citedOid = git(path, "rev-parse", "HEAD");
    writeDeps = memoryWriteDeps(declarations, (namedPlace, prefix) => taskCheckoutCommit({ ...workspace, path, reads: [], namedPlace }, writer.id, prefix));
  } else {
    commitWork(workspace.path, "protected.txt", "new tip\n");
  }
  const commit = citedOid.slice(0, 10);

  const { entry_id } = recordKnowledge(db, writeDeps, { scope: "charts", path: "tides", title: "Tide gauge", text: "The gauge lags.", source: { commit }, author: worker }, "worker", at, writer.id);

  const source = {
    kind: "commit", ref: citedOid,
    declared_repo: workspace.repo ?? null, declared_commit: workspace.repo === undefined ? git(workspace.path, "rev-parse", "main") : null,
  };
  expect(readMemory(db, declarations, { taskId: writer.id, scope: workspace.name, agent: "deckhand" }, { ids: [entry_id] }, at).entries)
    .toMatchObject([{ id: entry_id, source, source_kind: sourceKind }]);
}, GIT_FIXTURE_TEST_TIMEOUT);

it("実在しない commit を出所とする AI の書き込みは拒まれ、エントリも書き込みの記録も残らない", () => {
  const { db, task } = board();
  const writer = task("writer");
  const commit = "0a46a46";
  const writeDeps = { declarations: declared, resolveCommitCitation: () => "missing" as const };

  expect(() => recordKnowledge(db, writeDeps, { scope: "charts", path: "tides", title: "Tide gauge", text: "The gauge lags.", source: { commit }, author: worker }, "worker", at, writer.id)).toThrow(`no commit ${commit}`);
  expect(listMemoryEntries(db, {})).toEqual([]);
  expect(listEvents(db, writer.id).some((event) => event.kind === "memory_written")).toBe(false);
});

it("commit を引いた candidate の提案 question は出所の完全 ID・種別・解いた repo を示す", () => {
  const { db } = board();
  const review = registerMetaReview(db, "memory", at);
  const candidate = createBehaviorCandidate(db, fixtureMemoryWrites(declared), {
    scope: "charts", path: "tides", title: "Check the chart", text: "Check the tide chart before setting out.", addressee: null,
    source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" },
  }, "worker", at).entry_id;
  const moved = moveMemory(db, declared, { entry_id: candidate, path: "tides", scope: null, mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  const { question_id } = proposeMemoryChange(db, declared, review.id, { op: "approve", candidate_id: moved, rationale: "Useful to every workspace." }, "auditor", at);

  const detail = getTask(db, question_id)!.question_items![0]!.detail;
  expect(detail).toContain(`Source: commit ${FIXTURE_COMMIT_OID} (record)`);
  expect(detail).toContain("Source repository: fixture/charts");
});

it.each(["consolidate", "supersedes"] as const)("%s は同じ commit の完全 ID と短縮 ID から書いた出所を揃える —— 解いた repo が違っても先頭の記録を継ぐ", (operation) => {
  const { db } = board();
  const create = (scope: string, title: string, commit: string) => createBehaviorCandidate(db, fixtureMemoryWrites(declared), {
    scope, path: "tides", title, text: "Check the tide chart.", addressee: null, source: { commit }, author: { activity: "rca", name: "auditor" },
  }, "worker", at).entry_id;
  const reef = create("reef", "Reef tides", "0a46a46");
  const first = moveMemory(db, declared, { entry_id: reef, scope: "charts", path: "tides", mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  const second = create("charts", "Chart tides", FIXTURE_COMMIT_OID);
  const draft = { scope: "charts", path: "tides", title: "Combined tide rule", text: "Check the chart before setting out.", addressee: null };
  if (operation === "consolidate") {
    const review = registerMetaReview(db, "memory", at);
    proposeMemoryChange(db, declared, review.id, {
      op: "consolidate", rationale: "One rule covers both.", replaces: [first, second],
      based_on_decision: logDecision(db, review, "They share a citation.", "auditor", at, "worker"), text: draft,
    }, "auditor", at);
  } else {
    approveCandidateForTest(db, first, [], at);
    approveCandidateForTest(db, second, [], at);
    recordBehavior(db, declared, { ...draft, supersedes: [first, second], author: HUMAN_AUTHOR }, "webui", at);
  }

  expect(listMemoryEntries(db, {}).find((entry) => entry.title === draft.title)).toMatchObject({
    declared_repo: "fixture/charts",
    source: { kind: "commit", ref: FIXTURE_COMMIT_OID, declared_repo: "fixture/reef", declared_commit: null },
  });
});

it.each([null, "reef"])("移動先が %s の commit を引くエントリを復元して承認でき、注入と読取に届く", (scope) => {
  const { db, task } = board();
  const candidate = createBehaviorCandidate(db, fixtureMemoryWrites(declared), {
    scope: "charts", path: "tides", title: "Check the tide chart", text: "Read the chart before setting out.", addressee: null,
    source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" },
  }, "worker", at).entry_id;
  const now = (name: string) => name === "charts" ? { ...declared(name), repo: "fixture/new-charts" } : declared(name);
  const moved = moveMemory(db, now, { entry_id: candidate, path: "tides", scope, mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  invalidateMemoryEntry(db, { entry_id: moved, reason: "environment" }, "human", "webui", at);
  const restored = restoreMemoryEntry(db, now, { entry_id: moved, restorer: HUMAN_AUTHOR }, "webui", at).entry_id;
  const source = { kind: "commit", ref: FIXTURE_COMMIT_OID, declared_repo: "fixture/charts", declared_commit: null };
  const destinationRecord = { scope, declared_repo: scope === null ? null : "fixture/reef", declared_commit: null };
  expect(listMemoryEntries(db, {}).filter((entry) => [moved, restored].includes(entry.id))).toMatchObject([
    { id: moved, source, ...destinationRecord }, { id: restored, source, ...destinationRecord },
  ]);

  approveMemoryProposal(db, now, { kind: "memory", op: "approve", candidate_id: restored, replaces: [] }, "question-1", "webui", at);
  rebuildMemoryIndex(db, "human", "webui", at);
  const reader = task("Check the tide chart");
  const workspace = now("reef");
  expect(buildMemoryInjection(db, reader, workspace, "deckhand").entries.map((entry) => entry.id)).toContain(restored);
  expect(readMemory(db, now, { taskId: reader.id, scope: workspace.name, agent: "deckhand" }, { ids: [restored] }, at).entries).toMatchObject([{ id: restored, source }]);
});

it("短縮 ID と repo の記録を持たない旧い commit 出所は再生と read_memory でもそのまま残り、完全 ID の出所と揃わない", () => {
  const { db, task } = board();
  const legacy = { kind: "commit", ref: "0a46a46" } as const;
  const fields = { scope: "charts", path: "tides", title: "Earlier tide chart", text: "Check the chart.", addressee: null };
  const old = appendEvent(db, {
    taskId: null, actorId: "auditor", origin: "worker", at,
    payload: { kind: "memory_entry_created", entry: {
      ...fields, kind: "behavior", state: "approved", source: legacy, source_kind: "record", author: { activity: "rca", name: "auditor" },
      original: null, declared_repo: "fixture/charts", declared_commit: null,
    } },
  });
  rebuildMemoryIndex(db, "human", "webui", at);

  const reader = { taskId: task("reader").id, scope: "charts", agent: "deckhand" };
  expect(approvedMemoryEntries(db, old)[0]?.source).toEqual(legacy);
  expect(readMemory(db, declared, reader, { ids: [old] }, at).entries[0]?.source).toEqual(legacy);
  const current = createBehaviorCandidate(db, fixtureMemoryWrites(declared), {
    ...fields, title: "Current tide chart", source: { commit: FIXTURE_COMMIT_OID }, author: { activity: "rca", name: "auditor" },
  }, "worker", at).entry_id;
  approveCandidateForTest(db, current, [], at);
  const successor = recordBehavior(db, declared, { ...fields, supersedes: [old, current], author: HUMAN_AUTHOR }, "webui", at).entry_id;
  expect(readMemory(db, declared, reader, { ids: [successor] }, at).entries[0]?.source).toEqual({ kind: "event", ref: successor });
});

it("盤面全体には commit を出所として直接書けない", () => {
  const { db } = board();
  expect(() => recordKnowledge(db, memoryWriteDeps(declared), {
    scope: null, path: "tides", title: "Tide gauge", text: "The gauge lags.", source: { commit: FIXTURE_COMMIT_OID }, author: worker,
  }, "worker", at)).toThrow("a commit source needs a workspace");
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
