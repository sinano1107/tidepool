import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, keptNestedWorktreeRef, keptWorktreeNestedRef, keptWorktreeRef, latestEventOfTask, listEvents, listEventsForHumans } from "../src/events.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { readKeptWork } from "../src/kept-work.js";
import { cancelTaskDirectly, getTask, listChildren, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { excludeWorkspaceProjectSettings, prepareWithheldSections, quarantineWorkspace, redoSetAside, releaseWorkspace, type TaskCheckoutPlace, type WorkspaceConfig } from "../src/workspace.js";
import { interceptGit } from "./carried-verification-fixture.js";
import { FakeClock, unusedLanding } from "./fakes.js";
import {
  addSubmodule,
  commitWork,
  completedInterviewRoot,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeWorkspace,
  pickedInterviewRoot,
  prepareAtPickup,
  quarantineQuestion,
  shimGit,
  submoduleSource,
  WORKER_SPAWNED,
} from "./harness.js";
import { failureQuestionOf, keptEvents, keptQuestions, leaveUntreeablePath, nestedRepo, releaseStoppedBefore } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0485 決定1・2: worker の `.git` が読めない解放は、worktree の regular file を盤面所有の repo で取り置き、取り置けなければ checkout を持つ。

vi.mock("../src/worker-tree-git-timeout.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/worker-tree-git-timeout.js")>(),
  WORKER_TREE_GIT_TIMEOUT_MS: 3000,
}));
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
const NOW = new Date("2026-12-14T00:00:00.000Z");
/** 回答の検査が書く記録の時刻 —— 盤面のほかの記録と同じ NOW。 */
const boardClock = new FakeClock();
await boardClock.advance(NOW.getTime());
let db: Db;
afterEach(() => db?.close());

