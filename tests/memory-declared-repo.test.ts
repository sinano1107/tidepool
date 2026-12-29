import { cp } from "node:fs/promises";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import type { Declaration, Declarations } from "../src/declarations.js";
import { appendEvent } from "../src/events.js";
import {
  approveMemoryProposal,
  browseMemory,
  buildMemoryInjection,
  createBehaviorCandidate,
  currentDeclarations,
  defineMemoryBranch,
  foldMemory,
  foldMemoryEntries,
  HUMAN_AUTHOR,
  humanEntryInput,
  invalidateMemoryEntry,
  listMemoryEntries,
  type MemoryEntryFields,
  moveMemory,
  moveMemoryBranch,
  moveMemoryByMetaReview,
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
import { fixtureMemoryWrites } from "./declared.js";
import { GIT_FIXTURE_TEST_TIMEOUT, HUMAN_WEBUI, makeRemoteBackedWorkspace, markPickedUp } from "./harness.js";
import { openBoard, registeredReef, reRegister } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

/** 記録と視界(ADR 0435 決定1、GLOSSARY.md「視界」)の domain 層: workspace のエントリは書いた時点の宣言の repo を伴い、読み手の今の宣言と
 *  食い違えば注入・search・browse・read にも書き込みの門にも無い。比べるのは repo 対 repo(ADR 0378 決定4)で、git は読まない
 *  (repo の無い宣言の記録は tests/memory-declared-commit.test.ts)。 */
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
  // 読み手に見える approved —— 人間の書き込み(AI の Knowledge は candidate で始まる、ADR 0449 決定1)
  const note = (declarations: Declarations, scope: string | null = "charts") =>
    recordKnowledge(db, fixtureMemoryWrites(declarations), { scope, path: "tide", title: "Tide chart source", text: "The chart reads tides.csv.", author: HUMAN_AUTHOR }, "webui", at).entry_id;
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
  const define = (declarations: Declarations, text: string) => defineMemoryBranch(db, declarations, { scope: "charts", path: "tide", text, author: HUMAN_AUTHOR }, "webui", at);
  define(registered(first), "Tide charts of the first repo.");

  expect(() => define(registered(first), "A second definition.")).toThrow("branch tide is already defined in this scope");
  define(registered(reRepoed), "Tide charts of the next repo.");

  const index = (declaration: Declaration) => buildMemoryInjection(db, task, declaration, "deckhand").section;
  expect(index(reRepoed)).toContain("- tide/ — Tide charts of the next repo.");
  expect(index(first)).toContain("- tide/ — Tide charts of the first repo.");
});

it("一木の門は食い違う workspace の Definition を数えない —— 盤面全体のエントリをその path の下に置ける", () => {
  const { db, task, note } = board();
  defineMemoryBranch(db, registered(first), { scope: "charts", path: "tide", text: "Tide charts of the first repo.", author: HUMAN_AUTHOR }, "webui", at);

  expect(() => note(registered(first), null)).toThrow(OneTreeError);
  const id = note(registered(reRepoed), null);

  expect(buildMemoryInjection(db, task, reRepoed, "deckhand").entries.map((e) => e.id)).toEqual([id]);
});

