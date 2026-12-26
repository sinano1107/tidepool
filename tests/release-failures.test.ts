import { chmodSync, existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { markNamedPlace } from "../src/belonging-mark.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type EventKind, listEvents } from "../src/events.js";
import { CheckoutHostError, CheckoutUnreadableError, CopyBudget, CopyOverLimitError, GitToolError } from "../src/git.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openAllotmentStop } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { cancelTaskDirectly, getTask, pickupTask, registerTask, returnToQueue, type Task, type TaskType } from "../src/tasks.js";
import {
  NamedPlaceSideError,
  RefsMovedError,
  redoSetAside,
  releaseWorkspace,
  type TaskCheckoutPlace,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
} from "../src/workspace.js";
import { beforeRead, commitWork, completeAsEarlierVersion, completedInterviewRoot, completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, quarantineQuestion, seedTaskBranch, shimGit } from "./harness.js";
import { failureQuestionOf, heldEvents, keptQuestions, leaveUntreeablePath, loseTaskBranch, worktreeSetAsides } from "./kept-work-fixture.js";

// Where the teardown's release sends each kind of failure, for the cells of the failure table (ADR 0522) no other test covers. This pins today's
// behaviour: the issues named in the table (src/failure-table.ts) decide the cells marked "copied" and correct the ones marked "lagging".

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-25T00:00:00.000Z");

const NAMED_PLACE = new NamedPlaceSideError("the named place diverged");
const GIT_TOOL = new GitToolError("git failed");
const HOST = new CheckoutHostError("the host is out of space");
const OVER_LIMIT = new CopyOverLimitError(1024 ** 2);
const MOVED = new RefsMovedError("a ref moved");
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

/** What the release recorded about the checkout, after the pickup opened it. */
const checkoutEvents = ({ db, task }: Scene) =>
  listEvents(db, task.id).map(({ payload }) => payload).filter(({ kind }) => kind.startsWith("task_checkout_") && kind !== "task_checkout_opened");

/** The release stopped the workspace for `failure` and carried nothing: it still owes the checkout. */
function expectOwed(scene: Scene, reason: string): void {
  const { db, named, task, place } = scene;
  expect(quarantineQuestion(db, "workspace", named.name)?.purpose, reason).toContain(reason);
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
it("未決着の解放が task/<id> へ書く前の判定が、宣言の読み直しで落ちれば、型に依らず workspace の Quarantine になり、checkout を残す", async () => {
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
      releaseWorkspace(db, unread, task, NOW);
      expectOwed(scene, failure.message);
      expect(quarantineQuestion(db, "workspace", named.name)?.purpose, failure.message).not.toContain("cannot count other tasks' commits");
    });
  }

  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(before);
});

it("運び終えた後の段が落ちれば、型に依らず workspace の Quarantine になる", async () => {
  const { db, named, task, place } = await pickedUp("release-settle-failure");
  releaseWorkspace(db, place, task, NOW);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();

  for (const failure of [NAMED_PLACE, GIT_TOOL, HOST, MOVED, DRIFT, REGISTRY_STOP, REMEMBERED, REMOTE_MISMATCH, BUG]) {
    thenTakenBack(db, () => {
      // a token that could not be read is thrown where the protected branch would have been fetched (ADR 0093)
      releaseWorkspace(db, place, task, NOW, true, undefined, failure, true);
      expect(quarantineQuestion(db, "workspace", named.name)?.purpose, failure.message).toContain(failure.message);
    });
  }
});

// ADR 0359 決定3・5
it("門を通った完了の解放が、checkout を読む途中で名前の場所の側の失敗か型の無い失敗に当たれば、観測を残さずに workspace の Quarantine になる", async () => {
  const picked = await pickedUp("release-observation-failure");
  const { db, task, place } = picked;
  const scene = { ...picked, task: completeOnTaskBranch(db, task, "deckhand", NOW) };

  for (const failure of [NAMED_PLACE, GIT_TOOL, BUG]) {
    thenTakenBack(db, () => {
      failRead(db, "review_instruction_replacement", failure);
      releaseWorkspace(db, place, scene.task, NOW, false, undefined, undefined, true);
      expectOwed(scene, failure.message);
    });
  }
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

// ADR 0463 決定2
it("read-only の解放は、checkout を読む途中の名前の場所の側の失敗と盤面のバグを残り物にせず、workspace の Quarantine になる", async () => {
  const scene = await pickedUp("release-read-only-failure", "review");
  const { db, task, place } = scene;

  for (const failure of [NAMED_PLACE, GIT_TOOL, BUG]) {
    thenTakenBack(db, () => {
      failRead(db, "review_instruction_replacement", failure);
      releaseWorkspace(db, place, task, NOW);
      expectOwed(scene, failure.message);
    });
  }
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

// ADR 0485 決定1: what names no cause of the worker's side or the host's is the named place's side
it("ブランチ外の作業の取り置きが名前の場所の側か型の無い失敗で落ちれば、task の失敗にせず workspace の Quarantine になり、checkout を残す", async () => {
  const scene = await beyondBranch("release-keep-failure");
  const { db, named, task, place } = scene;

  for (const failure of [NAMED_PLACE, GIT_TOOL, BUG]) {
    thenTakenBack(db, () => {
      failRead(db, "worker_spawned", failure);
      releaseWorkspace(db, place, task, NOW);
      expectOwed(scene, failure.message);
    });
  }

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

/** The first stage of the release goes over the copy limit once; the set-aside of the worktree has a budget of its own and fits. */
function overLimitOnce(db: Db): void {
  let over = true;
  beforeRead(db, "worker_spawned", () => {
    if (!over) return;
    over = false;
    throw OVER_LIMIT;
  });
}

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
it("worktree の取り置きが名前の場所の側か型の無い失敗で落ちれば、checkout を持たずに workspace の Quarantine になる", async () => {
  const scene = await pickedUp("release-set-aside-failure");
  const { db, task, place } = scene;
  rmSync(join(place.path, ".git"), { recursive: true });

  for (const failure of [NAMED_PLACE, GIT_TOOL, BUG]) {
    thenTakenBack(db, () => {
      failRead(db, "worker_spawned", failure);
      releaseWorkspace(db, place, task, NOW);
      expectOwed(scene, failure.message);
    });
  }

  await shimGit({ fails: ["ls-tree -r -z", "fatal: not a tree object"] });
  thenTakenBack(db, () => {
    releaseWorkspace(db, place, task, NOW);
    expectOwed(scene, "fatal: not a tree object");
  });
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

it("失われたタスクブランチの解放は、名前の場所の側の失敗では段を下げず、workspace の Quarantine になって解放を負ったままにする(ADR 0485 決定2)", async () => {
  const scene = await pickedUp("release-lost-named-place");
  const { db, named, place, task } = scene;
  loseTaskBranch(db, named, scene.task.id, NOW);

  for (const failure of [NAMED_PLACE, GIT_TOOL, BUG]) {
    thenTakenBack(db, () => {
      failRead(db, "task_checkout_beyond_branch_kept", failure);
      releaseWorkspace(db, place, task, NOW);
      expectOwed(scene, failure.message);
    });
  }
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
