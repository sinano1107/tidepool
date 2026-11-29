import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import {
  approveMemoryProposal,
  browseMemory,
  buildMemoryInjection,
  createBehaviorCandidate,
  type Declaration,
  type Declarations,
  defineMemoryBranch,
  HUMAN_AUTHOR,
  humanEntryInput,
  invalidateMemoryEntry,
  listMemoryEntries,
  type MemoryEntryFields,
  moveMemory,
  OneTreeError,
  proposeMemoryChange,
  readMemory,
  rebuildMemoryIndex,
  recordBehavior,
  recordKnowledge,
  repairReplace,
  restoreMemoryEntry,
  searchMemory,
} from "../src/memory.js";
import { getTask, listChildren, logDecision, registerTask } from "../src/tasks.js";
import { commitTriage, raiseObjection } from "../src/triage.js";
import { HUMAN_WEBUI } from "./harness.js";

/** 記録と視界(ADR 0435 決定1、GLOSSARY.md「視界」)の domain 層: workspace のエントリは書いた時点の宣言の repo を伴い、読み手の今の宣言と
 *  食い違えば注入・search・browse・read にも書き込みの門にも無い。比べるのは repo 対 repo(ADR 0378 決定4)で、git は読まない。 */
const at = new Date("2026-11-30T00:00:00.000Z");
const worker = { activity: "worker_verb" as const, name: "deckhand" };
/** 同じ名前の3つの登録: 最初の登録、path だけを移した登録し直し、別の repo での登録し直し。 */
const first: Declaration = { name: "charts", path: "/workspaces/charts", repo: "https://github.com/sinano/charts.git" };
const relocated: Declaration = { ...first, path: "/elsewhere/charts" };
const reRepoed: Declaration = { ...first, repo: "sinano/charts-next" };
const registered = (declaration: Declaration): Declarations => (name) => (name === declaration.name ? declaration : undefined);

function board() {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "fix tide chart", purpose: "chart drifts", completion_criteria: "tests pass" }, at, ...HUMAN_WEBUI);
  const reader = { taskId: task.id, scope: "charts", agent: "deckhand" };
  const note = (declarations: Declarations, scope: string | null = "charts") =>
    recordKnowledge(db, declarations, { scope, path: "tide", title: "Tide chart source", text: "The chart reads tides.csv.", source: { commit: "0a46a46" }, author: worker }, "worker", at).entry_id;
  const injected = (declaration: Declaration, agent = "deckhand") => buildMemoryInjection(db, task, declaration, agent).entries.map((e) => e.id);
  return { db, task, reader, note, injected };
}

it("同じ名前を別の repo で登録し直すと、旧い repo のために書いた記録は視界に無い —— 注入にも search・browse・read にも出ない", () => {
  const { db, task, reader, note, injected } = board();
  const id = note(registered(first));
  // 書いた登録の視界には在る
  expect(injected(first)).toEqual([id]);
  expect(searchMemory(db, registered(first), reader, { query: "tide" }, at).results.map((r) => r.id)).toEqual([id]);

  const now = registered(reRepoed);
  expect(buildMemoryInjection(db, task, reRepoed, "deckhand").section).toBeNull();
  expect(searchMemory(db, now, reader, { query: "tide" }, at).results).toEqual([]);
  expect(browseMemory(db, now, reader, {}, at)).toMatchObject({ children: [], entries: [] });
  expect(readMemory(db, now, reader, { ids: [id] }, at)).toMatchObject({ entries: [] });
});

it("path だけを変えた登録し直しの後も、記録は注入に出続ける(repo が同じ)", () => {
  const { note, injected } = board();
  const id = note(registered(first));

  expect(injected(relocated)).toEqual([id]);
});

it("書き込み関数は渡された今の宣言から記録を付け、記録は rebuild の後も残る", () => {
  const { db, note, injected } = board();
  const id = note(registered(reRepoed));
  expect([injected(reRepoed), injected(first)]).toEqual([[id], []]);

  rebuildMemoryIndex(db, "human", "webui", at);

  expect([injected(reRepoed), injected(first)]).toEqual([[id], []]);
});

