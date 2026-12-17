import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { keptNestedWorktreeRef, keptWorktreeRef, latestEventOfTask } from "../src/events.js";
import { getTask, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { releaseWorkspace, type TaskCheckoutPlace, type WorkspaceConfig, writeBoardRefs } from "../src/workspace.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, submoduleSource } from "./harness.js";
import { keptEvents, releaseStoppedBefore } from "./kept-work-fixture.js";

// ADR 0511 決定1・2: 隠れた宣言の検査(ADR 0499 決定6)は、取り置きと WIP の書き手が種にした worktree と base で入れ子の repo を判じる ——
// 門の無い解放でも `task/<id>` の tip から導き直さない(#4813)

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
const NOW = new Date("2026-12-17T00:00:00.000Z");
let db: Db;
afterEach(() => db?.close());

/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function pickedUp(name: string, seed?: (named: WorkspaceConfig) => void): Promise<{ named: WorkspaceConfig; task: Task; place: TaskCheckoutPlace; pickup: number }> {
  const named = await makeWorkspace(name);
  seed?.(named);
  db = openDb(":memory:");
  const task = pickupTask(db, registerTask(db, { type: "work", title: "work", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI), "deckhand", NOW)!;
  const place = (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace;
  return { named, task, place, pickup: latestEventOfTask(db, task.id, "task_picked_up")!.id };
}

const write = (root: string, path: string, contents: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
};

/** `checkout` の `path` に `source` を submodule として足して commit する。 */
function commitSubmodule(checkout: string, source: string, path: string): void {
  git(checkout, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, path);
  git(checkout, "commit", "--quiet", "-m", `add the submodule ${path}`);
}

const hiddenGitignores = (task: Task) => latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores;

it("a submodule the worker's HEAD added is a base gitlink, so the release kept at the gate's judgment does not name a hidden declaration inside it", async () => {
  const { task, place } = await pickedUp("base-head-adds-submodule");
  commitSubmodule(place.path, await submoduleSource("base-head-adds-submodule-source"), "sub");
  write(place.path, "sub/x/.gitignore", "*\n");

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)).toHaveLength(1);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("a gitlink the worker's HEAD removed is no base gitlink, so a nested repo made at its path is walked and its hidden declaration named", async () => {
  const source = await submoduleSource("base-head-drops-submodule-source");
  const { task, place } = await pickedUp("base-head-drops-submodule", (named) => commitSubmodule(named.path, source, "sub"));
  git(place.path, "rm", "--quiet", "sub");
  git(place.path, "commit", "--quiet", "-m", "drop the submodule");
  mkdirSync(join(place.path, "sub"));
  git(join(place.path, "sub"), "init", "--quiet");
  write(place.path, "sub/x/.gitignore", "*\n");

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.nested_repos).toEqual(["sub"]);
  expect(hiddenGitignores(task)).toEqual({ paths: ["sub/x/.gitignore"] });
});

it("a submodule HEAD added inside a tracked dir later turned into a nested repo is a base gitlink, so the walk does not enter it", async () => {
  const { task, place } = await pickedUp("base-nested-submodule", (named) => {
    write(named.path, "outer/tracked.txt", "tracked\n");
    git(named.path, "add", "outer");
    git(named.path, "commit", "--quiet", "-m", "a tracked dir");
  });
  commitSubmodule(place.path, await submoduleSource("base-nested-submodule-source"), "outer/sub");
  git(join(place.path, "outer"), "init", "--quiet");
  write(place.path, "outer/sub/.gitignore", "*\n");

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.nested_repos).toEqual(["outer"]);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("with no task branch, the second stage's base is the fork source it kept onto, so a hidden declaration inside the fork source's gitlink is not named", async () => {
  const source = await submoduleSource("base-second-stage-fork-source-source");
  const { named, task, place } = await pickedUp("base-second-stage-fork-source", (seeded) => commitSubmodule(seeded.path, source, "sub"));
  const taskRef = `refs/heads/task/${task.id}`;
  writeBoardRefs(db, named, [[taskRef, ""]], () => git(named.path, "update-ref", "-d", taskRef), { reason: "release", taskId: task.id, at: NOW });
  git(join(place.path, "sub"), "init", "--quiet");
  write(place.path, "sub/x/.gitignore", "*\n");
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
  write(wt, "sub/x/.gitignore", "*\n");

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)).toHaveLength(1);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("when a stopped second stage and a finishing first stage share one record, the main worktree's base is the second stage's recorded parent (ADR 0511 決定3)", async () => {
  const source = await submoduleSource("base-both-stages-source");
  const { task, place } = await pickedUp("base-both-stages", (named) => commitSubmodule(named.path, source, "sub"));
  git(place.path, "rm", "--quiet", "sub");
  git(place.path, "commit", "--quiet", "-m", "drop the submodule");
  mkdirSync(join(place.path, "sub"));
  git(join(place.path, "sub"), "init", "--quiet");
  write(place.path, "sub/x/.gitignore", "*\n");
  const aside = join(place.path, "..", "git-aside");
  renameSync(join(place.path, ".git"), aside);
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
  renameSync(aside, join(place.path, ".git"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(kept!.refs.map(({ ref }) => ref)).toEqual(expect.arrayContaining([keptWorktreeRef(task.id, kept!.pickup), keptNestedWorktreeRef(task.id, kept!.pickup)]));
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});

it("the second stage leaves out a plain directory at a recorded gitlink, as the first stage does, and names the gitlink among the excluded paths (#4817)", async () => {
  const source = await submoduleSource("base-second-stage-plain-gitlink-dir-source");
  const { named, task, place } = await pickedUp("base-second-stage-plain-gitlink-dir", (seeded) => commitSubmodule(seeded.path, source, "sub"));
  write(place.path, "sub/file.txt", "not the submodule's\n");
  write(place.path, "wip.txt", "in progress\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const [kept] = keptEvents(db, task.id);
  expect(git(named.path, "ls-tree", "-r", "--name-only", keptWorktreeRef(task.id, kept!.pickup)).split("\n")).not.toContain("sub/file.txt");
  expect(kept!.excluded).toEqual(["sub"]);
});

it("the second stage's base covers a linked worktree it told by its gitfile, so a submodule at the recorded parent's gitlink inside it is not walked", async () => {
  const source = await submoduleSource("base-second-stage-linked-worktree-source");
  const { task, place } = await pickedUp("base-second-stage-linked-worktree", (named) => commitSubmodule(named.path, source, "sub"));
  const wt = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "--detach", wt);
  git(join(wt, "sub"), "init", "--quiet");
  write(wt, "sub/x/.gitignore", "*\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)[0]!.items).toEqual([{ kind: "linked_worktree", name: "wt" }]);
  expect(hiddenGitignores(task)).toEqual({ paths: [] });
});
