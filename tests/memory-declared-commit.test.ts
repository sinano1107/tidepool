import { realpathSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import type { Declaration, Declarations } from "../src/declarations.js";
import { DomainError } from "../src/domain-error.js";
import { humanMemoryDoor } from "../src/human-memory-door.js";
import {
  approveMemoryProposal,
  browseMemory,
  buildMemoryInjection,
  currentDeclarations,
  defineMemoryBranch,
  HUMAN_AUTHOR,
  humanEntryInput,
  invalidateMemoryEntry,
  listMemoryEntries,
  memoryWriteDeps,
  moveMemory,
  moveMemoryBranch,
  OneTreeError,
  readMemory,
  rebuildMemoryIndex,
  recordKnowledge,
  restoreMemoryEntry,
  searchMemory,
} from "../src/memory.js";
import { type MemoryProposal, registerTask, type Task } from "../src/tasks.js";
import { createWorkspace, deleteWorkspace } from "../src/workspace-create.js";
import { FORMS } from "./broken-refs.js";
import { fixtureMemoryWrites } from "./declared.js";
import { FakeClock } from "./fakes.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeShallowWorkspace, makeWorkspace, recordTaskBranchCreated, seedOtherTaskBranch, seedTaskBranch, shimGit } from "./harness.js";
import { deletionReaders, openBoard, type RegisteredReef, registeredReef, reRegister } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** repo の無い宣言の記録(ADR 0435 決定2、GLOSSARY.md「視界」)の domain 層: workspace のエントリは書いた時点の保護ブランチの commit を伴い、
 *  その commit が読み手の今の checkout の保護ブランチの祖先か同じときだけ視界に入る。git は本物の checkout。 */
const at = new Date("2026-11-30T00:00:00.000Z");
const registered = (declaration: Declaration): Declarations => (name) => (name === declaration.name ? declaration : undefined);

/** repo を宣言しない `charts` の checkout —— 根の commit だけの checkout は同じ秒に作った別の checkout と同じ sha になるので、仕事を1つ積む。 */
async function localCharts(): Promise<Declaration> {
  const { path } = await makeWorkspace("charts");
  commitWork(path, "tide.csv", `tides of ${path}\n`);
  return { name: "charts", path };
}

/** `from` の checkout を別の path に複製した、同じ名前の宣言。 */
async function copied(from: Declaration): Promise<Declaration> {
  const path = await tempDir("tidepool-charts-copy-");
  await cp(from.path, path, { recursive: true });
  return { name: from.name, path };
}

/** registry に repo を宣言しない `reef` を登録した盤面 —— 今の宣言は registry から引き(currentDeclarations)、読み手は今の登録で注入を組む。 */
async function reefBoard() {
  const { db, clock } = await openBoard();
  const task = registerTask(db, { type: "work", title: "fix tide chart", purpose: "chart drifts", completion_criteria: "tests pass" }, at, ...HUMAN_WEBUI);
  const { path } = await makeWorkspace("reef");
  commitWork(path, "tide.csv", `tides of ${path}\n`);
  const reef = await registeredReef({ name: "reef", path }, clock);
  const write = (title = "Tide chart source") =>
    recordKnowledge(db, fixtureMemoryWrites(currentDeclarations({ resolveWorkspace: reef.resolve })), humanEntryInput(db, { workspace: "reef", path: "tide", title, text: `${title}.` }), "webui", at).entry_id;
  const injected = (reader: Task) => buildMemoryInjection(db, reader, reef.resolve("reef"), "deckhand").entries.map((e) => e.id);
  return { db, task, reef, write, injected };
}

/** 削除の扉 → 登録の扉の create モードで `reef` を規約の置き場に作り直す。`between` は2つの扉の間。 */
async function recreate(db: Db, reef: RegisteredReef, between = () => {}): Promise<void> {
  await deleteWorkspace({ name: "reef", confirm: true }, { ...reef.admin, db, ...deletionReaders(db, reef.resolve) });
  between();
  await createWorkspace({ name: "reef", mode: "create" }, { ...reef.admin, db });
}

/** task `taskId` の worker の書き込み(書き手の task を渡す verb の形)。 */
const workerNote = (db: Db, declaration: Declaration, taskId: string) =>
  recordKnowledge(
    db,
    fixtureMemoryWrites(registered(declaration)),
    { scope: declaration.name, path: "tide", title: "Worker tide note", text: "The worker read tides.csv.", source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } },
    "worker",
    at,
    taskId,
  ).entry_id;

