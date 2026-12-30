import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { appendEvent, listEvents } from "../src/events.js";
import { applyExecutionSettingsChange, executionSettingsFor } from "../src/execution-setting.js";
import { quarantineUnclosedSession } from "../src/failed-teardown.js";
import { GIVE_UP_THE_LOST_REFS, RESTORE_THE_BASELINE } from "../src/quarantine.js";
import { getTask, listChildren, registerTask } from "../src/tasks.js";
import { acceptWorkerTip, releaseWorkspace, type TaskCheckoutPlace, type WorkspaceConfig } from "../src/workspace.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  completeAsEarlierVersion,
  completedInterviewRoot,
  completeMetaReviews,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeWorkspace,
  managementMcpClient,
  poseThroughAudit,
  prepareAtPickup,
  questions,
  readFollowingNext,
  registerWork,
  sessionId,
  type Tidepool,
  WORK_COMPLETION,
  WORKER_SPAWNED,
} from "./harness.js";
import { leaveUntreeablePath } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0485 決定3: 人間に届く面に、その場面の task の checkout の在り処が一度も出ない —— 今ある出口の場面を横断する1つの検査
// (spec #4533 の Testing Decisions)。場面(SCENES)は盤面を出口へ運び、面(SURFACES)は人間が読む文字列を集める。後の ticket が足す面は
// SURFACES に足す。基点の dir そのものは鍵にしない —— 面接室と作業台の在り処が正当に含む。

// git の上限は、上限に当たる場面だけが縮める —— 遅い runner では、ほかの場面の取り置きが縮めた上限を超え、盤面が持つ出口へ落ちる
const gitLimit = vi.hoisted(() => ({ ms: undefined as number | undefined }));
vi.mock("../src/worker-tree-git-timeout.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/worker-tree-git-timeout.js")>();
  return {
    ...original,
    get WORKER_TREE_GIT_TIMEOUT_MS() {
      return gitLimit.ms ?? original.WORKER_TREE_GIT_TIMEOUT_MS;
    },
  };
});
// 型の無い stage の失敗を起こす口 —— 既定は素通し
const gitHook = vi.hoisted(() => ({ stageFailure: undefined as ((cwd: string) => Error | undefined) | undefined }));
vi.mock("../src/git.js", async (importOriginal) => {
  const git = await importOriginal<typeof import("../src/git.js")>();
  const boardWriteTree = ((cwd: string, ...rest: unknown[]) => {
    const failure = gitHook.stageFailure?.(cwd);
    if (failure) throw failure;
    return (git.boardWriteTree as (...args: unknown[]) => unknown)(cwd, ...rest);
  }) as typeof git.boardWriteTree;
  return { ...git, boardWriteTree };
});
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
  gitLimit.ms = undefined;
});

/** 場面が出口へ運んだ task(と答えた question)、人間の扉が返した文(notice・拒否)、checkout の外の在り処で伏せるもの。 */
type Scene = { tasks: string[]; said: string[]; hidden?: string[] };

/** 管理 MCP の読みの tool を、続き(next)が尽きるまで読む。 */
async function readThroughAdminMcp(board: Tidepool, calls: Array<[string, Record<string, unknown>]>): Promise<unknown[]> {
  const client = await managementMcpClient(board.baseUrl);
  try {
    const read = [];
    for (const [name, args] of calls) read.push(await readFollowingNext(client, name, args));
    return read;
  } finally {
    await client.close();
  }
}

const conversationIds = async (board: Tidepool): Promise<string[]> => (await api(board.baseUrl, "GET", "/api/conversations")).json.conversations.map(({ id }: { id: string }) => id);

