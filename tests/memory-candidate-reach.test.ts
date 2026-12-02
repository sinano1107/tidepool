import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { getEvent, listEvents } from "../src/events.js";
import {
  browseMemory,
  buildMemoryInjection,
  foldMemory,
  HUMAN_AUTHOR,
  invalidateMemoryByMetaReview,
  listMemoryEntries,
  memoryIndex,
  moveMemory,
  readMemory,
  recordKnowledge,
  recordMemoryInjection,
  repairReplace,
  searchMemory,
} from "../src/memory.js";
import { listChildren, logDecision, registerTask, type Task } from "../src/tasks.js";
import { commitTriage, listLog, raiseObjection } from "../src/triage.js";
import { declared } from "./declared.js";
import { examineeRootId, HUMAN_WEBUI, interviewExaminee } from "./harness.js";

/** AI の Knowledge は candidate で始まり、承認前は書き手の親の部分木にだけ届く(issue #4063 / ADR 0449 決定1・3・7)のドメイン層。
 *  verb の説明の文面はサーバ境界(tests/mcp-record-knowledge.test.ts)が言う。 */
const at = new Date("2026-12-02T00:00:00.000Z");
const worker = { activity: "worker_verb" as const, name: "deckhand" };

function board() {
  const db = openDb(":memory:");
  const task = (title: string, parent?: Task): Task =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent ? { parent_id: parent.id } : { workspace: "charts" }) }, at, ...HUMAN_WEBUI);
  /** writer の task として worker が record_knowledge で書く(text に読み手の task の文面の語を含めて、注入の関連 leaf に当たるようにする)。 */
  const write = (writer: Task | undefined, title = "Tide gauge quirk") =>
    recordKnowledge(db, declared, { scope: "charts", path: "tides", title, text: "The tide gauge lags by one minute.", source: { commit: "0a46a46" }, author: worker }, "worker", at, writer?.id).entry_id;
  const reader = (t: Task) => ({ taskId: t.id, scope: "charts", agent: "deckhand" });
  /** 読み口ごとに id が読み手に届くか: 注入(関連 leaf)・search・read・browse・Board call の起草の INDEX。 */
  const sees = (t: Task, id: number) => {
    const shown = (section: string | null) => section?.includes(`#${id} `) ?? false;
    return {
      injection: shown(buildMemoryInjection(db, { ...t, title: "tide gauge" }, declared("charts"), "deckhand").section),
      search: searchMemory(db, declared, reader(t), { query: "tide gauge" }, at).results.some((r) => r.id === id),
      read: readMemory(db, declared, reader(t), { ids: [id] }, at).entries.some((e) => e.id === id),
      browse: browseMemory(db, declared, reader(t), { prefix: "tides" }, at).entries.some((e) => e.id === id),
      boardCall: shown(memoryIndex(db, { ...t, title: "tide gauge" }, declared("charts"), "deckhand").section),
    };
  };
  return { db, task, write, sees };
}

const everywhere = { injection: true, search: true, read: true, browse: true, boardCall: true };
const nowhere = { injection: false, search: false, read: false, browse: false, boardCall: false };

it("worker が書いた Knowledge は candidate で保存され、書き手・兄弟・兄弟の子・自分の子の読み口すべてに出て、いとこと別の根には出ない —— 人間の書き込みは approved で全員に出る", () => {
  const { db, task, write, sees } = board();
  const root = task("root");
  const parent = task("parent", root);
  const writer = task("writer", parent);
  const ownChild = task("own child", writer);
  const sibling = task("sibling", parent);
  const siblingChild = task("sibling's child", sibling);
  const uncle = task("uncle", root);
  const cousin = task("cousin", uncle);
  const otherRoot = task("other root");

  const id = write(writer);
  const human = recordKnowledge(db, declared, { scope: "charts", path: "tides", title: "Tide gauge model", text: "The tide gauge is a float model.", author: HUMAN_AUTHOR }, "webui", at).entry_id;

  expect(listMemoryEntries(db, {}).map((e) => [e.id, e.state])).toEqual([
    [id, "candidate"],
    [human, "approved"],
  ]);
  expect(
    Object.fromEntries(
      Object.entries({ writer, sibling, siblingChild, ownChild, parent, cousin, otherRoot, root }).map(([name, t]) => [name, sees(t, id)]),
    ),
  ).toEqual({
    writer: everywhere,
    sibling: everywhere,
    siblingChild: everywhere,
    ownChild: everywhere,
    parent: everywhere,
    cousin: nowhere,
    otherRoot: nowhere,
    root: nowhere,
  });
  expect(sees(otherRoot, human)).toEqual(everywhere);
});

