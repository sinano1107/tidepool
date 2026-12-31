import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { savePushSubscription } from "../src/push.js";
import { registerTask } from "../src/tasks.js";
import { quarantineWorkspace } from "../src/workspace.js";
import {
  api,
  bootTidepool,
  commitWork,
  completeOnTaskBranch,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  holdChildren,
  makeIssueWorkspace,
  makeWorkspace,
  mcpClient,
  quarantineTestAgent,
  questions,
  queueChild,
  queueWork,
  seedTaskBranch,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";
import { bootWithDefaults, elsewhere, issueBacked, ROW_STOPPED_BY } from "./pickup-input-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

function queueIds(list: any[]): string[] {
  // "work" only: a restart-time failure escalation (#9) can add its own
  // question task to the todo list, which isn't part of the work ordering
  // these tests are about
  return list.filter((x) => x.status === "todo" && x.type === "work").map((x) => x.id);
}

/** Park a filler task in the slot so reordering below never triggers a pickup:
 *  a queue-head change while the slot is free immediately executes the new head. */
async function occupySlot(t: Tidepool) {
  const filler = queueWork(t, "occupies the slot");
  await t.clock.advance(HOUR);
  return filler;
}

it("moving a task to the head (after: null) reorders the queue, surviving a restart", async () => {
  t = await bootTidepool();
  await occupySlot(t);
  const a = queueWork(t, "a");
  const b = queueWork(t, "b");
  const c = queueWork(t, "c");

  const res = await api(t.baseUrl, "POST", `/api/tasks/${c.id}/move`, { after: null });
  expect(res.status).toBe(200);

  expect(queueIds((await api(t.baseUrl, "GET", "/api/tasks")).json)).toEqual([c.id, a.id, b.id]);

  // the order is a fact on the board, not in the process: after a restart the
  // boot poll (ADR 0119 決定4) takes the moved head into the freed slot
  await t.stopServer();
  t = await bootTidepool({ dir: t.dir });
  await new Promise((resolve) => setImmediate(resolve));
  expect(t.worker.started.map((x) => x.id)).toEqual([c.id]);
  expect(queueIds((await api(t.baseUrl, "GET", "/api/tasks")).json)).toEqual([a.id, b.id]);
});

it("moving a task after another slots it between that task and its next neighbour", async () => {
  t = await bootTidepool();
  await occupySlot(t);
  const a = queueWork(t, "a");
  const b = queueWork(t, "b");
  const c = queueWork(t, "c");

  const res = await api(t.baseUrl, "POST", `/api/tasks/${c.id}/move`, { after: a.id });
  expect(res.status).toBe(200);

  expect(queueIds((await api(t.baseUrl, "GET", "/api/tasks")).json)).toEqual([a.id, c.id, b.id]);
});

it("a task registered after manual reordering still joins the queue tail", async () => {
  t = await bootTidepool();
  await occupySlot(t);
  const a = queueWork(t, "a");
  const b = queueWork(t, "b");
  await api(t.baseUrl, "POST", `/api/tasks/${b.id}/move`, { after: null });

  const c = queueWork(t, "c");

  expect(queueIds((await api(t.baseUrl, "GET", "/api/tasks")).json)).toEqual([b.id, a.id, c.id]);
});

it("a move is appended to the task's event log, attributed to the human worker", async () => {
  t = await bootTidepool();
  await occupySlot(t);
  queueWork(t, "a");
  const b = queueWork(t, "b");
  await api(t.baseUrl, "POST", `/api/tasks/${b.id}/move`, { after: null });

  const events = (await api(t.baseUrl, "GET", `/api/tasks/${b.id}/events`)).json;
  const moved = events.filter((e: any) => e.kind === "task_moved");
  expect(moved).toHaveLength(1);
  expect(moved[0].actor_id).toBe("human");
  expect(moved[0].payload).toEqual({ kind: "task_moved", after: null });
});

it("reordering is a human steering channel: no Worker MCP tool exposes it", async () => {
  t = await bootTidepool();
  const client = await mcpClient(t.mcpBaseUrl);
  const { tools } = await client.listTools();
  const names = tools.map((x) => x.name);
  expect(names).not.toContain("move_task");
  expect(names.filter((n) => /move|reorder|sort/.test(n))).toEqual([]);
  await client.close();
});

it("promoting a non-head task to the head reorders it without firing an immediate poll", async () => {
  t = await bootTidepool();
  queueWork(t, "a");
  const b = queueWork(t, "b");

  // slot is free, but promoting b is pure reordering — it wasn't already at
  // the head, so this isn't "run now" (issue #82 follow-up)
  await api(t.baseUrl, "POST", `/api/tasks/${b.id}/move`, { after: null });
  expect(t.worker.started).toEqual([]);

  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([b.id]);
});

it("a promoted task can then be run now once it is the head", async () => {
  t = await bootTidepool();
  queueWork(t, "a");
  const b = queueWork(t, "b");

  await api(t.baseUrl, "POST", `/api/tasks/${b.id}/move`, { after: null }); // promote only
  expect(t.worker.started).toEqual([]);

  await api(t.baseUrl, "POST", `/api/tasks/${b.id}/move`, { after: null }); // b is now head: run now
  expect(t.worker.started.map((x) => x.id)).toEqual([b.id]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${b.id}`)).json.status).toBe("in_progress");
});

it("a task under a blocked parent at the raw head is the pickable head: one ↑ runs it now", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "parent");
  const child = queueChild(t, "child", parent.id);

  // the raw todo head is the parent, but it has an unfinished child, so the
  // slot could never take it — the child is what a pickup would actually run
  const q = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.map((x: any) => [
    x.title,
    x.status,
  ]);
  expect(q).toEqual([
    ["parent", "blocked"],
    ["child", "todo"],
  ]);

  await api(t.baseUrl, "POST", `/api/tasks/${child.id}/move`, { after: null });
  expect(t.worker.started.map((x) => x.id)).toEqual([child.id]);
});

it("a held row at the raw head does not swallow the ↑ of the task below it", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "parent");
  const child = queueChild(t, "child", parent.id);
  holdChildren(t, parent.id);
  const other = queueWork(t, "other");

  // park the held child at the raw head — it is `todo` in the table (so the
  // old raw-head query saw it), but the unanswered question holds it out of
  // the slot
  await api(t.baseUrl, "POST", `/api/tasks/${child.id}/move`, { after: null });
  expect(t.worker.started).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${child.id}`)).json.status).toBe("held");

  await api(t.baseUrl, "POST", `/api/tasks/${other.id}/move`, { after: null });
  expect(t.worker.started.map((x) => x.id)).toEqual([other.id]);
});