/** 人間の記憶の扉(settings の HTTP と管理MCP が通る)。 */
const doorOf = (db: Db, declaration: Declaration) =>
  humanMemoryDoor({ db, clock: new FakeClock(), resolveWorkspace: (name) => ({ ...declaration, name: name! }) }, "webui");
const humanWrite = (db: Db, declaration: Declaration) => doorOf(db, declaration).recordKnowledge({ workspace: declaration.name, path: "tide", title: "t", text: "x" });

function thrownBy(run: () => unknown): Error {
  try {
    run();
  } catch (err) {
    return err as Error;
  }
  throw new Error("did not throw");
}

function board() {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "fix tide chart", purpose: "chart drifts", completion_criteria: "tests pass" }, at, ...HUMAN_WEBUI);
  /** 人間の直書き(task を持たない書き手)。 */
  const write = (declaration: Declaration, title = "Tide chart source") =>
    recordKnowledge(db, fixtureMemoryWrites(registered(declaration)), humanEntryInput(db, { workspace: "charts", path: "tide", title, text: `${title}: the chart reads tides.csv.` }), "webui", at).entry_id;
  const injected = (declaration: Declaration) => buildMemoryInjection(db, task, declaration, "deckhand").entries.map((e) => e.id);
  const reader = { taskId: task.id, scope: "charts", agent: "deckhand" };
  const found = (declaration: Declaration) => searchMemory(db, registered(declaration), reader, { query: "tide" }, at).results.map((r) => r.id);
  const browsed = (declaration: Declaration) => browseMemory(db, registered(declaration), reader, { prefix: "tide" }, at).entries.map((e) => e.id);
  const read = (declaration: Declaration, id: number) => readMemory(db, registered(declaration), reader, { ids: [id] }, at).entries.map((e) => e.id);
  return { db, task, write, injected, found, browsed, read };
}

it("repo の無い宣言で書いた記録は、同じ checkout の読み手の視界にある —— 注入・search・browse に出て、rebuild の後も残る", async () => {
  const { db, write, injected, found, browsed } = board();
  const charts = await localCharts();
  const id = write(charts);

  expect([injected(charts), found(charts), browsed(charts)]).toEqual([[id], [id], [id]]);
  rebuildMemoryIndex(db, "human", "webui", at);
  expect(injected(charts)).toEqual([id]);
});

it("保護ブランチが進んだ後も、前に書いた記録は視界に残る(書いた時点の commit は今の保護ブランチの祖先)", async () => {
  const { write, injected } = board();
  const charts = await localCharts();
  const id = write(charts);

  commitWork(charts.path, "more.csv", "more tides\n");

  expect(git(charts.path, "rev-list", "--count", "main")).toBe("3");
  expect(injected(charts)).toEqual([id]);
});

it("worker の書き込みは task の fork 元の commit を、人間の直書きは保護ブランチの先端を記録する —— fork 元の時点の写しには worker の記録だけが効く", async () => {
  const { db, task, write, injected } = board();
  const charts = await localCharts();
  seedTaskBranch(db, charts, task.id);
  const copy = await copied(charts);
  commitWork(charts.path, "more.csv", "more tides\n");
  const worker = workerNote(db, charts, task.id);
  const human = write(charts);

  expect(injected(charts).sort()).toEqual([worker, human].sort());
  expect(injected(copy)).toEqual([worker]);
});

it("fork 元が祖先の task のブランチの worker の記録は、系譜が保護ブランチを離れた commit —— fork 元が保護ブランチに無くても記憶は効く", async () => {
  const { db, task, injected } = board();
  const charts = await localCharts();
  const fork = seedOtherTaskBranch(db, charts, task.id);
  expect(() => git(charts.path, "merge-base", "--is-ancestor", fork, "main")).toThrow();
  const id = workerNote(db, charts, task.id);

  expect(injected(charts)).toEqual([id]);
});