/** `seed` は pickup の前に名前の場所へ置く setup。 */
async function pickedUp(name: string, { running = true, seed }: { running?: boolean; seed?: (named: WorkspaceConfig) => void } = {}): Promise<{ named: WorkspaceConfig; task: Task; place: TaskCheckoutPlace; pickup: number; branch: string }> {
  const named = await makeWorkspace(name);
  seed?.(named);
  db = openDb(":memory:");
  const registered = registerTask(db, { type: "work", title: "work", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  const task = running ? pickupTask(db, registered, "deckhand", NOW)! : registered;
  const place = (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace;
  return { named, task, place, pickup: latestEventOfTask(db, task.id, "task_picked_up")!.id, branch: `task/${task.id}` };
}

/** 名前の場所の `ref` の tree の path。 */
const treePaths = (named: WorkspaceConfig, ref: string) => git(named.path, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);

it("names the hidden declaration inside a nested repo an ungated release kept, and not the one the tree of the worker's HEAD holds (ADR 0511 決定2)", async () => {
  const { named, task, place, pickup, branch } = await pickedUp("kept-hidden-gitignore");
  const tip = git(named.path, "rev-parse", branch);
  mkdirSync(join(place.path, "recorded"));
  writeFileSync(join(place.path, "recorded", ".gitignore"), "*\n");
  git(place.path, "add", "-f", "recorded/.gitignore");
  git(place.path, "commit", "-qm", "retain the recorded declaration with the kept work");
  nestedRepo(join(place.path, "nested"));
  writeFileSync(join(place.path, "nested", ".gitignore"), "notes.txt\n");
  mkdirSync(join(place.path, "nested", "hidden"));
  writeFileSync(join(place.path, "nested", "hidden", ".gitignore"), "*\n");

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "rev-parse", branch)).toBe(tip);
  expect(treePaths(named, keptNestedWorktreeRef(task.id, pickup))).toContain("nested/.gitignore");
  expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual({ paths: ["nested/hidden/.gitignore"] });
  expect(existsSync(place.path)).toBe(false);
});

it("a failed diagnostic still releases the checkout and preserves work kept after an unreadable .git", async () => {
  const { named, task, place, pickup } = await pickedUp("unreadable-checkout-diagnostic");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  await shimGit({ fails: ["--ignored", `cannot read ${place.path}/example/.gitignore`] });

  releaseWorkspace(db, place, task, NOW);

  expect(treePaths(named, keptWorktreeRef(task.id, pickup))).toContain("wip.txt");
  const released = listEventsForHumans(db, task.id).map(({ payload }) => payload).find((payload) => payload.kind === "task_checkout_released");
  expect(released?.hidden_gitignores).toEqual({ reason: expect.stringContaining("cannot read <task checkout>/example/.gitignore") });
  expect(JSON.stringify(released)).not.toContain(place.path);
  expect(existsSync(place.path)).toBe(false);
});

it("読めない .git の解放はタスクブランチの tip を親にして取り置き、checkout を消して取り置きの question を立てる —— ignore と FIFO は入らず、入れ子の .git を持つ dir は入れ子の worktree の項目に取る", async () => {
  const { named, task, place, pickup, branch } = await pickedUp("set-aside-unreadable");
  const tip = git(named.path, "rev-parse", branch);
  commitWork(place.path, "work.txt", "committed\n");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  writeFileSync(join(place.path, ".gitignore"), "build/\n");
  mkdirSync(join(place.path, "build"));
  writeFileSync(join(place.path, "build", "out.js"), "generated\n");
  execFileSync("mkfifo", [join(place.path, "pipe")]);
  mkdirSync(join(place.path, "vendor", "lib", ".git"), { recursive: true });
  writeFileSync(join(place.path, "vendor", "lib", "inner.txt"), "nested\n");
  execFileSync("mkfifo", [join(place.path, "vendor", "lib", "pipe")]);
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const ref = keptWorktreeRef(task.id, pickup);
  expect(git(named.path, "rev-parse", `${ref}^`)).toBe(tip);
  expect(treePaths(named, ref).sort()).toEqual([".gitignore", "README.md", "wip.txt", "work.txt"].sort());
  expect(git(named.path, "show", `${ref}:wip.txt`)).toBe("in progress");
  expect(git(named.path, "rev-parse", branch)).toBe(tip);
  expect(existsSync(place.path)).toBe(false);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(listEvents(db, task.id).map(({ kind }) => kind)).not.toContain("task_checkout_release_failed");
  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  expect(treePaths(named, nestedRef)).toEqual(["vendor/lib/inner.txt"]);
  expect(git(named.path, "rev-list", "--count", nestedRef)).toBe("1");
  const holds = "the last state of the nested repository vendor/lib, with no history";
  expect(keptEvents(db, task.id)).toEqual([expect.objectContaining({
    pickup,
    excluded: ["pipe", "vendor/lib/pipe"],
    nested_repos: ["vendor/lib"],
    refs: [expect.objectContaining({ ref, sha: git(named.path, "rev-parse", ref) }), { ref: nestedRef, sha: git(named.path, "rev-parse", nestedRef), holds }],
  })]);
  const [question] = keptQuestions(db, task.id);
  expect(question!.purpose).toContain("with no history");
  expect(question!.purpose).toContain(`- ${nestedRef} at ${git(named.path, "rev-parse", nestedRef)}: ${holds}`);
  expect(question!.purpose).toContain("These paths are not in it (a populated submodule or a file of a type the board could not keep):\n- pipe\n- vendor/lib/pipe");
  expect(question!.purpose).not.toContain(place.path);
  // 未決着の task には worker の repo の故障の failure question も立ち、retry は取り置きの question に答えるまで再開しないと言う
  const failure = failureQuestionOf(db, task.id);
  expect(failure!.purpose).toContain("does not resume until the kept-work question is answered");
  expect(failure!.purpose).not.toContain(place.path);
});

it("読めない .git の解放は、記録の tree の gitlink に当たる populated な submodule を除いて path を記録し、ほかの入れ子の repo は入れ子の worktree の項目に取る(ADR 0494 の射程の境界)", async () => {
  const source = await submoduleSource("set-aside-submodule-source");
  const { named, task, place, pickup } = await pickedUp("set-aside-submodule", { seed: (ws) => {
    addSubmodule(ws.path, source);
    git(ws.path, "commit", "--quiet", "-m", "add the library as a submodule");
  } });
  rmSync(join(place.path, "mod"), { recursive: true, force: true });
  git(place.path, "-c", "protocol.file.allow=always", "clone", "--quiet", source, "mod");
  nestedRepo(join(place.path, "scaffold"));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(keptEvents(db, task.id)).toEqual([expect.objectContaining({ excluded: ["mod"], nested_repos: ["scaffold"] })]);
  expect(treePaths(named, keptWorktreeNestedRef(task.id, pickup))).toEqual(["scaffold/a.txt", "scaffold/untracked.txt"]);
  expect(treePaths(named, keptWorktreeRef(task.id, pickup))).not.toContain("mod/lib.txt");
  // ADR 0485 決定3: 取り置きの差分には submodule の削除に見えるので、除いた path を差分と一緒に返す
  const shown = (ref: string) => readKeptWork(db, named, getTask(db, task.id)!, pickup, ref, () => NOW);
  expect(shown(keptWorktreeRef(task.id, pickup))).toMatchObject({ excluded: ["mod"], diff: expect.stringContaining("deleted file mode 160000") });
  expect(shown(keptWorktreeNestedRef(task.id, pickup))).toMatchObject({ excluded: [] });
});

it("an unreadable .git release keeps ignored edits to files tracked by the recorded parent", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-tracked-ignore", { seed: (ws) => {
    commitWork(ws.path, "kept.log", "recorded\n");
    commitWork(ws.path, ".gitignore", "*.log\n");
  } });
  writeFileSync(join(place.path, "kept.log"), "worker edit\n");
  writeFileSync(join(place.path, "ignored.log"), "generated\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const ref = keptWorktreeRef(task.id, pickup);
  expect(git(named.path, "show", `${ref}:kept.log`)).toBe("worker edit");
  expect(treePaths(named, ref)).not.toContain("ignored.log");
});

