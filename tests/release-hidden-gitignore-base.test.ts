import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { keptNestedWorktreeRef, keptWorktreeNestedRef, keptWorktreeRef, latestEventOfTask } from "../src/events.js";
import { getTask, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { releaseWorkspace, type TaskCheckoutPlace, type WorkspaceConfig, writeBoardRefs } from "../src/workspace.js";
import { addSubmodule, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, submoduleSource } from "./harness.js";
import { keptEvents, releaseStoppedBefore } from "./kept-work-fixture.js";

// ADR 0511 決定1・2: 隠れた宣言の検査(ADR 0499 決定6)は、取り置きと WIP の書き手が種にした worktree と base で入れ子の repo を判じる ——
// 門の無い解放でも `task/<id>` の tip から導き直さない(#4813)

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
const NOW = new Date("2026-12-17T00:00:00.000Z");
let db: Db;
afterEach(() => db?.close());

/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function pickedUp(name: string, seed?: (named: WorkspaceConfig) => void): Promise<{ named: WorkspaceConfig; task: Task; place: TaskCheckoutPlace }> {
  const named = await makeWorkspace(name);
  seed?.(named);
  db = openDb(":memory:");
  const task = pickupTask(db, registerTask(db, { type: "work", title: "work", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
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

/** 名前の場所から `task/<id>` を盤面の ref の書き込みとして消す —— 解放の `namedTip` が空になる。 */
function dropTaskBranch(named: WorkspaceConfig, task: Task): void {
  const ref = `refs/heads/task/${task.id}`;
  writeBoardRefs(db, named, [[ref, ""]], () => git(named.path, "update-ref", "-d", ref), { reason: "release", taskId: task.id, at: NOW });
}

const hiddenGitignores = (task: Task) => latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores;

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

it.each([true, false])("when a stopped second stage and a finishing first stage share one record, a base gitlink is one both stages' bases share, so a nested repo the first stage kept at the recorded parent's gitlink is walked (task branch present: %s, ADR 0511 決定3)", async (withTaskBranch) => {
  const { named, task, place } = await pickedUp("base-both-stages", seedSubmodule(await submoduleSource("base-both-stages-source")));
  if (!withTaskBranch) dropTaskBranch(named, task);
  dropSubmoduleForNestedRepo(place.path);
  const aside = join(place.path, "..", "git-aside");
  renameSync(join(place.path, ".git"), aside);
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
  renameSync(aside, join(place.path, ".git"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual(expect.arrayContaining([keptWorktreeRef(task.id, kept!.pickup), keptNestedWorktreeRef(task.id, kept!.pickup)]));
  expect(hiddenGitignores(task)).toEqual({ paths: ["sub/x/.gitignore"] });
});

it("when a stopped second stage kept a submodule the worker's HEAD added and a finishing first stage shares its record, that gitlink is no base gitlink, so the walk names the hidden declaration inside it (ADR 0511 決定3)", async () => {
  const { task, place } = await pickedUp("base-both-stages-head-adds");
  commitSubmodule(place.path, await submoduleSource("base-both-stages-head-adds-source"), "sub");
  hideItself(join(place.path, "sub", "x"));
  const aside = join(place.path, "..", "git-aside");
  renameSync(join(place.path, ".git"), aside);
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
  renameSync(aside, join(place.path, ".git"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual(expect.arrayContaining([keptWorktreeRef(task.id, kept!.pickup), keptWorktreeNestedRef(task.id, kept!.pickup)]));
  expect(hiddenGitignores(task)).toEqual({ paths: ["sub/x/.gitignore"] });
});

it("a second stage that wrote its event alone keeps its own base on a retry that finds .git readable, so the first stage's base does not narrow its gitlinks (ADR 0511 決定3)", async () => {
  const { task, place } = await pickedUp("base-second-stage-event-alone", seedSubmodule(await submoduleSource("base-second-stage-event-alone-source")));
  dropSubmoduleForNestedRepo(place.path);
  const aside = join(place.path, "..", "git-aside");
  renameSync(join(place.path, ".git"), aside);
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  renameSync(aside, join(place.path, ".git"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(keptEvents(db, task.id)).toHaveLength(1);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("when a stopped second stage did not tell a linked worktree the finishing first stage knows, the record cannot say which worktree the second stage's refs hold, so the check records why (ADR 0511 決定3, ADR 0506 決定5)", async () => {
  const { task, place } = await pickedUp("base-linked-worktree-first-stage-only", seedSubmodule(await submoduleSource("base-linked-worktree-first-stage-only-source")));
  const wt = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "--detach", wt);
  git(join(wt, "sub"), "init", "--quiet");
  hideItself(join(wt, "sub", "x"));
  const aside = join(place.path, "..", "git-aside");
  const wtAside = join(place.path, "..", "wt-git-aside");
  renameSync(join(place.path, ".git"), aside);
  renameSync(join(wt, ".git"), wtAside);
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
  renameSync(aside, join(place.path, ".git"));
  renameSync(wtAside, join(wt, ".git"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.items).toEqual([{ kind: "linked_worktree", name: "wt" }]);
  expect(kept!.refs.filter(({ ref }) => ref === keptWorktreeRef(task.id, kept!.pickup) || ref === keptWorktreeNestedRef(task.id, kept!.pickup)))
    .toEqual([expect.objectContaining({ worktree_paths: null }), expect.objectContaining({ worktree_paths: null })]);
  expect(hiddenGitignores(task)).toEqual({ reason: "the release record does not identify which worktree some kept refs hold" });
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

it("when the record holds both stages and a retry finds .git unreadable, the first stage's base cannot be read, so the check records why instead of using the second stage's base alone (ADR 0511 決定3, #4842)", async () => {
  const { task, place } = await pickedUp("base-both-stages-unreadable-retry", seedSubmodule(await submoduleSource("base-both-stages-unreadable-retry-source")));
  dropSubmoduleForNestedRepo(place.path);
  const aside = join(place.path, "..", "git-aside");
  renameSync(join(place.path, ".git"), aside);
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
  renameSync(aside, join(place.path, ".git"));
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, getTask(db, task.id)!, NOW));
  renameSync(join(place.path, ".git"), aside);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual(expect.arrayContaining([keptNestedWorktreeRef(task.id, kept!.pickup), keptWorktreeRef(task.id, kept!.pickup)]));
  expect(hiddenGitignores(task)).toEqual({ reason: "the board cannot read the worktrees and bases the first stage of this release kept, because the git repository of the task checkout cannot be read" });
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

it("when a stopped second stage wrote its record and a retry that finds .git readable carries the WIP, the check runs with the second stage's base the record holds (ADR 0511 決定3, #4842)", async () => {
  const { named, task, place } = await pickedUp("base-second-stage-then-carry", seedSubmodule(await submoduleSource("base-second-stage-then-carry-source")));
  writeFileSync(join(place.path, "edit.txt"), "wip\n");
  git(place.path, "add", "edit.txt");
  git(join(place.path, "sub"), "init", "--quiet");
  hideItself(join(place.path, "sub", "x"));
  const tip = git(named.path, "rev-parse", `refs/heads/task/${task.id}`);
  const aside = join(place.path, "..", "git-aside");
  renameSync(join(place.path, ".git"), aside);
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  renameSync(aside, join(place.path, ".git"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual([keptWorktreeRef(task.id, kept!.pickup)]);
  expect(git(named.path, "rev-parse", `refs/heads/task/${task.id}^`)).toBe(tip);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});