it("checkout が持たない fork 元を記録した task の worker は、保護ブランチの先端を記録する", async () => {
  const { db, task, injected } = board();
  const charts = await localCharts();
  recordTaskBranchCreated(db, task.id, "1".repeat(40), "charts");
  const id = workerNote(db, charts, task.id);

  expect(injected(charts)).toEqual([id]);
});

it("publish の後も記憶が続く —— repo の無い宣言で書いた記録は、同じ履歴を push して repo を宣言した checkout の保護ブランチにも含まれる", async () => {
  const { write, injected } = board();
  const charts = await localCharts();
  const id = write(charts);
  const origin = await tempDir("tidepool-charts-origin-");
  git(origin, "init", "--quiet", "--bare", "-b", "main");
  git(charts.path, "remote", "add", "origin", origin);
  git(charts.path, "push", "--quiet", "-u", "origin", "main");

  expect(injected({ ...charts, repo: origin })).toEqual([id]);
});

// ADR 0435 決定2(Status 追記)/ ADR 0399 決定3: 履歴が同じでも、repo を持つ記録は repo の無い宣言と一致しない —— 続けるのは人間の引き継ぎだけ
it("repo を宣言して書いた記録は、origin を外した同じ checkout を repo の無い宣言で登録し直すと視界に無い —— 注入にも search・browse・read にも出ない", async () => {
  const { write, injected, found, browsed, read } = board();
  const charts = await localCharts();
  const origin = await tempDir("tidepool-charts-origin-");
  git(origin, "init", "--quiet", "--bare", "-b", "main");
  git(charts.path, "remote", "add", "origin", origin);
  git(charts.path, "push", "--quiet", "-u", "origin", "main");
  const published = { ...charts, repo: origin };
  const id = write(published);
  expect([injected(published), found(published), browsed(published), read(published, id)]).toEqual([[id], [id], [id], [id]]);

  git(charts.path, "remote", "remove", "origin");

  expect([injected(charts), found(charts), browsed(charts), read(charts, id)]).toEqual([[], [], [], []]);
});

it("ローカルのまま path を移した後も記憶が続く —— 削除の扉 → 登録の扉で複製した checkout に登録し直す", async () => {
  const { db, task, reef, write, injected } = await reefBoard();
  const id = write();
  const moved = await copied(reef.resolve("reef"));

  await reRegister(db, reef, { name: "reef", path: moved.path });

  expect(injected(task)).toEqual([id]);
});

it("規約の置き場の旧い checkout が消えた後、同じ名前を create モードで同じ path に `git init` からの別の project として作り直すと、旧い記憶は効かない", async () => {
  const { db, task, reef, write, injected } = await reefBoard();
  await recreate(db, reef);
  const old = reef.resolve("reef").path;
  // create モードの根の commit は同じ秒なら同じ sha になる —— 記録は根より先の commit に書く
  commitWork(old, "tide.csv", "tides of the old project\n");
  write();

  await recreate(db, reef, () => rmSync(old, { recursive: true, force: true }));

  expect(reef.resolve("reef").path).toBe(old);
  expect(git(old, "rev-list", "--count", "main")).toBe("1");
  expect(injected(task)).toEqual([]);
});

it("create モードが置き場に残った旧い checkout を孤児として流用した場合は、記憶が続く", async () => {
  const { db, task, reef, write, injected } = await reefBoard();
  await recreate(db, reef);
  const id = write();
  const orphan = reef.resolve("reef").path;

  await recreate(db, reef);

  expect(reef.resolve("reef").path).toBe(orphan);
  expect(injected(task)).toEqual([id]);
});

