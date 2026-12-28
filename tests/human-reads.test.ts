import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { enumerateHostSkills } from "../src/claude-worker.js";
import { type Db, openDb } from "../src/db.js";
import { advanceLogCursor, appendEvent } from "../src/events.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import type { Issue } from "../src/github.js";
import { questionAnnotations, readBoard, readDecisionLog, readQueue, readTask, type TaskReadDeps } from "../src/human-reads.js";
import { completeThroughHumanDoor } from "../src/human-verbs.js";
import { IssueContentCache } from "../src/issue-view.js";
import { registerQuarantine, registerResourceStop, workspaceContainmentValue } from "../src/quarantine.js";
import { workspaceEntryAt } from "../src/registry.js";
import { loadRegistryOrStop, RegistryUnreadableError } from "../src/registry-unreadable.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { expandIssue, getTask, listBoard, logDecision, presentTask, type RegisterTaskInput, raiseIssueVersionQuestion, registerTask, type Task } from "../src/tasks.js";
import { markTeardown } from "../src/teardown.js";
import { reportProviderUsage } from "../src/throttle.js";
import { RECLAIM_TIMEOUT } from "../src/watchdog.js";
import { resolveExecutionWorkspace } from "../src/workspace.js";
import { FakeClock, FakeContainerRuntime, recordingSpawn } from "./fakes.js";
import { api, attachChild, bootTidepool, completeOnTaskBranch, decomposeTaskViaWorker, failureQuestion, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, holdChildren, interviewExaminee, makeWorkspace, managementMcpClient, QUIET_EXIT, queueChild, readFollowingNext, recordTaskBranchCreated, type Tidepool } from "./harness.js";
import { recordPrOpenedOutsideConvergence } from "./landing-fixture.js";
import { bootWithDefaults, elsewhere, issueBacked, ROW_STOPPED_BY } from "./pickup-input-fixture.js";
import { breakRegistry, makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0525 決定1: 人間面の読みは1か所が全部の欄を組み、口は返さない欄だけを宣言する。
// どの行にどの欄が付くかは domain の seam で、2つの口の差が宣言した欄だけであることは server の境界で言う(ADR 0107 決定3)。

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const at = new Date("2026-12-24T00:00:00.000Z");
const REFUSALS = { command: { refused: [{ subject: "gh issue view 5105", count: 1 }], unobserved: false } };

/** setup: worker の session が許可リストに拒まれた work。 */
function refusedWork(db: Db): Task {
  const task = registerTask(db, { type: "work", title: "parser", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  appendEvent(db, {
    taskId: task.id, actorId: "deckhand", origin: "board", at,
    payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: 0, output_closed: true, usage: null, allowlist_refusals: { command: [{ subject: "gh issue view 5105" }] } },
  });
  return task;
}

/** setup: 完了の門が止めた形の、task が通していない完了報告。 */
const reported = (db: Db, task: Task) =>
  appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "worker", at, payload: { kind: "completion_reported", completion_report: "first try", tree_context: null } });

const decided = (db: Db, task: Task, actorId = "deckhand") => logDecision(db, task, "kept the grammar LL(1)", actorId, at, actorId === HUMAN_ACTOR_ID ? "webui" : "worker");

const rows = (db: Db) => readDecisionLog(db, undefined, {}).entries;

it("判断ログの行は、未読カーソルが指す行までは未読でなく、その先の行が未読になる。人間が書いた行は先にあっても未読でない(ADR 0065 決定6)", () => {
  const db = openDb(":memory:");
  const task = refusedWork(db);
  const [last, next, own] = [decided(db, task), decided(db, task), decided(db, task, HUMAN_ACTOR_ID)];
  advanceLogCursor(db, last);

  expect(rows(db).map((e) => [e.id, e.unread])).toEqual([[last, false], [next, true], [own, false]]);
});

it("通した完了の印は、task ごとに、完了した task の最後の完了報告の行だけに付く(ADR 0466 決定6)", () => {
  const db = openDb(":memory:");
  const [reworked, other, stopped] = [refusedWork(db), refusedWork(db), refusedWork(db)];
  reported(db, reworked);
  completeOnTaskBranch(db, reworked, "deckhand", at);
  completeOnTaskBranch(db, other, "deckhand", at);
  reported(db, stopped);

  expect(rows(db).map((e) => [e.task_id, e.passed_completion])).toEqual([[reworked.id, false], [reworked.id, true], [other.id, true], [stopped.id, false]]);
});

