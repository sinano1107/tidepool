import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { WorktreeStatusError } from "../src/git.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  expectCompletionReclaimed,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  makeWorkspace,
  questions,
  registerWork,
  seedOtherTaskBranch,
  servedQuarantineQuestion,
  sessionId,
  shimGit,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

// ADR 0424 決定1・2: complete_task は worker に直せる失敗だけを直し方を言って拒み、直せない失敗は failure question を登録して session を回収する。
// 振る舞いはサーバ境界で1度ずつ言う(ADR 0107)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// 実の stack では狙って起こせない失敗(完了の門が tip を記録した後の検査、記録の transaction)だけを投げる口 —— 既定は素通し
const UNHOOKED = { view: undefined, delta: undefined, record: undefined };
const hook = vi.hoisted(() => ({ view: undefined as Error | undefined, delta: undefined as Error | undefined, record: undefined as Error | undefined }));
vi.mock("../src/git.js", async (importOriginal) => {
  const git = await importOriginal<typeof import("../src/git.js")>();
  const boardViewStatus = ((...args: Parameters<typeof git.boardViewStatus>) => {
    if (hook.view) throw hook.view;
    return git.boardViewStatus(...args);
  }) as typeof git.boardViewStatus;
  return { ...git, boardViewStatus };
});
vi.mock("../src/sandbox.js", async (importOriginal) => {
  const sandbox = await importOriginal<typeof import("../src/sandbox.js")>();
  const treeDeltaEntries = ((...args: Parameters<typeof sandbox.treeDeltaEntries>) => {
    if (hook.delta) throw hook.delta;
    return sandbox.treeDeltaEntries(...args);
  }) as typeof sandbox.treeDeltaEntries;
  return { ...sandbox, treeDeltaEntries };
});
// 記録の transaction は finishTask —— 完了の門の module が門の fork 元を記録に足して呼ぶ(ADR 0457 決定2)。門の掛からない完了は
// completeTask が tasks.ts の中で呼ぶので、この mock は割り込まない
vi.mock("../src/tasks.js", async (importOriginal) => {
  const tasks = await importOriginal<typeof import("../src/tasks.js")>();
  const finishTask = ((...args: Parameters<typeof tasks.finishTask>) => {
    if (hook.record) throw hook.record;
    return tasks.finishTask(...args);
  }) as typeof tasks.finishTask;
  return { ...tasks, finishTask };
});

let t: Tidepool | undefined;
afterEach(async () => {
  Object.assign(hook, UNHOOKED);
  await t?.stop();
  t = undefined;
});

/** worker が task の checkout に commit した走行中の work。 */
async function committedWork(name: string) {
  const ws = await makeWorkspace(name);
  const board = (t = await bootTidepool({ workspace: ws }));
  const task = await registerWork(board, "finish the work");
  await board.clock.advance(HOUR);
  const checkout = checkoutOf(board.db, task.id);
  commitWork(checkout, "work.txt", "work\n");
  return { ws, board, task, checkout };
}

it("complete_task maps a partially hidden declaration to the human release event", async () => {
  const { board, task, checkout } = await committedWork("complete-hidden-gitignore");
  const selfHidden = join(checkout, "foo");
  mkdirSync(selfHidden);
  writeFileSync(join(selfHidden, ".gitignore"), "*\n");
  writeFileSync(join(selfHidden, "notes.txt"), "ignored work\n");
  const dir = join(checkout, "bar");
  mkdirSync(dir);
  writeFileSync(join(dir, ".gitignore"), ".gitignore\nsecret.txt\n");
  writeFileSync(join(dir, "secret.txt"), "ignored work\n");
  const visible = join(dir, "vis.txt");
  writeFileSync(visible, "visible work\n");

  const refused = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("bar/vis.txt");
  rmSync(visible);

  const completed = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  expect(completed.isError).not.toBe(true);
  expect(completed.content[0].text).not.toContain("bar/.gitignore");
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
  const { json } = await api(board.baseUrl, "GET", `/api/tasks/${task.id}/events`);
  expect(json).toContainEqual(expect.objectContaining({
    payload: { kind: "task_checkout_released", path: "<task checkout>", hidden_gitignores: { paths: ["bar/.gitignore", "foo/.gitignore"] } },
  }));
});

it("worker が自分の .git を消した complete_task は、読めない理由と直し方を名指して拒み、session は続き、done にも資源の停止にもならない(ADR 0424 決定1)", async () => {
  const { ws, board, task, checkout } = await committedWork("complete-unreadable-checkout");
  rmSync(join(checkout, ".git"), { recursive: true });

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`the task checkout at ${checkout} has no git repository`);
  expect(res.content[0].text).toContain("Restore your task branch and call complete_task again, or escalate.");
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
  expect((await questions(board)).filter((question) => question.parent_id === task.id)).toEqual([]);
  expect(await servedQuarantineQuestion(board, "workspace", ws.name)).toBeUndefined();
});