it("1つの checkout から複製した2つは、複製の前の記録だけを共有する —— 複製の後に一方で書いた記録は他方に効かない", async () => {
  const { db, task, reef, write, injected } = await reefBoard();
  const before = write("Before the copy");
  const copy = await copied(reef.resolve("reef"));
  commitWork(reef.resolve("reef").path, "more.csv", "more tides\n");
  const after = write("After the copy");
  expect(injected(task).sort()).toEqual([before, after].sort());

  await reRegister(db, reef, { name: "reef", path: copy.path });

  expect(injected(task)).toEqual([before]);
});

it("保護ブランチの履歴を書き換えると、書き換えで外れた commit の上で書いた記録は効かない —— 書き換えた後に書いた記録は効く", async () => {
  const { write, injected } = board();
  const charts = await localCharts();
  commitWork(charts.path, "more.csv", "more tides\n");
  const before = write(charts, "Before the rewrite");
  git(charts.path, "reset", "--quiet", "--hard", "HEAD~1");
  commitWork(charts.path, "other.csv", "other tides\n");
  const after = write(charts, "After the rewrite");

  expect(injected(charts)).toEqual([after]);
  expect(before).toBeLessThan(after);
});

it("repo の無い登録の孤立は書いた時点の commit で名指して今の登録へ移せる —— 今の checkout の履歴にある commit は孤立でないので拒む(ADR 0435 決定3)", async () => {
  const { db, write, injected } = board();
  const [first, remade] = [await localCharts(), await localCharts()];
  const [old, current] = [write(first), write(remade)];
  const carry = (from: Declaration) =>
    moveMemoryBranch(db, registered(remade), { scope: "charts", path: "tide", record: { commit: git(from.path, "rev-parse", "main") }, to_scope: "charts", to_path: "tide", mover: HUMAN_AUTHOR }, "webui", at);

  expect(() => carry(remade)).toThrow("is not known to differ from the current declaration of workspace charts");
  const { moved } = carry(first);

  expect(moved.map((m) => m.entry_id)).toEqual([old]);
  expect(injected(remade).sort()).toEqual([current, moved[0]!.successor_id].sort());
});

it("fork 元の履歴が保護ブランチから切れても、commit 出所には解いた checkout の記録が残り、移動でも継ぐ", async () => {
  const { db, task, injected } = board();
  const charts = await localCharts();
  const declarations = registered(charts);
  seedTaskBranch(db, charts, task.id);
  const cited = git(charts.path, "rev-parse", "main");
  const rewritten = git(charts.path, "commit-tree", "main^{tree}", "-m", "Restart protected history");
  git(charts.path, "update-ref", "refs/heads/main", rewritten);

  const { entry_id } = recordKnowledge(db, memoryWriteDeps(declarations), {
    scope: "charts", path: "tide", title: "Tide charts", text: "The chart reads tides.csv.",
    source: { commit: cited.slice(0, 10) }, author: { activity: "worker_verb", name: "deckhand" },
  }, "worker", at, task.id);

  const source = { kind: "commit", ref: cited, declared_repo: null, declared_commit: rewritten };
  expect(listMemoryEntries(db, {})).toMatchObject([{ id: entry_id, declared_repo: null, declared_commit: null, source }]);
  expect(injected(charts)).toEqual([]);
  const moved = moveMemory(db, declarations, { entry_id, scope: null, path: "tide", mover: HUMAN_AUTHOR }, "webui", at).entry_id;
  expect(listMemoryEntries(db, { scope: null })).toMatchObject([{ id: moved, source }]);
});

it("書き込みの門は repo の無い登録中の workspace の Definition を数える —— 1枝1定義の門も一木の門も拒む", async () => {
  const { db } = board();
  const charts = await localCharts();
  const define = (text: string) => defineMemoryBranch(db, registered(charts), { scope: "charts", path: "tide", text, author: HUMAN_AUTHOR }, "webui", at);
  define("Tide charts.");

  expect(() => define("A second definition.")).toThrow("branch tide is already defined in this scope");
  expect(() =>
    recordKnowledge(db, fixtureMemoryWrites(registered(charts)), humanEntryInput(db, { workspace: null, path: "tide/x", title: "Whole-board tide", text: "Tides everywhere." }), "webui", at),
  ).toThrow(OneTreeError);
});

