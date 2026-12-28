import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { latestEventOfTask, listEvents } from "../src/events.js";
import { boardViewStatus, boardWriteTree, CheckoutUnreadableError, CopyBudget } from "../src/git.js";
import { completeTask, getTask, listChildren, pickupTask, registerFailureQuestion, registerTask, type TaskType } from "../src/tasks.js";
import { WorkerTreeGitTimeoutError } from "../src/worker-tree-git-timeout.js";
import { acceptWorkerTip, commitRoomCopy, NamedPlaceFetchError, redoOwedReleases, releaseWorkspace, removeReleasedTaskCheckoutsOn } from "../src/workspace.js";
import { damageCarriedBlob, interceptGit, namingMissing, packingAt, stallCarriedVerification } from "./carried-verification-fixture.js";
import { comparisonInput } from "./comparison-input-fixture.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  completeAsEarlierVersion,
  completeAtGate,
  completedInterviewRoot,
  completionTreePaths,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeWorkspace,
  pickedInterviewRoot,
  poseAccepted,
  prepareAtPickup,
  quarantineQuestion,
  questions,
  REPORT_ONLY_COMPLETION,
  registerWork,
  servedQuarantineQuestion,
  sessionId,
  type Tidepool,
  WORK_COMPLETION,
  writeObservations,
} from "./harness.js";
import { failureQuestionOf, heldEvents, keptQuestions, loseTaskBranch, worktreeSetAsides } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0357: 盤面が worker の tree に撃つ git は有界で、上限で止まった手は観測の失敗と型で分ける。
vi.mock("../src/worker-tree-git-timeout.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/worker-tree-git-timeout.js")>(),
  WORKER_TREE_GIT_TIMEOUT_MS: 1000,
}));
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// 盤面が閉じる fd の割り当てを見る口(写しが実体化しないことの観測)—— 既定は素通し
const fsHook = vi.hoisted(() => ({ beforeClose: undefined as ((fd: number) => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const closeSync = ((fd: number) => {
    fsHook.beforeClose?.(fd);
    fs.closeSync(fd);
  }) as typeof fs.closeSync;
  return { ...fs, default: { ...fs, closeSync }, closeSync };
});

const NOW = new Date("2026-11-08T00:00:00.000Z");
let db: Db | undefined;
let t: Tidepool | undefined;
afterEach(async () => {
  db?.close();
  await t?.stop();
});

/** `path` を FIFO に置き換え、その path を返す。 */
function mkfifo(path: string): string {
  rmSync(path, { force: true });
  execFileSync("mkfifo", [path]);
  return path;
}

async function pickedUp(name: string, type: TaskType = "work") {
  const named = await makeWorkspace(name);
  db = openDb(":memory:");
  const registered = registerTask(db, { type, title: type, purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, "deckhand", NOW)!;
  const place = await prepareAtPickup(db, named, task);
  return { db, named, task, place };
}

/** FIFO を読みに開いて止まっている git が残っていない: 読み手が居なければ非 blocking の書き込みの open は ENXIO で落ちる。
 *  signal を受けた group が exit し終えるのを先に待ち、確かめるのは1度だけ —— open が通ると止まっていた読み手を解き放つので、
 *  撃ち直す待ち方では孤児が見えなくなる。 */
async function expectNoReader(fifo: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 200));
  let code: string | undefined;
  try {
    closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
  } catch (err) {
    code = (err as NodeJS.ErrnoException).code;
  }
  expect(code).toBe("ENXIO");
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

it("a timeout reading hidden declarations still releases the checkout and carries its WIP", async () => {
  const { db, task, named, place } = await pickedUp("hidden-gitignore-release-timeout");
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  const bin = await tempDir("tidepool-slow-hidden-gitignore-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" --ignored "*) exec sleep 30;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  onTestFinished(() => { process.env.PATH = path; });

  releaseWorkspace(db, place, task, NOW);

  expect(git(named.path, "show", `task/${task.id}:wip.txt`)).toBe("in progress");
  expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.hidden_gitignores)
    .toEqual({ reason: expect.stringContaining("did not finish within 1 s") });
  expect(existsSync(place.path)).toBe(false);
});

it("root の .gitignore が FIFO なら view の status と退避の add -A は上限超過の型で投げ、git を残さない(ADR 0357 決定1・3)", async () => {
  const ws = await makeWorkspace("worker-tree-fifo-gitignore");
  const head = git(ws.path, "rev-parse", "HEAD");
  const fifo = mkfifo(join(ws.path, ".gitignore"));

  const status = thrown(() => boardViewStatus(ws.path, comparisonInput(ws.path, head)));
  expect(status).toBeInstanceOf(WorkerTreeGitTimeoutError);
  expect(status).toMatchObject({ subcommand: "ls-files", timeoutMs: 1000 });
  await expectNoReader(fifo);

  const stash = thrown(() => boardWriteTree(ws.path, comparisonInput(ws.path, head), () => undefined, new CopyBudget()));
  expect(stash).toBeInstanceOf(WorkerTreeGitTimeoutError);
  expect(stash).toMatchObject({ subcommand: "ls-files", timeoutMs: 1000 });
  await expectNoReader(fifo);
});

it("強制回収した session の解放が上限で止まれば、取り置きの question だけを足し名前の場所を quarantine せず、checkout を残す(ADR 0357 決定2)", async () => {
  const { db, named, task, place } = await pickedUp("worker-tree-felled-release");
  mkfifo(join(place.path, ".gitignore"));
  registerFailureQuestion(db, task, "board git timed out", "the gate's view status did not finish", NOW);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW);

  expect(listChildren(db, task.id)).toHaveLength(2);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(existsSync(join(place.path, ".git"))).toBe(true);
  expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ cause: "time_limit" })]);
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("did not finish within 1 s");
});

