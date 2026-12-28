import { chmodSync, existsSync, mkdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { markNamedPlace } from "../src/belonging-mark.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type EventKind, keptWorktreeRef, listEvents } from "../src/events.js";
import { CheckoutHostError, CheckoutUnreadableError, CopyBudget, CopyOverLimitError, GitToolError } from "../src/git.js";
import { RemoteSideError } from "../src/github-auth.js";
import type { InstructionVersion } from "../src/instruction-files.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openAllotmentStop } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { cancelTaskDirectly, checkoutPickup, getTask, pickupTask, registerTask, returnToQueue, type Task, type TaskType } from "../src/tasks.js";
import {
  boardRefWriter,
  NamedPlaceSideError,
  RefsMovedError,
  redoSetAside,
  releaseWorkspace,
  type TaskCheckoutPlace,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
} from "../src/workspace.js";
import { interceptGit } from "./carried-verification-fixture.js";
import { beforeRead, commitWork, completeAsEarlierVersion, completedInterviewRoot, completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, quarantineQuestion, SETUP_REF_WRITE, seedTaskBranch, shimGit } from "./harness.js";
import { failureQuestionOf, heldEvents, keptQuestions, leaveUntreeablePath, loseTaskBranch, worktreeSetAsides } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// Where the teardown's release sends each kind of failure, for the cells of the failure table (ADR 0522) no other test covers. The teardown
// makes a failed teardown of what the release throws, and accepting it runs the release again ("an untyped release error names the checkout" in
// tests/task-checkout-path-hidden.test.ts).

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-25T00:00:00.000Z");

const NAMED_PLACE = new NamedPlaceSideError("the named place diverged");
const GIT_TOOL = new GitToolError("git failed");
const HOST = new CheckoutHostError("the host is out of space");
const OVER_LIMIT = new CopyOverLimitError(1024 ** 2);
const MOVED = new RefsMovedError("a ref moved");
const REMOTE_SIDE = new RemoteSideError("the token broker refused");
const DRIFT = new UnknownWorkspaceError("reef");
const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
const REMEMBERED = new WorkspaceRepoMismatchError("remembered another repo");
const REMOTE_MISMATCH = new RemoteRepositoryMismatchError("origin points elsewhere");
const BUG = new TypeError("a board bug");

interface Scene {
  db: Db;
  named: WorkspaceConfig;
  task: Task;
  place: TaskCheckoutPlace;
}

/** `child` puts the task under a parent that has a task branch. */
async function pickedUp(name: string, type: TaskType = "work", { child = false } = {}): Promise<Scene> {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const named = await makeWorkspace(name);
  const register = (parent_id?: string) => registerTask(db, { type, title: type, purpose: "why", completion_criteria: "done", parent_id }, NOW, ...HUMAN_WEBUI);
  const parent = child ? register() : undefined;
  if (parent) seedTaskBranch(db, named, parent.id, "main");
  const registered = register(parent?.id);
  const task = pickupTask(db, registered, "deckhand", NOW)!;
  return { db, named, task, place: (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace };
}

/** Runs `release` and what looks at it, then takes the board's records back. A failure that comes before the release writes a ref or removes
 *  the checkout leaves the scene as it was, so its cases share one. */
function thenTakenBack(db: Db, release: () => void): void {
  db.exec("BEGIN");
  try {
    release();
  } finally {
    db.exec("ROLLBACK");
    vi.restoreAllMocks();
  }
}

/** Each event kind is read in one step of the release. */
const failRead = (db: Db, kind: EventKind, failure: Error) => beforeRead(db, kind, () => { throw failure; });

/** Only the first read fails, so a release that took a lower stage instead is not met by the same failure there and does not end the same way. */
function failFirstRead(db: Db, kind: EventKind, failure: Error): void {
  let failed = false;
  beforeRead(db, kind, () => {
    if (failed) return;
    failed = true;
    throw failure;
  });
}

/** What the release recorded about the checkout, after the pickup opened it. */
const checkoutEvents = ({ db, task }: Scene) =>
  listEvents(db, task.id).map(({ payload }) => payload).filter(({ kind }) => kind.startsWith("task_checkout_") && kind !== "task_checkout_opened");

/** The release stopped the workspace for `reason` and carried nothing: it still owes the checkout. */
function expectOwed(scene: Scene, reason: string): void {
  expect(quarantineQuestion(scene.db, "workspace", scene.named.name)?.purpose, reason).toContain(reason);
  expectNothingCarried(scene, reason);
}

/** The release threw `failure` itself to its caller, stopped no workspace and carried nothing. */
function expectThrown(scene: Scene, failure: Error, release: () => void): void {
  expect(thrownBy(release), failure.message).toBe(failure);
  expect(quarantineQuestion(scene.db, "workspace", scene.named.name), failure.message).toBeUndefined();
  expectNothingCarried(scene, failure.message);
}

function thrownBy(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
}

/** A failure met while the release reads `kind`: the named place's side stops the workspace, a board bug is thrown, and neither carries anything. */
function expectOwedOrThrown(scene: Scene, kind: EventKind, release: () => void): void {
  const { db } = scene;
  for (const failure of [NAMED_PLACE, GIT_TOOL]) {
    thenTakenBack(db, () => {
      failFirstRead(db, kind, failure);
      release();
      expectOwed(scene, failure.message);
    });
  }
  thenTakenBack(db, () => {
    failFirstRead(db, kind, BUG);
    expectThrown(scene, BUG, release);
  });
}

function expectNothingCarried(scene: Scene, reason: string): void {
  const { db, task, place } = scene;
  expect(checkoutEvents(scene), reason).toEqual([]);
  expect(failureQuestionOf(db, task.id), reason).toBeUndefined();
  expect(existsSync(place.path), reason).toBe(true);
}

// ADR 0436 決定3・4
it("解放は、名前の場所の所属の印が別の家のものでも読めなくても、何も運ばずに workspace の Quarantine になり、checkout を残す", async () => {
  const scene = await pickedUp("release-belonging-mark");
  const { db, named, task, place } = scene;
  commitWork(place.path, "work.txt", "work\n");
  const before = git(named.path, "rev-parse", `task/${task.id}`);
  const release = (reason: string) => thenTakenBack(db, () => {
    releaseWorkspace(db, place, task, NOW, false, undefined, undefined, false, "home-a");
    expectOwed(scene, reason);
  });
  const mark = join(named.path, ".git", "tidepool-board-home");

  mkdirSync(mark);
  release("EISDIR");
  rmdirSync(mark);
  markNamedPlace(named.path, "home-b", () => {});
  release("carries the belonging mark of board home home-b");

  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(before);
});

// The completion gate's judgement of the carried tip reads the declaration again. It is broken only there: a declaration that was broken before is
// met first by the count of other tasks' commits, which makes it a failure of the named place's side
it("未決着の解放が task/<id> へ書く前の判定が、宣言の読み直しで落ちれば、名前の場所の側の失敗は workspace の Quarantine になり、registry の止まりと盤面のバグは呼び手へ投げ、どちらも checkout を残す(ADR 0433 決定2、ADR 0444 決定1)", async () => {
  const scene = await pickedUp("release-carry-failure");
  const { db, named, task, place } = scene;
  commitWork(place.path, "work.txt", "work\n");
  const before = git(named.path, "rev-parse", `task/${task.id}`);

  for (const failure of [DRIFT, REGISTRY_STOP, REMEMBERED, REMOTE_MISMATCH, BUG]) {
    let broken = false;
    const checkRememberedRepo = (declared: WorkspaceConfig) => {
      if (broken) throw failure;
      return declared;
    };
    thenTakenBack(db, () => {
      beforeRead(db, "worker_spawned", () => { broken = true; });
      const unread: TaskCheckoutPlace = { ...place, namedPlace: { ...named, checkRememberedRepo } };
      const release = () => releaseWorkspace(db, unread, task, NOW);
      if (failure === REGISTRY_STOP || failure === BUG) return expectThrown(scene, failure, release);
      release();
      expectOwed(scene, failure.message);
      expect(quarantineQuestion(db, "workspace", named.name)?.purpose, failure.message).not.toContain("cannot count other tasks' commits");
    });
  }

  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(before);
});

it("運び終えた後の段が落ちれば、名前の場所の側の失敗は workspace の Quarantine になり、host の失敗・registry の止まり・盤面のバグは呼び手へ投げる(ADR 0433 決定2・5、ADR 0444 決定1)", async () => {
  const { db, named, task, place } = await pickedUp("release-settle-failure");
  releaseWorkspace(db, place, task, NOW);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();

  // a token that could not be read is thrown where the protected branch would have been fetched (ADR 0093)
  const releaseAgain = (failure: Error) => releaseWorkspace(db, place, task, NOW, true, undefined, failure, true);
  for (const failure of [HOST, REGISTRY_STOP, BUG]) {
    expect(thrownBy(() => releaseAgain(failure))).toBe(failure);
    expect(quarantineQuestion(db, "workspace", named.name), failure.message).toBeUndefined();
  }
  for (const failure of [NAMED_PLACE, GIT_TOOL, REMOTE_SIDE, MOVED, DRIFT, REMEMBERED, REMOTE_MISMATCH]) {
    thenTakenBack(db, () => {
      releaseAgain(failure);
      expect(quarantineQuestion(db, "workspace", named.name)?.purpose, failure.message).toContain(failure.message);
    });
  }
});

/** The same release once what stopped it is gone: it runs from the start and removes the checkout. */
function expectRedone({ db, named, task, place }: Scene, release: () => void): void {
  release();
  expect(listEvents(db, task.id).filter(({ kind }) => kind === "task_checkout_released")).toHaveLength(1);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(existsSync(place.path)).toBe(false);
}

// ADR 0412 決定2, ADR 0433 決定2・6: a broken invariant and a refused write of the board's own record say nothing about the named place
it.each([
  // the board reads the tree of the checkout's HEAD in its copy right before it stages over that copy
  ["盤面の写しが objects を借りていて stage の門に落ちた", "borrows other objects through objects/info/alternates", async ({ named, place }: Scene) => {
    await interceptGit(`case "$PWD: $*" in *tidepool-untrusted-tip-*"--verify ${git(place.path, "rev-parse", "HEAD")}^{tree}") mkdir -p objects/info; echo '${join(named.path, ".git", "objects")}' > objects/info/alternates;; esac`);
    return () => { vi.unstubAllEnvs(); };
  }],
  ["盤面の DB が解放の記録を拒んだ", "the board refused the record", async ({ db }: Scene) => {
    db.exec("CREATE TRIGGER refuse_release BEFORE INSERT ON events WHEN NEW.kind = 'task_checkout_released' BEGIN SELECT RAISE(ABORT, 'the board refused the record'); END");
    return () => { db.exec("DROP TRIGGER refuse_release"); };
  }],
])("%s解放は、workspace の Quarantine にせずに呼び手へ投げ、checkout を残し、やり直しが解放を済ませる(ADR 0433 決定2)", async (_, says, arrange) => {
  const scene = await pickedUp("release-board-bug");
  const { db, named, task, place } = scene;
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  const release = () => releaseWorkspace(db, place, task, NOW);
  const repair = await arrange(scene);
  onTestFinished(() => { vi.unstubAllEnvs(); });

  expect(thrownBy(release)).toMatchObject({ message: expect.stringContaining(says) });

  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expectNothingCarried(scene, says);
  repair();
  expectRedone(scene, release);
  expect(git(named.path, "show", `task/${task.id}:wip.txt`)).toBe("in progress");
});

/** The release of a completion that passed the gate, whose named-place git with `argument` prints `stderr` and fails. */
async function releaseFailingAt(argument: string, stderr: string) {
  const picked = await pickedUp("release-named-git-failure");
  const { db, named, task, place } = picked;
  const scene = { ...picked, task: completeOnTaskBranch(db, task, "deckhand", NOW) };
  const release = () => releaseWorkspace(db, place, scene.task, NOW, false, undefined, undefined, true);
  const path = process.env.PATH;
  await shimGit({ fails: [argument, stderr, realpathSync(named.path)] });
  const thrown = thrownBy(release);
  process.env.PATH = path;
  return { scene, thrown, release };
}

// Both steps read the named place after the work was carried or observed. The comparison comes after the release is recorded
const AFTER_THE_CARRY = [
  ["運んだ後の名前の場所の確かめ直し", "ls-tree -r --format=%(objectmode)", []],
  ["ref の比較", "symbolic-ref -q HEAD", ["task_checkout_released"]],
] as const;

it.each(AFTER_THE_CARRY)("%sが disk の満杯で落ちた解放は、checkout を残して呼び手へ投げ、やり直しが消す(ADR 0433 決定5)", async (_, argument, recorded) => {
  const { scene, thrown, release } = await releaseFailingAt(argument, "fatal: write error: No space left on device");

  expect(thrown).toBeInstanceOf(CheckoutHostError);
  expect(quarantineQuestion(scene.db, "workspace", scene.named.name)).toBeUndefined();
  expect(checkoutEvents(scene).map(({ kind }) => kind)).toEqual(recorded);
  expect(existsSync(scene.place.path)).toBe(true);
  expectRedone(scene, release);
});

it.each(AFTER_THE_CARRY)("%sが git の失敗で落ちた解放は、workspace の Quarantine になる(ADR 0433 決定3)", async (_, argument, recorded) => {
  const { scene, thrown } = await releaseFailingAt(argument, "fatal: bad object");

  expect(thrown).toBeUndefined();
  expect(quarantineQuestion(scene.db, "workspace", scene.named.name)?.purpose).toContain("fatal: bad object");
  expect(checkoutEvents(scene).map(({ kind }) => kind)).toEqual(recorded);
});

// ADR 0359 決定3・5
it("門を通った完了の解放が、checkout を読む途中で落ちれば、観測を残さずに、名前の場所の側の失敗は workspace の Quarantine になり、型の無い失敗は呼び手へ投げる", async () => {
  const picked = await pickedUp("release-observation-failure");
  const { db, task, place } = picked;
  const scene = { ...picked, task: completeOnTaskBranch(db, task, "deckhand", NOW) };

  expectOwedOrThrown(scene, "review_instruction_replacement", () => releaseWorkspace(db, place, scene.task, NOW, false, undefined, undefined, true));
});

it("門を通った完了の解放が写しを作る一時 dir を持てなければ、「読めない」観測を残して checkout を消し、workspace の Quarantine にしない(ADR 0485 決定1)", async () => {
  const picked = await pickedUp("release-observation-host");
  const { db, named, task, place } = picked;
  const completed = completeOnTaskBranch(db, task, "deckhand", NOW);
  vi.stubEnv("TMPDIR", join(named.path, "missing-temp-directory"));
  onTestFinished(() => { vi.unstubAllEnvs(); });

  releaseWorkspace(db, place, completed, NOW, false, undefined, undefined, true);

  expect(checkoutEvents(picked)).toEqual([
    { kind: "task_checkout_written_after_completion", path: place.path, observation: "unreadable", reason: expect.stringContaining("missing-temp-directory") },
    expect.objectContaining({ kind: "task_checkout_released" }),
  ]);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(keptQuestions(db, task.id)).toEqual([]);
  expect(existsSync(place.path)).toBe(false);
});

// The first read of the checkout's work fails; the set-aside of the worktree has a budget of its own
it("門の無い完了の解放は、起点の全部を取る段が host の失敗で落ちれば、Quarantine にせず worktree を取り置いて checkout を消す(ADR 0485 決定1)", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const { root, room, place } = await completedInterviewRoot(db, "release-gateless-host", NOW);
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  vi.spyOn(CopyBudget.prototype, "takeFiles").mockImplementationOnce(() => { throw HOST; });

  releaseWorkspace(db, place, root, NOW, false, undefined, undefined, true);
  vi.restoreAllMocks();

  expect(quarantineQuestion(db, "workspace", room.name)).toBeUndefined();
  expect(git(room.path, "show", `${worktreeSetAsides(db, root.id)[0]!.refs[0]!.ref}:wip.txt`)).toBe("in progress");
  expect(keptQuestions(db, root.id)).toHaveLength(1);
  expect(existsSync(place.path)).toBe(false);
});

// ADR 0369 決定3・7: the release confirms that the task branch holds the tip the gate recorded, and a branch that is gone does not
it("門を通った完了の記録の tip を持つはずの task/<id> が無ければ、動いた ref として workspace の Quarantine になる", async () => {
  const picked = await pickedUp("release-task-ref-missing");
  const { db, named, task, place } = picked;
  const completed = completeOnTaskBranch(db, task, "deckhand", NOW);
  git(named.path, "update-ref", "-d", `refs/heads/task/${task.id}`);

  releaseWorkspace(db, place, completed, NOW, false, undefined, undefined, true);

  expectOwed(picked, `now: absent refs/heads/task/${task.id}`);
});

/** Records that the board replaced the instruction files of the checkout with `versions`, so the release compares it with that tree. */
function replaceInstructions({ db, task, place }: Scene, versions: InstructionVersion[]): void {
  const tip = git(place.path, "rev-parse", "HEAD");
  appendEvent(db, { taskId: task.id, actorId: "board", origin: "board", payload: { kind: "review_instruction_replacement", checkout: place.path, tip, versions }, at: NOW });
}

// ADR 0433 決定3: the board's copy of the worker's tip is not the named place
it.each([
  ["盤面が隠す設定の読み", "-- .claude", false],
  ["比べる index の用意", "read-tree", false],
  ["盤面が置き換えた指示の tree の用意", "-m instruction replacement", true],
])("門を通った完了の解放が、盤面の写しに撃つ git(%s)で落ちれば、「読めない」観測を残して checkout を消し、workspace の Quarantine にしない", async (_, argument, replaced) => {
  const picked = await pickedUp("release-copy-git-completed");
  const { db, named, task, place } = picked;
  const completed = completeOnTaskBranch(db, task, "deckhand", NOW);
  if (replaced) replaceInstructions(picked, []);
  await shimGit({ fails: [argument, "fatal: the copy is broken"] });

  releaseWorkspace(db, place, completed, NOW, false, undefined, undefined, true);

  expect(checkoutEvents(picked)).toEqual([
    { kind: "task_checkout_written_after_completion", path: place.path, observation: "unreadable", reason: expect.stringContaining("fatal: the copy is broken") },
    expect.objectContaining({ kind: "task_checkout_released" }),
  ]);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(existsSync(place.path)).toBe(false);
});

// ADR 0433 決定5: only the view over the copy is made after the board read its place in the copy
it("門を通った完了の解放が、写しを読む一時の dir を作れなければ、「読めない」観測を残して checkout を消し、workspace の Quarantine にしない", async () => {
  const picked = await pickedUp("release-view-dir");
  const { db, named, task, place } = picked;
  const completed = completeOnTaskBranch(db, task, "deckhand", NOW);
  // the release's first view over the copy asks whether the worktree still holds what the board wrote there
  writeFileSync(join(place.path, "NOTES.md"), "notes\n");
  const written = [{ path: "NOTES.md", blob: "0".repeat(40) }];
  appendEvent(db, { taskId: task.id, actorId: "board", origin: "board", payload: { kind: "worker_withheld_sections", checkout: place.path, declaration: null, sections: [], written }, at: NOW });
  const tmp = join(await tempDir("tidepool-tmp-"), "tmp");
  symlinkSync(await tempDir("tidepool-tmp-target-"), tmp);
  await interceptGit(`case "$PWD: $*" in *tidepool-untrusted-tip-*"--git-path objects") rm -f '${tmp}';; esac`);
  vi.stubEnv("TMPDIR", tmp);
  onTestFinished(() => { vi.unstubAllEnvs(); });

  releaseWorkspace(db, place, completed, NOW, false, undefined, undefined, true);

  expect(checkoutEvents(picked)).toEqual([
    { kind: "task_checkout_written_after_completion", path: place.path, observation: "unreadable", reason: expect.stringContaining("tidepool-git-view-") },
    expect.objectContaining({ kind: "task_checkout_released" }),
  ]);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
});

// ADR 0433 決定2: the record does not hold the versions the board wrote
it("門を通った完了の解放が、写しを読む手の中で盤面のバグに当たれば、「読めない」観測にせずに呼び手へ投げ、checkout を残す", async () => {
  const picked = await pickedUp("release-copy-bug");
  const { db, named, task, place } = picked;
  const completed = completeOnTaskBranch(db, task, "deckhand", NOW);
  replaceInstructions(picked, null as never);

  expect(thrownBy(() => releaseWorkspace(db, place, completed, NOW, false, undefined, undefined, true))).toBeInstanceOf(TypeError);

  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expectNothingCarried(picked, "TypeError");
});

// ADR 0463 決定2
it("read-only の解放は、checkout を読む途中の失敗のうち、名前の場所の側の失敗は workspace の Quarantine にし、盤面のバグは呼び手へ投げ、どちらも残り物にしない", async () => {
  const scene = await pickedUp("release-read-only-failure", "review");
  const { db, task, place } = scene;

  expectOwedOrThrown(scene, "review_instruction_replacement", () => releaseWorkspace(db, place, task, NOW));
});

it.each([["上限を超える写し", OVER_LIMIT], ["host の失敗", HOST]])("read-only の解放は、checkout を読む途中の%sを「読めない」残り物として記録して checkout を消す", async (_, failure) => {
  const scene = await pickedUp("release-read-only-unreadable", "review");
  const { db, named, task, place } = scene;
  failRead(db, "review_instruction_replacement", failure);

  releaseWorkspace(db, place, task, NOW);
  vi.restoreAllMocks();

  expect(checkoutEvents(scene)).toEqual([
    { kind: "task_checkout_read_only_residue", path: place.path, observation: "unreadable", reason: failure.message },
    expect.objectContaining({ kind: "task_checkout_released" }),
  ]);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(existsSync(place.path)).toBe(false);
});

/** A checkout whose HEAD holds work beyond `task/<id>`: the release keeps it off the branch. */
async function beyondBranch(name: string): Promise<Scene> {
  const scene = await pickedUp(name);
  git(scene.place.path, "switch", "--quiet", "-c", "side");
  commitWork(scene.place.path, "side.txt", "side\n");
  git(scene.place.path, "switch", "--quiet", `task/${scene.task.id}`);
  return scene;
}

// ADR 0485 決定1 and its Status note
it("ブランチ外の作業の取り置きが落ちれば、task の失敗にせず、名前の場所の側の失敗は workspace の Quarantine になり、型の無い失敗は呼び手へ投げ、どちらも checkout を残す", async () => {
  const scene = await beyondBranch("release-keep-failure");
  const { db, named, task, place } = scene;

  expectOwedOrThrown(scene, "worker_spawned", () => releaseWorkspace(db, place, task, NOW));

  const objects = join(named.path, ".git", "objects");
  chmodSync(objects, 0o555);
  onTestFinished(() => chmodSync(objects, 0o755));
  thenTakenBack(db, () => {
    releaseWorkspace(db, place, task, NOW);
    expectOwed(scene, "cannot be fetched into");
  });
});

it.each([new CheckoutUnreadableError("bad origin"), HOST])("a failed set-aside beyond the branch falls back to the worktree (%s)", async (failure) => {
  const scene = await beyondBranch("release-keep-worker");
  const { db, named, task, place } = scene;
  failRead(db, "worker_spawned", failure);

  releaseWorkspace(db, place, task, NOW);

  // The same failure also prevents the worktree from being set aside.
  expect(heldEvents(db, task.id)).toHaveLength(1);
  expect(checkoutEvents(scene).map(({ kind }) => kind)).toContain("task_checkout_released");
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
});

// ADR 0540 決定2: the board reads what only it wrote right before it stages, not inside the stage, which would call the checkout unreadable
it("未 commit の変更だけがある checkout の解放は、運ぶ経路で除く path を読めなければ、取り置きに進まず、名前の場所の側の失敗は workspace の Quarantine になり、型の無い失敗は呼び手へ投げ、どちらも checkout を残す", async () => {
  const scene = await pickedUp("release-carry-exclusions");
  const { db, task, place } = scene;
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");

  expectOwedOrThrown(scene, "worker_spawned", () => releaseWorkspace(db, place, task, NOW));
});

const headOf = ({ place }: Scene) => git(place.path, "rev-parse", "HEAD");
const BREAK = "echo 'fatal: the copy is broken' >&2; exit 128";
/** Shell lines for `interceptGit`: run `then` for a git call with `argument` in the board's copy of the worker's tip, or in a view over it. */
const whenGit = (argument: string, then: string) => `case "$PWD: $* " in *tidepool-untrusted-tip-*" ${argument} "*|*tidepool-git-view-*" ${argument} "*) ${then};; esac`;

// ADR 0433 決定3, ADR 0485 決定1
it.each([
  ["名前の場所の tip が在るかの読み", ({ named }: Scene) => whenGit("cat-file --batch-check", `in=$(mktemp); cat > "$in"; [ "$(cat "$in")" = ${git(named.path, "rev-parse", "main")} ] && { ${BREAK}; }; exec < "$in"`), false],
  ["入れ子の repo の列挙", (scene: Scene) => whenGit(`ls-tree -r -z ${headOf(scene)}`, BREAK), false],
  ["HEAD の tree の読み", (scene: Scene) => whenGit(`--verify ${headOf(scene)}^{tree}`, BREAK), false],
  // the stage reads where the copy keeps its objects right after the tree of HEAD
  ["stage が借りる写しの読み", (scene: Scene) => `${whenGit(`--verify ${headOf(scene)}^{tree}`, "touch stage-next")}\n${whenGit("rev-parse --show-object-format", `[ -e stage-next ] && { ${BREAK}; }`)}`, false],
  ["取り置きの ref の書き込み", ({ db, task, place }: Scene) => whenGit(`update-ref refs/board/kept/${task.id}/${checkoutPickup(db, task.id, place.path)}/0`, BREAK), true],
] as const)("未決着の解放が、盤面の写しに撃つ git(%s)で落ちれば、workspace の Quarantine にせずに worktree を取り置いて checkout を消す", async (_, intercept, beyond) => {
  const scene = beyond ? await beyondBranch("release-copy-git") : await pickedUp("release-copy-git");
  const { db, named, task, place } = scene;
  commitWork(place.path, "work.txt", "work\n");
  await interceptGit(intercept(scene));
  onTestFinished(() => { vi.unstubAllEnvs(); });

  releaseWorkspace(db, place, task, NOW);

  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(git(named.path, "show", `${worktreeSetAsides(db, task.id)[0]!.refs[0]!.ref}:work.txt`)).toBe("work");
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("fatal: the copy is broken");
  expect(existsSync(place.path)).toBe(false);
});

/** The first stage of the release goes over the copy limit once; the set-aside of the worktree has a budget of its own and fits. */
const overLimitOnce = (db: Db) => failFirstRead(db, "worker_spawned", OVER_LIMIT);

// ADR 0477 決定6
it.each([["ブランチ外の作業のある", true], ["ブランチ外の作業の無い", false]] as const)("%s未決着の task の写しが上限を超えれば、worktree の取り置きへ下げずに取り分の停止を立て、checkout を残して解放を負ったままにする", async (_, beyond) => {
  const scene = beyond ? await beyondBranch("release-over-limit-stop") : await pickedUp("release-over-limit-stop");
  const { db, named, task, place } = scene;
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  overLimitOnce(db);

  releaseWorkspace(db, place, task, NOW);

  expect(openAllotmentStop(db)).toBeDefined();
  expect(checkoutEvents(scene)).toEqual([expect.objectContaining({ kind: "task_checkout_over_copy_limit", limit: OVER_LIMIT.limit })]);
  expect(existsSync(join(place.path, ".git"))).toBe(true);
  expect(keptQuestions(db, task.id)).toEqual([]);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
});

// ADR 0417 決定4, ADR 0540 決定2: the set-aside of the worktree is then the first to read what only the board wrote
it("他の task の commit を持つ checkout の解放は、除く path を読む前に tip の受け取りで落ち、worktree の取り置きの写しが上限を超えれば、取り分の停止を立てずに盤面が checkout を持つ", async () => {
  const scene = await pickedUp("release-other-task-over-limit");
  const { db, named, task, place } = scene;
  const other = registerTask(db, { type: "work", title: "other", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  commitWork(place.path, "other.txt", "the other task's work\n");
  git(named.path, "fetch", "--quiet", place.path, "HEAD");
  const ref = `refs/heads/task/${other.id}`;
  boardRefWriter(db, named, SETUP_REF_WRITE)(ref, headOf(scene), () => git(named.path, "update-ref", ref, "FETCH_HEAD"));
  overLimitOnce(db);

  releaseWorkspace(db, place, task, NOW);

  expect(openAllotmentStop(db)).toBeUndefined();
  expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ exit: "uncarryable", cause: "over_limit" })]);
  expect(existsSync(place.path)).toBe(true);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
});