it("git が答えられない比べ方は視界に入れず、注入は投げない —— checkout が消えた・保護ブランチが未生", async () => {
  const { write, injected } = board();
  const charts = await localCharts();
  write(charts);
  const gone = await copied(charts);
  rmSync(gone.path, { recursive: true, force: true });

  expect(injected(gone)).toEqual([]);
  expect(injected({ ...charts, branch: "trunk" })).toEqual([]);
});

it("git が答えられない宣言の下でも、書き込みの門は repo の無い登録の Definition を数える —— 一木の門も、2つ目の生きた Definition を作る復元も拒む", async () => {
  const { db } = board();
  const charts = await localCharts();
  const define = (text: string) => defineMemoryBranch(db, registered(charts), { scope: "charts", path: "tide", text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const dropped = define("Tide charts.");
  invalidateMemoryEntry(db, { entry_id: dropped, reason: "environment" }, "human", "webui", at);
  commitWork(charts.path, "more.csv", "more tides\n");
  const live = define("Tide charts, again.");
  const unanswerable = registered({ ...charts, branch: "trunk" });

  expect(() =>
    recordKnowledge(db, fixtureMemoryWrites(unanswerable), humanEntryInput(db, { workspace: null, path: "tide/x", title: "Whole-board tide", text: "Tides everywhere." }), "webui", at),
  ).toThrow(OneTreeError);
  expect(() => restoreMemoryEntry(db, unanswerable, { entry_id: dropped, restorer: HUMAN_AUTHOR }, "webui", at)).toThrow(`branch tide is already defined in that scope by entry ${live}`);
});

it("視界の外の commit の記録の Definition は、どの commit で書いたかを問わず1つの線 —— 履歴を書き換えた後も、2つ目の生きた Definition を作る復元は拒む", async () => {
  const { db } = board();
  const charts = await localCharts();
  const define = (text: string) => defineMemoryBranch(db, registered(charts), { scope: "charts", path: "tide", text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const dropped = define("Tide charts.");
  invalidateMemoryEntry(db, { entry_id: dropped, reason: "environment" }, "human", "webui", at);
  commitWork(charts.path, "more.csv", "more tides\n");
  const live = define("Tide charts, again.");
  git(charts.path, "reset", "--quiet", "--hard", "HEAD~2");
  commitWork(charts.path, "other.csv", "other tides\n");

  expect(() => restoreMemoryEntry(db, registered(charts), { entry_id: dropped, restorer: HUMAN_AUTHOR }, "webui", at)).toThrow(`branch tide is already defined in that scope by entry ${live}`);
});

it("保護ブランチが引けない repo の無い宣言の下の書き込みは、記録を付けられないので workspace と保護ブランチを名指して拒む", async () => {
  const { db, write, injected } = board();
  const charts = await localCharts();
  const gone = await copied(charts);
  rmSync(gone.path, { recursive: true, force: true });

  expect(() => write({ ...charts, branch: "trunk" })).toThrow(DomainError);
  expect(() => write({ ...charts, branch: "trunk" })).toThrow("workspace charts's protected branch trunk");
  expect(() => humanWrite(db, gone)).toThrow(DomainError);
  expect(() => humanWrite(db, gone)).toThrow(`the directory ${gone.path} does not exist`);
  expect(injected(charts)).toEqual([]);
});

it.each(FORMS)("保護ブランチが%sなら、repo の無い宣言の下の worker の書き込みは `DomainError` でない失敗で ref を名指して落ち、何も残さず、直した後は通る(ADR 0424 決定2)", async (_, breaks) => {
  const { db, task } = board();
  const charts = await localCharts();
  const repair = breaks(charts, "refs/heads/main");

  const failure = thrownBy(() => workerNote(db, charts, task.id));
  expect(failure).not.toBeInstanceOf(DomainError);
  expect(failure.message).toMatch(/git could not read .*refs\/heads\/main/s);
  expect(listMemoryEntries(db, {})).toEqual([]);

  repair();
  expect(() => workerNote(db, charts, task.id)).not.toThrow();
});

it.each(FORMS)("保護ブランチが%sなら、人間の扉の記録と移動は ref を名指して手で直すよう拒み、何も残さず、直した後は通る(ADR 0427 決定3)", async (_, breaks) => {
  const { db } = board();
  const charts = await localCharts();
  const door = doorOf(db, charts);
  const whole = door.recordKnowledge({ workspace: null, path: "tide", title: "Whole-board tide note", text: "x" }).entry_id;
  const before = listMemoryEntries(db, {});
  const repair = breaks(charts, "refs/heads/main");
  const writes: Array<() => unknown> = [
    () => humanWrite(db, charts),
    () => door.defineBranch({ workspace: "charts", path: "rocks", text: "Rocks." }),
    () => door.recordBehavior({ workspace: "charts", path: "tide", title: "t", text: "x", addressee: null }),
    () => door.move({ entry_id: whole, workspace: "charts", path: "moved" }),
    () => door.moveBranch({ workspace: null, path: "tide", to_workspace: "charts", to_path: "carried" }),
  ];

  for (const refused of writes) {
    expect(refused).toThrow(DomainError);
    expect(refused).toThrow(/git could not read .*refs\/heads\/main.*Repair it by hand/s);
  }
  expect(listMemoryEntries(db, {})).toEqual(before);

  repair();
  expect(writes[0]).not.toThrow();
});

it("保護ブランチの読みが host の失敗で落ちれば、人間の扉は壊れた ref と言わずに拒む", async () => {
  const { db } = board();
  const charts = await localCharts();
  await shimGit({ fails: ["rev-parse", "fatal: write error: No space left on device", realpathSync(charts.path)] });

  const refusal = thrownBy(() => humanWrite(db, charts));
  expect(refusal).toBeInstanceOf(DomainError);
  expect(refusal.message).toContain("the host is out of space");
  expect(refusal.message).not.toMatch(/could not read|Repair it by hand/);
  expect(listMemoryEntries(db, {})).toEqual([]);
});

it("保護ブランチが読めなくても、提案の承認は通る —— 修正値つきの承認は candidate の記録を継ぎ、盤面全体への移動は記録を持たないので、どちらも読まない", async () => {
  const { db, task, write } = board();
  const charts = await localCharts();
  const moved = write(charts);
  const candidate = workerNote(db, charts, task.id);
  FORMS[0]![1](charts, "refs/heads/main");
  const approve = (proposal: MemoryProposal, amendment?: { text: string }) => approveMemoryProposal(db, registered(charts), proposal, "question-1", "webui", at, amendment);

  const amended = approve({ kind: "memory", op: "approve", candidate_id: candidate, replaces: [] }, { text: "The worker read tides.csv twice." });
  approve({ kind: "memory", op: "move", moves: [{ id: moved, version: moved, path: "tide" }], replaces: [] });

  const entries = listMemoryEntries(db, {});
  expect(entries.find((e) => e.id === amended)?.text).toBe("The worker read tides.csv twice.");
  expect(entries.filter((e) => e.scope === null).map((e) => e.title)).toEqual(["Tide chart source"]);
});

it("fork 元と保護ブランチの比較が git の失敗で落ちれば、worker の書き込みは「共通の履歴が無い」と記録せずに拒む", async () => {
  const { db } = board();
  const charts = await localCharts();
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, task.id, git(charts.path, "rev-parse", "main"), "charts");
  await shimGit({ fails: ["merge-base", "fatal: the object store cannot be read", realpathSync(charts.path)] });

  expect(() => workerNote(db, charts, task.id)).toThrow("the object store cannot be read");
  expect(listMemoryEntries(db, {})).toEqual([]);
});

it("shallow な checkout でも、書いた時点の commit は今の保護ブランチの履歴で読める", async () => {
  const { write, injected } = board();
  const shallow = await makeShallowWorkspace("charts");
  const charts = { name: "charts", path: shallow.path };
  const id = write(charts);
  commitWork(charts.path, "more.csv", "more tides\n");

  expect(injected(charts)).toEqual([id]);
});