it.each([
  ["失われたタスクブランチ", "branch_lost"],
  ["旧版の完了", "earlier_version"],
] as const)("受理のやり直しで、%sの解放の取り置きが2段とも上限で落ちても、投げずに解放を済ませて盤面が checkout を持つ(ADR 0485 決定2)", async (_, exit) => {
  const { db, named, task, place } = await pickedUp("worker-tree-off-branch-redo");
  const ref = `refs/heads/task/${task.id}`;
  const sha = git(named.path, "rev-parse", ref);
  const completed = exit === "earlier_version";
  if (completed) completeAsEarlierVersion(db, task, NOW);
  else {
    loseTaskBranch(db, named, task.id, NOW);
    registerFailureQuestion(db, task, "the session ended", "it was stopped", NOW);
  }
  mkfifo(join(place.path, ".gitignore"));

  redoOwedReleases(db, named, named.name, NOW, () => completed);
  removeReleasedTaskCheckoutsOn(db, named, named.name, NOW);

  expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ exit, cause: "time_limit" })]);
  expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.path).toBe(place.path);
  expect(existsSync(place.path)).toBe(true);
  expect(git(named.path, "for-each-ref", "--format=%(objectname)", ref)).toBe(completed ? sha : "");
});

/** `pickedUp` の形の完了した Interview の root(`completedInterviewRoot`)。`named` は面接室。 */
async function completedRoot(name: string) {
  db = openDb(":memory:");
  const { root, room, place } = await completedInterviewRoot(db, name, NOW);
  return { db, named: room, task: root, place };
}

const questionsOf = (db: Db, taskId: string) => listChildren(db, taskId).filter(({ type }) => type === "question");

it.each(["undecided work", "completed Interview root"] as const)("%s の取り置きが上限を超えれば盤面が checkout を持ち、「読めない」観測にも Quarantine にもしない(ADR 0481 決定4)", async (form) => {
  const { db, named, task, place } = form === "undecided work" ? await pickedUp("worker-tree-keep-limit") : await completedRoot("worker-tree-keep-limit-root");
  git(place.path, "worktree", "add", "-b", "linked", join(place.path, "wt"));
  mkfifo(join(place.path, "wt", ".gitignore"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, form === "completed Interview root");

  expect(existsSync(join(place.path, ".git"))).toBe(true);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ cause: "time_limit" })]);
  expect(writeObservations(db, task.id)).toEqual([]);
  expect(listEvents(db, task.id).some(({ kind }) => kind === "task_checkout_beyond_branch_kept")).toBe(false);
});


/** `dir` に file を1つ持つ commit の無い入れ子の repo を作る。 */
function bareNestedRepo(dir: string) {
  mkdirSync(dir);
  git(dir, "init", "--quiet");
  writeFileSync(join(dir, "file.txt"), "inside\n");
}