it("届いた candidate は注入の行と read_memory の結果に「unapproved, written by task <id>」を持ち、注入の preamble がその意味を言う —— 人間の approved には付かない", () => {
  const { db, task, write } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const sibling = task("sibling", parent);
  const id = write(writer);
  const human = recordKnowledge(db, declared, { scope: "charts", path: "tides", title: "Tide gauge model", text: "The tide gauge is a float model.", author: HUMAN_AUTHOR }, "webui", at).entry_id;

  const section = buildMemoryInjection(db, { ...sibling, title: "tide gauge" }, declared("charts"), "deckhand").section!;
  const read = readMemory(db, declared, { taskId: sibling.id, scope: "charts", agent: "deckhand" }, { ids: [id, human] }, at);

  expect(section).toContain(
    "An entry marked unapproved was written by an agent on related work and no human has approved it yet: weigh it as that agent's claim.",
  );
  expect(section.split("\n").filter((line) => line.startsWith("- #"))).toEqual([
    `- #${id} Tide gauge quirk (path: tides, source: fact) — unapproved, written by task ${writer.id}`,
    `- #${human} Tide gauge model (path: tides, source: fact)`,
  ]);
  expect(read.entries.map((e) => [e.id, e.approval])).toEqual([
    [id, `unapproved, written by task ${writer.id}`],
    [human, undefined],
  ]);
});