it("the worktree-only kept-work question explains the ignore rule and recorded-parent exception", async () => {
  const { task, place } = await pickedUp("set-aside-ignore-question");
  writeFileSync(join(place.path, ".gitignore"), "generated.tmp\n");
  writeFileSync(join(place.path, "generated.tmp"), "generated\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const [question] = keptQuestions(db, task.id);
  expect(question!.purpose).toContain("The kept worktree applies its ignore rules only to files that the recorded parent does not track.");
  expect(question!.purpose).not.toContain("generated.tmp");
});

it.each([["*.log", "wt"], ["wt/", "wt"], ["ignored/", "ignored/wt"]])("an unreadable .git release applies the linked worktree's own ignore rules even under root rule %s", async (rootRule, path) => {
  const { named, task, place, pickup } = await pickedUp("set-aside-linked-ignore");
  const wt = join(place.path, path);
  git(place.path, "worktree", "add", "--quiet", "-b", "side", wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${relative(wt, join(place.path, ".git", "worktrees", "wt"))}\n`);
  writeFileSync(join(place.path, ".gitignore"), `${rootRule}\n`);
  writeFileSync(join(wt, ".gitignore"), "discard.log\n");
  writeFileSync(join(wt, "keep.log"), "linked work in progress\n");
  writeFileSync(join(wt, "discard.log"), "generated\n");
  if (rootRule === "ignored/") {
    writeFileSync(join(place.path, "ignored", "generated.txt"), "generated\n");
    symlinkSync("wt", join(place.path, "ignored", "alias"));
  }
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  expect(git(named.path, "show", `${nestedRef}:${path}/keep.log`)).toBe("linked work in progress");
  expect(treePaths(named, nestedRef)).not.toContain(`${path}/discard.log`);
  if (rootRule === "ignored/") {
    expect(treePaths(named, keptWorktreeRef(task.id, pickup))).not.toContain("ignored/generated.txt");
    expect(treePaths(named, nestedRef).some((entry) => entry.startsWith("ignored/alias/"))).toBe(false);
  }
});

it("an unreadable .git release keeps visible work when an ignored directory cannot be searched", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-inaccessible-ignored-dir");
  const ignored = join(place.path, "build");
  mkdirSync(ignored);
  writeFileSync(join(ignored, "generated.txt"), "generated\n");
  writeFileSync(join(place.path, ".gitignore"), "build/\n");
  writeFileSync(join(place.path, "visible.txt"), "visible work\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  chmodSync(ignored, 0);
  onTestFinished(() => { if (existsSync(ignored)) chmodSync(ignored, 0o755); });

  releaseWorkspace(db, place, task, NOW);

  const ref = keptWorktreeRef(task.id, pickup);
  expect(git(named.path, "show", `${ref}:visible.txt`)).toBe("visible work");
  expect(treePaths(named, ref)).not.toContain("build/generated.txt");
});

it("an unreadable .git release uses the recorded parent's tracked paths relative to each linked worktree", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-linked-tracked-ignore", { seed: (ws) => {
    commitWork(ws.path, "kept.log", "recorded\n");
    commitWork(ws.path, ".gitignore", "*.log\n");
  } });
  const wt = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "-b", "side", wt);
  writeFileSync(join(wt, "kept.log"), "linked edit\n");
  writeFileSync(join(wt, "ignored.log"), "generated\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  expect(git(named.path, "show", `${nestedRef}:wt/kept.log`)).toBe("linked edit");
  expect(treePaths(named, nestedRef)).not.toContain("wt/ignored.log");
});

it("an unreadable .git release reports populated gitlinks relative to the linked worktree", async () => {
  const source = await submoduleSource("set-aside-linked-submodule-source");
  const { named, task, place, pickup } = await pickedUp("set-aside-linked-submodule", { seed: (ws) => {
    addSubmodule(ws.path, source);
    git(ws.path, "commit", "--quiet", "-m", "add the library as a submodule");
  } });
  const wt = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "-b", "side", wt);
  git(wt, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "mod");
  writeFileSync(join(wt, "other.txt"), "visible work\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  expect(treePaths(named, nestedRef)).toContain("wt/other.txt");
  expect(treePaths(named, nestedRef)).not.toContain("wt/mod/lib.txt");
  expect(keptEvents(db, task.id)[0]!.excluded).toEqual(["wt/mod"]);
});

it.each([false, true])("an unreadable .git release keeps the recorded settings and distinguishes worker instruction edits (edited: %s)", async (edited) => {
  const { named, task, place, pickup, branch } = await pickedUp("set-aside-board-view", { seed: (ws) => {
    mkdirSync(join(ws.path, ".claude"));
    mkdirSync(join(ws.path, ".tidepool"));
    commitWork(ws.path, ".claude/settings.json", '{"permissions":{}}\n');
    commitWork(ws.path, "AGENTS.md", "# Guide\n\n## Workflow\n\nBoard only.\n\n## Setup\n\nWorker visible.\n");
    commitWork(ws.path, ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Workflow"]\n');
  } });
  const tip = git(named.path, "rev-parse", branch);
  prepareWithheldSections(db, named, task, { checkout: place.path, source: tip, checkoutTree: tip }, NOW);
  excludeWorkspaceProjectSettings(place, task.id, [".claude/settings.json"], ["AGENTS.md"]);
  if (edited) writeFileSync(join(place.path, "AGENTS.md"), "# Guide\n\nWorker edit.\n");
  writeFileSync(join(place.path, "wip.txt"), "worker work\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const ref = keptWorktreeRef(task.id, pickup);
  expect(git(named.path, "rev-parse", `${ref}:.claude/settings.json`)).toBe(git(named.path, "rev-parse", `${tip}:.claude/settings.json`));
  expect(git(named.path, "diff", "--name-only", tip, ref).split("\n")).toEqual(edited ? ["AGENTS.md", "wip.txt"] : ["wip.txt"]);
  if (edited) expect(git(named.path, "show", `${ref}:AGENTS.md`)).toBe("# Guide\n\nWorker edit.");
});

it("setting a held checkout aside again reads the settings as the session that opened it did, not as a later pickup does (ADR 0360 決定1)", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-again-harness", { seed: (ws) => {
    mkdirSync(join(ws.path, ".claude"));
    commitWork(ws.path, ".claude/settings.json", "{}\n");
  } });
  appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: { ...WORKER_SPAWNED, harness: "codex" }, at: NOW });
  writeFileSync(join(place.path, ".claude", "settings.json"), '{"edited":true}\n');
  rmSync(join(place.path, ".git"), { recursive: true });
  leaveUntreeablePath(place.path);
  releaseWorkspace(db, place, task, NOW);
  await prepareAtPickup(db, named, getTask(db, task.id)!);
  rmSync(join(place.path, "git~1"), { recursive: true });

  redoSetAside(db, named, keptQuestions(db, task.id)[0]!, NOW, "webui");

  expect(git(named.path, "show", `${keptWorktreeRef(task.id, pickup)}:.claude/settings.json`)).toBe('{"edited":true}');
});

it("an unreadable .git release leaves out empty sandbox stubs the recorded parent does not track", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-sandbox-stubs", { seed: (ws) => {
    commitWork(ws.path, ".bashrc", "recorded shell setup\n");
  } });
  writeFileSync(join(place.path, ".bashrc"), "");
  writeFileSync(join(place.path, ".mcp.json"), "");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const ref = keptWorktreeRef(task.id, pickup);
  expect(git(named.path, "show", `${ref}:.bashrc`)).toBe("");
  expect(treePaths(named, ref)).not.toContain(".mcp.json");
});

// #5379: the stages differ here although ADR 0509 決定1 has the second judge as the first does; ADR 0540 決定5 keeps the difference until #5379 decides it
it.each([[false, [".claude/note.txt", ".claude/settings.json"]], [true, [".claude/note.txt"]]])("the nested worktree item of an ungated release leaves out an empty sandbox stub only in the second stage (unreadable .git: %s)", async (unreadable, files) => {
  const { named, task, place, pickup } = await pickedUp("set-aside-nested-sandbox-stub");
  const nested = join(place.path, ".claude");
  mkdirSync(nested);
  git(nested, "init", "--quiet");
  writeFileSync(join(nested, "settings.json"), "");
  writeFileSync(join(nested, "note.txt"), "worker work\n");
  if (unreadable) rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(treePaths(named, unreadable ? keptWorktreeNestedRef(task.id, pickup) : keptNestedWorktreeRef(task.id, pickup))).toEqual(files);
});

// ADR 0509 決定3: the second stage keeps symlinks, so it does not follow one to look for a stub —— following this one would fail the read
it("an unreadable .git release looks for sandbox stubs without following a symlinked ancestor", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-stub-under-symlink");
  symlinkSync(".claude", join(place.path, ".claude"));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "show", `${keptWorktreeRef(task.id, pickup)}:.claude`)).toBe(".claude");
});

it("an unreadable .git release asks the recorded parent itself, not its replacement, whether it tracks a sandbox stub", async () => {
  const { named, task, place, pickup, branch } = await pickedUp("set-aside-stub-replace-ref");
  const parent = git(named.path, "rev-parse", branch);
  commitWork(named.path, ".mcp.json", "{}\n");
  git(named.path, "replace", parent, "HEAD");
  writeFileSync(join(place.path, ".mcp.json"), "");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(treePaths(named, keptWorktreeRef(task.id, pickup))).toEqual(["README.md"]);
});

it("an unreadable .git release uses a regular gitfile's linked-worktree destination without requiring it to exist", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-forged-gitfile");
  const foreign = join(place.path, "foreign");
  nestedRepo(foreign);
  rmSync(join(foreign, ".git"), { recursive: true });
  writeFileSync(join(foreign, ".git"), `gitdir: ${join(place.path, ".git", "worktrees", "invented")}\n`);
  writeFileSync(join(place.path, ".gitignore"), "*.log\n");
  writeFileSync(join(foreign, "notes.log"), "nested work\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "show", `${keptWorktreeNestedRef(task.id, pickup)}:foreign/notes.log`)).toBe("nested work");
});

it.each([false, true])("ungated release keeps symlinks at the root and in nested worktrees (unreadable .git: %s)", async (unreadable) => {
  const { named, task, place, pickup } = await pickedUp("set-aside-symlinks");
  nestedRepo(join(place.path, "nested"));
  symlinkSync("missing.txt", join(place.path, "dangling"));
  symlinkSync("a.txt", join(place.path, "nested", "link"));
  if (unreadable) rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  const root = unreadable ? keptWorktreeRef(task.id, pickup) : keptEvents(db, task.id)[0]!.refs.find(({ holds }) => holds === "the worktree's uncommitted changes")!.ref;
  const nested = unreadable ? keptWorktreeNestedRef(task.id, pickup) : keptNestedWorktreeRef(task.id, pickup);
  expect(git(named.path, "ls-tree", root, "dangling")).toMatch(/^120000 blob /);
  expect(git(named.path, "show", `${root}:dangling`)).toBe("missing.txt");
  expect(git(named.path, "ls-tree", "-r", nested, "nested/link")).toMatch(/^120000 blob /);
  expect(git(named.path, "show", `${nested}:nested/link`)).toBe("a.txt");
});

it.each([false, true])("an unreadable .git release names linked worktrees separately and scopes their kept tree (retry: %s)", async (retry) => {
  const { named, task, place, pickup } = await pickedUp("set-aside-linked-and-broken");
  git(place.path, "worktree", "add", "--quiet", "-b", "side", join(place.path, "side"));
  writeFileSync(join(place.path, "side", "wip.txt"), "on the side\n");
  mkdirSync(join(place.path, "side", "hidden"));
  writeFileSync(join(place.path, "side", "hidden", ".gitignore"), "*\n");
  mkdirSync(join(place.path, "broken"));
  writeFileSync(join(place.path, "broken", ".git"), `gitdir: ${"x".repeat(1 << 16)}\n`);
  writeFileSync(join(place.path, "broken", "inside.txt"), "inside\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  if (retry) {
    releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
    expect(keptEvents(db, task.id)).toHaveLength(0);
    expect(treePaths(named, nestedRef)).toContain("side/wip.txt");
    rmSync(join(place.path, "side", ".git"));
  }

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const holds = "the last state of the nested repository broken and the linked worktree side, with no history";
  expect(keptEvents(db, task.id)).toEqual([expect.objectContaining({
    excluded: [],
    items: [{ kind: "linked_worktree", name: "side" }],
    nested_repos: ["broken"],
    refs: expect.arrayContaining([expect.objectContaining({ ref: nestedRef, holds, worktree_paths: ["", "side"] })]),
  })]);
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain(holds);
  expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual({ paths: ["side/hidden/.gitignore"] });
  expect(treePaths(named, nestedRef)).toEqual(["broken/inside.txt", "side/README.md", "side/wip.txt"]);
  expect(treePaths(named, keptWorktreeRef(task.id, pickup))).toEqual(["README.md"]);
});

it("the second stage leaves out a plain directory at a recorded gitlink, as the first stage does, and names the gitlink among the excluded paths (#4817)", async () => {
  const source = await submoduleSource("set-aside-plain-gitlink-dir-source");
  const { named, task, place, pickup } = await pickedUp("set-aside-plain-gitlink-dir", {
    seed: (seeded) => {
      addSubmodule(seeded.path, source, "sub");
      git(seeded.path, "commit", "--quiet", "-m", "add the submodule sub");
    },
  });
  writeFileSync(join(place.path, "sub", "file.txt"), "not the submodule's\n");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(treePaths(named, keptWorktreeRef(task.id, pickup))).not.toContain("sub/file.txt");
  expect(keptEvents(db, task.id)[0]!.excluded).toEqual(["sub"]);
});

it("読めない .git の解放でも、入れ子の .git/config の filter.*.clean・fsmonitor と hook は走らず、入れ子の worktree の file は書かれたままの中身で入る", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-nested-filter");
  const marker = join(await tempDir("tidepool-set-aside-marker-"), "ran");
  const scaffold = join(place.path, "scaffold");
  nestedRepo(scaffold);
  writeFileSync(join(scaffold, ".gitattributes"), "* filter=probe\n");
  git(scaffold, "config", "filter.probe.clean", `touch ${marker}; echo cleaned`);
  git(scaffold, "config", "core.fsmonitor", `touch ${marker}`);
  for (const hook of ["post-index-change", "pre-commit", "post-commit"]) writeFileSync(join(scaffold, ".git", "hooks", hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "show", `${keptWorktreeNestedRef(task.id, pickup)}:scaffold/a.txt`)).toBe("edited");
  expect(existsSync(marker)).toBe(false);
});

it("読めない .git の解放で入れ子の worktree の stage が2段目の上限を超えれば、ref を書かずに盤面が checkout を持ち、原因は time_limit(ADR 0494 決定4 / ADR 0485 決定2)", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-nested-time-limit");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  nestedRepo(join(place.path, "scaffold"));
  // 外の列挙は入れ子の repo の中へ降りない —— 止まるのは入れ子の stage
  execFileSync("mkfifo", [join(place.path, "scaffold", ".gitignore")]);
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`)).toBe("");
  expect(existsSync(join(place.path, "wip.txt"))).toBe(true);
  expect(latestEventOfTask(db, task.id, "task_checkout_held")!.payload).toMatchObject({ pickup, stage: "worktree", cause: "time_limit" });
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("did not finish within 3 s");
});