it.each([["cancel 済みの task ", true], ["「この task を走らせない」の回答", false]] as const)("ブランチ外の作業の写しが上限を超えても、%sの解放は停止を立てずに worktree を取り置いて checkout を消す(ADR 0477 決定6、ADR 0485 決定1)", async (_, cancelled) => {
  const { db, named, task, place } = await beyondBranch("release-over-limit-set-aside");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  if (cancelled) {
    returnToQueue(db, task, { kind: "cap_interrupted" }, NOW);
    cancelTaskDirectly(db, getTask(db, task.id)!, null, NOW, {}, "webui");
  }
  overLimitOnce(db);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, false, undefined, cancelled ? undefined : { set_aside: true });

  expect(openAllotmentStop(db)).toBeUndefined();
  expect(git(named.path, "show", `${worktreeSetAsides(db, task.id)[0]!.refs[0]!.ref}:wip.txt`)).toBe("in progress");
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("is over the limit of 1 MiB");
  expect(existsSync(place.path)).toBe(false);
});

// ADR 0485 決定1・2
it("worktree の取り置きが落ちれば、checkout を持たずに、名前の場所の側の失敗は workspace の Quarantine になり、型の無い失敗は呼び手へ投げる", async () => {
  const scene = await pickedUp("release-set-aside-failure");
  const { db, named, task, place } = scene;
  rmSync(join(place.path, ".git"), { recursive: true });

  expectOwedOrThrown(scene, "worker_spawned", () => releaseWorkspace(db, place, task, NOW));

  await interceptGit(`case "$PWD: $*" in "${realpathSync(named.path)}: "*"--git-path objects") echo "$PWD/no-objects"; exit 0;; esac`);
  thenTakenBack(db, () => {
    releaseWorkspace(db, place, task, NOW);
    expectOwed(scene, "no-objects");
  });
  vi.unstubAllEnvs();

  await shimGit({ fails: ["ls-tree -r -z", "fatal: not a tree object"] });
  thenTakenBack(db, () => {
    releaseWorkspace(db, place, task, NOW);
    expectOwed(scene, "fatal: not a tree object");
  });
});