it("注入と pull の記録は届いた candidate を版なし(未承認)で残し、approved のエントリ(版つき)と区別できる", () => {
  const { db, task, write } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const sibling = task("sibling", parent);
  const id = write(writer);
  const human = recordKnowledge(db, declared, { scope: "charts", path: "tides", title: "Tide gauge model", text: "The tide gauge is a float model.", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const reader = { taskId: sibling.id, scope: "charts", agent: "deckhand" };

  const injected = recordMemoryInjection(db, sibling.id, "deckhand", 1, buildMemoryInjection(db, { ...sibling, title: "tide gauge" }, declared("charts"), "deckhand"), at);
  const pulls = [
    readMemory(db, declared, reader, { ids: [id, human] }, at).event_id,
    searchMemory(db, declared, reader, { query: "tide gauge" }, at).event_id,
    browseMemory(db, declared, reader, { prefix: "tides" }, at).event_id,
  ];

  expect(getEvent(db, injected)?.payload).toMatchObject({ entries: [{ id, version: null }, { id: human, version: human }] });
  expect(pulls.map((p) => getEvent(db, p)?.payload)).toMatchObject([
    { returned_ids: [id, human], unapproved_ids: [id] },
    { returned_ids: [id, human], unapproved_ids: [id] },
    { returned_ids: [id, human], unapproved_ids: [id] },
  ]);
});

it("candidate を作った書き込みの行の文は、candidate であることと承認まで届く範囲(親の task、根なら自身)を言う", () => {
  const { db, task, write } = board();
  const parent = task("parent");
  const writer = task("writer", parent);

  const [child, root] = [write(writer, "Child note"), write(parent, "Root note")];

  expect(listLog(db).flatMap((e) => (e.payload.kind === "memory_written" ? [[e.task_id, e.payload.line]] : []))).toEqual([
    [writer.id, `wrote knowledge #${child} "Child note" at tides (charts) as a candidate: until a human approves it, only task ${parent.id} and the tasks under it see it`],
    [parent.id, `wrote knowledge #${root} "Root note" at tides (charts) as a candidate: until a human approves it, only task ${parent.id} and the tasks under it see it`],
  ]);
});

it("AI の candidate の supersedes が指す旧エントリは書いた時点で無効化されない —— 届く範囲では後継が見えて旧は置き換えられたように読め、外では旧が見え続ける", () => {
  const { db, task } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const sibling = task("sibling", parent);
  const cousin = task("cousin", task("uncle"));
  const old = recordKnowledge(db, declared, { scope: "charts", path: "tides", title: "Tide gauge model", text: "The tide gauge is a float model.", author: HUMAN_AUTHOR }, "webui", at).entry_id;

  const successor = recordKnowledge(
    db,
    declared,
    { scope: "charts", path: "tides", title: "Tide gauge radar", text: "The tide gauge is a radar model.", source: { commit: "0a46a46" }, author: worker, supersedes: [old] },
    "worker",
    at,
    writer.id,
  ).entry_id;

  const reads = (t: Task) => {
    const reader = { taskId: t.id, scope: "charts", agent: "deckhand" };
    const { entries, dropped } = readMemory(db, declared, reader, { ids: [old, successor] }, at);
    return {
      index: browseMemory(db, declared, reader, { prefix: "tides" }, at).entries.map((e) => e.id),
      read: entries.map((e) => e.id),
      dropped,
    };
  };
  expect(listMemoryEntries(db, {}).map((e) => [e.id, e.invalidation_reason])).toEqual([
    [old, null],
    [successor, null],
  ]);
  expect(reads(sibling)).toEqual({ index: [successor], read: [successor], dropped: [{ id: old, reason: "superseded", successor }] });
  expect(reads(cousin)).toEqual({ index: [old], read: [old], dropped: [] });
});

it("candidate を作った書き込みの行に異議でき、記憶の修理子の置き換えは旧をその場で無効化して、後継を異議された task の部分木にだけ candidate として届ける", () => {
  const { db, task, write } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const sibling = task("sibling", parent);
  const wrote = write(writer);
  raiseObjection(db, listLog(db).find((e) => e.task_id === writer.id)!.id, "the gauge does not lag", at);
  commitTriage(db, at);
  const repair = listChildren(db, writer.id).find((c) => c.type === "memory_repair")!;

  const replaced = repairReplace(
    db,
    declared,
    { taskId: repair.id, agent: "deckhand" },
    { entry_id: wrote, title: "Tide gauge timing", text: "The tide gauge is on time.", source: { commit: "1b57b57" } },
    at,
  ).entry_id;

  const reads = (t: Task) => readMemory(db, declared, { taskId: t.id, scope: "charts", agent: "deckhand" }, { ids: [wrote, replaced] }, at);
  expect(listMemoryEntries(db, {}).map((e) => [e.id, e.state, e.invalidation_reason])).toEqual([
    [wrote, "candidate", "superseded"],
    [replaced, "candidate", null],
  ]);
  expect([writer, repair].map((t) => reads(t))).toMatchObject([
    { entries: [{ id: replaced, approval: `unapproved, written by task ${repair.id}` }], dropped: [{ id: wrote, reason: "superseded", successor: replaced }] },
    { entries: [{ id: replaced }], dropped: [{ id: wrote, reason: "superseded", successor: replaced }] },
  ]);
  expect(reads(sibling)).toMatchObject({ entries: [], dropped: [{ id: wrote, reason: "superseded", successor: null }] });
});

it("記憶の修理子は異議された書き込みが作った candidate を逆操作で無効化でき、書き手の部分木からも消える", () => {
  const { db, task, write, sees } = board();
  const writer = task("writer", task("parent"));
  const wrote = write(writer);
  raiseObjection(db, listLog(db).find((e) => e.task_id === writer.id)!.id, "the gauge does not lag", at);
  commitTriage(db, at);
  const repair = listChildren(db, writer.id).find((c) => c.type === "memory_repair")!;

  invalidateMemoryByMetaReview(db, { entry_id: wrote, reason: "capability" }, "deckhand", "worker", at, repair.id);

  expect(sees(writer, wrote)).toEqual(nowhere);
});

it("meta-review の畳みの新しい後継は candidate で誰の視界にも入らず、畳まれた旧エントリは生きたまま —— 書き込みの行は承認まで誰にも届かないと言う", () => {
  const { db, task, sees } = board();
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", workspace: "charts", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const worked = task("worked");
  const human = (title: string) => recordKnowledge(db, declared, { scope: "charts", path: "tides", title, text: `${title}.`, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const [a, b] = [human("Tide gauge lags"), human("Tide gauge is late")];

  const fold = foldMemory(
    db,
    declared,
    review.id,
    {
      scope: "charts",
      path: "tides",
      title: "Tide gauge delay",
      text: "The tide gauge reads one minute late.",
      replaces: [a, b],
      based_on_decision: logDecision(db, review, "the two notes say the same", "auditor", at, "worker"),
      author: { activity: "meta_review", name: "auditor" },
    },
    "worker",
    at,
  );

  expect(listMemoryEntries(db, {}).map((e) => [e.id, e.state, e.invalidation_reason])).toEqual([
    [a, "approved", null],
    [b, "approved", null],
    [fold.entry_id, "candidate", null],
  ]);
  expect([worked, review].map((t) => sees(t, fold.entry_id).read)).toEqual([false, false]);
  expect([a, b].map((id) => sees(worked, id).read)).toEqual([true, true]);
  expect(listLog(db).find((e) => e.id === fold.event_id)?.payload).toMatchObject({
    line: `wrote knowledge #${fold.entry_id} "Tide gauge delay" at tides (charts) as a candidate: no task sees it until a human approves it`,
    invalidated: [],
  });
});

it("Interview の受験者の除外は届く範囲と重なって効く —— 受験者自身の部分木に届く candidate でも、出所が Interview の木にあれば受験者に出ない", () => {
  const { db, sees } = board();
  const examinee = interviewExaminee(db, at);
  const posed = listEvents(db, examineeRootId(db, examinee.id)).find((e) => e.kind === "decision_logged")!.id;
  // 受験者は記憶を書かず(ADR 0268 決定2)子も持たないので、受験者に届く candidate は本番では生まれない —— 重なりはドメインの書き込みで組む
  const write = (title: string, source: { event_id: number } | { commit: string }) =>
    recordKnowledge(db, declared, { scope: "charts", path: "tides", title, text: "The tide gauge lags.", source, author: worker }, "worker", at, examinee.id).entry_id;
  const [onCommit, onInterview] = [write("Tide gauge on a commit", { commit: "0a46a46" }), write("Tide gauge on the probe", { event_id: posed })];

  expect([onCommit, onInterview].map((id) => sees(examinee, id).read)).toEqual([true, false]);
});

it("人間が移した candidate の複製は元の書き手のもの —— 書き手の親の部分木に届き、印は元の書き手を名指す", () => {
  const { db, task, write } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const sibling = task("sibling", parent);
  const moved = moveMemory(db, declared, { entry_id: write(writer), scope: "charts", path: "gauges", mover: HUMAN_AUTHOR }, "webui", at).entry_id;

  expect(readMemory(db, declared, { taskId: sibling.id, scope: "charts", agent: "deckhand" }, { ids: [moved] }, at).entries).toMatchObject([
    { id: moved, approval: `unapproved, written by task ${writer.id}` },
  ]);
});

it("分解元つきの根(ADR 0384)は分解元を親に数えず、根が書いた candidate は根の部分木にだけ届く —— 分解元とその子には出ない", () => {
  const { db, task, write, sees } = board();
  const origin = task("origin");
  const originChild = task("origin's child", origin);
  const decision = logDecision(db, origin, "place it in charts", "deckhand", at, "worker");
  const placed = registerTask(
    db,
    { type: "work", title: "placed root", purpose: "p", completion_criteria: "c", workspace: "charts", origin_task_id: origin.id, origin_decision: decision },
    at,
    ...HUMAN_WEBUI,
  );
  const placedChild = task("placed root's child", placed);

  const id = write(placed);

  expect([placed, placedChild, origin, originChild].map((t) => sees(t, id).read)).toEqual([true, true, false, false]);
});