it("a recorded-parent read timeout stops the named workspace during an unreadable .git release", async () => {
  const { named, task, place } = await pickedUp("set-aside-recorded-parent-time-limit");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  const bin = await tempDir("tidepool-git-slow-recorded-parent-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1 $2 $3 $4" = '--no-replace-objects ls-tree -r -z' ]; then exec sleep 4; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  onTestFinished(() => { vi.unstubAllEnvs(); });

  releaseWorkspace(db, place, task, NOW);

  expect(quarantineQuestion(db, "workspace", named.name)?.purpose).toContain("the recorded parent");
  expect(latestEventOfTask(db, task.id, "task_checkout_held")).toBeUndefined();
  expect(existsSync(join(place.path, "wip.txt"))).toBe(true);
});

it("the reads that ask the recorded parent about sandbox stubs share the one time limit of an unreadable .git release, and running out of it stops the named workspace", async () => {
  const { named, task, place } = await pickedUp("set-aside-stub-time-limit");
  for (const stub of [".bashrc", ".mcp.json", ".profile", ".zshrc"]) writeFileSync(join(place.path, stub), "");
  rmSync(join(place.path, ".git"), { recursive: true });
  // each read is within the 3 s limit, and the four together are not
  await interceptGit(`case "$*" in *"ls-tree --name-only"*) sleep 1;; esac`);
  onTestFinished(() => { vi.unstubAllEnvs(); });

  releaseWorkspace(db, place, task, NOW);

  expect(quarantineQuestion(db, "workspace", named.name)?.purpose).toContain("the recorded parent");
  expect(latestEventOfTask(db, task.id, "task_checkout_held")).toBeUndefined();
  expect(existsSync(place.path)).toBe(true);
});