it("1枝1定義の門は食い違う Definition を数えも畳みもしない —— 新しい登録は同じ path に Definition を書け、旧い登録の Definition は旧い視界に残る", () => {
  const { db, task } = board();
  const define = (declarations: Declarations, text: string) => defineMemoryBranch(db, declarations, { scope: "charts", path: "tide", text, author: worker }, "worker", at);
  define(registered(first), "Tide charts of the first repo.");

  expect(() => define(registered(first), "A second definition.")).toThrow("branch tide is already defined in this scope");
  define(registered(reRepoed), "Tide charts of the next repo.");

  const index = (declaration: Declaration) => buildMemoryInjection(db, task, declaration, "deckhand").section;
  expect(index(reRepoed)).toContain("- tide/ — Tide charts of the next repo.");
  expect(index(first)).toContain("- tide/ — Tide charts of the first repo.");
});

it("一木の門は食い違う workspace の Definition を数えない —— 盤面全体のエントリをその path の下に置ける", () => {
  const { db, task, note } = board();
  defineMemoryBranch(db, registered(first), { scope: "charts", path: "tide", text: "Tide charts of the first repo.", author: worker }, "worker", at);

  expect(() => note(registered(first), null)).toThrow(OneTreeError);
  const id = note(registered(reRepoed), null);

  expect(buildMemoryInjection(db, task, reRepoed, "deckhand").entries.map((e) => e.id)).toEqual([id]);
});

it("repo を宣言しない workspace の記録は、同じ宣言の読み手にも出ない —— repo の無い記録は repo の無い宣言と一致しない(祖先関係の比較は #3954)", () => {
  const { note, injected } = board();
  const repoLess: Declaration = { name: "charts", path: "/workspaces/charts" };
  note(registered(repoLess));

  expect(injected(repoLess)).toEqual([]);
});

it("記録を持たない今ある行(記録より前の payload を rebuild で戻したもの)は、どの宣言とも食い違う", () => {
  const { db, injected } = board();
  // setup のみ: 記録の欄より前に書かれた作成 event —— どの export も欄を欠いた payload を書かない
  const legacy = { kind: "knowledge", state: "approved", scope: "charts", path: "tide", title: "Tide chart source", text: "The chart reads tides.csv.", original: null, addressee: null, source: { kind: "commit", ref: "0a46a46" }, author: worker };
  appendEvent(db, { taskId: null, actorId: "deckhand", origin: "worker", payload: { kind: "memory_entry_created", entry: legacy as Omit<MemoryEntryFields, "declared_repo"> as MemoryEntryFields }, at });

  rebuildMemoryIndex(db, "human", "webui", at);

  expect(injected(first)).toEqual([]);
});

it("盤面全体の記録は比べず、宛先の振る舞いも今のまま —— repo を宣言しない読み手にも、宛先が自分か全員の盤面全体のエントリは注入される", () => {
  const { db, note, injected } = board();
  const knowledge = note(registered(first), null);
  const behavior = recordBehavior(
    db,
    registered(first),
    { ...humanEntryInput(db, { workspace: null, path: "habits", title: "Read the tide table first", text: "Check the tide table before charting." }), addressee: "deckhand" },
    "webui",
    at,
  ).entry_id;
  const repoLess: Declaration = { name: "charts", path: "/workspaces/charts" };

  expect(injected(repoLess).sort()).toEqual([knowledge, behavior].sort());
  expect(injected(repoLess, "tako")).toEqual([knowledge]);
});