it("a skipped row at the raw head does not swallow the ↑ of the task below it", async () => {
  // only the board's own workspace needs a real checkout — the stuck task's
  // "prod" is never picked up, so it exists as a name in workspace_state alone
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const stuck = queueWork(t, "stuck in prod", "prod");
  quarantineWorkspace(t.db, "prod", new Error("tree rule failed"), t.clock.now());
  const runnable = queueWork(t, "keeps flowing in sandbox", "sandbox");

  // the raw todo head is the quarantined-workspace task; the slot skips it
  const queue = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks;
  expect(queue.find((x: any) => x.id === stuck.id).status).toBe("skipped");

  await api(t.baseUrl, "POST", `/api/tasks/${runnable.id}/move`, { after: null });
  expect(t.worker.started.map((x) => x.id)).toEqual([runnable.id]);
});

it.each(Object.entries(ROW_STOPPED_BY))("%sで飛ばされる行が先頭にあっても、その下の行の1回の ↑ は run now になる", async (_input, stopRow) => {
  const board = await bootWithDefaults();
  t = board.t;
  const stopped = await stopRow(t, board.issue_repo);
  const runnable = elsewhere(t, "runnable");
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((x: any) => x.id === stopped.id).status).toBe("skipped");

  expect((await api(t.baseUrl, "POST", `/api/tasks/${runnable.id}/move`, { after: null })).json.poll_fired).toBe(true);
});