it("読めない .git の解放で、入れ子の repo の中に git が tree に持てない path があれば、黙って欠いた項目にせず ref を書かずに盤面が checkout を持つ(untreeable)", async () => {
  const { named, task, place } = await pickedUp("set-aside-nested-untreeable");
  nestedRepo(join(place.path, "scaffold"));
  leaveUntreeablePath(join(place.path, "scaffold"));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`)).toBe("");
  expect(latestEventOfTask(db, task.id, "task_checkout_held")!.payload).toMatchObject({ stage: "worktree", cause: "untreeable" });
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("git cannot make a tree of it (git cannot hold scaffold/git~1/x in a tree)");
});

it("1段目が取り置きの ref を書いて event の前に止まった後で .git が読めなくなっても、2段目は1段目の名前と被らずに worktree と入れ子の worktree の項目を取り置く", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-after-stopped-first-stage");
  nestedRepo(join(place.path, "scaffold"));
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
  expect(git(named.path, "for-each-ref", "--format=%(refname)", `refs/board/kept/${task.id}/`)).toBe(keptNestedWorktreeRef(task.id, pickup));
  rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  expect(treePaths(named, nestedRef)).toEqual(["scaffold/a.txt", "scaffold/untracked.txt"]);
  // ADR 0506 決定1: 1段目が書いた入れ子の worktree の項目も名指す
  expect(keptEvents(db, task.id)).toEqual([expect.objectContaining({ nested_repos: ["scaffold"], refs: [expect.objectContaining({ ref: keptWorktreeRef(task.id, pickup) }), expect.objectContaining({ ref: nestedRef }), expect.objectContaining({ ref: keptNestedWorktreeRef(task.id, pickup) })] })]);
  expect(keptQuestions(db, task.id)).toHaveLength(1);
  expect(existsSync(place.path)).toBe(false);
});

/** worktree だけの取り置きが落ちる形(ADR 0485 決定2 の原因)を checkout に置く。 */
// 数える regular file: README.md(10 byte)・wip.txt(12 byte)と、形が足した file
const NOT_KEPT: Record<"time_limit" | "untreeable" | "strict_check" | "host", { says: string; counted: { files: number; bytes: number }; arrange: (place: TaskCheckoutPlace, named: WorkspaceConfig) => void }> = {
  // git が `.gitignore` を開いて止まる
  time_limit: { says: "did not finish within 3 s", counted: { files: 2, bytes: 22 }, arrange: (place) => execFileSync("mkfifo", [join(place.path, ".gitignore")]) },
  // update-index が黙って飛ばす名前
  untreeable: { says: "git cannot make a tree of it", counted: { files: 3, bytes: 24 }, arrange: (place) => leaveUntreeablePath(place.path) },
  strict_check: { says: "failed the strict check", counted: { files: 3, bytes: 83 }, arrange: (place) => writeFileSync(join(place.path, ".gitmodules"), '[submodule "../../x"]\n\tpath = x\n\turl = https://example.com/x\n') },
  // 盤面の一時 repo を作る dir が無い
  host: { says: "the board's host failed", counted: { files: 2, bytes: 22 }, arrange: (_place, named) => vi.stubEnv("TMPDIR", join(named.path, "missing-temp-directory")) },
};

it.each(Object.keys(NOT_KEPT) as (keyof typeof NOT_KEPT)[])("worktree も取り置けない(%s)と、ref を書かずに checkout を持ち、取り置きの question が原因を言い、解放の event を最後に書く —— Quarantine にしない", async (cause) => {
  const { named, task, place, pickup } = await pickedUp(`set-aside-held-${cause}`);
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  NOT_KEPT[cause].arrange(place, named);

  releaseWorkspace(db, place, task, NOW);
  vi.unstubAllEnvs();

  expect(existsSync(join(place.path, "wip.txt"))).toBe(true);
  expect(git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`)).toBe("");
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  const kinds = listEvents(db, task.id).map(({ kind }) => kind).filter((kind) => kind.startsWith("task_checkout_"));
  expect(kinds).toEqual(["task_checkout_opened", "task_checkout_held", "task_checkout_released"]);
  expect(latestEventOfTask(db, task.id, "task_checkout_held")!.payload).toEqual({ kind: "task_checkout_held", pickup, exit: "unreadable", stage: "worktree", cause, ...NOT_KEPT[cause].counted, at_least: false });
  const [question] = keptQuestions(db, task.id);
  expect(question!.purpose).toContain(NOT_KEPT[cause].says);
  expect(question!.purpose).not.toContain(place.path);
});

