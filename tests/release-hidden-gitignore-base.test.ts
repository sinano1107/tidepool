import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { type EventKind, keptNestedWorktreeRef, keptWorktreeNestedRef, keptWorktreeRef, latestEventOfTask } from "../src/events.js";
import { getTask, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { releaseWorkspace, type TaskCheckoutPlace, type WorkspaceConfig, writeBoardRefs } from "../src/workspace.js";
import { addSubmodule, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, submoduleSource } from "./harness.js";
import { keptEvents, releaseStoppedBefore } from "./kept-work-fixture.js";
import { announceThenCrash } from "./landing-fixture.js";

// ADR 0511 決定1・2: 隠れた宣言の検査(ADR 0499 決定6)は、取り置きと WIP の書き手が種にした worktree と base で、入れ子の repo も記録にある
// 宣言も判じる —— 門の無い解放でも `task/<id>` の tip から導き直さない(#4813)

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
const NOW = new Date("2026-12-17T00:00:00.000Z");
let db: Db;
afterEach(() => db?.close());

/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function pickedUp(name: string, seed?: (named: WorkspaceConfig) => void, type: "work" | "review" = "work"): Promise<{ named: WorkspaceConfig; task: Task; place: TaskCheckoutPlace }> {
  const named = await makeWorkspace(name);
  seed?.(named);
  db = openDb(":memory:");
  const task = pickupTask(db, registerTask(db, { type, title: "work", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
  return { named, task, place: (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace };
}

/** `checkout` の `path` に `source` を submodule として足して commit する。 */
function commitSubmodule(checkout: string, source: string, path: string): void {
  addSubmodule(checkout, source, path);
  git(checkout, "commit", "--quiet", "-m", `add the submodule ${path}`);
}

/** 名前の場所の main に submodule `sub` を置く seed。 */
const seedSubmodule = (source: string) => (named: WorkspaceConfig) => commitSubmodule(named.path, source, "sub");

/** `dir` に、自分を隠す `.gitignore` を置く。 */
function hideItself(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "*\n");
}

/** worker の HEAD が submodule `sub` を外し、`sub` を普通の入れ子の repo にして、中に自分を隠す `.gitignore` を置く。 */
function dropSubmoduleForNestedRepo(checkout: string): void {
  git(checkout, "rm", "--quiet", "sub");
  git(checkout, "commit", "--quiet", "-m", "drop the submodule");
  mkdirSync(join(checkout, "sub"));
  git(join(checkout, "sub"), "init", "--quiet");
  hideItself(join(checkout, "sub", "x"));
}

/** `checkout` に、自分を隠す `d/x/.gitignore` を commit する。 */
function commitHiddenDeclaration(checkout: string): void {
  hideItself(join(checkout, "d", "x"));
  git(checkout, "add", "-f", "d/x/.gitignore");
  git(checkout, "commit", "--quiet", "-m", "force a hidden declaration");
}

/** 名前の場所の main に自分を隠す `d/x/.gitignore` を置く seed —— `task/<id>` の tip が tracked で持つ。 */
const seedHiddenDeclaration = (named: WorkspaceConfig) => commitHiddenDeclaration(named.path);

/** worker が自分を隠す `d/x/.gitignore` を commit し、WIP を残す。 */
function commitHiddenDeclarationAndLeaveWip(checkout: string): void {
  commitHiddenDeclaration(checkout);
  writeFileSync(join(checkout, "edit.txt"), "wip\n");
}

/** 空の tree を持つ、どこからも辿れない commit に `other` ブランチを立てる —— 1段目が取り置く。 */
function leaveEmptyBranch(checkout: string): void {
  git(checkout, "branch", "other", git(checkout, "commit-tree", "-m", "other", git(checkout, "hash-object", "-t", "tree", "-w", "/dev/null")));
}

/** `leaveEmptyBranch` の `other` を1段目が取り置いて event を書いた後に止まり、`other` が消える —— やり直しは運ぶ経路に入る。 */
function firstStageKeptThenStopped(place: TaskCheckoutPlace, task: Task): void {
  leaveEmptyBranch(place.path);
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  expect(keptEvents(db, task.id)).toHaveLength(1);
  git(place.path, "branch", "-D", "other");
}

/** 名前の場所から `task/<id>` を盤面の ref の書き込みとして消す —— 解放の `namedTip` が空になる。 */
function dropTaskBranch(named: WorkspaceConfig, task: Task): void {
  const ref = `refs/heads/task/${task.id}`;
  writeBoardRefs(db, named, [[ref, ""]], () => git(named.path, "update-ref", "-d", ref), { reason: "release", taskId: task.id, at: NOW });
}

/** `.git` を脇に置いた解放を1回撃って `kind` の event の前で止め、`.git` を戻す。`worktrees` は同じく `.git` を脇に置く linked worktree。 */
function releaseStoppedWithoutGit(place: TaskCheckoutPlace, task: Task, kind: EventKind, worktrees: string[] = []): void {
  const dirs = [place.path, ...worktrees];
  const asides = dirs.map((_, i) => join(place.path, "..", `git-aside-${i}`));
  dirs.forEach((dir, i) => renameSync(join(dir, ".git"), asides[i]!));
  releaseStoppedBefore(db, kind, () => releaseWorkspace(db, place, task, NOW));
  dirs.forEach((dir, i) => renameSync(asides[i]!, join(dir, ".git")));
}

const hiddenGitignores = (task: Task) => latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores;

/** ADR 0511 決定3: 別々の段が並ぶ解放の記録に残る理由。 */
const SEPARATE_STAGES = { reason: "the release record may hold work from separate stages of this release, so the board did not check the task checkout for hidden .gitignore files" };

it("a submodule the worker's HEAD added is a base gitlink, so the release kept at the gate's judgment does not name a hidden declaration inside it", async () => {
  const { task, place } = await pickedUp("base-head-adds-submodule");
  commitSubmodule(place.path, await submoduleSource("base-head-adds-submodule-source"), "sub");
  hideItself(join(place.path, "sub", "x"));

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.refused).toMatchObject({ kind: "diff", entries: [{ axis: "gitlink", path: "sub" }] });
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("a gitlink the worker's HEAD removed is no base gitlink, so a nested repo made at its path is walked and its hidden declaration named", async () => {
  const { task, place } = await pickedUp("base-head-drops-submodule", seedSubmodule(await submoduleSource("base-head-drops-submodule-source")));
  dropSubmoduleForNestedRepo(place.path);

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.nested_repos).toEqual(["sub"]);
  expect(hiddenGitignores(task)).toEqual({ paths: ["sub/x/.gitignore"] });
});

it("a submodule HEAD added inside a tracked dir later turned into a nested repo is a base gitlink, so the walk does not enter it", async () => {
  const { task, place } = await pickedUp("base-nested-submodule", (named) => {
    mkdirSync(join(named.path, "outer"));
    writeFileSync(join(named.path, "outer", "tracked.txt"), "tracked\n");
    git(named.path, "add", "outer");
    git(named.path, "commit", "--quiet", "-m", "a tracked dir");
  });
  commitSubmodule(place.path, await submoduleSource("base-nested-submodule-source"), "outer/sub");
  git(join(place.path, "outer"), "init", "--quiet");
  hideItself(join(place.path, "outer", "sub"));

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.nested_repos).toEqual(["outer"]);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("with no task branch, the second stage's base is the fork source it kept onto, so a hidden declaration inside the fork source's gitlink is not named", async () => {
  const { named, task, place } = await pickedUp("base-second-stage-fork-source", seedSubmodule(await submoduleSource("base-second-stage-fork-source-source")));
  dropTaskBranch(named, task);
  git(join(place.path, "sub"), "init", "--quiet");
  hideItself(join(place.path, "sub", "x"));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "rev-parse", `${keptWorktreeRef(task.id, keptEvents(db, task.id)[0]!.pickup)}^`)).toBe(git(named.path, "rev-parse", "main"));
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("a kept linked worktree's own head is its base, so a submodule in that head is not walked", async () => {
  const { task, place } = await pickedUp("base-linked-worktree-head");
  const wt = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "-b", "side", wt);
  commitSubmodule(wt, await submoduleSource("base-linked-worktree-head-source"), "sub");
  hideItself(join(wt, "sub", "x"));

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)).toHaveLength(1);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it.each([true, false])("when a stopped second stage and a finishing first stage share one record, the check records why instead of naming hidden declarations (task branch present: %s, ADR 0511 決定3)", async (withTaskBranch) => {
  const { named, task, place } = await pickedUp("base-both-stages", seedSubmodule(await submoduleSource("base-both-stages-source")));
  if (!withTaskBranch) dropTaskBranch(named, task);
  dropSubmoduleForNestedRepo(place.path);
  releaseStoppedWithoutGit(place, task, "task_checkout_beyond_branch_kept");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual(expect.arrayContaining([keptWorktreeRef(task.id, kept!.pickup), keptNestedWorktreeRef(task.id, kept!.pickup)]));
  expect(hiddenGitignores(task)).toEqual(SEPARATE_STAGES);
});

it("when a stopped second stage kept a submodule the worker's HEAD added and a finishing first stage shares its record, the check records why instead of naming the hidden declaration inside it (ADR 0511 決定3)", async () => {
  const { task, place } = await pickedUp("base-both-stages-head-adds");
  commitSubmodule(place.path, await submoduleSource("base-both-stages-head-adds-source"), "sub");
  hideItself(join(place.path, "sub", "x"));
  releaseStoppedWithoutGit(place, task, "task_checkout_beyond_branch_kept");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual(expect.arrayContaining([keptWorktreeRef(task.id, kept!.pickup), keptWorktreeNestedRef(task.id, kept!.pickup)]));
  expect(hiddenGitignores(task)).toEqual(SEPARATE_STAGES);
});

it("a second stage that wrote its event alone is the record's one stage on a retry that finds .git readable, so the check uses its base (ADR 0511 決定3)", async () => {
  const { task, place } = await pickedUp("base-second-stage-event-alone", seedSubmodule(await submoduleSource("base-second-stage-event-alone-source")));
  dropSubmoduleForNestedRepo(place.path);
  releaseStoppedWithoutGit(place, task, "task_checkout_released");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(keptEvents(db, task.id)).toHaveLength(1);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("when a stopped second stage did not tell a linked worktree the finishing first stage knows, the record holds no base for that worktree, so the hidden declaration in its submodule is named (ADR 0511 決定2)", async () => {
  const { task, place } = await pickedUp("base-linked-worktree-first-stage-only", seedSubmodule(await submoduleSource("base-linked-worktree-first-stage-only-source")));
  const wt = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "--detach", wt);
  git(join(wt, "sub"), "init", "--quiet");
  hideItself(join(wt, "sub", "x"));
  releaseStoppedWithoutGit(place, task, "task_checkout_beyond_branch_kept", [wt]);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.items).toEqual([{ kind: "linked_worktree", name: "wt" }]);
  expect(kept!.refs.filter(({ ref }) => ref === keptWorktreeRef(task.id, kept!.pickup) || ref === keptWorktreeNestedRef(task.id, kept!.pickup)))
    .toEqual([expect.objectContaining({ worktree_paths: null }), expect.objectContaining({ worktree_paths: null })]);
  expect(hiddenGitignores(task)).toEqual({ paths: ["wt/sub/x/.gitignore"] });
});

it("the second stage's base covers a linked worktree it told by its gitfile, so a submodule at the recorded parent's gitlink inside it is not walked", async () => {
  const { task, place } = await pickedUp("base-second-stage-linked-worktree", seedSubmodule(await submoduleSource("base-second-stage-linked-worktree-source")));
  const wt = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "--detach", wt);
  git(join(wt, "sub"), "init", "--quiet");
  hideItself(join(wt, "sub", "x"));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.items).toEqual([{ kind: "linked_worktree", name: "wt" }]);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("a retry that finds .git unreadable after the first stage kept cannot reread that stage's bases, so it records why instead of naming from the task branch tip", async () => {
  const { task, place } = await pickedUp("base-unreadable-retry");
  commitSubmodule(place.path, await submoduleSource("base-unreadable-retry-source"), "sub");
  hideItself(join(place.path, "sub", "x"));
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  expect(keptEvents(db, task.id)).toHaveLength(1);
  renameSync(join(place.path, ".git"), join(place.path, "..", "git-aside"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(hiddenGitignores(task)).toEqual({ reason: "the board cannot read the worktrees and bases the first stage of this release kept, because the git repository of the task checkout cannot be read" });
});

it("when the record holds both stages and a retry finds .git unreadable, the check records that separate stages share the record, not that the first stage's base cannot be read (ADR 0511 決定3, #4842, #4846)", async () => {
  const { task, place } = await pickedUp("base-both-stages-unreadable-retry", seedSubmodule(await submoduleSource("base-both-stages-unreadable-retry-source")));
  dropSubmoduleForNestedRepo(place.path);
  releaseStoppedWithoutGit(place, task, "task_checkout_beyond_branch_kept");
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, getTask(db, task.id)!, NOW));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual(expect.arrayContaining([keptNestedWorktreeRef(task.id, kept!.pickup), keptWorktreeRef(task.id, kept!.pickup)]));
  expect(hiddenGitignores(task)).toEqual(SEPARATE_STAGES);
});

it("when the record holds only the second stage, a retry that finds .git unreadable checks with that stage's base and records no reason about a first stage (ADR 0511 決定3, #4842)", async () => {
  const { named, task, place } = await pickedUp("base-second-stage-only-unreadable-retry", seedSubmodule(await submoduleSource("base-second-stage-only-unreadable-retry-source")));
  dropTaskBranch(named, task);
  git(join(place.path, "sub"), "init", "--quiet");
  hideItself(join(place.path, "sub", "x"));
  rmSync(join(place.path, ".git"), { recursive: true });
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs[0]!.ref).toBe(keptWorktreeRef(task.id, kept!.pickup));
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("when a stopped second stage wrote its record and a retry that finds .git readable carries the WIP, the record holds separate stages, so the check records why instead of naming hidden declarations (ADR 0511 決定3, #4846)", async () => {
  const { named, task, place } = await pickedUp("base-second-stage-then-carry", seedSubmodule(await submoduleSource("base-second-stage-then-carry-source")));
  git(place.path, "rm", "--quiet", "sub");
  mkdirSync(join(place.path, "sub"));
  writeFileSync(join(place.path, "sub", "file.txt"), "plain\n");
  git(place.path, "add", "sub/file.txt");
  git(place.path, "commit", "--quiet", "-m", "sub as a plain dir");
  hideItself(join(place.path, "sub", "x"));
  writeFileSync(join(place.path, "edit.txt"), "wip\n");
  git(place.path, "add", "edit.txt");
  const tip = git(named.path, "rev-parse", `refs/heads/task/${task.id}`);
  releaseStoppedWithoutGit(place, task, "task_checkout_released");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual([keptWorktreeRef(task.id, kept!.pickup)]);
  expect(git(named.path, "rev-parse", `refs/heads/task/${task.id}^^`)).toBe(tip);
  expect(hiddenGitignores(task)).toEqual(SEPARATE_STAGES);
});

it("when a stopped second stage wrote its record and a retry that finds .git readable has nothing to carry, the second stage is the record's one stage, so the check names the hidden declaration (ADR 0511 決定3, #4846)", async () => {
  const { named, task, place } = await pickedUp("base-second-stage-nothing-to-carry");
  hideItself(join(place.path, "d", "x"));
  const tip = git(named.path, "rev-parse", `task/${task.id}`);
  releaseStoppedWithoutGit(place, task, "task_checkout_released");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual([keptWorktreeRef(task.id, kept!.pickup)]);
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(tip);
  expect(hiddenGitignores(task)).toEqual({ paths: ["d/x/.gitignore"] });
});

it("when a stopped second stage, a stopped carry and a retry that finds .git unreadable share one record, the check records why instead of naming the declaration the carried tip holds (ADR 0511 決定3, #4846)", async () => {
  const { named, task, place } = await pickedUp("base-second-stage-carry-unreadable-retry");
  commitHiddenDeclarationAndLeaveWip(place.path);
  releaseStoppedWithoutGit(place, task, "task_checkout_released");
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, getTask(db, task.id)!, NOW));
  expect(git(named.path, "ls-tree", "-r", "--name-only", `task/${task.id}`).split("\n")).toEqual(expect.arrayContaining(["d/x/.gitignore", "edit.txt"]));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual([keptWorktreeRef(task.id, kept!.pickup)]);
  expect(hiddenGitignores(task)).toEqual(SEPARATE_STAGES);
});

it("when a stopped carry is followed by a second stage, that stage's record stands on the carried tip, so the check runs and does not name the declaration the tip holds (ADR 0511 決定3, #4846)", async () => {
  const { named, task, place } = await pickedUp("base-carry-then-second-stage");
  commitHiddenDeclarationAndLeaveWip(place.path);
  const before = git(named.path, "rev-parse", `task/${task.id}`);
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  const carried = git(named.path, "rev-parse", `task/${task.id}`);
  expect(carried).not.toBe(before);
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(git(named.path, "rev-parse", `${keptWorktreeRef(task.id, keptEvents(db, task.id)[0]!.pickup)}^`)).toBe(carried);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("when the first stage kept and the task branch did not move, a declaration only its tip holds does not hide the one the worker dropped and put back hidden (ADR 0511 決定3, #4846)", async () => {
  const { named, task, place } = await pickedUp("base-first-stage-tip-declaration", (named) => {
    hideItself(join(named.path, "d", "x"));
    git(named.path, "add", "-f", "d/x/.gitignore");
    git(named.path, "commit", "--quiet", "-m", "a hidden declaration");
  });
  const tip = git(named.path, "rev-parse", `task/${task.id}`);
  git(place.path, "rm", "--quiet", "d/x/.gitignore");
  git(place.path, "commit", "--quiet", "-m", "drop the declaration");
  hideItself(join(place.path, "d", "x"));
  git(place.path, "branch", "other", git(place.path, "commit-tree", "-m", "other", "HEAD^{tree}"));

  releaseWorkspace(db, place, task, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).not.toContain(keptWorktreeRef(task.id, kept!.pickup));
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(tip);
  expect(git(named.path, "ls-tree", "-r", "--name-only", tip).split("\n")).toContain("d/x/.gitignore");
  expect(hiddenGitignores(task)).toEqual({ paths: ["d/x/.gitignore"] });
});

it("when a stopped first stage wrote its record and a retry carries the WIP because the branch that made it keep is gone, both share HEAD as their base, so the check names the hidden declaration (ADR 0511 決定3, #4849)", async () => {
  const { named, task, place } = await pickedUp("base-first-stage-then-carry");
  hideItself(join(place.path, "d", "x"));
  writeFileSync(join(place.path, "edit.txt"), "wip\n");
  const tip = git(named.path, "rev-parse", `task/${task.id}`);
  git(place.path, "branch", "other", git(place.path, "commit-tree", "-m", "other", "HEAD^{tree}"));
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(tip);
  git(place.path, "branch", "-D", "other");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept, ...more] = keptEvents(db, task.id);
  expect(more).toEqual([]);
  expect(kept!.refs).not.toEqual([]);
  expect(kept!.refs.map(({ ref }) => ref)).not.toContain(keptWorktreeRef(task.id, kept!.pickup));
  expect(git(named.path, "rev-parse", `task/${task.id}^`)).toBe(tip);
  expect(git(named.path, "show", `task/${task.id}:edit.txt`)).toBe("wip");
  expect(hiddenGitignores(task)).toEqual({ paths: ["d/x/.gitignore"] });
});

it("a declaration the worker's HEAD tracks is in the record, so keeping another branch without it does not name it (ADR 0511 決定2, #4848)", async () => {
  const { task, place } = await pickedUp("base-tracked-declaration-other-kept", seedHiddenDeclaration);
  leaveEmptyBranch(place.path);

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.refs).toEqual([expect.objectContaining({ holds: "refs/heads/other" })]);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("when a stopped carry is followed by another branch the first stage keeps, the declaration the worker's HEAD committed is in the record and not named (ADR 0511 決定2, #4848)", async () => {
  const { named, task, place } = await pickedUp("base-carry-then-other-kept");
  commitHiddenDeclaration(place.path);
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(git(place.path, "rev-parse", "HEAD"));
  expect(keptEvents(db, task.id)).toEqual([]);
  leaveEmptyBranch(place.path);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(keptEvents(db, task.id)[0]!.refs).toEqual([expect.objectContaining({ holds: "refs/heads/other" })]);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it.each([true, false])("a declaration a clean linked worktree's own head tracks is in the record, so it is not named inside that worktree (another branch kept: %s, ADR 0511 決定2, #4848)", async (otherKept) => {
  const { task, place } = await pickedUp("base-clean-linked-worktree-declaration", seedHiddenDeclaration);
  git(place.path, "worktree", "add", "--quiet", "--detach", join(place.path, "wt"));
  if (otherKept) leaveEmptyBranch(place.path);

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id).flatMap(({ refs }) => refs.map(({ holds }) => holds))).toEqual(otherKept ? ["refs/heads/other"] : []);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("a declaration only another kept branch tracks is not in the record of the checkout's worktree, so the one the worker left hidden at the same path is named (ADR 0511 決定2, #4848)", async () => {
  const { named, task, place } = await pickedUp("base-other-branch-declaration");
  hideItself(join(place.path, "d", "x"));
  git(place.path, "add", "-f", "d/x/.gitignore");
  git(place.path, "branch", "other", git(place.path, "commit-tree", "-m", "other", git(place.path, "write-tree")));
  git(place.path, "rm", "--quiet", "--cached", "d/x/.gitignore");

  releaseWorkspace(db, place, task, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs).toEqual([expect.objectContaining({ holds: "refs/heads/other" })]);
  expect(git(named.path, "ls-tree", "-r", "--name-only", kept!.refs[0]!.ref).split("\n")).toContain("d/x/.gitignore");
  expect(hiddenGitignores(task)).toEqual({ paths: ["d/x/.gitignore"] });
});

it.each([
  ["HEAD", false, []],
  ["HEAD", true, []],
  ["the tip", false, ["d/x/.gitignore"]],
  ["the tip", true, ["d/x/.gitignore"]],
])("when the worker's HEAD stands on an ancestor of the task branch tip and only %s tracks the declaration, HEAD's tree decides whether it is named (another branch kept: %s, ADR 0511 決定2, #4848)", async (holder, otherKept, paths) => {
  const { named, task, place } = await pickedUp("base-head-behind-tip", (named) => {
    if (holder === "HEAD") {
      seedHiddenDeclaration(named);
      git(named.path, "rm", "--quiet", "d/x/.gitignore");
      git(named.path, "commit", "--quiet", "-m", "drop the declaration");
    } else {
      git(named.path, "commit", "--quiet", "--allow-empty", "-m", "before the declaration");
      seedHiddenDeclaration(named);
    }
  });
  const tip = git(named.path, "rev-parse", `task/${task.id}`);
  git(place.path, "checkout", "--quiet", "--detach", "HEAD~1");
  hideItself(join(place.path, "d", "x"));
  if (otherKept) leaveEmptyBranch(place.path);

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id).flatMap(({ refs }) => refs.map(({ holds }) => holds))).toEqual(otherKept ? ["refs/heads/other"] : []);
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(tip);
  expect(hiddenGitignores(task)).toEqual({ paths });
});

it.each(["declaration", "submodule"])("a read-only release with an announced value of the task branch takes both baseline values as bases, so what only the announced one holds is not named (%s, ADR 0511 決定2, #4848)", async (held) => {
  const source = held === "submodule" ? await submoduleSource("base-read-only-announced-source") : "";
  let announced = "";
  const { named, task, place } = await pickedUp("base-read-only-announced", (named) => {
    if (held === "submodule") commitSubmodule(named.path, source, "sub");
    else commitHiddenDeclaration(named.path);
    announced = git(named.path, "rev-parse", "HEAD");
    git(named.path, "reset", "--quiet", "--hard", "HEAD~1");
    git(named.path, "clean", "--quiet", "-ffd");
  }, "review");
  announceThenCrash(db, named, `refs/heads/task/${task.id}`, announced);
  if (held === "submodule") {
    mkdirSync(join(place.path, "sub"));
    git(join(place.path, "sub"), "init", "--quiet");
    hideItself(join(place.path, "sub", "x"));
  } else hideItself(join(place.path, "d", "x"));

  releaseWorkspace(db, place, task, NOW);

  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("when a stopped first stage wrote its record and a retry has nothing to carry because the branch that made it keep is gone, the check names the hidden declaration (ADR 0511 決定3, #4849)", async () => {
  const { named, task, place } = await pickedUp("base-first-stage-nothing-to-carry");
  hideItself(join(place.path, "d", "x"));
  const tip = git(named.path, "rev-parse", `task/${task.id}`);
  firstStageKeptThenStopped(place, task);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(tip);
  expect(hiddenGitignores(task)).toEqual({ paths: ["d/x/.gitignore"] });
});

it.each([
  ["the branch is back, so the first stage runs again, the check names the hidden declaration", true, { paths: ["d/x/.gitignore"] }],
  [".git is unreadable, the check records that the first stage's bases cannot be read", false, { reason: "the board cannot read the worktrees and bases the first stage of this release kept, because the git repository of the task checkout cannot be read" }],
])("when a stopped first stage and a stopped carry share one record and %s (ADR 0511 決定3, #4849)", async (_, readable, observed) => {
  const { named, task, place } = await pickedUp("base-first-stage-carry-retry");
  hideItself(join(place.path, "d", "x"));
  writeFileSync(join(place.path, "edit.txt"), "wip\n");
  firstStageKeptThenStopped(place, task);
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, getTask(db, task.id)!, NOW));
  expect(git(named.path, "show", `task/${task.id}:edit.txt`)).toBe("wip");
  if (readable) leaveEmptyBranch(place.path);
  else rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(keptEvents(db, task.id)).toHaveLength(1);
  expect(hiddenGitignores(task)).toEqual(observed);
});

it("a declaration the worker's HEAD committed is in the record of both a stopped first stage and the WIP a retry carries, so it is not named (ADR 0511 決定2・3, #4849)", async () => {
  const { named, task, place } = await pickedUp("base-first-stage-then-carry-declaration");
  commitHiddenDeclarationAndLeaveWip(place.path);
  firstStageKeptThenStopped(place, task);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(git(named.path, "show", `task/${task.id}:edit.txt`)).toBe("wip");
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});