it("a root that waits for a dependency keeps its reason at the head and ↑ fires nothing and does not read GitHub, however long the wait: no question, no push", async () => {
  const board = await bootWithDefaults();
  t = board.t;
  savePushSubscription(t.db, { endpoint: "https://push.example/abc", p256dh: "k", auth: "a" });
  const waiting = issueBacked(t, 49, board.issue_repo);
  t.github.scriptWaitingOn(49, [{ kind: "issue", repo: "acme/widget", number: 1 }]);
  const row = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((x: any) => x.id === waiting.id);
  const shown = { status: "skipped", waiting_on: [{ kind: "issue", reason: "open", repo: "acme/widget", number: 1, task: null }] };

  expect(await row()).toMatchObject(shown);

  // ADR 0528 決定8: the head is judged from the answer the rows last showed —— an expired answer and a GitHub that hangs do not delay the move
  await t.clock.advance(30_000);
  const read = vi.spyOn(t.github, "waitingOn").mockReturnValue(new Promise(() => {}));
  for (const _press of ["promote", "run now"]) {
    expect((await api(t.baseUrl, "POST", `/api/tasks/${waiting.id}/move`, { after: null })).json.poll_fired).toBe(false);
  }
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
  expect(await row()).toMatchObject(shown);

  await t.clock.advance(72 * HOUR);
  expect(await row()).toMatchObject(shown);
  expect(await questions(t)).toEqual([]);
  expect(t.push.sent).toEqual([]);
});

it("届いていない成果を待つ行の ↑ は、行が理由を言うまま poll を撃たない。その下の走れる行は1回の ↑ で走り、待っていた行は成果が届けば拾われる", async () => {
  const { workspace } = await makeIssueWorkspace("reef");
  t = await bootTidepool({ workspace });
  const parent = queueWork(t, "parent", "reef");
  seedTaskBranch(t.db, workspace, parent.id);
  const child = queueChild(t, "child", parent.id);
  seedTaskBranch(t.db, workspace, child.id, `task/${parent.id}`);
  git(workspace.path, "checkout", "--quiet", `task/${child.id}`);
  commitWork(workspace.path, "part.txt", "part\n");
  git(workspace.path, "checkout", "--quiet", "main");
  completeOnTaskBranch(t.db, child, "deckhand", t.clock.now());
  const runnable = queueWork(t, "runnable", "reef");
  const row = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((x: any) => x.id === parent.id);
  const up = async (id: string) => (await api(t.baseUrl, "POST", `/api/tasks/${id}/move`, { after: null })).json.poll_fired;

  for (const _press of ["promote", "run now"]) expect(await up(parent.id)).toBe(false);
  expect(await row()).toMatchObject({ status: "skipped", waiting_on: [{ kind: "undelivered", task_id: child.id }] });
  expect(t.worker.started).toEqual([]);

  // poll の前の収束が成果を運ぶ
  expect(await up(runnable.id)).toBe(true);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([runnable.id]));
  expect(await row()).toMatchObject({ status: "todo" });
  expect(await row()).not.toHaveProperty("waiting_on");
  await up(parent.id);
  await completeViaMcp(t, runnable.id);
  t.worker.exit(runnable.id);
  await vi.waitFor(() => expect(t.worker.started.map(({ id }) => id)).toEqual([runnable.id, parent.id]));
});

it("↑ on a waiting root whose lineage is not at the pickable head only reorders; the second ↑ runs its child (ADR 0524 決定5)", async () => {
  t = await bootTidepool();
  queueWork(t, "other");
  const parent = queueWork(t, "parent");
  const child = queueChild(t, "child", parent.id);

  const first = await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/move`, { after: null });
  expect(first.json.poll_fired).toBe(false);
  expect(t.worker.started).toEqual([]);

  const second = await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/move`, { after: null });
  expect(second.json).toMatchObject({ id: parent.id, poll_fired: true });
  expect(t.worker.started.map((x) => x.id)).toEqual([child.id]);
});

it("↑ on a runnable parent behind its attached RCA only reorders, as the pickable head changes; the second ↑ runs the parent (ADR 0524 決定5)", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "parent");
  const rca = registerTask(t.db, { type: "review", title: "rca", purpose: "why", completion_criteria: "done", parent_id: parent.id }, t.clock.now(), BOARD_ACTOR_ID, "board");
  await api(t.baseUrl, "POST", `/api/tasks/${rca.id}/move`, { after: null });

  const first = await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/move`, { after: null });
  expect(first.json.poll_fired).toBe(false);
  expect(t.worker.started).toEqual([]);

  const second = await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/move`, { after: null });
  expect(second.json.poll_fired).toBe(true);
  expect(t.worker.started.map((x) => x.id)).toEqual([parent.id]);
});