// 入れ子1つの stage は上限(1 s)に収まり、20個は収まらない —— 上限を入れ子ごと・linked worktree ごとに数えれば、1 s の中でもっと撃つ
it.each([
  ["入れ子の数で上限は増えない(ADR 0494 決定4)", (checkout: string) => {
    for (let i = 0; i < 20; i++) bareNestedRepo(join(checkout, `nested-${i}`));
  }],
  ["checkout の中の linked worktree の入れ子も分け合い、linked worktree の数で上限は増えない(ADR 0494 決定4 / #4693)", (checkout: string) => {
    for (const name of ["wt", "wt2"]) {
      git(checkout, "worktree", "add", "--quiet", "-b", name, join(checkout, name));
      for (let i = 0; i < 10; i++) bareNestedRepo(join(checkout, name, `nested-${i}`));
    }
  }],
])("入れ子の repo の stage は取り置きの段の1つの上限を分け合う —— %s。worktree の取り置きも超えれば盤面が checkout を持つ", async (_, arrange) => {
  const { db, named, task, place } = await pickedUp("worker-tree-nested-shared-limit");
  const before = git(named.path, "rev-parse", `task/${task.id}`);
  arrange(place.path);
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const bin = await tempDir("tidepool-git-slow-");
  const calls = join(bin, "check-ignore.log");
  writeFileSync(calls, "");
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" check-ignore "*) echo >> '${calls}'; sleep 0.4;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    releaseWorkspace(db, place, getTask(db, task.id)!, NOW);
  } finally {
    vi.unstubAllEnvs();
  }

  // 1段目と worktree の取り置きは各 1 s。最後の隠れた宣言の観測もある。
  expect(readFileSync(calls, "utf8").length).toBeLessThan(10);
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(before);
  expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ exit: "uncarryable", cause: "time_limit" })]);
  expect(existsSync(place.path)).toBe(true);
  expect(keptQuestions(db, task.id)[0]!.purpose).toContain("did not finish within 1 s");
});

it("運べない作業の起点の全部の取り置きが時間上限で落ちれば、worktree を取り置いて解放を済ませ、checkout を消す(ADR 0485 決定1)", async () => {
  const { db, named, task, place } = await pickedUp("worker-tree-uncarryable-to-worktree");
  git(place.path, "branch", "side", git(place.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side"));
  writeFileSync(join(place.path, "wip.txt"), "in progress\n");
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const bin = await tempDir("tidepool-git-slow-once-");
  // 1段目の最初の stage だけが止まる
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" add -A "*) mkdir '${bin}/stalled' 2>/dev/null && exec sleep 30;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    releaseWorkspace(db, place, task, NOW);
  } finally {
    vi.unstubAllEnvs();
  }

  const question = keptQuestions(db, task.id)[0]!;
  expect(question.purpose).toContain("the board could not keep the work beyond");
  expect(question.purpose).toContain("did not finish within 1 s");
  expect(git(named.path, "show", `${worktreeSetAsides(db, task.id)[0]!.refs[0]!.ref}:wip.txt`)).toBe("in progress");
  expect(existsSync(place.path)).toBe(false);
  expect(latestEventOfTask(db, task.id, "task_checkout_released")?.payload.path).toBe(place.path);
  expect(heldEvents(db, task.id)).toEqual([]);
});

it("完了した Interview root の解放で入れ子の repo の読みが上限を超えれば、「読めない」観測にせず盤面が checkout を持つ(ADR 0494 決定4 / ADR 0481 決定4 の Status 追記)", async () => {
  const { db, named, task, place } = await completedRoot("worker-tree-nested-detect-limit");
  mkfifo(join(place.path, ".gitignore"));

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, true);

  expect(existsSync(join(place.path, ".git"))).toBe(true);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(writeObservations(db, task.id)).toEqual([]);
  expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ cause: "time_limit" })]);
});

/** worker の入力の読みを止める FIFO: `.git/packed-refs` は旧い ls-remote の upload-pack を、worker の commit が足した blob の
 *  loose object は旧い fetch の object の転送だけを(ref の広告は commit までしか読まない)、`.gitignore` は view を止める。 */
