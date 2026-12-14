import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
// 記録の transaction は finishTask —— complete_task は門の fork 元を記録に足して直に呼ぶ(ADR 0457 決定2)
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
  expect(existsSync(checkout)).toBe(false);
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

it.each<[string, (checkout: string) => void]>([
  ["tip と同じ commit の別のブランチ名に居る", (checkout) => git(checkout, "checkout", "--quiet", "-b", "foo")],
  // ADR 0481 決定3: linked worktree を門で当てるかは #4496 の実測の後に #4507 が決める
  ["checkout の外に linked worktree を持つ", (checkout) => git(checkout, "worktree", "add", "--quiet", "--detach", join(checkout, "..", "linked"))],
])("%s complete_task は、ブランチ外の作業として拒まれず完了する(ADR 0481 決定1・3)", async (_, wander) => {
  const { board, task, checkout } = await committedWork("complete-beyond-branch-passes");
  wander(checkout);

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError ?? false).toBe(false);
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

it("完了の門が worktree の status を読めなければ、complete_task は総称の文でなく直し方を言って拒み、session は続く(ADR 0424 決定1)", async () => {
  const { ws, board, task } = await committedWork("complete-check-worktree-status");
  hook.view = new WorktreeStatusError("fatal: the worktree cannot be listed");

  const res = await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("fatal: the worktree cannot be listed");
  expect(res.content[0].text).toContain("Restore your task branch and call complete_task again, or escalate.");
  expect(board.containers.forceReclaims).toEqual([]);
  expect((await api(board.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
  expect(await servedQuarantineQuestion(board, "workspace", ws.name)).toBeUndefined();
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