// #4535 のコメント2(#4501 のレビューの疑い): 名前を変えたタスクブランチは HEAD に commit があっても `BranchMissingError`(読めない側)
it.each(["unsettled work", "gateless completion"] as const)("worker がタスクブランチの名前を変えた %s の解放は、HEAD の commit も未 commit の変更も worktree の取り置きに入れて checkout を消す", async (form) => {
  let named: WorkspaceConfig;
  let task: Task;
  let place: TaskCheckoutPlace;
  if (form === "unsettled work") ({ named, task, place } = await pickedUp("set-aside-renamed-branch"));
  else {
    db = openDb(":memory:");
    const root = await completedInterviewRoot(db, "set-aside-renamed-branch-root", NOW);
    ({ room: named, root: task } = root);
    place = root.place as TaskCheckoutPlace;
  }
  const pickup = latestEventOfTask(db, task.id, "task_picked_up")!.id;
  commitWork(place.path, "committed.txt", "on HEAD\n");
  writeFileSync(join(place.path, "uncommitted.txt"), "not committed\n");
  git(place.path, "branch", "-m", `task/${task.id}`, "renamed");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, form === "gateless completion");

  const ref = keptWorktreeRef(task.id, pickup);
  expect(git(named.path, "show", `${ref}:committed.txt`)).toBe("on HEAD");
  expect(git(named.path, "show", `${ref}:uncommitted.txt`)).toBe("not committed");
  expect(existsSync(place.path)).toBe(false);
  expect(listEvents(db, task.id).map(({ kind }) => kind)).not.toContain("task_checkout_written_after_completion");
  expect(keptQuestions(db, task.id)).toHaveLength(1);
});