const stall = {
  "ls-remote": (checkout: string) => mkfifo(join(checkout, ".git", "packed-refs")),
  fetch: (checkout: string) => {
    commitWork(checkout, "notes.txt", "review notes\n");
    const sha = git(checkout, "rev-parse", "HEAD:notes.txt");
    return mkfifo(join(checkout, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
  },
  view: (checkout: string) => mkfifo(join(checkout, ".gitignore")),
} as const;

// 旧: upload-pack が worker の .git の FIFO で止まり上限で落ちた。ADR 0364 決定3 の後は盤面が worker の .git を git に開かせず、lstat が
// FIFO を open の前に拒む
it.each(["ls-remote", "fetch"] as const)("旧い %s の upload-pack を止めた worker の .git の FIFO は lstat で拒まれ、上限を待たず worker の repo の故障で、誰も open しない(ADR 0364 決定1・3)", async (stage) => {
  const { db, task, place } = await pickedUp(`worker-tree-fifo-${stage}`);
  const fifo = stall[stage](place.path);

  const failure = thrown(() => acceptWorkerTip(db, place, task.id, NOW, "completion_gate"));
  expect(failure).toBeInstanceOf(CheckoutUnreadableError);
  expect(failure).toMatchObject({ message: expect.stringContaining("is not a regular file") });
  await expectNoReader(fifo);
});

it.each([
  ["work", "ls-remote"],
  ["work", "view"],
  ["review", "ls-remote"],
  ["review", "fetch"],
  ["review", "view"],
] as const)("完了済み %s の解放で %s の FIFO があれば上限を待たずに観測を残し、quarantine も question も無い(ADR 0359 決定3・5 / ADR 0364 決定1 / ADR 0463 決定2)", async (type, stage) => {
  const { db, named, task, place } = await pickedUp(`worker-tree-completed-${type}-${stage}`, type);
  if (type === "work") completeAtGate(db, task, acceptWorkerTip(db, place, task.id, NOW, "completion_gate").tip, NOW);
  else completeTask(db, task, REPORT_ONLY_COMPLETION, "worker", NOW, "worker");
  stall[stage](place.path);

  releaseWorkspace(db, place, getTask(db, task.id)!, NOW, type === "work", undefined, undefined, true);

  // ADR 0463 決定2: review の観測は read-only の残り物。旧: fetch の形は tip を進めるので、閉包を読まずに committed を記録した ——
  // ADR 0481 決定7・9 の後は判定が先に tip の閉包を読む
  const kind = type === "work" ? "task_checkout_written_after_completion" : "task_checkout_read_only_residue";
  expect(listEvents(db, task.id).filter((event) => event.kind === kind).map(({ payload }) => payload)).toEqual([{
    kind, path: place.path, observation: "unreadable",
    reason: expect.stringContaining(stage === "view" ? "`git ls-files` on the worker's tree did not finish within 1 s" : "is not a regular file"),
  }]);
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(questionsOf(db, task.id)).toEqual([]);
  expect(existsSync(place.path)).toBe(false);
});

it("objects/ の穴だらけの巨大 file の写しは上限で止まって worker の repo の故障になり、tmp に写しを残さない(ADR 0364 決定3)", async () => {
  const { db, task, place } = await pickedUp("worker-tree-sparse");
  commitWork(place.path, "work.txt", "work\n");
  const blob = git(place.path, "rev-parse", "HEAD:work.txt");
  const object = join(place.path, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  rmSync(object);
  closeSync(openSync(object, "w"));
  truncateSync(object, 2 ** 40);
  const tmp = await tempDir("tidepool-sparse-tmp-");
  const source = lstatSync(object).ino;
  let allocated = 0;
  fsHook.beforeClose = (fd) => {
    const { ino, blocks } = fstatSync(fd);
    if (ino !== source) allocated = Math.max(allocated, blocks * 512);
  };
  vi.stubEnv("TMPDIR", tmp);
  try {
    const expiry = thrown(() => acceptWorkerTip(db, place, task.id, NOW, "completion_gate"));
    expect(expiry).toBeInstanceOf(WorkerTreeGitTimeoutError);
    expect(expiry).toMatchObject({ message: "reading the git files of the worker's tree did not finish within 1 s" });
    expect(readdirSync(tmp)).toEqual([]);
    // 写しは 0 の chunk を穴にする —— 上限までの読みが tmp を実体で埋めない
    expect(allocated).toBeLessThan(1 << 20);
  } finally {
    fsHook.beforeClose = undefined;
    vi.unstubAllEnvs();
  }
});

it("空の loose object の名の file を数で積んでも、写しは段の1つの上限で止まる(ADR 0364 決定3)", async () => {
  const { db, task, place } = await pickedUp("worker-tree-empty-files");
  const dir = join(place.path, ".git", "objects", "ff");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 30_000; i++) closeSync(openSync(join(dir, i.toString(16).padStart(38, "0")), "w"));
  // 1 file ごとに 1 ms 待たせる —— 上限を越えるかがディスクの速さに依らず、約 1,000 個目で止まる(#3173)
  const pause = new Int32Array(new SharedArrayBuffer(4));
  fsHook.beforeClose = () => void Atomics.wait(pause, 0, 0, 1);
  try {
    const expiry = thrown(() => acceptWorkerTip(db, place, task.id, NOW, "completion_gate"));
    expect(expiry).toBeInstanceOf(WorkerTreeGitTimeoutError);
    // 止めたのは写しそのもの —— 写しが上限を越えた後の git ではない
    expect(expiry).toMatchObject({ message: "reading the git files of the worker's tree did not finish within 1 s" });
  } finally {
    fsHook.beforeClose = undefined;
  }
});

// 旧: task の checkout でない場所(#3031 の前の受験者の checkout)でも完了経路の検査は上限超過を `[]` に飲まなかった。ADR 0356 決定1 の
// 後は受験者も task の checkout で走り、task の checkout でない場所の完了経路の検査は site を持たない(ADR 0359 派生)—— 何も読まずに投げる
it("task の checkout でない場所の完了経路の検査は worker の tree を読まずに投げる(ADR 0356 決定1 / ADR 0359)", async () => {
  const board = db = openDb(":memory:");
  const ws = await makeWorkspace("worker-tree-room");
  const fifo = mkfifo(join(ws.path, ".gitignore"));

  const failure = thrown(() => completionTreePaths(board, { ...ws, reads: [] }, "t1"));
  expect(failure).not.toBeInstanceOf(WorkerTreeGitTimeoutError);
  expect(failure).toMatchObject({ message: `task t1 does not run in a task checkout (${ws.path})` });
  await expectNoReader(fifo);
});

/** 面接室を開いて root を拾った姿: root の task の checkout は面接室から開く(ADR 0356 決定1)。 */
async function pickedRoot(name: string) {
  db = openDb(":memory:");
  return { db, ...(await pickedInterviewRoot(db, name, NOW)) };
}

it("root の .gitignore が FIFO なら出題の写しは上限超過の型で投げ、面接室に出題の head を置かず git を残さない(ADR 0357 決定1 / #3031)", async () => {
  const { db, root, room, place } = await pickedRoot("worker-tree-pose-copy");
  const fifo = mkfifo(join(place.path, ".gitignore"));

  const expiry = thrown(() => commitRoomCopy(db, place, root.id, NOW));

  expect(expiry).toBeInstanceOf(WorkerTreeGitTimeoutError);
  expect(expiry).toMatchObject({ subcommand: "ls-files" });
  expect(git(room.path, "for-each-ref", "refs/keep-around")).toBe("");
  await expectNoReader(fifo);
});

it("面接室にしか無い親の tree を読む手が遅くても、出題の写しを記録できる(ADR 0423 決定3)", async () => {
  const { db, root, room, place } = await pickedRoot("worker-tree-pose-recorded-tree");
  commitWork(room.path, "room.txt", "room only\n");
  const parent = git(room.path, "rev-parse", "refs/heads/main");
  writeFileSync(join(place.path, "probe.txt"), "working tree only\n");
  const bin = await tempDir("tidepool-git-slow-recorded-tree-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in
  *diff-tree*" ${parent}^{tree} "*|*ls-tree*" ${parent}") sleep 2 ;;
esac
if [ "$1 $2 $3" = "hash-object -t commit" ] && "${realGit}" cat-file -e ${parent} 2>/dev/null; then
  exit 97
fi
exec "${realGit}" "$@"
`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    const head = commitRoomCopy(db, place, root.id, NOW);
    expect(git(room.path, "rev-parse", `${head}^`)).toBe(parent);
    expect(git(room.path, "rev-parse", `refs/keep-around/${head}`)).toBe(head);
    expect(git(room.path, "show", `${head}:probe.txt`)).toBe("working tree only");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  ["hidden settings", "--no-replace-objects ls-tree"],
  ["shadow remnants", "ls-tree --name-only"],
])("出題の写しで %s を検証済みの worker tip から読む手も有界(ADR 0364 決定3)", async (_, command) => {
  const { db, root, place } = await pickedRoot("worker-tree-pose-exclusions");
  writeFileSync(join(place.path, ".bashrc"), "");
  const bin = await tempDir("tidepool-git-slow-tree-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1 $2" = '${command}' ]; then sleep 2; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    const expiry = thrown(() => commitRoomCopy(db, place, root.id, NOW));
    expect(expiry).toBeInstanceOf(WorkerTreeGitTimeoutError);
    expect(expiry).toMatchObject({ subcommand: "ls-tree", timeoutMs: 1000 });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("出題の写しで worker に届けない節の宣言を読む手も有界(ADR 0364 決定3 / ADR 0498 決定3)", async () => {
  const { db, root, place } = await pickedRoot("worker-tree-pose-declaration");
  const declaration = join(place.path, ".tidepool", "worker-instructions.yaml");
  mkdirSync(join(place.path, ".tidepool"));
  writeFileSync(declaration, "{}\n");
  const blob = git(place.path, "hash-object", declaration);
  const bin = await tempDir("tidepool-git-slow-declaration-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *"cat-file blob ${blob}") sleep 2 ;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    const expiry = thrown(() => commitRoomCopy(db, place, root.id, NOW));
    expect(expiry).toBeInstanceOf(WorkerTreeGitTimeoutError);
    expect(expiry).toMatchObject({ subcommand: "cat-file", timeoutMs: 1000 });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("未決着の受験者の解放が上限で止まれば盤面が checkout を持ち、面接室を quarantine しない(ADR 0357 決定2 / ADR 0356 決定2)", async () => {
  const { db, root, room, place } = await pickedRoot("worker-tree-examinee-release");
  const [examinee] = poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", NOW, "worker", commitRoomCopy(db, place, root.id, NOW));
  releaseWorkspace(db, place, root, NOW);
  const checkout = await prepareAtPickup(db, room, examinee!);
  mkfifo(join(checkout.path, ".gitignore"));

  releaseWorkspace(db, checkout, getTask(db, examinee!.id)!, NOW);

  expect(quarantineQuestion(db, "workspace", root.id)).toBeUndefined();
  expect(existsSync(join(checkout.path, ".git"))).toBe(true);
  expect(heldEvents(db, examinee!.id)).toEqual([expect.objectContaining({ cause: "time_limit" })]);
});

it("FIFO の .gitignore を残した Interview の root の pose_probe は拒まず session を強制回収で決着させ、出題を記録せず、面接室を quarantine しない(ADR 0357 決定2 / #3031)", async () => {
  const ws = await makeWorkspace("worker-tree-pose");
  const board = await bootTidepool({ workspace: ws });
  t = board;
  const root = (await api(board.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [{ provider: "anthropic", model: "claude-opus-4-6", effort: "high" }] })).json;
  await board.clock.advance(HOUR);
  mkfifo(join(checkoutOf(board.db, root.id), ".gitignore"));

  const res = await callAsTask(board, root.id, "pose_probe", { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" });

  expect(res.isError).toBe(true);
  expect(board.containers.forceReclaims).toEqual([String(sessionId(board.db, root.id))]);
  await vi.waitFor(async () => expect((await api(board.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  const failure = (await questions(board)).find((question) => question.parent_id === root.id);
  expect(failure.title).toMatch(/`git \S+` on the worker's tree did not finish within 1 s/);
  expect(failure.purpose).toContain("while copying the probe's environment");
  expect(listEvents(board.db, root.id).filter(({ payload }) => payload.kind === "decision_logged")).toEqual([]);
  expect(await servedQuarantineQuestion(board, "workspace", root.id)).toBeUndefined();
});

it("root が自分の .git を消した pose_probe は、読めない理由と出口を名指す tool error で拒まれ、session は続き、出題も quarantine も無い(complete_task と同じ形、#3031)", async () => {
  const ws = await makeWorkspace("worker-tree-pose-unreadable");
  const board = await bootTidepool({ workspace: ws });
  t = board;
  const root = (await api(board.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [{ provider: "anthropic", model: "claude-opus-4-6", effort: "high" }] })).json;
  await board.clock.advance(HOUR);
  const checkout = checkoutOf(board.db, root.id);
  rmSync(join(checkout, ".git"), { recursive: true });

  const res = await callAsTask(board, root.id, "pose_probe", { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" });

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`the task checkout at ${checkout} has no git repository`);
  expect(res.content[0].text).toContain("Restore your task branch and call pose_probe again, or escalate");
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${root.id}`)).json.status).toBe("in_progress");
  expect(listEvents(board.db, root.id).filter(({ payload }) => payload.kind === "decision_logged")).toEqual([]);
  expect(await servedQuarantineQuestion(board, "workspace", root.id)).toBeUndefined();
});

