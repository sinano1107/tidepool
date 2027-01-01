import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { getEvent, listEventsOfKinds, taskDecisionLog } from "../src/events.js";
import {
  browseMemory,
  buildMemoryInjection,
  defineMemoryBranch,
  defineMemoryByMetaReview,
  HUMAN_AUTHOR,
  invalidateMemoryByMetaReview,
  invalidateMemoryEntry,
  listMemoryBranches,
  listMemoryEntries,
  memoryIndex,
  moveMemoryBranch,
  readMemory,
  recordKnowledge,
  repairReplace,
  restoreMemoryEntry,
} from "../src/memory.js";
import { listChildren, registerTask, type Task } from "../src/tasks.js";
import { commitTriage, raiseObjection } from "../src/triage.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { HUMAN_WEBUI, markPickedUp } from "./harness.js";

/** AI の Definition は candidate で始まり、承認前は書き手の親の部分木の INDEX にだけ出る(issue #4064 / ADR 0449 決定1・3・7)のドメイン層。
 *  視界の述語そのものは Knowledge と共有で、tests/memory-candidate-reach.test.ts が読み口ごとに言う。verb の説明の文面はサーバ境界
 *  (tests/mcp-record-knowledge.test.ts)が言う。 */
const at = new Date("2026-12-03T00:00:00.000Z");
const worker = { activity: "worker_verb" as const, name: "deckhand" };
const metaReviewTask = (db: Db) =>
  registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", workspace: "charts", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);