// ADR 0481 決定3: ブランチ外の作業も worker に直せる —— 未 commit より先に判じ、項目と直し方を名指して拒む。項目ごとの文と判定はドメイン層
// (tests/beyond-branch.test.ts)
it("detached HEAD に commit を積み worktree も汚れた complete_task は、HEAD の項目と直し方を名指して拒み、uncommitted と言わず、session は続く", async () => {
  const { board, task, checkout } = await committedWork("complete-beyond-branch");
  git(checkout, "checkout", "--quiet", "--detach");
  commitWork(checkout, "detached.txt", "detached work\n");
  writeFileSync(join(checkout, "dirty.txt"), "not committed\n");

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`your work is not all on your task branch task/${task.id}`);
  expect(res.content[0].text).toContain(`\n- HEAD is detached at ${git(checkout, "rev-parse", "HEAD")}, not at the tip of task/${task.id}`);
  expect(res.content[0].text).not.toContain("uncommitted");
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

it("tip と同じ commit の別のブランチ名に居る complete_task は、ブランチ外の作業として拒まれず完了する(ADR 0481 決定1・3)", async () => {
  const { board, task, checkout } = await committedWork("complete-beyond-branch-passes");
  git(checkout, "checkout", "--quiet", "-b", "foo");

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError ?? false).toBe(false);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("complete_task names an open linked worktree and accepts the work after repair in the same session", async () => {
  const { ws, board, task, checkout } = await committedWork("complete-linked-worktree");
  const session = String(sessionId(board.db, task.id));
  board.containers.hold(task.id);
  const linked = join(checkout, "wt");
  git(checkout, "worktree", "add", "--quiet", "-b", "side", linked);
  commitWork(linked, "side.txt", "work on a side branch\n");
  writeFileSync(join(linked, "precious.txt"), "uncommitted work\n");

  const refused = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("the linked worktree wt is open");
  expect(refused.content[0].text).toContain("refs/heads/side points at");
  expect(refused.content[0].text).toContain(`bring the commits and uncommitted work from all the linked worktrees onto task/${task.id}`);
  expect(refused.content[0].text).toContain("git worktree remove --force -- './wt'");
  expect(refused.content[0].text).toContain("rm -r -- './.git/worktrees/wt'");
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");

  commitWork(linked, "precious.txt", "uncommitted work\n");
  git(checkout, "merge", "--ff-only", "side");
  git(checkout, "worktree", "remove", "--force", "--", "./wt");

  const completed = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  expect(completed.isError).not.toBe(true);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
  expect(git(ws.path, "show", `task/${task.id}:precious.txt`)).toBe("uncommitted work");
  board.containers.fireEmpty(session);
  await vi.waitFor(() => expect(existsSync(checkout)).toBe(false));
  const { json } = await api(board.baseUrl, "GET", `/api/tasks/${task.id}/events`);
  expect(json).not.toContainEqual(expect.objectContaining({ kind: "task_checkout_written_after_completion" }));
});

it.each(["outside", "missing", "invalid"])("complete_task names each linked worktree registration and gives a repair for the %s target", async (form) => {
  const { board, task, checkout } = await committedWork(`complete-linked-${form}`);
  const outside = join(checkout, "..", "wt");
  git(checkout, "worktree", "add", "--quiet", "--detach", outside);
  if (form === "missing") rmSync(outside, { recursive: true });
  if (form === "invalid") writeFileSync(join(outside, ".git"), "this file is not a gitfile\n");
  mkdirSync(join(checkout, "dir"));
  git(checkout, "worktree", "add", "--quiet", "--detach", join(checkout, "dir", "wt"));

  const refused = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("the linked worktree wt is open");
  expect(refused.content[0].text).toContain("the linked worktree wt1 is open at './dir/wt'");
  expect(refused.content[0].text).toContain("git worktree remove --force -- './dir/wt'");
  git(checkout, "worktree", "remove", "--force", "--", "./dir/wt");
  if (form === "outside") {
    expect(refused.content[0].text).toContain("git worktree remove --force -- <path>");
    git(checkout, "worktree", "remove", "--force", "--", "../wt");
  } else {
    expect(refused.content[0].text).toContain("git worktree prune --expire now");
    git(checkout, "worktree", "prune", "--expire", "now");
    if (form === "invalid") {
      expect(refused.content[0].text).toContain("rm -r -- './.git/worktrees/wt'");
      expect(existsSync(join(checkout, ".git", "worktrees", "wt"))).toBe(true);
      rmSync(join(checkout, ".git", "worktrees", "wt"), { recursive: true });
    }
  }

  const completed = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  expect(completed.isError).not.toBe(true);
});

it("complete_task gives a registration fallback when Git cannot remove a named worktree with matching pointers", async () => {
  const { board, task, checkout } = await committedWork("complete-linked-broken-commondir");
  const linked = join(checkout, "wt");
  const registration = join(checkout, ".git", "worktrees", "wt");
  git(checkout, "worktree", "add", "--quiet", "--detach", linked);
  writeFileSync(join(registration, "commondir"), "../absent\n");

  const refused = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("git worktree remove --force -- './wt'");
  expect(refused.content[0].text).toContain("rm -r -- './.git/worktrees/wt'");
  expect(() => git(checkout, "worktree", "remove", "--force", "--", "./wt")).toThrow();
  rmSync(registration, { recursive: true });
  rmSync(linked, { recursive: true });

  const completed = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  expect(completed.isError).not.toBe(true);
});

it("complete_task names a repository within an open linked worktree separately and uses that worktree's HEAD", async () => {
  const { board, task, checkout } = await committedWork("complete-linked-nested-repo");
  const linked = join(checkout, "wt");
  git(checkout, "worktree", "add", "--quiet", "-b", "side", linked);
  commitWork(linked, ".gitignore", "ignored/\n");
  git(linked, "update-index", "--add", "--cacheinfo", `160000,${git(linked, "rev-parse", "HEAD")},vendor`);
  git(linked, "commit", "--quiet", "-m", "record the vendor gitlink");
  for (const nested of ["lib", "ignored", "vendor"]) {
    const dir = join(linked, nested);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "--quiet");
    writeFileSync(join(dir, "precious.txt"), "nested work\n");
  }

  const refused = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  const diagnostic: string = refused.content[0].text;
  expect(diagnostic).toContain("the linked worktree wt is open at './wt'");
  expect(diagnostic).toContain("these directories in your checkout are git repositories of their own");
  expect(diagnostic.split("\n").filter((line) => line.startsWith("- wt"))).toEqual(["- wt/lib"]);
});

it("complete_task gives preservation advice before removing linked worktrees from child to parent", async () => {
  const { ws, board, task, checkout } = await committedWork("complete-stacked-worktrees");
  const parent = join(checkout, "a");
  const child = join(parent, "z");
  git(checkout, "worktree", "add", "--quiet", "--detach", parent);
  git(checkout, "worktree", "add", "--quiet", "--detach", child);
  const ordinaryFile = join(parent, "parent.txt");
  writeFileSync(ordinaryFile, "parent work\n");
  const repo = join(child, "lib");
  mkdirSync(repo);
  git(repo, "init", "--quiet");
  const nestedFile = join(repo, "nested.txt");
  writeFileSync(nestedFile, "nested work\n");

  const refused = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  const diagnostic: string = refused.content[0].text;
  const firstRemoval = diagnostic.indexOf("git worktree remove");
  expect(diagnostic.slice(0, firstRemoval)).toContain("Before removing");
  expect(diagnostic.slice(0, firstRemoval)).toContain("\n- a/z/lib\n");
  const removePaths = [...diagnostic.matchAll(/git worktree remove --force -- '([^']+)'/g)].map((match) => match[1]!);
  expect(removePaths).toEqual(["./a/z", "./a"]);

  commitWork(checkout, "parent.txt", readFileSync(ordinaryFile, "utf8"));
  commitWork(checkout, "nested.txt", readFileSync(nestedFile, "utf8"));
  for (const path of removePaths) git(checkout, "worktree", "remove", "--force", "--", path);

  const completed = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  expect(completed.isError).not.toBe(true);
  expect(git(ws.path, "show", `task/${task.id}:parent.txt`)).toBe("parent work");
  expect(git(ws.path, "show", `task/${task.id}:nested.txt`)).toBe("nested work");
});

it("complete_task names the exact newline-containing worktree path with CRLF registration and backlink files", async () => {
  const { board, task, checkout } = await committedWork("complete-multiline-worktree-path");
  const path = "wt\nname";
  const linked = join(checkout, path);
  git(checkout, "worktree", "add", "--quiet", "--detach", linked);
  for (const file of [join(checkout, ".git", "worktrees", "wt-name", "gitdir"), join(linked, ".git")]) {
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n$/, "\r\n"));
  }
  const repo = join(linked, "lib");
  mkdirSync(repo);
  git(repo, "init", "--quiet");

  const refused = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("git worktree remove --force -- $'./wt\\nname'");
  expect(refused.content[0].text).toContain('- "wt\\nname/lib"');
  git(checkout, "worktree", "remove", "--force", "--", `./${path}`);
  const completed = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  expect(completed.isError).not.toBe(true);
});