it("cancel 済みの task で読めない checkout は、question 無しで残さず worktree を取り置いて消し、取り置きの question だけを立てる(ADR 0359 派生の置き換え)", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-cancelled", { running: false });
  writeFileSync(join(place.path, "unfinished.txt"), "only surviving copy\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  cancelTaskDirectly(db, task, null, NOW, {}, "webui");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(git(named.path, "show", `${keptWorktreeRef(task.id, pickup)}:unfinished.txt`)).toBe("only surviving copy");
  expect(existsSync(place.path)).toBe(false);
  expect(listChildren(db, task.id)).toEqual([expect.objectContaining({ id: keptQuestions(db, task.id)[0]!.id })]);
});

/** 名前の場所の Quarantine に「直した」と答える —— 受理が済まなかった解放をやり直し、解放済みの checkout を消す(ADR 0369)。 */
function answerWorkspaceQuarantine(named: WorkspaceConfig, place: TaskCheckoutPlace) {
  const clock = new FakeClock();
  const checks = quarantineChecks({ quarantineResolvers: {}, db, workspace: named, resolveWorkspace: () => named, workspacesDir: dirname(dirname(place.path)), clock });
  return submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: checks }, quarantineQuestion(db, "workspace", named.name)!, ["repaired by hand"], undefined, () => NOW, "webui");
}

it("worktree の取り置きを名前の場所へ運ぶ段が落ちれば、段を下げず持たずに今どおり解放を負って Quarantine になり、受理がやり直して取り置く", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-named-side", { running: false });
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  const objects = join(named.path, ".git", "objects");
  execFileSync("chmod", ["-R", "a-w", objects]);
  onTestFinished(() => { execFileSync("chmod", ["-R", "u+w", objects]); });

  releaseWorkspace(db, place, task, NOW);

  expect(quarantineQuestion(db, "workspace", named.name)).toBeDefined();
  expect(existsSync(join(place.path, "wip.txt"))).toBe(true);
  expect(listEvents(db, task.id).map(({ kind }) => kind).filter((kind) => kind.startsWith("task_checkout_"))).toEqual(["task_checkout_opened"]);

  execFileSync("chmod", ["-R", "u+w", objects]);
  await answerWorkspaceQuarantine(named, place);

  expect(git(named.path, "show", `${keptWorktreeRef(task.id, pickup)}:wip.txt`)).toBe("in progress");
  expect(existsSync(place.path)).toBe(false);
  expect(keptQuestions(db, task.id)).toHaveLength(1);
});

it("accepting a workspace repair finishes an owed release when both stages time out", async () => {
  const { named, task, place } = await pickedUp("owed-readable-timeout", { running: false });
  quarantineWorkspace(db, named.name, new Error("release interrupted"), NOW);
  NOT_KEPT.time_limit.arrange(place, named);

  await answerWorkspaceQuarantine(named, place);

  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(latestEventOfTask(db, task.id, "task_checkout_held")?.payload).toMatchObject({ cause: "time_limit", exit: "uncarryable" });
  expect(latestEventOfTask(db, task.id, "task_checkout_released")).toBeDefined();
  expect(existsSync(place.path)).toBe(true);
});

it("a release stopped after holding the checkout keeps one question when git becomes readable again", async () => {
  const { named, task, place } = await pickedUp("held-readable-retry", { running: false });
  nestedRepo(join(place.path, "scaffold"));
  leaveUntreeablePath(join(place.path, "scaffold"));
  const dotGit = join(place.path, ".git");
  const saved = join(dirname(place.path), "saved.git");
  renameSync(dotGit, saved);
  releaseStoppedBefore(db, "task_checkout_released", () => releaseWorkspace(db, place, task, NOW));
  expect(latestEventOfTask(db, task.id, "task_checkout_held")).toBeDefined();
  renameSync(saved, dotGit);
  rmSync(join(place.path, "scaffold", "git~1"), { recursive: true });
  quarantineWorkspace(db, named.name, new Error("release interrupted"), NOW);

  await answerWorkspaceQuarantine(named, place);

  expect(keptQuestions(db, task.id)).toHaveLength(1);
  expect(latestEventOfTask(db, task.id, "task_checkout_released")).toBeDefined();
  expect(existsSync(join(place.path, "scaffold", "untracked.txt"))).toBe(true);
});

it.each([
  ["the kept event", "task_checkout_beyond_branch_kept", false],
  ["the release event after keeping", "task_checkout_released", false],
  ["the held event", "task_checkout_held", true],
  ["the release event after holding", "task_checkout_released", true],
] as const)("%s を書く前に落ちた解放のやり直しは、取り置き・持つ event・question を二重に作らない", async (_name, stoppedAt, held) => {
  const { named, task, place, pickup } = await pickedUp(`set-aside-resumed-${stoppedAt}-${held}`);
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  if (held) NOT_KEPT.untreeable.arrange(place, named);
  releaseStoppedBefore(db, stoppedAt, () => releaseWorkspace(db, place, task, NOW));
  const refs = git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`);
  // やり直しは worktree を読み直さない —— 取り置いた後なら新しい file は入らない
  writeFileSync(join(place.path, "later.txt"), "after the first release\n");

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`)).toBe(refs);
  expect(keptQuestions(db, task.id)).toHaveLength(1);
  expect(listChildren(db, task.id).filter((child) => child.question_cancel_option === "abandon")).toHaveLength(1);
  const kinds = listEvents(db, task.id).map(({ kind }) => kind).filter((kind) => kind.startsWith("task_checkout_"));
  expect(kinds).toEqual(["task_checkout_opened", held ? "task_checkout_held" : "task_checkout_beyond_branch_kept", "task_checkout_released"]);
  expect(existsSync(place.path)).toBe(held);
  if (!held) expect(treePaths(named, keptWorktreeRef(task.id, pickup))).not.toContain("later.txt");
});

