import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { keptNestedWorktreeRef, keptWorktreeNestedRef, keptWorktreeRef, latestEventOfTask } from "../src/events.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { getTask, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { redoSetAside, releaseWorkspace, type TaskCheckoutPlace, type WorkspaceConfig, writeBoardRefs } from "../src/workspace.js";
import { FORMS } from "./broken-refs.js";
import { answerQuestionViaWebui, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, quarantineQuestion } from "./harness.js";
import { keptEvents, keptQuestions, leaveUntreeablePath, nestedRepo, releaseStoppedBefore, SEPARATE_STAGES } from "./kept-work-fixture.js";

// ADR 0506 決定1〜5: 止まった解放のやり直しが別の段に落ちても、各段は自分の起点を取り置き、その pickup の event と question は prefix の下の ref を
// 全部名指す —— 自分の段が書いていない ref は名前と盤面が書いた本文から言えることだけを言う。

vi.mock("../src/worker-tree-git-timeout.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/worker-tree-git-timeout.js")>(),
  WORKER_TREE_GIT_TIMEOUT_MS: 3000,
}));
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
const NOW = new Date("2026-12-16T00:00:00.000Z");
const WORKTREE_HOLDS = "the last state of the task checkout's worktree, with no history";
const LEGACY_WORKTREE_HOLDS = "the last state of the task checkout's worktree, regular files only, with no history";
const IGNORE_RULE = "The kept worktree applies its ignore rules only to files that the recorded parent does not track.";
const SCAFFOLD_HOLDS = "the last state of the nested repository scaffold, with no history";
let db: Db;
afterEach(() => db?.close());