it("記録を持たない今ある行(記録より前の payload を rebuild で戻したもの)は、どの宣言とも食い違う", () => {
  const { db, injected } = board();
  // setup のみ: 記録の欄より前に書かれた作成 event —— どの export も欄を欠いた payload を書かない
  const legacy = { kind: "knowledge", state: "approved", scope: "charts", path: "tide", title: "Tide chart source", text: "The chart reads tides.csv.", original: null, addressee: null, source: { kind: "commit", ref: "0a46a46" }, source_kind: "record", author: worker };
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

it("置き換えは別の登録の記録を対象に取らず、新しいエントリは今の宣言で記録を付ける —— 同じ scope の移動・復元は前の記録のまま、別の workspace への移動は人間が名指した行き先の今の宣言", () => {
  const { db, note } = board();
  const reef: Declaration = { name: "reef", path: "/workspaces/reef", repo: "sinano/reef" };
  const now: Declarations = (name) => (name === "charts" ? reRepoed : name === "reef" ? reef : undefined);
  const record = (id: number) => listMemoryEntries(db, {}).find((e) => e.id === id)!.declared_repo;
  const supersede = (target: number) =>
    recordKnowledge(db, fixtureMemoryWrites(now), { ...humanEntryInput(db, { workspace: "charts", path: "tide", title: "Tide chart source", text: "The chart reads tides.json." }), supersedes: [target] }, "webui", at).entry_id;
  // 旧い登録のために書いた記録 —— 今の charts の宣言とは食い違う
  const old = note(registered(first));

  expect(() => supersede(old)).toThrow(`memory entry ${old} was written under an earlier registration of workspace charts (its record does not match the current declaration)`);
  const edited = supersede(note(now));
  const moved = moveMemory(db, now, { entry_id: old, scope: "charts", path: "tide/source", mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  invalidateMemoryEntry(db, { entry_id: moved, reason: "environment" }, "human", "webui", at);
  const restored = restoreMemoryEntry(db, now, { entry_id: moved, restorer: HUMAN_AUTHOR }, "webui", at).entry_id;
  const carried = moveMemory(db, now, { entry_id: restored, scope: "reef", path: "tide", mover: HUMAN_AUTHOR }, "webui", at).entry_id;

  expect([edited, moved, restored, carried].map(record)).toEqual(["sinano/charts-next", "sinano/charts", "sinano/charts", "sinano/reef"]);
});

it("畳みは別の登録の記録を対象に取らない —— 人間の fold も meta-review の fold_memory も、食い違うエントリを今の宣言で付く後継へ畳めない", () => {
  const { db, note } = board();
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const now = registered(reRepoed);
  const old = note(registered(first));
  const current = note(now);
  const refusal = `memory entry ${old} was written under an earlier registration of workspace charts (its record does not match the current declaration)`;

  expect(() => foldMemoryEntries(db, now, { replaces: [old], successor_id: current, author: HUMAN_AUTHOR }, "webui", at)).toThrow(refusal);
  const based_on_decision = logDecision(db, review, "the two say the same", "auditor", at, "worker");
  const metaReview = { activity: "meta_review" as const, name: "auditor" };
  expect(() =>
    foldMemory(db, fixtureMemoryWrites(now), review.id, { scope: "charts", path: "tide", title: "Tide charts", text: "The chart reads tides.csv.", based_on_decision, replaces: [old], author: metaReview }, "worker", at),
  ).toThrow(refusal);
  expect(listMemoryEntries(db, {}).find((e) => e.id === old)).toMatchObject({ invalidation_reason: null });
});

it("meta-review は別の登録の記録を動かさない —— 盤面全体へ広げる移動も、同じ scope の中の移動も拒む", () => {
  const { db, note, injected } = board();
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const old = note(registered(first));
  const move = (scope: string | null) => () =>
    moveMemoryByMetaReview(db, registered(reRepoed), { entry_id: old, scope, path: "tide/old", mover: { activity: "meta_review", name: "auditor" } }, "worker", at, review.id);

  expect(move(null)).toThrow(`memory entry ${old} was written under an earlier registration of workspace charts (its record does not match the current declaration): a meta-review does not move it`);
  expect(move("charts")).toThrow("a meta-review does not move it");
  expect(injected(reRepoed)).toEqual([]);
});

it("枝ごとの移動は、登録のある名前で記録が食い違う行を残し、今の登録の行だけを運ぶ", () => {
  const { db, note } = board();
  const old = note(registered(first));
  const current = note(registered(reRepoed));

  const { moved } = moveMemoryBranch(db, registered(reRepoed), { scope: "charts", path: "tide", to_scope: "charts", to_path: "tides", mover: HUMAN_AUTHOR }, "webui", at);

  expect(moved.map((m) => m.entry_id)).toEqual([current]);
  expect(listMemoryEntries(db, {}).find((e) => e.id === old)).toMatchObject({ path: "tide", invalidation_reason: null });
});

/** 人間の移動の扉で、`charts` の `record` の登録の枝 tide を今の登録へ移す。 */
const carryTide = (db: ReturnType<typeof openDb>, now: Declarations, repo: string, merge?: boolean) =>
  moveMemoryBranch(db, now, { scope: "charts", path: "tide", record: { repo }, to_scope: "charts", to_path: "tide", merge, mover: HUMAN_AUTHOR }, "webui", at);

it("別の repo で登録し直した後、同じ名前の孤立の枝を記録の repo で名指して同じ path へ移すと、今の宣言の記録を伴って注入に出る(ADR 0435 決定3)", () => {
  const { db, note, injected } = board();
  const old = note(registered(first));
  const current = note(registered(reRepoed));

  // 記録は repo のどの綴りでも同じ(ADR 0378 決定4)
  const { moved } = carryTide(db, registered(reRepoed), "https://github.com/sinano/charts");

  expect(moved).toEqual([{ entry_id: old, successor_id: expect.any(Number) }]);
  expect(injected(reRepoed).sort()).toEqual([current, moved[0]!.successor_id].sort());
});

it("過去の登録が2つある名前では、名指した記録の枝だけを移し、もう一方の孤立は旧い記録のまま残る —— 名前が登録中でも、登録から消えた後の改名でも(ADR 0435 決定3)", () => {
  const { db, note } = board();
  const latest: Declaration = { ...first, repo: "sinano/charts-latest" };
  const reef: Declaration = { name: "reef", path: "/workspaces/reef", repo: "sinano/reef" };
  const [fromFirst, fromNext] = [note(registered(first)), note(registered(reRepoed))];
  const live = () => listMemoryEntries(db, { state: "approved" }).map((e) => [e.scope, e.declared_repo]);

  expect(carryTide(db, registered(latest), "sinano/charts-next").moved.map((m) => m.entry_id)).toEqual([fromNext]);
  expect(live()).toEqual([["charts", "sinano/charts"], ["charts", "sinano/charts-latest"]]);

  const { moved } = moveMemoryBranch(db, registered(reef), { scope: "charts", path: "tide", record: { repo: "sinano/charts" }, to_scope: "reef", to_path: "tide", mover: HUMAN_AUTHOR }, "webui", at);
  expect(moved.map((m) => m.entry_id)).toEqual([fromFirst]);
  expect(live()).toEqual([["charts", "sinano/charts-latest"], ["reef", "sinano/reef"]]);
});

it("名指した孤立の Definition が今の登録の Definition と衝突すれば merge 無しでは拒み、merge なら今の登録の定義へ畳んで残りを移す(ADR 0435 決定3)", () => {
  const { db, note, injected } = board();
  const define = (declarations: Declarations, text: string) => defineMemoryBranch(db, declarations, { scope: "charts", path: "tide", text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const [old, leaf] = [define(registered(first), "Tide charts of the first repo."), note(registered(first))];
  const current = define(registered(reRepoed), "Tide charts of the next repo.");

  expect(() => carryTide(db, registered(reRepoed), "sinano/charts")).toThrow(`definition ${old} onto definition ${current} at tide in scope charts: pass merge: true`);
  expect(injected(reRepoed)).toEqual([current]);

  const { moved, folded } = carryTide(db, registered(reRepoed), "sinano/charts", true);
  expect(folded).toEqual([{ entry_id: old, successor_id: current }]);
  expect(moved.map((m) => m.entry_id)).toEqual([leaf]);
  expect(injected(reRepoed).sort()).toEqual([current, moved[0]!.successor_id].sort());
});

it("記録の名指しは、今の登録の記録・枝に無い記録・盤面全体を理由つきで拒む(ADR 0435 決定3)", () => {
  const { db, note } = board();
  note(registered(first));

  expect(() => carryTide(db, registered(first), "sinano/charts")).toThrow('the record {"repo":"sinano/charts"} is not known to differ from the current declaration of workspace charts');
  expect(() => carryTide(db, registered(reRepoed), "sinano/other")).toThrow('no live memory entry at tide or under it in this scope with the record {"repo":"sinano/other"}');
  expect(() =>
    moveMemoryBranch(db, registered(reRepoed), { scope: null, path: "tide", record: { repo: "sinano/charts" }, to_scope: null, to_path: "tides", mover: HUMAN_AUTHOR }, "webui", at),
  ).toThrow("whole-board entries carry no record");
});

it("今の宣言の無い名前(削除した workspace)の Definition は、書き込みの門が今までどおり数える —— その枝の下に盤面全体のエントリは置けない", () => {
  const { db } = board();
  defineMemoryBranch(db, registered(first), { scope: "charts", path: "tide", text: "Tide charts.", author: HUMAN_AUTHOR }, "webui", at);
  const deleted: Declarations = () => undefined;

  expect(() => recordKnowledge(db, fixtureMemoryWrites(deleted), { scope: null, path: "tide/x", title: "t", text: "x", source: { commit: "0a46a46" }, author: worker }, "worker", at)).toThrow(OneTreeError);
});

it("別の登録の記録の Definition を復元しても、同じ記録の下に生きた Definition は1つ", () => {
  const { db } = board();
  const define = (text: string) => defineMemoryBranch(db, registered(first), { scope: "charts", path: "tide", text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const dropped = define("Tide charts.");
  invalidateMemoryEntry(db, { entry_id: dropped, reason: "environment" }, "human", "webui", at);
  const live = define("Tide charts, again.");

  // 別の repo で登録し直した後: どちらの Definition も今の視界の外だが、同じ記録の線の上にある
  expect(() => restoreMemoryEntry(db, registered(reRepoed), { entry_id: dropped, restorer: HUMAN_AUTHOR }, "webui", at)).toThrow(
    `branch tide is already defined in that scope by entry ${live}`,
  );
});

it(
  "削除の扉 → 登録の扉で別の repo に登録し直すと、registry から引く今の宣言で旧い記録は注入に出ない —— checkout の path だけを移した登録し直しでは出続ける",
  async () => {
    const { db, clock } = await openBoard();
    const task = registerTask(db, { type: "work", title: "fix tide chart", purpose: "chart drifts", completion_criteria: "tests pass" }, at, ...HUMAN_WEBUI);
    const { workspace: old } = await makeRemoteBackedWorkspace("reef-old");
    const reef = await registeredReef(old, clock);
    const id = recordKnowledge(
      db,
      fixtureMemoryWrites(currentDeclarations({ resolveWorkspace: reef.resolve })),
      { scope: "reef", path: "tide", title: "Tide chart source", text: "The chart reads tides.csv.", author: HUMAN_AUTHOR },
      "webui",
      at,
    ).entry_id;
    const injected = () => buildMemoryInjection(db, task, reef.resolve("reef"), "deckhand").entries.map((e) => e.id);

    // 同じ origin の checkout を別の path に置いて登録し直す
    const relocatedPath = await tempDir("tidepool-reef-relocated-");
    await cp(old.path, relocatedPath, { recursive: true });
    await reRegister(db, reef, { name: "reef", path: relocatedPath, repo: old.repo });
    expect(injected()).toEqual([id]);

    const { workspace: moved } = await makeRemoteBackedWorkspace("reef-new");
    await reRegister(db, reef, moved);
    expect(injected()).toEqual([]);
  },
  GIT_FIXTURE_TEST_TIMEOUT,
);

it("candidate の記録は作成の時点のもので、修正値つきの承認が作るエントリも candidate の記録を継ぐ", () => {
  const { db } = board();
  const review = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const candidate = createBehaviorCandidate(db, fixtureMemoryWrites(registered(first)), { scope: "charts", path: "habits", title: "Squash", text: "Squash.", addressee: null, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } }, "worker", at).entry_id;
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
    createBehaviorCandidate(db, fixtureMemoryWrites(current), { scope: "charts", path: "habits", title, text: `${title}.`, addressee: null, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } }, "worker", at).entry_id;
  const replaces = [draft("Squash"), draft("Squash small")];
  const based_on_decision = logDecision(db, review, "the two say the same", "auditor", at, "worker");

  proposeMemoryChange(db, current, review.id, { op: "consolidate", text: { scope: "charts", path: "habits", title: "One rule", text: "One rule.", addressee: null }, replaces, based_on_decision, rationale: "r" }, "auditor", at);

  expect(listMemoryEntries(db, { state: "candidate" }).map((e) => [e.title, e.declared_repo])).toContainEqual(["One rule", "sinano/charts-next"]);
});

it("記憶の修理子は今の宣言を渡す —— 同じ path に食い違う Definition があっても、異議された書き込みの Definition を置き換えられる", () => {
  const { db } = board();
  const objected = registerTask(db, { type: "work", title: "index the tide charts", purpose: "p", completion_criteria: "c", workspace: "charts" }, at, ...HUMAN_WEBUI);
  markPickedUp(db, objected.id, at);
  defineMemoryBranch(db, registered(first), { scope: "charts", path: "tide", text: "Tide charts of the first repo.", author: HUMAN_AUTHOR }, "webui", at);
  const defined = defineMemoryBranch(db, registered(reRepoed), { scope: "charts", path: "tide", text: "Tide charts.", author: worker }, "worker", at, objected.id);
  raiseObjection(db, defined.event_id, "say which repo", at);
  commitTriage(db, at);
  const repairer = { taskId: listChildren(db, objected.id).find((c) => c.type === "memory_repair")!.id, agent: "deckhand" };

  repairReplace(db, fixtureMemoryWrites(registered(reRepoed)), repairer, { entry_id: defined.entry_id, text: "Tide charts of the next repo." }, at);

  expect(buildMemoryInjection(db, objected, reRepoed, "deckhand").section).toContain("- tide/ — Tide charts of the next repo.");
});