it("取り置きの event を書く前に落ちた解放のやり直しは、読み直さずに入れ子の worktree の項目を取り置きの commit から補う(ADR 0481 決定4)", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-resumed-nested");
  nestedRepo(join(place.path, "scaffold"));
  rmSync(join(place.path, ".git"), { recursive: true });
  releaseStoppedBefore(db, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
  const refs = git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`);
  // 取り置き直せば項目の文が変わる worktree —— やり直しは worktree を読まない
  nestedRepo(join(place.path, "another"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`)).toBe(refs);
  const holds = "the last state of the nested repository scaffold, with no history";
  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  expect(keptEvents(db, task.id)).toEqual([expect.objectContaining({ nested_repos: ["scaffold"], refs: expect.arrayContaining([expect.objectContaining({ ref: nestedRef, holds })]) })]);
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain(`${nestedRef} at ${git(named.path, "rev-parse", nestedRef)}: ${holds}`);
});

it("盤面が持つ checkout の取り置きをやり直す答えも、入れ子の worktree の項目を取り、question の本文で名指す", async () => {
  const { named, task, place, pickup } = await pickedUp("set-aside-redo-nested", { running: false });
  nestedRepo(join(place.path, "scaffold"));
  rmSync(join(place.path, ".git"), { recursive: true });
  NOT_KEPT.untreeable.arrange(place, named);
  releaseWorkspace(db, place, task, NOW);
  rmSync(join(place.path, "git~1"), { recursive: true });

  redoSetAside(db, named, keptQuestions(db, task.id)[0]!, NOW, "webui")?.();

  const nestedRef = keptWorktreeNestedRef(task.id, pickup);
  expect(treePaths(named, nestedRef)).toEqual(["scaffold/a.txt", "scaffold/untracked.txt"]);
  expect(keptEvents(db, task.id)).toEqual([expect.objectContaining({ nested_repos: ["scaffold"] })]);
  expect(getTask(db, keptQuestions(db, task.id)[0]!.id)!.purpose).toContain("the last state of the nested repository scaffold, with no history");
});

it("Quarantine の受理の解放済みの掃除は、盤面が持つ checkout を消さない", async () => {
  const { named, task, place } = await pickedUp("set-aside-held-acceptance", { running: false });
  rmSync(join(place.path, ".git"), { recursive: true });
  NOT_KEPT.untreeable.arrange(place, named);
  releaseWorkspace(db, place, task, NOW);
  quarantineWorkspace(db, named.name, new Error("something else broke"), NOW);

  await answerWorkspaceQuarantine(named, place);

  expect(existsSync(join(place.path, "git~1", "x"))).toBe(true);
});

it("面接室の作り直しへの回答は、root の取り置きの question を status の許す答えで閉じ、盤面が持つ checkout を消す(ADR 0485 決定2)", async () => {
  db = openDb(":memory:");
  const { root, room, place } = await pickedInterviewRoot(db, "set-aside-room-rebuilt", NOW);
  const pickup = latestEventOfTask(db, root.id, "task_picked_up")!.id;
  rmSync(join(place.path, ".git"), { recursive: true });
  NOT_KEPT.untreeable.arrange(place as TaskCheckoutPlace, room);
  releaseWorkspace(db, place, getTask(db, root.id)!, NOW);
  const [question] = keptQuestions(db, root.id);
  rmSync(room.path, { recursive: true, force: true });
  quarantineWorkspace(db, room.name, new Error("the interview room is gone"), NOW);

  const quarantine = quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, workspacesDir: dirname(room.path) });
  await submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantine }, quarantineQuestion(db, "workspace", room.name)!, ["run with an empty room"], undefined, () => NOW, "webui");

  expect(getTask(db, question!.id)).toMatchObject({ status: "done", question_answer: ["continue"] });
  expect(latestEventOfTask(db, root.id, "task_checkout_unheld")!.payload).toEqual({ kind: "task_checkout_unheld", pickup, reason: "room_rebuilt" });
  expect(existsSync(place.path)).toBe(false);
});

it("タスクブランチが失われていれば、worktree の取り置きは fork 元を親にする", async () => {
  const { named, task, place, pickup, branch } = await pickedUp("set-aside-lost-branch", { running: false });
  commitWork(place.path, "work.txt", "committed\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  NOT_KEPT.untreeable.arrange(place, named);
  releaseWorkspace(db, place, task, NOW);
  rmSync(join(place.path, "git~1"), { recursive: true });
  git(named.path, "update-ref", "-d", `refs/heads/${branch}`);

  redoSetAside(db, named, keptQuestions(db, task.id)[0]!, NOW, "webui")?.();

  const ref = keptWorktreeRef(task.id, pickup);
  expect(git(named.path, "rev-parse", `${ref}^`)).toBe(git(named.path, "rev-parse", "main"));
  expect(git(named.path, "show", `${ref}:work.txt`)).toBe("committed");
});

it("x の無い dir を持つ checkout も、盤面が持って取り置きの question が原因を言い、Quarantine にしない —— 数えは下限", async () => {
  const { named, task, place } = await pickedUp("set-aside-unsearchable-dir");
  mkdirSync(join(place.path, "notes"));
  writeFileSync(join(place.path, "notes", "a.txt"), "a\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  execFileSync("chmod", ["644", join(place.path, "notes")]);
  onTestFinished(() => { execFileSync("chmod", ["755", join(place.path, "notes")]); });

  releaseWorkspace(db, place, task, NOW);

  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(latestEventOfTask(db, task.id, "task_checkout_held")!.payload).toMatchObject({ cause: "untreeable", at_least: true });
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("git cannot make a tree of it");
});