it("complete_task accepts an empty linked worktree registry", async () => {
  const { board, task, checkout } = await committedWork("complete-empty-worktree-registry");
  mkdirSync(join(checkout, ".git", "worktrees"));

  const completed = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(completed.isError).not.toBe(true);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("記録の上で task の checkout が開いていなければ、complete_task は素の protocol error でなく failure question を登録して回収し、後始末は解放する場所を自分で解く(ADR 0424 決定2)", async () => {
  const { ws, board, task } = await committedWork("complete-place-not-open");
  const session = String(sessionId(board.db, task.id));
  board.containers.hold(task.id);
  // 開いた event より後の pickup: この session の task の checkout は記録の上で開いていない
  appendEvent(board.db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_picked_up" }, at: board.clock.now() });

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  await expectCompletionReclaimed(board, task.id, session, res, `the task checkout of ${task.id} is not open`, ws.name);
});

it("完了の門が task の checkout の既知の残骸を読めなければ、complete_task は直し方を言って拒み、session は続く(ADR 0424 決定1)", async () => {
  const { ws, board, task, checkout } = await committedWork("complete-check-unreadable-entry");
  // 既知の残骸の path(`.claude/agents` ほか)の祖先を辿れない checkout —— lstat が EACCES で落ちる
  const claude = join(checkout, ".claude");
  mkdirSync(claude);
  chmodSync(claude, 0o000);

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION).finally(() => chmodSync(claude, 0o755));

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(`the task checkout at ${checkout} cannot be read`);
  expect(res.content[0].text).toContain("Restore your task branch and call complete_task again, or escalate.");
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
  expect(await servedQuarantineQuestion(board, "workspace", ws.name)).toBeUndefined();
});

it("完了の門が worktree の status を読めなければ、complete_task は worktree を原因と名指し、git の文と worktree の直し方を言って拒み、session は続く(ADR 0424 決定1)", async () => {
  const { ws, board, task } = await committedWork("complete-check-worktree-status");
  hook.view = new WorktreeStatusError("fatal: bad config line 1 in file lib/.git/config");
  const recorded = git(ws.path, "rev-parse", `task/${task.id}`);

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  // 未 commit の変更は task/<id> に書く前に読む —— 読めなければ何も書かない
  expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(recorded);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("the board cannot read the worktree of your task checkout: fatal: bad config line 1 in file lib/.git/config");
  expect(res.content[0].text).toContain("Fix the worktree and call complete_task again, or escalate.");
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
  expect(await servedQuarantineQuestion(board, "workspace", ws.name)).toBeUndefined();
});

// 盤面の写しに撃つ git は worker には直せない。どちらも解放と分け合う読みで、型を付けるのは解放の側だけ
it.each([["入れ子の repo を数える index の用意", "read-tree"], ["盤面が隠す設定の読み", "-- .claude"]])("完了の門が盤面の写しに撃つ git(%s)で落ちれば、complete_task は task の checkout のせいにせず、failure question を登録して回収する(ADR 0424 決定2)", async (_, argument) => {
  const { ws, board, task } = await committedWork("complete-copy-git");
  const session = String(sessionId(board.db, task.id));
  board.containers.hold(task.id);
  await shimGit({ fails: [argument, "fatal: the copy is broken"] });

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  await expectCompletionReclaimed(board, task.id, session, res, "fatal: the copy is broken", ws.name);
});

it("完了の門の判定で名前の場所の側が落ちれば、complete_task は失敗の文を載せた failure question を登録して回収する(ADR 0424 決定2・3)", async () => {
  const { ws, board, task } = await committedWork("complete-check-named-place");
  const session = String(sessionId(board.db, task.id));
  board.containers.hold(task.id);
  hook.delta = new Error("the named workspace cannot diff the recorded tip");

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  hook.delta = undefined;

  await expectCompletionReclaimed(board, task.id, session, res, "the named workspace cannot diff the recorded tip", ws.name);
});

it("他の task のブランチの commit を merge した tip の complete_task は、回収せずに拒み、session は続く —— 拒否の文は門の domain テストが言う(ADR 0417 決定3 / ADR 0424 決定1)", async () => {
  const { ws, board, task, checkout } = await committedWork("complete-other-task-commits");
  const other = await registerWork(board, "the other root");
  seedOtherTaskBranch(board.db, ws, other.id);
  git(checkout, "fetch", "--quiet", ws.path, `task/${other.id}`);
  git(checkout, "merge", "--quiet", "--no-ff", "-m", "take in the other task", "FETCH_HEAD");

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

it("記録の transaction が型の無い失敗で落ちれば、complete_task は巻き戻った後に failure question を登録して回収し、done にしない(ADR 0424 決定2・3)", async () => {
  const { ws, board, task } = await committedWork("complete-record-transaction");
  const session = String(sessionId(board.db, task.id));
  board.containers.hold(task.id);
  hook.record = new Error("the record transaction could not write the completion");

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
  hook.record = undefined;

  await expectCompletionReclaimed(board, task.id, session, res, "the record transaction could not write the completion", ws.name);
});