it("記録は書いた後に書き換わらない —— 同じ scope の置き換え・移動・復元は前の記録を継ぎ、別の workspace への移動は人間が名指した行き先の今の宣言で付く", () => {
  const { db, note } = board();
  const reef: Declaration = { name: "reef", path: "/workspaces/reef", repo: "sinano/reef" };
  const now: Declarations = (name) => (name === "charts" ? reRepoed : name === "reef" ? reef : undefined);
  const record = (id: number) => listMemoryEntries(db, {}).find((e) => e.id === id)!.declared_repo;
  // 旧い登録のために書いた記録 —— 今の charts の宣言とは食い違う
  const old = note(registered(first));

  const edited = recordKnowledge(db, now, { ...humanEntryInput(db, { workspace: "charts", path: "tide", title: "Tide chart source", text: "The chart reads tides.json." }), supersedes: [old] }, "webui", at).entry_id;
  const moved = moveMemory(db, now, { entry_id: edited, scope: "charts", path: "tide/source", mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  invalidateMemoryEntry(db, { entry_id: moved, reason: "environment" }, "human", "webui", at);
  const restored = restoreMemoryEntry(db, now, { entry_id: moved, restorer: HUMAN_AUTHOR }, "webui", at).entry_id;
  const carried = moveMemory(db, now, { entry_id: restored, scope: "reef", path: "tide", mover: HUMAN_AUTHOR }, "webui", at).entry_id;

  expect([edited, moved, restored, carried].map(record)).toEqual(["sinano/charts", "sinano/charts", "sinano/charts", "sinano/reef"]);
});

it("candidate の記録は作成の時点のもので、修正値つきの承認が作るエントリも candidate の記録を継ぐ", () => {
  const { db } = board();
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const candidate = createBehaviorCandidate(db, registered(first), { scope: "charts", path: "habits", title: "Squash", text: "Squash.", addressee: null, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } }, "worker", at).entry_id;
  const { question_id } = proposeMemoryChange(db, registered(reRepoed), review.id, { op: "approve", candidate_id: candidate, rationale: "r" }, "auditor", at);
  const proposal = getTask(db, question_id)!.question_proposal as Parameters<typeof approveMemoryProposal>[2];

  const amended = approveMemoryProposal(db, registered(reRepoed), proposal, question_id, "webui", at, { title: "Squash before merge" });

  expect(listMemoryEntries(db, {}).find((e) => e.id === amended)).toMatchObject({ title: "Squash before merge", state: "approved", declared_repo: "sinano/charts" });
});

it("meta-review の consolidate が起草する candidate は、渡された今の宣言で記録を持つ(承認ではなく作成の時点)", () => {
  const { db } = board();
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const current = registered(reRepoed);
  const draft = (title: string) =>
    createBehaviorCandidate(db, current, { scope: "charts", path: "habits", title, text: `${title}.`, addressee: null, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } }, "worker", at).entry_id;
  const replaces = [draft("Squash"), draft("Squash small")];
  const based_on_decision = logDecision(db, review, "the two say the same", "auditor", at, "worker");

  proposeMemoryChange(db, current, review.id, { op: "consolidate", text: { scope: "charts", path: "habits", title: "One rule", text: "One rule.", addressee: null }, replaces, based_on_decision, rationale: "r" }, "auditor", at);

  expect(listMemoryEntries(db, { state: "candidate" }).map((e) => [e.title, e.declared_repo])).toContainEqual(["One rule", "sinano/charts-next"]);
});

it("記憶の修理子は今の宣言を渡す —— 同じ path に食い違う Definition があっても、異議された書き込みの Definition を置き換えられる", () => {
  const { db } = board();
  const objected = registerTask(db, { type: "work", title: "index the tide charts", purpose: "p", completion_criteria: "c", workspace: "charts" }, at, ...HUMAN_WEBUI);
  defineMemoryBranch(db, registered(first), { scope: "charts", path: "tide", text: "Tide charts of the first repo.", author: worker }, "worker", at);
  const defined = defineMemoryBranch(db, registered(reRepoed), { scope: "charts", path: "tide", text: "Tide charts.", author: worker }, "worker", at, objected.id);
  raiseObjection(db, defined.event_id, "say which repo", at);
  commitTriage(db, at);
  const repairer = { taskId: listChildren(db, objected.id).find((c) => c.type === "memory_repair")!.id, agent: "deckhand" };

  repairReplace(db, registered(reRepoed), repairer, { entry_id: defined.entry_id, text: "Tide charts of the next repo." }, at);

  expect(buildMemoryInjection(db, objected, reRepoed, "deckhand").section).toContain("- tide/ — Tide charts of the next repo.");
});