it("moving a waiting root right after its own child fires nothing, though the child is the pickable head", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "parent");
  const child = queueChild(t, "child", parent.id);

  const res = await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/move`, { after: child.id });
  expect(res.json.poll_fired).toBe(false);
  expect(t.worker.started).toEqual([]);
});

it("with no pickable candidate at all, ↑ fires nothing — there is nothing to match", async () => {
  t = await bootTidepool();
  const parent = queueWork(t, "parent");
  const child = queueChild(t, "child", parent.id);
  holdChildren(t, parent.id);

  // every row is out of the slot: the parent is blocked, its only child held
  await api(t.baseUrl, "POST", `/api/tasks/${child.id}/move`, { after: null });
  await api(t.baseUrl, "POST", `/api/tasks/${child.id}/move`, { after: null });
  expect(t.worker.started).toEqual([]);
});

it("a reorder that leaves the queue head unchanged does not fire an immediate poll", async () => {
  t = await bootTidepool();
  const a = queueWork(t, "a");
  queueWork(t, "b");
  const c = queueWork(t, "c");

  // a stays at the head: no human said "run now", so the slot stays idle
  await api(t.baseUrl, "POST", `/api/tasks/${c.id}/move`, { after: a.id });
  expect(t.worker.started).toEqual([]);

  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([a.id]);
});

it("run-now on the task already at the head still fires the immediate poll", async () => {
  t = await bootTidepool();
  const a = queueWork(t, "a");

  // the head's front button is the human's immediate-poll trigger
  await api(t.baseUrl, "POST", `/api/tasks/${a.id}/move`, { after: null });
  expect(t.worker.started.map((x) => x.id)).toEqual([a.id]);
});

it("moving the head task down does not fire an immediate poll for the new head", async () => {
  t = await bootTidepool();
  const a = queueWork(t, "a");
  const b = queueWork(t, "b");

  await api(t.baseUrl, "POST", `/api/tasks/${a.id}/move`, { after: b.id });
  expect(t.worker.started).toEqual([]);

  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([b.id]);
});

it("a non-todo task can be moved — board order is global — without firing a run-now", async () => {
  t = await bootTidepool();
  // a root's integration review keeps a's tree unsettled after completion (its
  // auto-generated review child starts todo) — issue #35's board otherwise retreats a
  // standalone done task the instant its whole tree settles, which would
  // make it disappear from the list this test inspects
  const a = queueWork(t, "a");
  quarantineTestAgent(t.db, DEFAULT_AUDITOR_NAME);
  await t.clock.advance(HOUR); // a picked up
  const client = await mcpClient(t.mcpBaseUrl, a.id);
  const done: any = await client.callTool({
    name: "complete_task",
    arguments: WORK_COMPLETION,
  });
  expect(done.isError ?? false).toBe(false);
  await client.close();
  // a's teardown is itself a pickup trigger (ADR 0119 決定3): let it fire while
  // nothing is pickable — the review child's Auditor is quarantined, and b is
  // queued only afterwards, behind the door
  await new Promise((resolve) => setImmediate(resolve));
  const b = queueWork(t, "b");

  // slot is free and b heads the queue, but surfacing a done task on the
  // board is a display move, not a "run now"
  const res = await api(t.baseUrl, "POST", `/api/tasks/${a.id}/move`, { after: null });
  expect(res.status).toBe(200);
  expect(t.worker.started.map((x) => x.id)).toEqual([a.id]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${b.id}`)).json.status).toBe("todo");

  const list = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(list.filter((x: any) => x.id === a.id || x.id === b.id).map((x: any) => x.id)).toEqual([
    a.id,
    b.id,
  ]);
});

it("a todo task can be placed after a non-todo task", async () => {
  t = await bootTidepool();
  const filler = await occupySlot(t);
  const a = queueWork(t, "a");
  const b = queueWork(t, "b");

  const res = await api(t.baseUrl, "POST", `/api/tasks/${b.id}/move`, { after: filler.id });
  expect(res.status).toBe(200);
  expect(queueIds((await api(t.baseUrl, "GET", "/api/tasks")).json)).toEqual([b.id, a.id]);
});