/** 人間が読む面。後の ticket が足す面(取り置きの読みの API など)もここに足す。 */
const SURFACES: Record<string, (board: Tidepool, scene: Scene) => Promise<unknown>> = {
  // failure・取り置き・Quarantine の題と理由を含む、盤面が今持つ question の行
  questions: async (board) => questions(board),
  // 回答の notice、give-up の予告を含む拒否
  "notices and refusals": async (_board, scene) => scene.said,
  "GET /api/tasks/:id": async (board, scene) => Promise.all(scene.tasks.map(async (id) => (await api(board.baseUrl, "GET", `/api/tasks/${id}`)).json)),
  "GET /api/tasks/:id/events": async (board, scene) => Promise.all(scene.tasks.map(async (id) => (await api(board.baseUrl, "GET", `/api/tasks/${id}/events`)).json)),
  "GET /api/log": async (board) => (await api(board.baseUrl, "GET", "/api/log")).json,
  "GET /api/conversations": async (board) => (await api(board.baseUrl, "GET", "/api/conversations")).json,
  "GET /api/conversations/:id": async (board) => Promise.all((await conversationIds(board)).map(async (id) => (await api(board.baseUrl, "GET", `/api/conversations/${id}`)).json)),
  // ADR 0485 決定3: 盤面が持つ checkout の一覧と中身(一覧の file 全部と、一覧に無い path の拒否)
  "GET /api/tasks/:id/held-checkout": async (board, scene) => Promise.all(scene.tasks.map(async (id) => (await api(board.baseUrl, "GET", `/api/tasks/${id}/held-checkout`)).json)),
  "GET /api/tasks/:id/held-checkout/file": async (board, scene) =>
    Promise.all(scene.tasks.map(async (id) => {
      const listed = (await api(board.baseUrl, "GET", `/api/tasks/${id}/held-checkout`)).json.entries ?? [];
      const paths = [...listed.map(({ path }: { path: string }) => path), "../outside", "missing"];
      return Promise.all(paths.map(async (path: string) => (await api(board.baseUrl, "GET", `/api/tasks/${id}/held-checkout/file?path=${encodeURIComponent(path)}`)).json));
    })),
  // ADR 0485 決定3: 取り置きの ref の一覧と差分(一覧の ref 全部と、一覧に無い ref の拒否)
  "GET /api/tasks/:id/kept-work": async (board, scene) => Promise.all(scene.tasks.map(async (id) => (await api(board.baseUrl, "GET", `/api/tasks/${id}/kept-work`)).json)),
  "GET /api/tasks/:id/kept-work/diff": async (board, scene) =>
    Promise.all(scene.tasks.map(async (id) => {
      const refs: string[] = (await api(board.baseUrl, "GET", `/api/tasks/${id}/kept-work`)).json.refs ?? [];
      return Promise.all([...refs, "missing"].map(async (ref) => (await api(board.baseUrl, "GET", `/api/tasks/${id}/kept-work/diff?ref=${encodeURIComponent(ref)}`)).json));
    })),
  // question の行か event を返す管理 MCP の読み口
  "admin MCP": async (board, scene) =>
    readThroughAdminMcp(board, [
      ["list_board", {}],
      ["list_queue", {}],
      ["list_your_tasks", {}],
      ["read_decision_log", {}],
      ...(await conversationIds(board)).map((root_task_id): [string, Record<string, unknown>] => ["read_decision_log", { root_task_id }]),
      ...scene.tasks.map((task_id): [string, Record<string, unknown>] => ["get_task", { task_id }]),
    ]),
};