function board() {
  const db = openDb(":memory:");
  const task = (title: string, parent?: Task): Task =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent ? { parent_id: parent.id } : { workspace: "charts" }) }, at, ...HUMAN_WEBUI);
  /** writer の task として worker が define_memory_branch で書く。 */
  const define = (writer: Task | undefined, text: string, path = "tides") =>
    defineMemoryBranch(db, declared, { scope: "charts", path, text, author: worker }, "worker", at, writer?.id).entry_id;
  const defineByHuman = (text: string, path = "tides") => defineMemoryBranch(db, declared, { scope: "charts", path, text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  /** 人間の leaf —— 枝を誰の INDEX にも作る。 */
  const leaf = (path = "tides") =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "charts", path, title: "Tide gauge model", text: "The tide gauge is a float model.", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const reader = (t: Task) => ({ taskId: t.id, scope: "charts", agent: "deckhand" });
  /** 読み手に tides の枝がどう出るか: 注入の INDEX の行・Board call の起草の INDEX の行・browse_memory の枝。 */
  const branch = (t: Task) => {
    const line = (section: string | null) => section?.split("\n").find((l) => l.startsWith("- tides/")) ?? null;
    const child = browseMemory(db, declared, reader(t), {}, at).children.find((c) => c.name === "tides");
    return {
      injection: line(buildMemoryInjection(db, t, declared("charts"), "deckhand").section),
      boardCall: line(memoryIndex(db, t, declared("charts"), "deckhand").section),
      browse: child && { definition: child.definition, approval: child.approval },
    };
  };
  return { db, task, define, defineByHuman, leaf, branch, reader };
}

it("worker が書いた Definition は、書き手・兄弟・兄弟の子・自分の子・親の INDEX には未承認の印つきで出て、いとこ・祖父・別の根の INDEX には approved の定義が出る —— approved が無ければ (undefined)", () => {
  for (const approved of [true, false]) {
    const { task, define, defineByHuman, leaf, branch } = board();
    const root = task("root");
    const parent = task("parent", root);
    const writer = task("writer", parent);
    const ownChild = task("own child", writer);
    const sibling = task("sibling", parent);
    const siblingChild = task("sibling's child", sibling);
    const cousin = task("cousin", task("uncle", root));
    const otherRoot = task("other root");
    leaf();
    if (approved) defineByHuman("What the charts team files about tides.");

    define(writer, "Tide gauge readings and their quirks.");

    const inside = {
      injection: `- tides/ — Tide gauge readings and their quirks. — unapproved, written by task ${writer.id}`,
      boardCall: `- tides/ — Tide gauge readings and their quirks. — unapproved, written by task ${writer.id}`,
      browse: { definition: "Tide gauge readings and their quirks.", approval: `unapproved, written by task ${writer.id}` },
    };
    const outside = approved
      ? {
          injection: "- tides/ — What the charts team files about tides.",
          boardCall: "- tides/ — What the charts team files about tides.",
          browse: { definition: "What the charts team files about tides.", approval: undefined },
        }
      : { injection: "- tides/ — (undefined)", boardCall: "- tides/ — (undefined)", browse: { definition: null, approval: undefined } };
    expect(Object.fromEntries(Object.entries({ writer, sibling, siblingChild, ownChild, parent, cousin, root, otherRoot }).map(([name, t]) => [name, branch(t)]))).toEqual({
      writer: inside,
      sibling: inside,
      siblingChild: inside,
      ownChild: inside,
      parent: inside,
      cousin: outside,
      root: outside,
      otherRoot: outside,
    });
  }
});

it("worker の Definition は並ぶ approved の定義を承認で置き換える —— 部分木の中の read_memory はそれを candidate に置き換えられたと返し、外の read_memory は本文を返す(ADR 0449 決定7)", () => {
  const { db, task, define, defineByHuman, reader } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const cousin = task("cousin", task("uncle"));
  const human = defineByHuman("What the charts team files about tides.");
  const candidate = define(writer, "Tide gauge readings and their quirks.");

  expect([writer, cousin].map((t) => readMemory(db, declared, reader(t), { ids: [human] }, at))).toMatchObject([
    { entries: [], dropped: [{ id: human, reason: "superseded", successor: candidate }] },
    { entries: [{ id: human, text: "What the charts team files about tides." }], dropped: [] },
  ]);
});

it("worker の Definition は candidate で、人間の Definition は approved で保存され、人間の面の枝の一覧は approved の定義だけで組む —— candidate しか持たない枝は未定義と同じに出る", () => {
  const { db, task, define, defineByHuman, leaf } = board();
  const writer = task("writer", task("parent"));
  leaf("tides");
  leaf("nets");
  const human = defineByHuman("What the charts team files about tides.");
  const beside = define(writer, "Tide gauge readings and their quirks.");
  const alone = define(writer, "Fishing nets and their mending.", "nets");

  expect(listMemoryEntries(db, { kind: "definition" }).map((e) => [e.id, e.state])).toEqual([
    [human, "approved"],
    [beside, "candidate"],
    [alone, "candidate"],
  ]);
  expect(listMemoryBranches(db).map(({ path, definitions }) => [path, definitions.map((d) => d.id)])).toEqual([
    ["nets", []],
    ["tides", [human]],
  ]);
});

it("同じ path・scope に生きた candidate の Definition が2つ並ぶ書き込みは拒まれ、拒否は書き手の視界にある candidate だけを名指す —— 人間の approved は candidate と並べ、approved どうしは今どおり拒まれる", () => {
  const { db, task, define, defineByHuman } = board();
  const root = task("root");
  const parent = task("parent", root);
  const writer = task("writer", parent);
  const sibling = task("sibling", parent);
  const cousin = task("cousin", task("uncle", root));
  const first = define(writer, "Tide gauge readings and their quirks.");

  expect(() => define(sibling, "Tide tables.")).toThrow(
    `branch tides already has an unapproved definition in this scope (entry ${first}); file under the branch as it is until a human decides on it`,
  );
  expect(() => define(cousin, "Tide tables.")).toThrow("branch tides already has an unapproved definition in this scope; file under the branch as it is until a human decides on it");
  // 承認を待つ置き換えは先の candidate を生かしたままなので、supersedes に名指しても2つ目になる
  expect(() => defineMemoryBranch(db, declared, { scope: "charts", path: "tides", text: "Tide tables.", author: worker, supersedes: [first] }, "worker", at, sibling.id)).toThrow(
    `branch tides already has an unapproved definition in this scope (entry ${first})`,
  );
  const human = defineByHuman("What the charts team files about tides.");
  expect(() => defineByHuman("Tide tables.")).toThrow(`branch tides is already defined in this scope by entry ${human}; revise it with supersedes`);
});

it("candidate の Definition を作った書き込みの行の文は、candidate であること・承認まで視界に入る部分木(親の task、根なら自身、meta-review は無し)・承認で置き換える定義を言う", () => {
  const { db, task, define, defineByHuman, leaf } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", workspace: "charts", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  leaf();
  const human = defineByHuman("What the charts team files about tides.");

  const beside = define(writer, "Tide gauge readings and their quirks.");
  const root = define(parent, "Fishing nets.", "nets");
  const revision = defineMemoryByMetaReview(db, declared, { scope: "charts", path: "docks", text: "Docks.", author: { activity: "meta_review", name: "auditor" } }, "worker", at, review.id).entry_id;

  expect(listEventsOfKinds(db, ["memory_written"]).map((e) => e.payload.line)).toEqual([
    `wrote definition #${beside} "Tide gauge readings and their quirks." at tides (charts) as a candidate to replace #${human} once approved: until a human approves it, only task ${parent.id} and the tasks under it see it`,
    `wrote definition #${root} "Fishing nets." at nets (charts) as a candidate: until a human approves it, only task ${parent.id} and the tasks under it see it`,
    `wrote definition #${revision} "Docks." at docks (charts) as a candidate: no task sees it until a human approves it`,
  ]);
});

it("記憶の修理子の Definition の置き換えは旧い定義をその場で無効化し、後継は異議された task の部分木の視界にだけ入る candidate —— 外の読み手には approved の定義が出る", () => {
  const { db, task, define, defineByHuman, leaf, branch } = board();
  const parent = task("parent");
  const objected = task("objected", parent);
  markPickedUp(db, objected.id, at);
  const sibling = task("sibling", parent);
  leaf();
  defineByHuman("What the charts team files about tides.");
  const wrote = define(objected, "Tide gauge readings.");
  raiseObjection(db, taskDecisionLog(db, objected.id)[0]!.id, "that is not what tides holds", at);
  commitTriage(db, at);
  const repair = listChildren(db, objected.id).find((c) => c.type === "memory_repair")!;

  const replaced = repairReplace(db, fixtureMemoryWrites(declared), { taskId: repair.id, agent: "deckhand" }, { entry_id: wrote, text: "Tide gauge readings and their quirks." }, at).entry_id;

  expect(listMemoryEntries(db, { kind: "definition" }).map((e) => [e.id, e.state, e.invalidation_reason])).toMatchObject([
    [expect.any(Number), "approved", null],
    [wrote, "candidate", "superseded"],
    [replaced, "candidate", null],
  ]);
  expect([objected, repair, sibling].map((t) => branch(t).injection)).toEqual([
    `- tides/ — Tide gauge readings and their quirks. — unapproved, written by task ${repair.id}`,
    `- tides/ — Tide gauge readings and their quirks. — unapproved, written by task ${repair.id}`,
    "- tides/ — What the charts team files about tides.",
  ]);
});

it("移した・復元した candidate の Definition は元の書き手の部分木の視界に残り、同じ path の approved と並んで置ける —— 部分木の中では後から書かれた approved より candidate が出る", () => {
  const { db, task, define, defineByHuman, leaf } = board();
  const parent = task("parent");
  const writer = task("writer", parent);
  const cousin = task("cousin", task("uncle"));
  leaf();
  leaf("tides/high");
  const written = define(writer, "Tide gauge readings and their quirks.");
  // 人間が candidate の後から同じ path に approved を書き、meta-review が candidate を落とし、人間が復元する
  defineByHuman("What the charts team files about tides.");
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", workspace: "charts", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  invalidateMemoryByMetaReview(db, { entry_id: written, reason: "capability" }, "auditor", "worker", at, review.id);
  restoreMemoryEntry(db, declared, { entry_id: written, restorer: HUMAN_AUTHOR }, "webui", at);
  moveMemoryBranch(db, declared, { scope: "charts", path: "tides", to_scope: "charts", to_path: "sea", mover: HUMAN_AUTHOR }, "webui", at);

  const line = (t: Task) => buildMemoryInjection(db, t, declared("charts"), "deckhand").section?.split("\n").find((l) => l.startsWith("- sea/"));
  expect([writer, cousin].map(line)).toEqual([
    `- sea/ — Tide gauge readings and their quirks. — unapproved, written by task ${writer.id}`,
    "- sea/ — What the charts team files about tides.",
  ]);
});

it("修理子が盤面全体の candidate の定義を置き換えると、後継はその candidate が承認で置き換えるはずだった workspace の定義を継ぎ、一木の門に当たらず通る", () => {
  const { db, defineByHuman } = board();
  const workspace = defineByHuman("What the charts team files about tides.");
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  markPickedUp(db, review.id, at, "auditor");
  const lifted = defineMemoryByMetaReview(
    db,
    declared,
    { scope: null, path: "tides", text: "What every workspace files about tides.", supersedes: [workspace], author: { activity: "meta_review", name: "auditor" } },
    "worker",
    at,
    review.id,
  );
  raiseObjection(db, lifted.event_id, "say tides, not tide tables", at);
  commitTriage(db, at);
  const repair = listChildren(db, review.id).find((c) => c.type === "memory_repair")!;

  const replaced = repairReplace(db, fixtureMemoryWrites(declared), { taskId: repair.id, agent: "deckhand" }, { entry_id: lifted.entry_id, text: "What every workspace files about the tides." }, at);

  expect(getEvent(db, replaced.event_id)?.payload).toMatchObject({
    line: `wrote definition #${replaced.entry_id} "What every workspace files about the tides." at tides (whole board) as a candidate to replace #${workspace} once approved: until a human approves it, only task ${review.id} and the tasks under it see it; folded #${lifted.entry_id} into #${replaced.entry_id}`,
  });
});

it.each([
  ["人間の面", (db: Db, id: number) => invalidateMemoryEntry(db, { entry_id: id, reason: "requirement_change" }, "human", "webui", at)],
  ["meta-review", (db: Db, id: number) => invalidateMemoryByMetaReview(db, { entry_id: id, reason: "requirement_change" }, "auditor", "worker", at, metaReviewTask(db).id)],
] as const)("盤面全体のエントリを置く path に workspace の candidate の定義があれば、一木の門の拒否は supersedes の出口を案内せず定義を落とす出口を言い、%sはそれを落として通せる", (_, drop) => {
  const { db, task, define } = board();
  const candidate = define(task("writer", task("parent")), "Tide gauge readings and their quirks.");
  const place = () => recordKnowledge(db, fixtureMemoryWrites(declared), { scope: null, path: "tides/high", title: "High tide", text: "High tide.", author: HUMAN_AUTHOR }, "webui", at);

  expect(place).toThrow(
    `workspace definition ${candidate} at tides in scope charts: a workspace cannot define a path that holds whole-board entries at or under it — invalidate the unapproved workspace definition, rename the workspace branch with move_memory_branch, or choose another path`,
  );
  drop(db, candidate);
  expect(place).not.toThrow();
});
