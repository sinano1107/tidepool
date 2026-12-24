import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { advanceLogCursor, appendEvent } from "../src/events.js";
import { readDecisionLog } from "../src/human-reads.js";
import { logDecision, registerTask, type Task } from "../src/tasks.js";
import { api, bootTidepool, completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, HUMAN_WEBUI, makeWorkspace, managementMcpClient, QUIET_EXIT, readFollowingNext, type Tidepool } from "./harness.js";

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