/** task の event の kind —— 人間の面(events の応答)から読む。 */
const kindsOf = async (board: Tidepool, taskId: string): Promise<string[]> =>
  (await api(board.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.map((event: { kind: string }) => event.kind);

const settle = (board: Tidepool) =>
  vi.waitFor(async () => expect((await api(board.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

const ESCALATION = { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] };

/** 盤面が拾って task の checkout で走らせている work。 */
async function running(name: string) {
  const ws = await makeWorkspace(name);
  const board = (t = await bootTidepool({ workspace: ws }));
  const task = await registerWork(board, "a task");
  await board.clock.advance(HOUR);
  return { ws, board, task, checkout: checkoutOf(board.db, task.id) };
}

/** 盤面の pickup の準備だけを通した、走っていない work —— 人間の扉の登録は pickup の契機なので、扉を通さずに置く。 */
async function prepared(name: string) {
  const ws = await makeWorkspace(name);
  const board = (t = await bootTidepool({ workspace: ws }));
  const now = board.clock.now();
  const task = registerTask(board.db, { type: "work", title: "a task", purpose: "why", completion_criteria: "done", workspace: ws.name }, now, ...HUMAN_WEBUI);
  const place = await prepareAtPickup(board.db, ws, task, { now, workspacesBaseDir: join(board.dir, "workspaces"), defaultWorkspaceName: ws.name });
  return { ws, board, task, place: place as TaskCheckoutPlace };
}

/** 盤面が出題を受理し、受験者を task の checkout で走らせている Interview。 */
async function examineeRunning(name: string) {
  const ws = await makeWorkspace(name);
  const definition = { provider: ["anthropic"], tier: undefined };
  const board: Tidepool = (t = await bootTidepool({
    workspace: ws,
    agentAdmin: { list: () => [{ name: "fake-worker", provider: "anthropic" } as AgentView] },
    taskExecutionCandidates: (task) => executionSettingsFor(board.db, definition, task),
  }));
  applyExecutionSettingsChange(board.db, { setting: "learner_promoted", value: true }, "webui", board.clock.now());
  const target = { provider: "anthropic", model: "claude-opus-4-6", effort: "high" };
  const root = (await api(board.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [target] })).json;
  const [examinee] = await poseThroughAudit(board, root.id, { title: "add a parser", probe: "write a parser", completion_criteria: "it parses", rubric: "tests pass" });
  await completeMetaReviews(board);
  expect(await kindsOf(board, examinee!)).toContain("task_checkout_opened");
  return { board, root, examinee: examinee! };
}

/** question を題で待ち、その最初の選択肢で答えて notice か拒否の文を返す。 */
async function answerFirstOption(board: Tidepool, matches: (question: any) => boolean): Promise<{ id: string; said: string }> {
  const question = await vi.waitFor(async () => {
    const found = (await questions(board)).find((candidate) => candidate.status === "todo" && matches(candidate));
    expect(found).toBeDefined();
    return found;
  }, { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  return { id: question.id, said: await answer(board, question.id, question.question_items[0].options[0]) };
}

/** 盤面の答えの扉で答え、notice か拒否の文を返す。 */
async function answer(board: Tidepool, questionId: string, option: string): Promise<string> {
  const res = await api(board.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers: [option] });
  return res.status === 200 ? (res.json.notice ?? "") : res.json.error;
}

const workspaceQuarantine = async (board: Tidepool, ws: WorkspaceConfig) =>
  (await questions(board)).find((q) => q.question_quarantine_kind === "workspace" && q.question_quarantine_value === ws.name && q.status === "todo");

const SCENES: Record<string, () => Promise<Scene>> = {
  // ADR 0356 決定2 / ADR 0485 決定1: 解放が worker の repo を読めず worktree を取り置き、failure question と取り置きの question が立つ
  "the worker removed its .git and the session ended": async () => {
    const { board, task, checkout } = await running("hidden-unreadable");
    rmSync(join(checkout, ".git"), { recursive: true });
    await callAsTask(board, task.id, "escalate", ESCALATION);
    board.worker.exit(task.id);
    await settle(board);
    expect(await kindsOf(board, task.id)).toContain("task_checkout_beyond_branch_kept");
    return { tasks: [task.id, ...listChildren(board.db, task.id).map(({ id }) => id)], said: [] };
  },
  // ADR 0485 決定2: worktree も取り置けず盤面が checkout を持ち、取り置きをやり直す答えも落ちる —— 本文の書き直しと一覧・中身の API
  "the board holds a task checkout and a redo of its set-aside fails again": async () => {
    const { board, task, checkout } = await running("hidden-held");
    writeFileSync(join(checkout, "wip.txt"), "in progress\n");
    rmSync(join(checkout, ".git"), { recursive: true });
    leaveUntreeablePath(checkout);
    await callAsTask(board, task.id, "escalate", ESCALATION);
    board.worker.exit(task.id);
    await settle(board);
    expect(await kindsOf(board, task.id)).toContain("task_checkout_held");
    const kept = listChildren(board.db, task.id).find((child) => child.question_kept_pickup !== null)!;
    const said = [await answer(board, kept.id, "redo_set_aside"), await answer(board, kept.id, "continue")];
    return { tasks: [task.id, ...listChildren(board.db, task.id).map(({ id }) => id)], said };
  },
  // ADR 0481 決定4・5: checkout の外の linked worktree は読まず、取り置きの question が名指す —— 指し先も checkout の在り処
  "the worker left a linked worktree outside the task checkout": async () => {
    const { board, task, checkout } = await running("hidden-outside-worktree");
    const outside = join(await tempDir("tidepool-outside-worktree-"), "wt");
    git(checkout, "worktree", "add", "-b", "outside", outside);
    await callAsTask(board, task.id, "escalate", ESCALATION);
    board.worker.exit(task.id);
    await settle(board);
    expect(await kindsOf(board, task.id)).toContain("task_checkout_beyond_branch_kept");
    return { tasks: [task.id, ...listChildren(board.db, task.id).map(({ id }) => id)], said: [], hidden: [outside, realpathSync(outside)] };
  },
  // ADR 0478 決定6 / ADR 0485 決定1・2: 旧版の完了の解放は、読めない checkout の worktree を取り置く
  "an earlier-version completion is released with its .git removed": async () => {
    const { board, task, place } = await prepared("hidden-earlier-version");
    commitWork(place.path, "task.txt", "task\n");
    rmSync(join(place.path, ".git"), { recursive: true });
    completeAsEarlierVersion(board.db, task, board.clock.now());
    releaseWorkspace(board.db, place, getTask(board.db, task.id)!, board.clock.now(), true, undefined, undefined, true);
    expect(await kindsOf(board, task.id)).toContain("task_checkout_beyond_branch_kept");
    return { tasks: [task.id, ...listChildren(board.db, task.id).map(({ id }) => id)], said: [] };
  },
  // ADR 0485 決定1: 失われたタスクブランチの checkout は、give-up の回答がやり直す解放が取り置く
  "a human moved a task branch that then got lost, and gave it up": async () => {
    const { ws, board, task, place } = await prepared("hidden-lost-branch");
    commitWork(place.path, "task.txt", "task\n");
    acceptWorkerTip(board.db, place, task.id, board.clock.now(), "completion_gate");
    const human = git(ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "a human moved the task branch here");
    git(ws.path, "update-ref", `refs/heads/task/${task.id}`, human);
    releaseWorkspace(board.db, place, getTask(board.db, task.id)!, board.clock.now());
    git(ws.path, "update-ref", "-d", `refs/heads/task/${task.id}`);
    git(ws.path, "reflog", "expire", "--expire=now", "--all");
    git(ws.path, "gc", "--quiet", "--prune=now");
    const quarantine = await workspaceQuarantine(board, ws);
    const said = [await answer(board, quarantine.id, RESTORE_THE_BASELINE), await answer(board, quarantine.id, GIVE_UP_THE_LOST_REFS)];
    expect(await kindsOf(board, task.id)).toContain("task_checkout_beyond_branch_kept");
    return { tasks: [task.id, quarantine.id, ...listChildren(board.db, task.id).map(({ id }) => id)], said };
  },
  // ADR 0112 決定2・3: 解放した checkout を消せない後始末は failedTeardown の Quarantine になり、消せないままの回答は投げた本文で拒まれる
  "the board cannot remove a released task checkout": async () => {
    const { board, task, checkout } = await running("hidden-unremovable");
    commitWork(checkout, "task.txt", "task\n");
    chmodSync(dirname(checkout), 0o555);
    try {
      await callAsTask(board, task.id, "escalate", ESCALATION);
      board.worker.exit(task.id);
      const quarantine = await vi.waitFor(async () => (await questions(board)).find((q) => q.question_quarantine_kind === "failedTeardown")!, { timeout: GIT_FIXTURE_TEST_TIMEOUT });
      const said = [await answer(board, quarantine.id, "repaired by hand")];
      expect(await kindsOf(board, task.id)).toContain("task_checkout_released");
      return { tasks: [task.id, quarantine.id], said };
    } finally {
      chmodSync(dirname(checkout), 0o755);
    }
  },
  // ADR 0481 決定9: 種類の違う linked worktree の指し先は取り置けない —— 包んだ失敗の文の途中に在り処が入る
  "the worker made a linked worktree's gitdir a directory": async () => {
    const { board, task, checkout } = await running("hidden-gitdir-directory");
    git(checkout, "worktree", "add", "-b", "inside", join(checkout, "wt"));
    const gitdir = join(checkout, ".git", "worktrees", "wt", "gitdir");
    rmSync(gitdir);
    mkdirSync(gitdir);
    await callAsTask(board, task.id, "escalate", ESCALATION);
    board.worker.exit(task.id);
    await settle(board);
    expect(await kindsOf(board, task.id)).toContain("task_checkout_beyond_branch_kept");
    return { tasks: [task.id, ...listChildren(board.db, task.id).map(({ id }) => id)], said: [] };
  },
  // ADR 0369 決定6・7: 名前の場所の事情で済まなかった解放を受理がやり直し、運んだ checkout を消せなければ回答は拒まれる
  "a named-place failure at teardown, then the answer cannot remove the released checkout": async () => {
    const { ws, board, task, checkout } = await running("hidden-owed-unremovable");
    commitWork(checkout, "task.txt", "task\n");
    const lock = join(ws.path, ".git", "refs", "heads", "task", `${task.id}.lock`);
    writeFileSync(lock, "");
    await callAsTask(board, task.id, "escalate", ESCALATION);
    board.worker.exit(task.id);
    await settle(board);
    rmSync(lock);
    chmodSync(dirname(checkout), 0o555);
    try {
      const { id, said } = await answerFirstOption(board, (q) => q.question_quarantine_kind === "workspace");
      expect(await kindsOf(board, task.id)).toContain("task_checkout_released");
      return { tasks: [task.id, id], said: [said] };
    } finally {
      chmodSync(dirname(checkout), 0o755);
    }
  },
  // ADR 0344 決定1・3: session の閉じの記録が投げた本文は unclosedSession の Quarantine の理由になり、閉じ直しの回答の拒否にも載る
  "the board throws while closing the session": async () => {
    const { board, task, checkout } = await running("hidden-unclosed-session");
    const thrown = `cannot record the exit of the session in ${checkout}`;
    const spawned = appendEvent(board.db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: board.clock.now() });
    quarantineUnclosedSession(board.db, spawned, task.id, new Error(thrown), board.clock.now());
    board.db.exec(`CREATE TRIGGER fail_exited BEFORE INSERT ON events WHEN NEW.kind = 'worker_exited' BEGIN SELECT RAISE(ABORT, '${thrown}'); END`);
    try {
      const { id, said } = await answerFirstOption(board, (q) => q.question_quarantine_kind === "unclosedSession");
      expect(said).toContain("threw again");
      return { tasks: [task.id, id], said: [said] };
    } finally {
      board.db.exec("DROP TRIGGER fail_exited");
    }
  },
  // 型の無い解放の失敗(stage の不変条件の破れ —— src/git.ts の `the board cannot stage <checkout>`)は failedTeardown の Quarantine の理由になる(ADR 0433 決定2)
  "an untyped release error names the checkout": async () => {
    const { board, task, checkout } = await running("hidden-untyped-release");
    writeFileSync(join(checkout, "wip.txt"), "in progress\n");
    gitHook.stageFailure = (cwd) => (cwd === checkout ? new Error(`the board cannot stage ${cwd}: the repo it stages over borrows other objects`) : undefined);
    const isFailedTeardown = (q: any) => q.question_quarantine_kind === "failedTeardown";
    try {
      await callAsTask(board, task.id, "escalate", ESCALATION);
      board.worker.exit(task.id);
      await vi.waitFor(async () => expect((await questions(board)).some(isFailedTeardown)).toBe(true), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
    } finally {
      gitHook.stageFailure = undefined;
    }
    const { id } = await answerFirstOption(board, isFailedTeardown);
    return { tasks: [task.id, id], said: [] };
  },
  // ADR 0357 決定2: 門の git が上限に当たれば session を回収し、failure question が続く解放のことを言う
  "the completion gate's git hit the time limit": async () => {
    const { board, task, checkout } = await running("hidden-gate-timeout");
    rmSync(join(checkout, ".gitignore"), { force: true });
    execFileSync("mkfifo", [join(checkout, ".gitignore")]);
    gitLimit.ms = 1000;
    await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
    await settle(board);
    expect(await kindsOf(board, task.id)).toContain("task_checkout_held");
    return { tasks: [task.id, ...listChildren(board.db, task.id).map(({ id }) => id)], said: [] };
  },
  // ADR 0359 決定5: 完了の後に checkout が読めなければ観測を残して解放する
  "a completed task's checkout cannot be read at its release": async () => {
    const { board, task, checkout } = await running("hidden-completed-unreadable");
    commitWork(checkout, "task.txt", "task\n");
    board.containers.hold(task.id);
    await callAsTask(board, task.id, "complete_task", WORK_COMPLETION);
    rmSync(join(checkout, ".git"), { recursive: true });
    board.containers.fireEmpty(String(sessionId(board.db, task.id)));
    await settle(board);
    expect(await kindsOf(board, task.id)).toContain("task_checkout_written_after_completion");
    return { tasks: [task.id], said: [] };
  },
  // ADR 0361 決定1 / ADR 0426 決定3 / ADR 0276: root は実環境を、監査は面接室を読む checkout を持ち、受験者は自分の checkout で走る
  "an Interview root poses and the examinee runs": async () => {
    const { board, root, examinee } = await examineeRunning("hidden-interview");
    const audit = listChildren(board.db, root.id).find((child) => child.type === "review")!;
    const opened = (await Promise.all([root.id, audit.id].map(async (id) => (await api(board.baseUrl, "GET", `/api/tasks/${id}/events`)).json)))
      .flat()
      .flatMap(({ payload }: { payload: any }) => (payload.kind === "task_checkout_opened" ? [payload] : []));
    expect(opened.some((payload) => payload.real_environment) && opened.some((payload) => payload.reads?.length)).toBe(true);
    // 面接室の在り処は今どおり人間に出る —— task の詳細にも、events の応答と管理 MCP の event にも
    const room = realpathSync(join(board.dir, "workspaces", root.id));
    expect((await api(board.baseUrl, "GET", `/api/tasks/${root.id}`)).json.interview_room).toBe(room);
    const roomOpened = (events: any[]) => events.find((event) => event.kind === "interview_room_opened")?.payload.path;
    expect(roomOpened((await api(board.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json)).toBe(room);
    const [read] = (await readThroughAdminMcp(board, [["get_task", { task_id: root.id }]])) as Array<Array<{ payload: { events: unknown[] } }>>;
    expect(roomOpened(read!.flatMap(({ payload }) => payload.events))).toBe(room);
    return { tasks: [root.id, audit.id, examinee], said: [] };
  },
  // ADR 0485 決定1・2: 決着した受験者もほかの task と同じ出口を通る —— cancel された受験者の作業を取り置けなければ、盤面が checkout を持つ
  "the board holds the task checkout of a cancelled examinee": async () => {
    const { board, root, examinee } = await examineeRunning("hidden-examinee-held");
    const checkout = checkoutOf(board.db, examinee);
    rmSync(join(checkout, ".git"), { recursive: true });
    leaveUntreeablePath(checkout);
    await callAsTask(board, examinee, "escalate", ESCALATION);
    expect((await api(board.baseUrl, "POST", `/api/tasks/${root.id}/cancel`, {})).status).toBe(200);
    board.worker.exit(examinee);
    await settle(board);
    expect(getTask(board.db, examinee)!.status).toBe("cancelled");
    expect(await kindsOf(board, examinee)).toContain("task_checkout_held");
    const kept = listChildren(board.db, examinee).find((child) => child.question_kept_pickup !== null)!;
    const said = [await answer(board, kept.id, "redo_set_aside"), await answer(board, kept.id, "acknowledge")];
    return { tasks: [root.id, examinee, ...listChildren(board.db, examinee).map(({ id }) => id)], said };
  },
  // ADR 0485 決定1: 門の無い完了が運ぶ WIP は作業 —— 読めない checkout は観測で済ませず worktree を取り置き、question が立つ
  "a completion without a gate is released with its .git removed": async () => {
    const board = (t = await bootTidepool({ workspace: await makeWorkspace("hidden-gateless") }));
    const { root, place } = await completedInterviewRoot(board.db, "hidden-gateless-interview", board.clock.now());
    writeFileSync(join(place.path, "wip.txt"), "in progress\n");
    rmSync(join(place.path, ".git"), { recursive: true });
    releaseWorkspace(board.db, place, root, board.clock.now(), false, undefined, undefined, true);
    expect(await kindsOf(board, root.id)).toContain("task_checkout_beyond_branch_kept");
    return { tasks: [root.id, ...listChildren(board.db, root.id).map(({ id }) => id)], said: [] };
  },
};

/** 場面の task の checkout の在り処: 区画 + key + pickup、読む checkout、実環境の checkout —— 記録の綴りと、区画の symlink を解かない綴りの両方。 */
function checkoutPaths(board: Tidepool, scene: Scene): string[] {
  const base = join(board.dir, "area");
  const realBase = board.area.path;
  const recorded = scene.tasks.flatMap((id) =>
    listEvents(board.db, id).flatMap(({ payload }) =>
      payload.kind === "task_checkout_opened" ? [payload.path, ...(payload.reads ?? []).map((read) => read.path), ...(payload.real_environment ? [payload.real_environment.path] : [])] : [],
    ),
  );
  return [...recorded, ...recorded.filter((path) => path.startsWith(`${realBase}/`)).map((path) => base + path.slice(realBase.length)), ...(scene.hidden ?? [])];
}

it.each(Object.keys(SCENES))("%s: no human surface shows the scene's task checkout location (ADR 0485 決定3)", async (name) => {
  const scene = await SCENES[name]!();
  const needles = checkoutPaths(t!, scene);
  expect(needles.length).toBeGreaterThan(0);

  for (const [surface, read] of Object.entries(SURFACES)) {
    const text = JSON.stringify(await read(t!, scene));
    for (const needle of needles) expect(text, `${surface} shows ${needle}`).not.toContain(needle);
  }
});

// ADR 0485 決定3: 作業台の在り処は今どおり人間に出る —— task の詳細と管理 MCP の get_task に
it("a human's workbench location stays on the human surfaces", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("workbench-stays-visible") });
  const human = (await api(t.baseUrl, "POST", "/api/tasks", { type: "work", title: "by hand", purpose: "p", completion_criteria: "c", assignee: "human" })).json;
  const workbench = (await api(t.baseUrl, "POST", `/api/tasks/${human.id}/start-work`, {})).json.path;

  expect((await api(t.baseUrl, "GET", `/api/tasks/${human.id}`)).json.workbench).toBe(workbench);
  const [read] = (await readThroughAdminMcp(t, [["get_task", { task_id: human.id }]])) as Array<Array<{ payload: { workbench: string } }>>;
  expect(read![0]!.payload.workbench).toBe(workbench);
});
