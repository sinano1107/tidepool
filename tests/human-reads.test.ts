import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { advanceLogCursor, appendEvent } from "../src/events.js";
import { readBoard, readDecisionLog, readTask, type TaskReadDeps } from "../src/human-reads.js";
import { questionAnnotations } from "../src/memory.js";
import { getTask, listBoard, logDecision, presentTask, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
import { api, bootTidepool, completeOnTaskBranch, decomposeTaskViaWorker, failureQuestion, GIT_FIXTURE_TEST_TIMEOUT, HUMAN_WEBUI, interviewExaminee, makeWorkspace, managementMcpClient, QUIET_EXIT, readFollowingNext, recordTaskBranchCreated, type Tidepool } from "./harness.js";
import { recordPrOpenedOutsideConvergence } from "./landing-fixture.js";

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

it("一覧の行が盤面の行に足すのは、question なら question の注釈の全部、それ以外なら着地の状態と直接の cancel が捨てる成果だけ", () => {
  const db = openDb(":memory:");
  const question = failureQuestion(db, refusedWork(db).id, at);
  const base = new Map(listBoard(db).map((row) => [row.id, row]));

  const [work, asked] = readBoard({ db }, { nonQuestion: {} }).map((row) => added(row, base.get(row.id)!));

  expect(work).toEqual(["discards", "landing_state"]);
  expect(asked).toEqual(Object.keys(questionAnnotations(db, question)).sort());
});

const single = (deps: TaskReadDeps, task: { id: string }) => readTask(deps, getTask(deps.db, task.id)!, {});

it("task 1件の読みは、停止と置いた根をどの行にも、着地の状態と直接の cancel が捨てる成果を question でない行に、面接室と出題の head を Interview の root に、作業台をタスクブランチを持つ work に足す", () => {
  const db = openDb(":memory:");
  const work = refusedWork(db);
  const question = failureQuestion(db, work.id, at);
  const byHand = registerTask(db, { type: "work", title: "by hand", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  const started = registerTask(db, { type: "work", title: "started by hand", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, started.id);
  interviewExaminee(db, at);
  const interview = listBoard(db).find((row) => row.type === "interview")!;
  const fields = (task: { id: string }) => added(single({ db, workspacesDir: "/dev/null/workspaces" }, task), presentTask(db, task));

  const notQuestion = ["discards", "human_stops", "landing_state", "placed_roots"];
  expect(fields(work)).toEqual(notQuestion);
  expect(fields(question)).toEqual([...Object.keys(questionAnnotations(db, question)), "human_stops", "placed_roots"].sort());
  expect(fields(byHand)).toEqual(notQuestion);
  expect(fields(started)).toEqual([...notQuestion, "workbench"]);
  expect(fields(interview)).toEqual([...notQuestion, "interview_room", "posed_head"].sort());
});

it("塞ぐ根は、保存された status が todo で人間担当でない行に載る —— 盤面には blocked と見える、自分の子を待つ行にも載る", async () => {
  const db = openDb(":memory:");
  const workspace = await makeWorkspace("reef");
  const root = refusedWork(db);
  const child = (title: string, more: Partial<RegisterTaskInput> = {}) =>
    registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", parent_id: root.id, ...more }, at, ...HUMAN_WEBUI);
  const [todo, waiting, byHand, finished] = [child("todo"), child("waits for its own child"), child("by hand", { assignee: HUMAN_ACTOR_ID }), child("finished")];
  decomposeTaskViaWorker(db, waiting, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, "deckhand", at);
  completeOnTaskBranch(db, finished, "deckhand", at);
  recordPrOpenedOutsideConvergence(db, completeOnTaskBranch(db, root, "deckhand", at), 1, at);
  appendEvent(db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "landing_ended_pr_left", question_ids: [] }, at });

  const rows = [todo, waiting, byHand, finished].map((task) => single({ db, workspace }, task));

  expect(rows.map((row) => [row.status, row.blocking_root?.task_id])).toEqual([["todo", root.id], ["blocked", root.id], ["todo", undefined], ["done", undefined]]);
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