it("許可リストの拒否は、通した完了かどうかによらず、task の完了報告の行の全部に載る(ADR 0490 決定5)", () => {
  const db = openDb(":memory:");
  const task = refusedWork(db);
  reported(db, task);
  completeOnTaskBranch(db, task, "deckhand", at);

  expect(rows(db).map((e) => e.allowlist_refusals)).toEqual([REFUSALS, REFUSALS]);
});

/** 人間面の読みが元の行に足した欄。 */
const added = (row: object, base: object) => Object.entries(row).filter(([field, value]) => !(field in base) && value !== undefined).map(([field]) => field).sort();

it("一覧の行が盤面の行に足すのは、question なら question の注釈の全部、それ以外なら着地の状態と PR が動いていない理由と直接の cancel が倒す根と捨てる成果だけ", () => {
  const db = openDb(":memory:");
  const question = failureQuestion(db, refusedWork(db).id, at);
  const base = new Map(listBoard(db).map((row) => [row.id, row]));

  const [work, asked] = readBoard({ db }, { nonQuestion: {} }).map((row) => added(row, base.get(row.id)!));

  expect(work).toEqual(["discards", "falling_roots", "landing_state", "landing_wait"]);
  expect(asked).toEqual(Object.keys(questionAnnotations(db, question)).sort());
});

const reads = (db: Db) => ({ clock: new FakeClock(), issueContent: new IssueContentCache(db), queueFailuresJson: () => ({}), taskExecutionCandidates: implicitTaskExecutionCandidates(db) });
const single = (deps: Omit<TaskReadDeps, keyof ReturnType<typeof reads>>, task: { id: string }) => readTask({ ...reads(deps.db), ...deps }, getTask(deps.db, task.id)!, {});