it("FIFO の .gitignore を残した work の complete_task は拒まず session を強制回収で決着させ、failure question が command と上限を名指す(ADR 0357 決定2)", async () => {
  const ws = await makeWorkspace("worker-tree-gate");
  const board = await bootTidepool({ workspace: ws });
  t = board;
  const task = await registerWork(board, "leave a fifo behind");
  await board.clock.advance(HOUR);
  const checkout = checkoutOf(board.db, task.id);
  mkfifo(join(checkout, ".gitignore"));

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).not.toContain("commit them on the task branch first");
  expect(res.content[0].text).not.toContain("Retry complete_task");
  expect(board.containers.forceReclaims).toEqual([String(sessionId(board.db, task.id))]);
  // 続く解放も同じ tree で上限に当たるが枠は空く
  await vi.waitFor(async () => expect((await api(board.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  const failure = (await questions(board)).find((question) => question.parent_id === task.id);
  expect(failure).toMatchObject({ question_cancel_option: "abandon" });
  expect(failure.purpose).toContain("If the board raises a kept-work question, the task does not resume until that question is answered. Kept work is work from an earlier checkout that the board preserved outside the task branch.");
  expect(failure.title).toMatch(/`git \S+` on the worker's tree did not finish within 1 s/);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).not.toBe("done");
  // 資源の停止を登録しないことはこの seam にだけ現れる
  expect(await servedQuarantineQuestion(board, "workspace", ws.name)).toBeUndefined();
});

it.each(["pose_probe", "complete_task"] as const)("%s は運んだ後の確かめが上限を越えれば session を回収し、failure question に観測した失敗を書く(ADR 0423 決定5・6)", async (verb) => {
  const ws = await makeWorkspace("worker-tree-carried-mcp");
  const board = await bootTidepool({ workspace: ws });
  t = board;
  const task = verb === "pose_probe"
    ? (await api(board.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [{ provider: "anthropic", model: "claude-opus-4-6", effort: "high" }] })).json
    : await registerWork(board, "post-carry verification");
  await board.clock.advance(HOUR);
  const checkout = checkoutOf(board.db, task.id);
  const session = String(sessionId(board.db, task.id));
  commitWork(checkout, "work.txt", "work\n");
  await stallCarriedVerification();
  try {
    const args = verb === "pose_probe"
      ? { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }
      : WORK_COMPLETION;
    await callAsTask(board, task.id, verb, args);

    expect(board.containers.forceReclaims).toEqual([session]);
    const failure = (await questions(board)).find((question) => question.parent_id === task.id);
    const context = verb === "pose_probe" ? "while copying the probe's environment" : "at the completion gate";
    expect(failure.purpose).toContain(`\`git pack-objects\` on the worker's tree did not finish within 1 s ${context}, so the board ended this session.`);
  } finally {
    vi.unstubAllEnvs();
  }
});

// ADR 0408 決定1: 確かめは名前の場所の objects だけを借りる使い捨ての repo(pack を先に読む `carried`)と、名前の場所の loose の dir だけを
// 見せる使い捨ての repo(`loose`)で pack-objects を撃つ —— どちらも確かめ終えていない byte を読む手(ADR 0423 決定5)
it.each([
  { reader: "pack を先に読む", repo: "carried" },
  { reader: "loose だけを読む", repo: "loose" },
] as const)("運んだ後の確かめが $reader 手で上限を越えれば、worker の repo の故障にし、名前の場所に入れ直しの pack も ref も書かない(ADR 0423 決定5)", async ({ repo }) => {
  const { db, named, task, place } = await pickedUp(`carried-${repo}-timeout`);
  const packs = () => readdirSync(join(named.path, ".git", "objects", "pack")).filter((file) => file.endsWith(".pack")).length;
  const before = packs();
  const ref = `refs/heads/task/${task.id}`;
  const head = git(named.path, "rev-parse", ref);
  // 小さい fetch は名前の場所で loose に展開される(transfer.unpackLimit) —— 集合の id が loose を持つ
  commitWork(place.path, "work.txt", "work\n");
  await stallCarriedVerification(repo);
  try {
    const failure = thrown(() => acceptWorkerTip(db, place, task.id, NOW, "completion_gate"));
    expect(failure).toBeInstanceOf(WorkerTreeGitTimeoutError);
    expect(failure).toMatchObject({ subcommand: "pack-objects", timeoutMs: 1000 });
  } finally {
    vi.unstubAllEnvs();
  }
  expect(packs()).toBe(before);
  expect(git(named.path, "rev-parse", ref)).toBe(head);
});

it.each([
  { during: "壊れた loose の退避", reader: "loose", looseRemains: true },
  { during: "入れ直しの後の確かめ", reader: "carried", looseRemains: false },
])("$during が上限を越えれば、入れた pack を残し ref を書かずに worker の repo の故障にする(ADR 0423 決定5)", async ({ reader, looseRemains }) => {
  const { db, named, task, place } = await pickedUp("worker-tree-reinsert-timeout");
  const { tip: parent, blob, loose } = damageCarriedBlob({ db, named, task, place }, NOW);
  const objects = join(named.path, ".git", "objects");
  const packs = () => readdirSync(join(objects, "pack")).filter((file) => file.endsWith(".pack")).length;
  const before = packs();
  const bin = await tempDir("tidepool-git-slow-reinsert-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$1" = pack-objects ]; then
  case "$3" in */${reader}/read)
    # 初回の損傷検出は通し、pack を入れた後だけ止める。
    if find "${join(objects, "pack")}" -name '*.pack' | grep -q .; then
      echo "checking object ${blob}" >&2
      sleep 5
      exit 0
    fi;;
  esac
fi
exec "${realGit}" "$@"
`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    const failure = thrown(() => acceptWorkerTip(db, place, task.id, NOW, "completion_gate"));
    expect(failure).toBeInstanceOf(WorkerTreeGitTimeoutError);
    expect(failure).toMatchObject({ subcommand: "pack-objects", stderrLine: `checking object ${blob}` });
  } finally {
    vi.unstubAllEnvs();
  }
  expect(packs()).toBe(before + 1);
  expect(existsSync(loose)).toBe(looseRemains);
  expect(git(named.path, "rev-parse", `refs/heads/task/${task.id}`)).toBe(parent);
});

const STALL = "sleep 5; exit 0";
const FETCH_FAILS = `if [ "$1" = fetch ]; then echo "fatal: refused" >&2; exit 128; fi`;

it.each([
  ["名前の場所への fetch", `if [ "$1" = fetch ]; then ${STALL}; fi`, "fetch"],
  ["落ちた fetch の後の判定", `${FETCH_FAILS}\n${packingAt("*/carried/read", STALL)}`, "pack-objects"],
  ["入れ直し", packingAt("*/tidepool-reinsert-*", STALL), "pack-objects"],
])("%sが上限を越えれば、名前の場所の側の失敗に包まず worker の repo の故障のまま投げ、名前の場所に pack も ref も足さない(ADR 0423 決定4)", async (_, intercept, subcommand) => {
  const scene = await pickedUp("worker-tree-carry-timeout");
  damageCarriedBlob(scene, NOW);
  const { db, named, task, place } = scene;
  const written = () => [readdirSync(join(named.path, ".git", "objects", "pack")), git(named.path, "rev-parse", `refs/heads/task/${task.id}`)];
  const before = written();
  await interceptGit(intercept);
  try {
    const failure = thrown(() => acceptWorkerTip(db, place, task.id, NOW, "completion_gate"));
    expect(failure).toBeInstanceOf(WorkerTreeGitTimeoutError);
    expect(failure).toMatchObject({ subcommand, timeoutMs: 1000 });
  } finally {
    vi.unstubAllEnvs();
  }
  expect(written()).toEqual(before);
});

it("入れ直しが落ちた後、欠けた object を名指す読みが上限を越えても、運べない理由は名前の場所の側の失敗のままである(ADR 0388 決定2)", async () => {
  const scene = await pickedUp("worker-tree-naming-timeout");
  damageCarriedBlob(scene, NOW);
  const { db, task, place } = scene;
  await interceptGit(`${packingAt("*/tidepool-reinsert-*", "exit 128")}\n${namingMissing(STALL)}`);
  try {
    expect(thrown(() => acceptWorkerTip(db, place, task.id, NOW, "completion_gate"))).toMatchObject({
      constructor: NamedPlaceFetchError,
      message: expect.stringMatching(/missing or corrupt there, and reinserting it failed: /),
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  { type: "work", completed: false },
  { type: "interview", completed: true },
] as const)("運んだ後の確かめが上限を越えた $type の解放では、worktree の取り置きの確かめも上限を越えて盤面が checkout を持つ —— 門の無い完了も「読めない」観測にしない(ADR 0423 決定5 / ADR 0485 決定1・2)", async ({ type, completed }) => {
  const { db, named, task, place } = completed ? await completedRoot("worker-tree-carried-release") : await pickedUp("worker-tree-carried-release", type);
  commitWork(place.path, "work.txt", "work\n");
  await stallCarriedVerification();
  try {
    releaseWorkspace(db, place, getTask(db, task.id)!, NOW, false, undefined, undefined, completed);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(quarantineQuestion(db, "workspace", named.name)).toBeUndefined();
  expect(existsSync(place.path)).toBe(true);
  expect(writeObservations(db, task.id)).toEqual([]);
  expect(heldEvents(db, task.id)).toEqual([expect.objectContaining({ cause: "time_limit" })]);
  const failure = failureQuestionOf(db, task.id);
  if (completed) expect(failure).toBeUndefined();
  else expect(failure!.purpose).toContain("`git pack-objects` on the worker's tree did not finish within 1 s");
});

it("特別でない tracked な path の FIFO では git は即座に落ち、worker の repo の故障を投げる(ADR 0357 決定3 / ADR 0367 決定1)", async () => {
  const ws = await makeWorkspace("worker-tree-fifo-plain");
  const head = git(ws.path, "rev-parse", "HEAD");
  mkfifo(join(ws.path, "README.md"));

  const failure = thrown(() => boardWriteTree(ws.path, comparisonInput(ws.path, head), () => undefined, new CopyBudget()));
  expect(failure).not.toBeInstanceOf(WorkerTreeGitTimeoutError);
  expect(failure).toBeInstanceOf(CheckoutUnreadableError);
  expect(failure).toMatchObject({ cause: { status: expect.any(Number) } });
});