// ADR 0433 決定3, ADR 0485 決定2: the repo the set-aside stages over is the board's own
it.each([["worktree", 1], ["入れ子の repo の worktree", 2]])("worktree の取り置きが、%sの stage が借りる盤面の repo を読めずに落ちれば、workspace の Quarantine にせずに checkout を盤面が持つ", async (_, nth) => {
  const { db, named, task, place } = await pickedUp("release-set-aside-copy-git");
  const nested = join(place.path, "nested");
  mkdirSync(nested);
  git(nested, "init", "--quiet");
  writeFileSync(join(nested, "inner.txt"), "inner\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  await interceptGit(`case "$PWD: $*" in *tidepool-worktree-aside-*"rev-parse --show-object-format") echo >> ../reads; [ $(wc -l < ../reads) -eq ${nth} ] && { ${BREAK}; };; esac`);
  onTestFinished(() => { vi.unstubAllEnvs(); });

  releaseWorkspace(db, place, task, NOW);

  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(heldEvents(db, task.id)).toHaveLength(1);
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("fatal: the copy is broken");
});

// ADR 0433 決定4: only a repair of the ref at the place lets the release go on
it("worktree の取り置きの ref が盤面の書いた commit を指していなければ、workspace の Quarantine になる", async () => {
  const scene = await pickedUp("release-kept-ref-replaced");
  const { db, named, task, place } = scene;
  rmSync(join(place.path, ".git"), { recursive: true });
  git(named.path, "update-ref", keptWorktreeRef(task.id, checkoutPickup(db, task.id, place.path)!), "main");

  releaseWorkspace(db, place, task, NOW);

  expectOwed(scene, "does not hold what the board writes there");
});

/** A checkout the board holds, and the human door that sets its worktree aside again: what it throws, with the checkout still held. */
async function heldCheckout(name: string, options?: { child: boolean }) {
  const scene = await pickedUp(name, "work", options);
  const { db, named, task, place } = scene;
  rmSync(join(place.path, ".git"), { recursive: true });
  leaveUntreeablePath(place.path);
  releaseWorkspace(db, place, task, NOW);
  const question = keptQuestions(db, task.id)[0]!;
  const redo = (declared: WorkspaceConfig = named): unknown => {
    try {
      redoSetAside(db, declared, question, NOW, "webui");
    } catch (error) {
      expect(getTask(db, question.id)).toEqual(question);
      expect(existsSync(place.path)).toBe(true);
      return error;
    }
  };
  return { ...scene, redo };
}

// The human door that answers a held checkout shares the set-aside
it("取り置きをやり直す答えは、名前の場所の側の失敗と型の無い失敗を同じ失敗のまま投げ、checkout を持ったままにする", async () => {
  const { db, redo } = await heldCheckout("release-redo-set-aside");

  for (const failure of [NAMED_PLACE, GIT_TOOL, BUG]) {
    thenTakenBack(db, () => {
      failRead(db, "worker_spawned", failure);
      expect(redo()).toBe(failure);
    });
  }
});

// Without `task/<id>` the set-aside reads the fork source, and the declaration with it
it("取り置きをやり直す答えは、task/<id> が無いとき、宣言の読み直しの失敗を同じ失敗のまま投げ、checkout を持ったままにする", async () => {
  const { db, named, task, redo } = await heldCheckout("release-redo-declaration");
  git(named.path, "update-ref", "-d", `refs/heads/task/${task.id}`);

  // the declaration's repo was changed by hand: the check stops the workspace itself (ADR 0378 決定8)
  thenTakenBack(db, () => {
    expect(redo({ ...named, repo: "https://github.com/acme/other.git" })).toBeInstanceOf(WorkspaceRepoMismatchError);
    expect(quarantineQuestion(db, "workspace", named.name)).toBeDefined();
  });
  for (const failure of [DRIFT, REGISTRY_STOP, REMOTE_MISMATCH]) {
    expect(redo({ ...named, checkRememberedRepo: () => { throw failure; } })).toBe(failure);
    expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  }
});

it("取り置きをやり直す答えは、task/<id> も親のブランチも失われた task では、checkout を持ったまま、帰り先が無いことを question に言い直す(ADR 0485 決定2)", async () => {
  const { db, named, task, place, redo } = await heldCheckout("release-redo-no-return", { child: true });
  git(named.path, "update-ref", "-d", `refs/heads/task/${task.id}`);
  appendEvent(db, { taskId: task.parent_id!, actorId: "board", origin: "board", payload: { kind: "task_branch_lost", sha: "0".repeat(40) }, at: NOW });

  expect(redo()).toBeUndefined();

  expect(heldEvents(db, task.id).at(-1)).toMatchObject({ cause: "no_return" });
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("the branch this task returns to was lost or deleted");
  expect(existsSync(place.path)).toBe(true);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
});

// The first read of the checkout's work fails; the set-aside of the worktree does not read this event kind
it.each([
  ["失われたタスクブランチ(未決着)", "branch_lost", false],
  ["失われたタスクブランチ(完了)", "branch_lost", true],
  ["旧版の完了", "earlier_version", true],
] as const)("%sの解放は、起点の全部を取る段が上限を超える写しか host の失敗で落ちれば、停止にも Quarantine にもせず worktree を取り置いて checkout を消す(ADR 0485 決定1)", async (_, exit, completed) => {
  for (const failure of [OVER_LIMIT, HOST]) {
    const scene = await pickedUp("release-off-branch-fallback");
    const { db, named, place } = scene;
    writeFileSync(join(place.path, "wip.txt"), "in progress\n");
    const task = completed ? completeAsEarlierVersion(db, scene.task, NOW) : scene.task;
    if (exit === "branch_lost") loseTaskBranch(db, named, scene.task.id, NOW);
    vi.spyOn(CopyBudget.prototype, "takeFiles").mockImplementationOnce(() => { throw failure; });

    releaseWorkspace(db, place, task, NOW, false, undefined, undefined, completed);
    vi.restoreAllMocks();

    expect(quarantineQuestion(db, "workspace", named.name), failure.message).toBeUndefined();
    const [kept] = worktreeSetAsides(db, task.id);
    expect(git(named.path, "show", `${kept!.refs[0]!.ref}:wip.txt`), failure.message).toBe("in progress");
    expect(checkoutEvents(scene).map(({ kind }) => kind), failure.message).toEqual(["task_checkout_beyond_branch_kept", "task_checkout_released"]);
    expect(existsSync(place.path), failure.message).toBe(false);
    expect(failureQuestionOf(db, task.id) === undefined, failure.message).toBe(completed);
  }
});

it("失われたタスクブランチの解放は、名前の場所の側の失敗では workspace の Quarantine になり、型の無い失敗は呼び手へ投げ、どちらも段を下げずに解放を負ったままにする(ADR 0485 決定2、ADR 0433 決定2)", async () => {
  const scene = await pickedUp("release-lost-named-place");
  const { db, named, place, task } = scene;
  loseTaskBranch(db, named, scene.task.id, NOW);

  expectOwedOrThrown(scene, "task_checkout_beyond_branch_kept", () => releaseWorkspace(db, place, task, NOW));
});

// The release asks whether the named place still has what the board gave the checkout. ADR 0485 決定1: a host failure there is one of the carry's steps
it("失われたタスクブランチの解放が、名前の場所に object が在るかを読めなければ、git の失敗は workspace の Quarantine になり、disk の満杯は worktree を取り置く(ADR 0433 決定4・5)", async () => {
  const scene = await pickedUp("release-lost-presence");
  const { db, named, task, place } = scene;
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  loseTaskBranch(db, named, task.id, NOW);
  const path = process.env.PATH;

  await shimGit({ fails: ["cat-file --batch-check", "fatal: bad object", realpathSync(named.path)] });
  thenTakenBack(db, () => {
    releaseWorkspace(db, place, task, NOW);
    expectOwed(scene, "could not tell whether");
  });
  process.env.PATH = path;
  await shimGit({ fails: ["cat-file --batch-check", "fatal: write error: No space left on device", realpathSync(named.path)] });
  releaseWorkspace(db, place, task, NOW);

  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(git(named.path, "show", `${worktreeSetAsides(db, task.id)[0]!.refs[0]!.ref}:wip.txt`)).toBe("in progress");
  expect(existsSync(place.path)).toBe(false);
});

// ADR 0499 決定5
it.each([["git の道具の失敗", GIT_TOOL], ["host の失敗", HOST], ["名前の場所の側の失敗", NAMED_PLACE]])("隠れた .gitignore の検査が解放の記録を%sで読めなければ、理由を解放の event に残し、解放は変えない", async (_, failure) => {
  const scene = await pickedUp("release-hidden-gitignore-failure");
  const { db, named, task, place } = scene;
  failRead(db, "task_checkout_beyond_branch_kept", failure);

  releaseWorkspace(db, place, task, NOW);
  vi.restoreAllMocks();

  expect(checkoutEvents(scene)).toEqual([{ kind: "task_checkout_released", path: place.path, hidden_gitignores: { reason: failure.message } }]);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(existsSync(place.path)).toBe(false);
});

// ADR 0481 決定4: a linked worktree is read only where its real directory lies inside the checkout
it("登録された dir がもう無い linked worktree は、checkout の外のものとして読まずに記録する", async () => {
  const scene = await pickedUp("release-linked-worktree-gone");
  const { db, task, place } = scene;
  const linked = join(place.path, "wt");
  git(place.path, "worktree", "add", "--quiet", "-b", "side", linked);
  rmSync(linked, { recursive: true });
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");

  releaseWorkspace(db, place, task, NOW);

  expect(checkoutEvents(scene)).toContainEqual(expect.objectContaining({ kind: "task_checkout_beyond_branch_kept", outside_worktrees: [{ name: "wt", gitdir: expect.stringMatching(/\/wt\/\.git$/) }] }));
});
