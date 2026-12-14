import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { keptWorktreeRef, latestEventOfTask, listEvents } from "../src/events.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { cancelTaskDirectly, getTask, listChildren, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { quarantineWorkspace, redoSetAside, releaseWorkspace, type TaskCheckoutPlace, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, unusedLanding } from "./fakes.js";
import { commitWork, completedInterviewRoot, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, pickedInterviewRoot, prepareAtPickup, quarantineQuestion } from "./harness.js";
import { failureQuestionOf, keptEvents, keptQuestions, leaveUntreeablePath } from "./kept-work-fixture.js";

// ADR 0485 決定1・2: worker の `.git` が読めない解放は、worktree の regular file を盤面所有の repo で取り置き、取り置けなければ checkout を持つ。

vi.mock("../src/worker-tree-git-timeout.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/worker-tree-git-timeout.js")>(),
  WORKER_TREE_GIT_TIMEOUT_MS: 3000,
}));
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
const NOW = new Date("2026-12-14T00:00:00.000Z");
let db: Db;
afterEach(() => db?.close());

async function pickedUp(name: string, running = true): Promise<{ named: WorkspaceConfig; task: Task; place: TaskCheckoutPlace; pickup: number; branch: string }> {
  const named = await makeWorkspace(name);
  db = openDb(":memory:");
  const registered = registerTask(db, { type: "work", title: "work", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  const task = running ? pickupTask(db, registered, "deckhand", NOW)! : registered;
  const place = (await prepareAtPickup(db, named, task)) as TaskCheckoutPlace;
  return { named, task, place, pickup: latestEventOfTask(db, task.id, "task_picked_up")!.id, branch: `task/${task.id}` };
}

/** 名前の場所の `ref` の tree の path。 */
const treePaths = (named: WorkspaceConfig, ref: string) => git(named.path, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);

it("読めない .git の解放は worktree の regular file をタスクブランチの tip を親にして取り置き、checkout を消して取り置きの question を立てる —— ignore は入らず、入れ子の .git を持つ dir と symlink は path を記録する", async () => {
  const { named, task, place, pickup, branch } = await pickedUp("set-aside-unreadable");
  const tip = git(named.path, "rev-parse", branch);
  commitWork(place.path, "work.txt", "committed\n");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  writeFileSync(join(place.path, ".gitignore"), "build/\n");
  mkdirSync(join(place.path, "build"));
  writeFileSync(join(place.path, "build", "out.js"), "generated\n");
  symlinkSync("wip.txt", join(place.path, "link"));
  mkdirSync(join(place.path, "vendor", "lib", ".git"), { recursive: true });
  writeFileSync(join(place.path, "vendor", "lib", "inner.txt"), "nested\n");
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
  expect(keptEvents(db, task.id)).toEqual([expect.objectContaining({ pickup, excluded: ["link", "vendor/lib"], refs: [expect.objectContaining({ ref, sha: git(named.path, "rev-parse", ref) })] })]);
  const [question] = keptQuestions(db, task.id);
  expect(question!.purpose).toContain("with no history");
  expect(question!.purpose).toContain("- link\n- vendor/lib");
  expect(question!.purpose).not.toContain(place.path);
  // 未決着の task には worker の repo の故障の failure question も立ち、retry は取り置きの question に答えるまで再開しないと言う
  const failure = failureQuestionOf(db, task.id);
  expect(failure!.purpose).toContain("does not resume until the kept-work question is answered");
  expect(failure!.purpose).not.toContain(place.path);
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
  const { named, task, place, pickup } = await pickedUp("set-aside-cancelled", false);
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
  const { named, task, place, pickup } = await pickedUp("set-aside-named-side", false);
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
  db.exec(`CREATE TEMP TRIGGER stop_release BEFORE INSERT ON events WHEN NEW.kind = '${stoppedAt}' BEGIN SELECT RAISE(ABORT, 'stop the release'); END`);
  releaseWorkspace(db, place, task, NOW);
  const refs = git(named.path, "for-each-ref", `refs/board/kept/${task.id}/`);
  db.exec("DROP TRIGGER stop_release");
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

it("Quarantine の受理の解放済みの掃除は、盤面が持つ checkout を消さない", async () => {
  const { named, task, place } = await pickedUp("set-aside-held-acceptance", false);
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

  const quarantine = quarantineChecks({ quarantineResolvers: {}, db, workspacesDir: dirname(room.path) });
  await submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantine }, quarantineQuestion(db, "workspace", room.name)!, ["run with an empty room"], undefined, () => NOW, "webui");

  expect(getTask(db, question!.id)).toMatchObject({ status: "done", question_answer: ["continue"] });
  expect(latestEventOfTask(db, root.id, "task_checkout_unheld")!.payload).toEqual({ kind: "task_checkout_unheld", pickup, reason: "room_rebuilt" });
  expect(existsSync(place.path)).toBe(false);
});

it("タスクブランチが失われていれば、worktree の取り置きは fork 元を親にする", async () => {
  const { named, task, place, pickup, branch } = await pickedUp("set-aside-lost-branch", false);
  commitWork(place.path, "work.txt", "committed\n");
  rmSync(join(place.path, ".git"), { recursive: true });
  NOT_KEPT.untreeable.arrange(place, named);
  releaseWorkspace(db, place, task, NOW);
  rmSync(join(place.path, "git~1"), { recursive: true });
  git(named.path, "update-ref", "-d", `refs/heads/${branch}`);

  redoSetAside(db, named, keptQuestions(db, task.id)[0]!, NOW, "webui", dirname(dirname(place.path)))?.();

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