it("task 1件の読みは、停止と置いた根と GitHub の verb で書いたものをどの行にも、着地の状態と PR が動いていない理由とまだ着地していないかと直接の cancel が倒す根と捨てる成果を question でない行に、面接室と出題の head を Interview の root に、作業台をタスクブランチを持つ work に、完了が照らされる木の文脈の欄を人間担当の task に足す", async () => {
  const db = openDb(":memory:");
  const work = refusedWork(db);
  const question = failureQuestion(db, work.id, at);
  const byHand = registerTask(db, { type: "work", title: "by hand", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  const started = registerTask(db, { type: "work", title: "started by hand", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, started.id);
  interviewExaminee(db, at);
  const interview = listBoard(db).find((row) => row.type === "interview")!;
  const fields = async (task: { id: string }) => added(await single({ db, workspacesDir: "/dev/null/workspaces" }, task), presentTask(db, task));

  const notQuestion = ["discards", "falling_roots", "github_writes", "human_stops", "landing_state", "landing_wait", "placed_roots", "yet_to_land"];
  expect(await fields(work)).toEqual(notQuestion);
  expect(await fields(question)).toEqual([...Object.keys(questionAnnotations(db, question)), "github_writes", "human_stops", "placed_roots"].sort());
  expect(await fields(byHand)).toEqual([...notQuestion, "tree_context_fields"].sort());
  expect(await fields(started)).toEqual([...notQuestion, "tree_context_fields", "workbench"].sort());
  expect(await fields(interview)).toEqual([...notQuestion, "interview_room", "posed_head"].sort());
});

it("人間担当の task の読みは、registry が読めなくても、書き始めに記録した commit が clone に無くても答え、木の文脈の欄は null になる。タスクブランチの無い task は完了できる", async () => {
  const db = openDb(":memory:");
  const registryDir = await makeRegistry();
  const deps = {
    db,
    pollNow: () => {},
    resolveWorkspace: (name: string | null) => resolveExecutionWorkspace(loadRegistryOrStop(db, { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME }, new FakeClock()), "tidepool", name, "/dev/null/workspaces"),
    workspaceEntryAt: (commit: string, name: string) => workspaceEntryAt(registryDir, commit, name),
  };
  const byHand = () => registerTask(db, { type: "work", title: "by hand", purpose: "p", completion_criteria: "c", workspace: "tidepool", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  const [fresh, started] = [byHand(), byHand()];
  appendEvent(db, { taskId: started.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at, payload: { kind: "task_work_started", registry_commit: "0".repeat(40) } });
  const fields = async (task: Task) => (await single(deps, task)).tree_context_fields;

  expect(await fields(fresh)).toHaveLength(7);
  expect(await fields(started)).toBeNull();
  breakRegistry(registryDir);
  expect(await fields(fresh)).toBeNull();
  expect(await completeThroughHumanDoor(deps, fresh.id, {}, () => at, "webui")).toMatchObject({ ok: true, value: { status: "done" } });
});

it("塞ぐ根は、保存された status が todo で人間担当でない行の一覧に、キューでも詳細でも載る —— 自分の子を待つ blocked の行と、祖先の question を待つ held の行にも載り、その status は変わらない", async () => {
  const db = openDb(":memory:");
  const workspace = await makeWorkspace("reef");
  const root = refusedWork(db);
  const child = (title: string, more: Partial<RegisterTaskInput> = {}) =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", parent_id: root.id, ...more }, at, ...HUMAN_WEBUI);
  const [todo, waiting, asking, byHand, finished] = [child("todo"), child("waits for its own child"), child("asks the human"), child("by hand", { assignee: HUMAN_ACTOR_ID }), child("finished")];
  decomposeTaskViaWorker(db, waiting, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, "deckhand", at);
  completeOnTaskBranch(db, finished, "deckhand", at);
  recordPrOpenedOutsideConvergence(db, completeOnTaskBranch(db, root, "deckhand", at), 1, at);
  appendEvent(db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "landing_ended_pr_left", question_ids: [] }, at });

  const [held] = decomposeTaskViaWorker(db, asking, { reason: "split", children: [{ title: "held", purpose: "p", completion_criteria: "c" }] }, "deckhand", at);
  failureQuestion(db, asking.id, at);
  const shown = [todo, waiting, held!, byHand, finished];

  const { tasks } = await readQueue({ db, workspace, ...reads(db) }, {});
  const inQueue = shown.map((task) => tasks.find(({ id }) => id === task.id));
  const details = await Promise.all(shown.map((task) => single({ db, workspace }, task)));

  const waiting_on = [{ kind: "root", reason: "landing_ended", task_id: root.id, pr_number: 1 }];
  expect(inQueue.map((row) => row && [row.status, row.waiting_on])).toEqual([["skipped", waiting_on], ["blocked", waiting_on], ["held", waiting_on], undefined, ["done", undefined]]);
  expect(details.map((row) => [row.status, row.waiting_on])).toEqual([["todo", waiting_on], ["blocked", waiting_on], ["held", waiting_on], ["todo", undefined], ["done", undefined]]);
});

it("read_decision_log の行は GET /api/log の同じ行から宣言した欄だけを除いたもので、どちらの口も盤面に書かない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("reef") });
  const task = refusedWork(t.db);
  advanceLogCursor(t.db, reported(t.db, task));
  completeOnTaskBranch(t.db, task, "deckhand", at);
  decided(t.db, task);
  decided(t.db, task, HUMAN_ACTOR_ID);
  const client = await managementMcpClient(t.baseUrl);
  try {
    // 未読カーソルも Displayed も書けない盤面で読む
    t.db.pragma("query_only = ON");
    const http = (await api(t.baseUrl, "GET", "/api/log")).json;
    const [mcp] = (await readFollowingNext(client, "read_decision_log")).map(({ payload }) => payload);

    const mcpRows = new Map<number, any>(mcp.entries.map((e: any) => [e.id, e]));
    expect([http.entries.length, mcpRows.size]).toEqual([4, 4]);
    for (const row of http.entries) {
      const mcpRow = mcpRows.get(row.id);
      const missing = Object.keys(row).filter((field) => !(field in mcpRow));
      expect(missing.sort()).toEqual(["allowlist_refusals", "passed_completion", "unread"]);
      expect(mcpRow).toEqual(Object.fromEntries(Object.entries(row).filter(([field]) => !missing.includes(field))));
    }
    expect(mcp.cursor).toBe(http.cursor);
  } finally {
    await client.close();
  }
});

/** setup: 今 pickup を待たせている事実が1つも無い盤面の、queue の読みの依存。 */
const quiet = (db: Db): Parameters<typeof readQueue>[0] => ({ db, ...reads(db), reclaim: { pendingReclaim: () => undefined } });

it.each<[string, (db: Db) => Partial<Parameters<typeof readQueue>[0]> | void]>([
  ["teardown", (db) => markTeardown(db, refusedWork(db).id, at)],
  ["pendingReclaim", () => ({ reclaim: { pendingReclaim: () => "the container for task 42" } })],
  ["lastPollFailure", () => ({ queueFailuresJson: () => ({ lastPollFailure: { at: at.toISOString(), message: "broken" } }) })],
  ["lastIssueExpansionFailure", () => ({ queueFailuresJson: () => ({ lastIssueExpansionFailure: { at: at.toISOString(), message: "down", taskId: "42" } }) })],
  ["providerUsage", (db) => void reportProviderUsage(db, { provider: "openai", status: "observed", plan: null, cliVersion: null, observedAt: at, windows: [] })],
])("queue の枠の %s は、その事実があるときだけ載る。停止の列挙は空でも載る", async (field, occur) => {
  const db = openDb(":memory:");
  const frame = async (deps = {}) => Object.keys(await readQueue({ ...quiet(db), ...deps }, {})).filter((key) => key !== "tasks");
  expect(await frame()).toEqual(["halts"]);

  expect(await frame(occur(db) ?? {})).toEqual(["halts", field]);
});

it("行の読みが registry を読めずに立てた盤面全体の停止は、その同じ読みの停止の列挙に載る", async () => {
  const db = openDb(":memory:");
  const root = refusedWork(db);
  registerTask(db, { type: "work", title: "repair", purpose: "p", completion_criteria: "c", parent_id: root.id }, at, ...HUMAN_WEBUI);
  recordPrOpenedOutsideConvergence(db, completeOnTaskBranch(db, root, "deckhand", at), 1, at);
  appendEvent(db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at, payload: { kind: "landing_ended_pr_left", question_ids: [] } });
  const resolveWorkspace = () => {
    throw new RegistryUnreadableError(registerResourceStop(db, "registryUnreadable", null, "the registry is broken", at), { cause: new Error("broken") });
  };

  expect((await readQueue({ ...quiet(db), resolveWorkspace }, {})).halts).toEqual([{ kind: "registryUnreadable" }]);
});

// ADR 0259 決定1 / ADR 0368 決定4: 組の停止が数える場所の名前は、workspace を名指さない行では既定の workspace
it("既定の workspace と Harness の組の停止は、workspace を名指さない行を skipped に見せる", async () => {
  const db = openDb(":memory:");
  const unnamed = refusedWork(db);
  const deps = { ...quiet(db), workspace: { name: "reef", path: "/reef" } };
  const status = async () => (await readQueue(deps, {})).tasks.find(({ id }) => id === unnamed.id)?.status;
  expect(await status()).toBe("todo");

  registerQuarantine(db, "workspaceContainment", workspaceContainmentValue("claude-code", "reef"), "unsafe settings", at);
  expect(await status()).toBe("skipped");
});

// ADR 0530 決定1: 閉じているかは保存せず、読むたびに今の時刻から導く
it("閉じた窓の記録で skipped の行は、時計が窓の再開時刻を過ぎれば todo に戻る", async () => {
  const db = openDb(":memory:");
  const waiting = refusedWork(db);
  const clock = new FakeClock();
  const resetsAt = new Date(clock.now().getTime() + HOUR);
  reportProviderUsage(db, {
    provider: "anthropic", status: "observed", plan: null, cliVersion: null, observedAt: clock.now(),
    windows: [{ window: "session", model: null, usedPercent: 100, durationMs: 5 * HOUR, resetsAt }],
  });
  const deps = { ...quiet(db), clock };
  const status = async () => (await readQueue(deps, {})).tasks.find(({ id }) => id === waiting.id)?.status;
  expect(await status()).toBe("skipped");

  await clock.advance(HOUR);
  expect(await status()).toBe("todo");
});

/** setup: 枠の欄の全部と、pickup の入力ごとの飛ばされる行を同時に持つ盤面。 */
async function stalledQueue(): Promise<Tidepool> {
  const recorder = recordingSpawn();
  const runtime = new FakeContainerRuntime(recorder.spawn);
  let registryBroken = false;
  const board = await bootWithDefaults({
    containerRuntime: runtime,
    hostSkills: enumerateHostSkills,
    harnessContainment: async () => ({ available: true }),
    taskExecutionCandidates: (task, leaveOut) => {
      if (registryBroken) throw new Error("registry is broken");
      return task.assignee === "no-entry" ? executionSettingsFor(t!.db, { provider: ["moonshot"] }, task, leaveOut) : implicitTaskExecutionCandidates(t!.db)(task, leaveOut);
    },
  });
  t = board.t;
  const now = () => t!.clock.now();
  vi.spyOn(console, "error").mockImplementation(() => {});

  // issue 展開の失敗(と、その前の使用量の観測)、続けて poll の失敗
  const { "GitHub が読めない": gitHubUnreadable, ...otherStops } = ROW_STOPPED_BY;
  const unreadable = await gitHubUnreadable(t, board.issue_repo);
  registryBroken = true;
  await t.clock.advance(HOUR);
  registryBroken = false;

  // 回収 timeout まで空にならない Board call の容器
  const skills = api(t.baseUrl, "GET", "/api/skills");
  await vi.waitFor(() => expect(recorder.calls).toHaveLength(1));
  runtime.hold(runtime.created[0]!);
  recorder.processes[0]!.stdout.write(`${JSON.stringify({ type: "system", subtype: "init", skills: [] })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  recorder.emitExit(0, null);
  await skills;
  await t.clock.advance(RECLAIM_TIMEOUT);

  for (const stop of Object.values(otherStops)) await stop(t, board.issue_repo);
  elsewhere(t, "no entry", { assignee: "no-entry", tier: "frontier" });
  elsewhere(t, "runnable");
  const asked = elsewhere(t, "asks the human");
  queueChild(t, "held by the question", asked.id);
  holdChildren(t, asked.id);
  const issue: Issue = { title: "t", body: "b", author: "stranger", editor: "stranger", lastEditedAt: "2026-12-02T00:00:00Z", comments: [], roles: { stranger: "read" } };
  const settled = issueBacked(t, 50, board.issue_repo);
  attachChild(t, settled.id, "waits for the approval", "deckhand");
  raiseIssueVersionQuestion(t.db, settled, issue, expandIssue(t.db, issue, { issueRepo: board.issue_repo, number: 50 }, settled.id), now());
  markTeardown(t.db, unreadable.id, now());
  return t;
}

it("list_queue は GET /api/queue と同じ枠と行を返し、差は宣言した providerUsage だけである", async () => {
  t = await stalledQueue();
  const http = (await api(t.baseUrl, "GET", "/api/queue")).json;
  const client = await managementMcpClient(t.baseUrl);
  try {
    const responses = (await readFollowingNext(client, "list_queue")).map(({ payload }) => payload);
    const { next: _next, remaining: _remaining, ...mcp } = { ...responses[0], tasks: responses.flatMap(({ tasks }) => tasks) };

    // 比べる盤面が欄と理由を持つこと: 行は、当たる入力の全部を並べる
    expect(Object.keys(http).sort()).toEqual(["halts", "lastIssueExpansionFailure", "lastPollFailure", "pendingReclaim", "providerUsage", "tasks", "teardown"]);
    expect(http.halts).toHaveLength(1);
    expect(Object.fromEntries(http.tasks.map((row: any) => [row.title, [row.status, ...["awaiting_issue_version"].filter((field) => row[field]), ...(row.waiting_on ?? []).map(({ kind }: any) => kind)]]))).toEqual({
      "#49": ["skipped", "github"],
      "#51": ["skipped", "github", "issue", "issue"],
      "#52": ["blocked", "issue"],
      "below a waiting issue": ["skipped", "github", "issue"],
      "names no workspace": ["skipped", "question"],
      "names no agent": ["skipped", "question"],
      "names no reviewer": ["skipped", "question"],
      "names no interviewer": ["skipped", "question", "question"],
      "landing ended": ["done"],
      "repairs under it": ["skipped", "root"],
      "review: landing ended": ["skipped", "question", "root"],
      "no entry": ["skipped", "execution"],
      runnable: ["todo"],
      "asks the human": ["blocked"],
      "held by the question": ["held"],
      "#50": ["blocked"],
      "waits for the approval": ["held", "awaiting_issue_version"],
    });

    const missing = Object.keys(http).filter((field) => !(field in mcp));
    expect(missing).toEqual(["providerUsage"]);
    const tasks = http.tasks.map(({ issue_live_state: _state, issue_texts: _texts, issue_reference: _reference, ...row }: any) => row);
    expect(mcp).toEqual(Object.fromEntries(Object.entries({ ...http, tasks }).filter(([field]) => !missing.includes(field))));
  } finally {
    await client.close();
  }
});

it("GET /api/pause は、GET /api/queue と同じ枠から2つの失敗の欄を除いたものと spendDown・humanShares を返す", async () => {
  t = await stalledQueue();
  const { tasks: _tasks, lastPollFailure, lastIssueExpansionFailure, ...frame } = (await api(t.baseUrl, "GET", "/api/queue")).json;
  expect([lastPollFailure, lastIssueExpansionFailure]).not.toContain(undefined);

  expect((await api(t.baseUrl, "GET", "/api/pause")).json).toEqual({ ...frame, spendDown: expect.anything(), humanShares: expect.anything() });
});