/** 走る task の checkout —— 作業はまだ置かない。 */
async function pickedUp(name: string): Promise<{ named: WorkspaceConfig; task: Task; place: TaskCheckoutPlace; pickup: number; prefix: string }> {
  const named = await makeWorkspace(name);
  db = openDb(":memory:");
  const task = pickupTask(db, registerTask(db, { type: "work", title: "work", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
  const place = (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace;
  const pickup = latestEventOfTask(db, task.id, "task_picked_up")!.id;
  return { named, task, place, pickup, prefix: `refs/board/kept/${task.id}/${pickup}/` };
}

/** 走る task の checkout に、タスクブランチに無い別ブランチの commit(`side`)、tracked な symlink、入れ子の repo `scaffold` を置く。 */
async function session(name: string): Promise<{ named: WorkspaceConfig; task: Task; place: TaskCheckoutPlace; pickup: number; side: string; prefix: string }> {
  const picked = await pickedUp(name);
  const { task, place } = picked;
  git(place.path, "switch", "--quiet", "-c", "side");
  commitWork(place.path, "side.txt", "side\n");
  const side = git(place.path, "rev-parse", "HEAD");
  git(place.path, "switch", "--quiet", `task/${task.id}`);
  symlinkSync("README.md", join(place.path, "link"));
  git(place.path, "add", "link");
  git(place.path, "commit", "--quiet", "-m", "link the readme");
  nestedRepo(join(place.path, "scaffold"));
  return { ...picked, side };
}

/** 取り置きの event を書く前に止まる解放を1回撃つ。 */
const releaseStoppedBeforeTheKeptEvent = (place: TaskCheckoutPlace, task: Task) =>
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));

const setGitAside = (place: TaskCheckoutPlace) => renameSync(join(place.path, ".git"), join(place.path, "..", "git-aside"));
const restoreGit = (place: TaskCheckoutPlace) => renameSync(join(place.path, "..", "git-aside"), join(place.path, ".git"));
const keptRefs = (named: WorkspaceConfig, prefix: string) => git(named.path, "for-each-ref", "--format=%(refname) %(objectname)", prefix).split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
const valueOf = (named: WorkspaceConfig, ref: string) => git(named.path, "rev-parse", ref);

it("2段目が ref を書いて止まった解放のやり直しが1段目に落ちれば、1段目は自分の起点を取り置き、2段目の ref を本文の名札と除いた path で名指す(ADR 0506 決定1〜3)", async () => {
  const { named, task, place, pickup, side, prefix } = await session("stopped-second-stage-then-first");
  execFileSync("mkfifo", [join(place.path, "pipe")]);
  setGitAside(place);
  releaseStoppedBeforeTheKeptEvent(place, task);
  expect(keptRefs(named, prefix).map(([ref]) => ref).sort()).toEqual([keptWorktreeRef(task.id, pickup), keptWorktreeNestedRef(task.id, pickup)].sort());
  restoreGit(place);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const kept = keptRefs(named, prefix);
  expect(git(named.path, "rev-list", "--objects", "--no-object-names", ...kept.map(([, sha]) => sha)).split("\n")).toContain(side);
  const [event] = keptEvents(db, task.id);
  expect(event!.refs.map(({ ref }) => ref).sort()).toEqual(kept.map(([ref]) => ref).sort());
  expect(event!.refs).toContainEqual({ ref: keptWorktreeRef(task.id, pickup), sha: valueOf(named, keptWorktreeRef(task.id, pickup)), holds: WORKTREE_HOLDS });
  expect(event!.refs).toContainEqual({ ref: keptWorktreeNestedRef(task.id, pickup), sha: valueOf(named, keptWorktreeNestedRef(task.id, pickup)), holds: SCAFFOLD_HOLDS });
  expect(event!.refs).toContainEqual({ ref: keptNestedWorktreeRef(task.id, pickup), sha: valueOf(named, keptNestedWorktreeRef(task.id, pickup)), holds: SCAFFOLD_HOLDS });
  expect(event!.excluded).toEqual(["pipe"]);
  expect(event!.nested_repos).toEqual(["scaffold"]);
  expect(JSON.stringify(event)).not.toContain("uncommitted changes");
  const [question] = keptQuestions(db, task.id);
  for (const [ref, sha] of kept) expect(question!.purpose).toContain(`- ${ref} at ${sha}`);
  expect(question!.purpose).toContain(IGNORE_RULE);
  expect(question!.purpose).toContain(`These paths are not in ${keptWorktreeRef(task.id, pickup)} (a populated submodule or a file of a type the board could not keep):\n- pipe`);
  expect(existsSync(place.path)).toBe(false);
});

it.each([false, true])("release recovery retains the historical label for fallback refs written before ADR 0509 (readable: %s)", async (readable) => {
  const { named, task, place, pickup } = await session("stopped-legacy-fallback");
  const ref = keptWorktreeRef(task.id, pickup);
  const parent = git(named.path, "rev-parse", `task/${task.id}`);
  const sha = git(named.path, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", `${LEGACY_WORKTREE_HOLDS} — task ${task.id}`, "-m", "[]");
  writeBoardRefs(db, named, [[ref, sha]], () => git(named.path, "update-ref", ref, sha), { reason: "release", taskId: task.id, at: NOW });
  if (!readable) setGitAside(place);

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.refs).toContainEqual(expect.objectContaining({ ref, sha, holds: LEGACY_WORKTREE_HOLDS }));
  expect(keptQuestions(db, task.id)[0]!.purpose).not.toContain(IGNORE_RULE);
});

it("2段目が ref を書いて止まった解放のやり直しが1段目に落ちれば、1段目に取り置く作業が無くても event と question は2段目の ref を名指す(ADR 0506 決定1)", async () => {
  const { named, task, place, prefix } = await pickedUp("stopped-second-stage-then-first-with-nothing-to-keep");
  git(place.path, "worktree", "add", "--quiet", "--detach", join(place.path, "wt"), "HEAD");
  setGitAside(place);
  releaseStoppedBeforeTheKeptEvent(place, task);
  restoreGit(place);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const kept = keptRefs(named, prefix);
  expect(kept).toHaveLength(2);
  const events = keptEvents(db, task.id);
  expect(events).toHaveLength(1);
  expect(events[0]!.refs.map(({ ref }) => ref).sort()).toEqual(kept.map(([ref]) => ref).sort());
  const questions = keptQuestions(db, task.id);
  expect(questions).toHaveLength(1);
  for (const [ref, sha] of kept) expect(questions[0]!.purpose).toContain(`- ${ref} at ${sha}`);
  expect(existsSync(place.path)).toBe(false);
});

it.each([false, true])("a first-stage retry names linked worktrees from the fallback commit without guessing scopes (still registered: %s)", async (registered) => {
  const { named, task, place, pickup, prefix } = await session("stopped-second-stage-with-linked-worktree");
  git(place.path, "worktree", "add", "--quiet", "-b", "inside", join(place.path, "wt"));
  commitWork(join(place.path, "wt"), "inside.txt", "inside\n");
  setGitAside(place);
  releaseStoppedBeforeTheKeptEvent(place, task);
  restoreGit(place);
  if (!registered) {
    rmSync(join(place.path, ".git", "worktrees", "wt"), { recursive: true });
    rmSync(join(place.path, "wt"), { recursive: true });
  }

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [event] = keptEvents(db, task.id);
  const refs = event!.refs;
  expect(event!.items.filter(({ kind }) => kind === "linked_worktree")).toEqual([{ kind: "linked_worktree", name: "wt" }]);
  for (const ref of [keptWorktreeRef(task.id, pickup), keptWorktreeNestedRef(task.id, pickup)]) {
    expect(refs.find((kept) => kept.ref === ref)).toHaveProperty("worktree_paths", null);
  }
  expect(keptRefs(named, prefix).length).toBe(refs.length);
  expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual(SEPARATE_STAGES);
  expect(existsSync(place.path)).toBe(false);
});

it("1段目が ref を書いて止まった解放のやり直しが2段目に落ちれば、event と question は1段目の番号付きの ref を名札無しで、入れ子の worktree の項目を本文の名札で名指す(ADR 0506 決定1・3)", async () => {
  const { named, task, place, pickup, prefix } = await session("stopped-first-stage-then-second");
  releaseStoppedBeforeTheKeptEvent(place, task);
  const first = keptRefs(named, prefix);
  const numbered = `${prefix}0`;
  expect(first.map(([ref]) => ref)).toEqual(expect.arrayContaining([numbered, keptNestedWorktreeRef(task.id, pickup)]));
  setGitAside(place);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [event] = keptEvents(db, task.id);
  expect(event!.refs[0]!.ref).toBe(keptWorktreeRef(task.id, pickup));
  expect(event!.refs.map(({ ref }) => ref).sort()).toEqual(keptRefs(named, prefix).map(([ref]) => ref).sort());
  // ADR 0506 決定5: 2段目は .git を読めず linked worktree の有無を知らない —— 1段目の ref の位置は分からない
  expect(event!.refs).toContainEqual({ ref: numbered, sha: valueOf(named, numbered), worktree_paths: null });
  expect(event!.refs).toContainEqual({ ref: keptNestedWorktreeRef(task.id, pickup), sha: valueOf(named, keptNestedWorktreeRef(task.id, pickup)), holds: SCAFFOLD_HOLDS, worktree_paths: null });
  const purpose = keptQuestions(db, task.id)[0]!.purpose;
  expect(purpose).toContain(`- ${numbered} at ${valueOf(named, numbered)}\n`);
  expect(purpose).toContain(`- ${keptNestedWorktreeRef(task.id, pickup)} at ${valueOf(named, keptNestedWorktreeRef(task.id, pickup))}: ${SCAFFOLD_HOLDS}`);
  expect(existsSync(place.path)).toBe(false);
});

it("1段目が ref を書いて止まった解放のやり直しが2段目に落ちれば、入れ子の repo が無くても1段目の番号付きの ref の位置は分からないと記録し、自分を隠す .gitignore の観測は別々の段が並ぶという理由を残して解放は済む(ADR 0506 決定5、ADR 0511 決定3)", async () => {
  const { named, task, place, prefix } = await session("stopped-first-stage-then-second-without-nested");
  releaseStoppedBeforeTheKeptEvent(place, task);
  rmSync(join(place.path, "scaffold"), { recursive: true });
  setGitAside(place);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const numbered = `${prefix}0`;
  expect(keptEvents(db, task.id)[0]!.refs).toContainEqual({ ref: numbered, sha: valueOf(named, numbered), worktree_paths: null });
  expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual(SEPARATE_STAGES);
  expect(existsSync(place.path)).toBe(false);
});

it("1段目が ref を書いて止まった解放のやり直しが2段目に落ちて取り置けず盤面が checkout を持てば、持つ question は1段目の ref を名指し、作業が名前の場所に無いとは言わない(ADR 0506 決定1)", async () => {
  const { named, task, place, pickup, prefix } = await session("stopped-first-stage-then-held");
  releaseStoppedBeforeTheKeptEvent(place, task);
  setGitAside(place);
  leaveUntreeablePath(place.path);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(latestEventOfTask(db, task.id, "task_checkout_held")).toBeDefined();
  const purpose = keptQuestions(db, task.id)[0]!.purpose;
  const numbered = `${prefix}0`;
  expect(purpose).toContain(`- ${numbered} at ${valueOf(named, numbered)}\n`);
  expect(purpose).toContain(`- ${keptNestedWorktreeRef(task.id, pickup)} at ${valueOf(named, keptNestedWorktreeRef(task.id, pickup))}: ${SCAFFOLD_HOLDS}`);
  expect(purpose).not.toContain("kept in workspace");
  expect(existsSync(place.path)).toBe(true);
});

it("1段目が ref を書いて止まった解放のやり直しが2段目に落ちて盤面が checkout を持った後、取り置きをやり直す答えが取り置けば、event と書き直した question は1段目の ref を名指す(ADR 0506 決定1・3)", async () => {
  const { named, task, place, pickup, prefix } = await session("stopped-first-stage-then-held-then-redone");
  releaseStoppedBeforeTheKeptEvent(place, task);
  setGitAside(place);
  leaveUntreeablePath(place.path);
  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);
  rmSync(join(place.path, "git~1"), { recursive: true });
  const [question] = keptQuestions(db, task.id);

  redoSetAside(db, named, question!, NOW, "webui")?.();

  const numbered = `${prefix}0`;
  const nested = keptNestedWorktreeRef(task.id, pickup);
  const [event] = keptEvents(db, task.id);
  expect(event!.refs).toContainEqual({ ref: numbered, sha: valueOf(named, numbered), worktree_paths: null });
  expect(event!.refs).toContainEqual({ ref: nested, sha: valueOf(named, nested), holds: SCAFFOLD_HOLDS, worktree_paths: null });
  const purpose = getTask(db, question!.id)!.purpose;
  expect(purpose).toContain(`- ${numbered} at ${valueOf(named, numbered)}\n`);
  expect(purpose).toContain(`- ${nested} at ${valueOf(named, nested)}: ${SCAFFOLD_HOLDS}`);
});

it("同じ段のやり直しで、起点の値が今の観測と合わない番号付きの ref は名札を持たない(ADR 0506 決定4)", async () => {
  const { named, task, place, side, prefix } = await session("stopped-first-stage-moved-origin");
  releaseStoppedBeforeTheKeptEvent(place, task);
  const [stale] = keptRefs(named, prefix).find(([, sha]) => sha === side)!;
  git(place.path, "update-ref", "refs/heads/side", git(place.path, "commit-tree", `${side}^{tree}`, "-p", side, "-m", "moved after the stop"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(keptEvents(db, task.id)[0]!.refs).toContainEqual({ ref: stale, sha: side });
});

// ADR 0427 決定1・2: git は並びの先頭の壊れた packed-refs の行を黙って飛ばす —— 短い一覧を取り置きの全部として人間に言わない
it("ref を書いて止まった解放のやり直しの前に最初の取り置きの ref が packed-refs で壊れれば、短い一覧の event を書かず、読めない ref を言う workspace の Quarantine を1つ立てる", async () => {
  const { named, task, place, prefix } = await session("stopped-first-stage-then-broken-kept-ref");
  releaseStoppedBeforeTheKeptEvent(place, task);
  answerQuestionViaWebui(db, quarantineQuestion(db, "workspace", named.name)!, ["repaired by hand"], NOW);
  const [, breakPackedLine] = FORMS[1]!;
  breakPackedLine(named, `${prefix}0`);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(keptEvents(db, task.id)).toEqual([]);
  expect(openQuarantineValues(db, "workspace")).toEqual([named.name]);
  expect(quarantineQuestion(db, "workspace", named.name)!.purpose).toMatch(new RegExp(`git could not read .*${prefix}0`, "s"));
  expect(existsSync(place.path)).toBe(true);
});
