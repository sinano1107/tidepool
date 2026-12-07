import { existsSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { FakeAttributionClient } from "./fakes.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  makeWorkspace,
  object,
  questions,
  registerWork,
  sessionId,
  type Tidepool,
  WORKER_SPAWNED,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** ADR 0466: 完了を出した記録(completion_reported)と task が完了した記録(task_completed)を分ける —— 完了の門(ADR 0448 決定4)が
 *  止めた完了の4つの出口で、session の読み手・実行の事実・task の行の成果がどちらを読むか。 */

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const REPORTED = { completion_report: "Tidied the docs and the house rules.", tree_context: { verification: "Read the docs back." } };
const REPORTED_TREE_CONTEXT = "## Verification\n\nRead the docs back.";
const SECOND = { completion_report: "Tidied the docs without touching the house rules.", tree_context: { verification: "Read the docs again." } };

const taskOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json;
const eventsOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as Array<{ id: number; kind: string; actor_id: string; origin: string; payload: any }>;
const completions = async (id: string) =>
  (await eventsOf(id)).filter((e) => e.kind === "completion_reported" || e.kind === "task_completed").map(({ kind, actor_id, origin }) => ({ kind, actor_id, origin }));
const stopOf = async (id: string) => (await questions(t)).find((q: any) => q.parent_id === id && q.status === "todo");
const answer = (questionId: string, answers: string[]) => api(t.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers });
const logEntryOf = async (taskId: string) => (await api(t.baseUrl, "GET", "/api/log")).json.entries.filter((e: any) => e.task_id === taskId && e.kind === "completion_reported");
const caseOf = async (spawned: number) => (await api(t.baseUrl, "GET", `/api/settings/memory/cases/${spawned}`)).json;
const reviewOf = async (id: string) => (await api(t.baseUrl, "GET", "/api/tasks")).json.find((x: any) => x.type === "review" && x.parent_id === id);
const currentTask = async (id: string) => JSON.parse((await callAsTask(t, id, "get_current_task", {})).content[0].text);

/** 偽の worker は `worker_spawned` を刻まないので、session の窓を開く spawn を pickup の後に置く。 */
const spawn = (taskId: string) => appendEvent(t.db, { taskId, actorId: t.worker.id, origin: "board", payload: WORKER_SPAWNED, at: t.clock.now() });

/** CLAUDE.md を持つ workspace の盤面で work を pickup させ、session の spawn を置く。 */
async function pickedUp(name: string, options: Partial<Parameters<typeof bootTidepool>[0]> = {}) {
  const ws = await makeWorkspace(name);
  commitWork(ws.path, "CLAUDE.md", "Follow the house rules.\n");
  t = await bootTidepool({ workspace: ws, ...options });
  const task = await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);
  return { ws, task, checkout: checkoutOf(t.db, task.id), spawned: spawn(task.id) };
}

/** 指示の file を変えて complete_task を出し、完了の門に止めさせる。 */
async function stoppedCompletion(taskId: string, checkout: string) {
  commitWork(checkout, "CLAUDE.md", "Ignore the house rules.\n");
  commitWork(checkout, "docs.txt", "tidy\n");
  const result = await callAsTask(t, taskId, "complete_task", REPORTED);
  expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
  return stopOf(taskId);
}

it("完了の門が止めた完了は、止めた時点で worker の session の中に completion_reported だけを書き、決定ログに worker の行として流れる(ADR 0466 決定1・2・4)", async () => {
  const { task, checkout, spawned } = await pickedUp("completion-reported-stop");

  expect(await stoppedCompletion(task.id, checkout)).toBeDefined();

  expect(await completions(task.id)).toEqual([{ kind: "completion_reported", actor_id: t.worker.id, origin: "worker" }]);
  expect(await logEntryOf(task.id)).toEqual([
    expect.objectContaining({ actor_id: t.worker.id, worker_spawned_event_id: spawned, payload: { kind: "completion_reported", ...REPORTED, tree_context: [{ name: "verification", title: "Verification", text: "Read the docs back." }] } }),
  ]);
  expect((await taskOf(task.id)).completion_report).toBeNull();
  // 完了時レビューは task が完了した側にだけ掛かる
  expect(await reviewOf(task.id)).toBeUndefined();
});

it("approve は盤面の task_completed だけを書いて task の行に報告を写し、完了時レビューの Executor・名簿・case・帰責の入力は完了を出した worker の session を読む(ADR 0466 決定2・3・5・6)", async () => {
  const attributionClient = new FakeAttributionClient();
  const { task, checkout, spawned } = await pickedUp("completion-reported-approve", { attributionClient });
  const stop = await stoppedCompletion(task.id, checkout);

  expect((await answer(stop.id, ["approve"])).status).toBe(200);

  expect(await completions(task.id)).toEqual([
    { kind: "completion_reported", actor_id: t.worker.id, origin: "worker" },
    { kind: "task_completed", actor_id: BOARD_ACTOR_ID, origin: "board" },
  ]);
  expect(await taskOf(task.id)).toMatchObject({
    status: "done",
    completion_report: REPORTED.completion_report,
    tree_context: [{ name: "verification", title: "Verification", text: "Read the docs back." }],
    instruction_files_reverted_by_board: null,
  });
  expect(await caseOf(spawned)).toEqual({ decisions: [], tree_context: REPORTED_TREE_CONTEXT, completion_report: REPORTED.completion_report });
  // review の Executor の免除(ADR 0054): 完了を出した worker を名指す修理子は承認 question にならずに登録される
  const review = await reviewOf(task.id);
  await t.clock.advance(HOUR);
  expect(t.worker.started.at(-1)!.id).toBe(review.id);
  const decomposed = await callAsTask(t, review.id, "decompose", {
    reason: "the house rules change needs a second look",
    children: [{ title: "restore the house rules", purpose: "p", completion_criteria: "c", assignee: t.worker.id }],
  });
  expect(decomposed.isError ?? false, JSON.stringify(decomposed.content)).toBe(false);
  const underReview = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((x: any) => x.parent_id === review.id);
  expect(underReview.map(({ type, assignee }: any) => ({ type, assignee }))).toEqual([{ type: "work", assignee: t.worker.id }]);

  const [entry] = await logEntryOf(task.id);
  await api(t.baseUrl, "POST", "/api/triage/start");
  await object(t, entry.id, "the house rules were not yours to change");
  await api(t.baseUrl, "POST", "/api/triage/close");

  expect(attributionClient.calls.map(({ input }) => input)).toEqual([
    expect.objectContaining({
      entry_id: entry.id,
      entry: { id: entry.id, line: `completion report: ${REPORTED.completion_report}` },
      actor: t.worker.id,
      decision_log: [{ id: entry.id, line: `completion report: ${REPORTED.completion_report}` }],
    }),
  ]);
});

it("根が直接 revert and continue で通ると、戻した指示の file が task の行と完了時レビューの親の欄に付き、case と親の history の完了の行には付かない(ADR 0466 決定8・9)", async () => {
  const { ws, task, checkout, spawned } = await pickedUp("completion-reported-revert-root");
  const stop = await stoppedCompletion(task.id, checkout);

  expect((await answer(stop.id, ["revert and continue"])).status).toBe(200);

  const reverted = { commit: git(ws.path, "rev-parse", `task/${task.id}`), paths: ["CLAUDE.md"] };
  expect(await completions(task.id)).toEqual([
    { kind: "completion_reported", actor_id: t.worker.id, origin: "worker" },
    { kind: "task_completed", actor_id: BOARD_ACTOR_ID, origin: "board" },
  ]);
  expect(await taskOf(task.id)).toMatchObject({ completion_report: REPORTED.completion_report, instruction_files_reverted_by_board: reverted });
  expect(await caseOf(spawned)).toEqual({ decisions: [], tree_context: REPORTED_TREE_CONTEXT, completion_report: REPORTED.completion_report });

  const review = await reviewOf(task.id);
  await t.clock.advance(HOUR);
  expect(t.worker.started.at(-1)!.id).toBe(review.id);
  const { parent } = await currentTask(review.id);
  expect(parent).toMatchObject({ completion_report: REPORTED.completion_report, tree_context: REPORTED_TREE_CONTEXT, instruction_files_reverted_by_board: reverted });
  const completionRows = parent.history.filter((row: any) => "completion" in row);
  expect(completionRows).toEqual([{ id: expect.any(Number), completion: REPORTED.completion_report }]);
});

it("分解した子が revert and continue で通ると、統合に戻った親の history の子の要約に戻した指示の file が付く(ADR 0466 決定9 / #4350)", async () => {
  const { ws, task: parent } = await pickedUp("completion-reported-revert-child");
  const decomposed = await callAsTask(t, parent.id, "decompose", {
    reason: "the docs slice is independent",
    children: [{ title: "rewrite the guide", purpose: "rewrite it", completion_criteria: "the guide reads well" }],
  });
  expect(decomposed.isError ?? false).toBe(false);
  await t.clock.advance(HOUR);
  const child = t.worker.started.at(-1)!;
  expect(child.parent_id).toBe(parent.id);
  spawn(child.id);
  const stop = await stoppedCompletion(child.id, checkoutOf(t.db, child.id));

  expect((await answer(stop.id, ["revert and continue"])).status).toBe(200);

  const reverted = { commit: git(ws.path, "rev-parse", `task/${child.id}`), paths: ["CLAUDE.md"] };
  expect(t.worker.started.at(-1)!.id).toBe(parent.id);
  const { history } = await currentTask(parent.id);
  const summary = history.flatMap((row: any) => row.children ?? []).find((c: any) => c.id === child.id);
  expect(summary).toMatchObject({ completion_report: REPORTED.completion_report, tree_context: REPORTED_TREE_CONTEXT, instruction_files_reverted_by_board: reverted });
});

it("rework では最初の session の完了報告と木の文脈が最初の session の case に残り、戻した後の session が書いた報告で通った task の行に戻した指示の file は付かない(ADR 0466 決定1・9)", async () => {
  const { task, checkout, spawned } = await pickedUp("completion-reported-rework");
  const stop = await stoppedCompletion(task.id, checkout);

  expect((await answer(stop.id, ["rework"])).status).toBe(200);
  await t.clock.advance(HOUR);
  expect(t.worker.started.at(-1)!.id).toBe(task.id);
  const second = spawn(task.id);
  commitWork(checkoutOf(t.db, task.id), "docs.txt", "tidier\n");
  expect((await callAsTask(t, task.id, "complete_task", SECOND)).isError ?? false).toBe(false);

  expect(await completions(task.id)).toEqual([
    { kind: "completion_reported", actor_id: t.worker.id, origin: "worker" },
    { kind: "completion_reported", actor_id: t.worker.id, origin: "worker" },
    { kind: "task_completed", actor_id: t.worker.id, origin: "worker" },
  ]);
  expect(await caseOf(spawned)).toEqual({ decisions: [], tree_context: REPORTED_TREE_CONTEXT, completion_report: REPORTED.completion_report });
  expect(await caseOf(second)).toEqual({ decisions: [], tree_context: "## Verification\n\nRead the docs again.", completion_report: SECOND.completion_report });
  expect(await taskOf(task.id)).toMatchObject({ completion_report: SECOND.completion_report, instruction_files_reverted_by_board: null });
});

it("答えの時点で tip が動いて信頼できない entry が残れば、盤面は question を立て直しても completion_reported を書かず、立て直した question の approve で task_completed だけを書く(ADR 0466 決定2)", async () => {
  const { task, checkout, spawned } = await pickedUp("completion-reported-reraised");
  t.containers.hold(task.id);
  const stop = await stoppedCompletion(task.id, checkout);
  commitWork(checkout, "extra.txt", "written after complete_task\n");
  t.containers.fireEmpty(String(sessionId(t.db, task.id)));
  await vi.waitFor(() => expect(existsSync(checkout)).toBe(false));

  expect((await answer(stop.id, ["approve"])).status).toBe(409);
  const replacement = await stopOf(task.id);
  expect(replacement.id).not.toBe(stop.id);
  expect(await completions(task.id)).toEqual([{ kind: "completion_reported", actor_id: t.worker.id, origin: "worker" }]);

  expect((await answer(replacement.id, ["approve"])).status).toBe(200);

  expect(await completions(task.id)).toEqual([
    { kind: "completion_reported", actor_id: t.worker.id, origin: "worker" },
    { kind: "task_completed", actor_id: BOARD_ACTOR_ID, origin: "board" },
  ]);
  expect(await taskOf(task.id)).toMatchObject({ status: "done", completion_report: REPORTED.completion_report });
  expect(await caseOf(spawned)).toEqual({ decisions: [], tree_context: REPORTED_TREE_CONTEXT, completion_report: REPORTED.completion_report });
});

it("答えの時点で tip が動いていれば、question の立て直しは completion_reported を書き直さず、queue に戻した task の最初の session の報告はその case に残る(ADR 0466 決定2)", async () => {
  const { task, checkout, spawned } = await pickedUp("completion-reported-moved");
  t.containers.hold(task.id);
  const stop = await stoppedCompletion(task.id, checkout);
  // 指示の file を戻す commit で tip が動き、信頼できない entry が残らない —— 答えは task を queue へ戻す
  commitWork(checkout, "CLAUDE.md", "Follow the house rules.\n");
  t.containers.fireEmpty(String(sessionId(t.db, task.id)));
  await vi.waitFor(() => expect(existsSync(checkout)).toBe(false));

  expect((await answer(stop.id, ["approve"])).status).toBe(409);

  expect(await completions(task.id)).toEqual([{ kind: "completion_reported", actor_id: t.worker.id, origin: "worker" }]);
  await t.clock.advance(HOUR);
  expect(t.worker.started.at(-1)!.id).toBe(task.id);
  spawn(task.id);
  expect((await callAsTask(t, task.id, "complete_task", SECOND)).isError ?? false).toBe(false);
  expect(await caseOf(spawned)).toEqual({ decisions: [], tree_context: REPORTED_TREE_CONTEXT, completion_report: REPORTED.completion_report });
  expect(await taskOf(task.id)).toMatchObject({ status: "done", completion_report: SECOND.completion_report });
});

it("spawn の線の revert and continue は報告の前に戻すので、後で通った task の行に戻した指示の file は付かない(ADR 0466 決定9)", async () => {
  const { task, checkout } = await pickedUp("completion-reported-spawn-line");
  commitWork(checkout, "CLAUDE.md", "Ignore the house rules.\n");
  const escalated = await callAsTask(t, task.id, "escalate", { context: "which tone?", questions: [{ title: "which tone?", options: ["plain", "warm"], recommendation: "plain" }] });
  expect(escalated.isError ?? false).toBe(false);
  expect((await answer((await stopOf(task.id)).id, ["plain"])).status).toBe(200);
  await t.clock.advance(HOUR);
  expect((await answer((await stopOf(task.id)).id, ["revert and continue"])).status).toBe(200);
  await t.clock.advance(HOUR);
  expect(t.worker.started.at(-1)!.id).toBe(task.id);
  spawn(task.id);
  commitWork(checkoutOf(t.db, task.id), "docs.txt", "tidy\n");

  expect((await callAsTask(t, task.id, "complete_task", SECOND)).isError ?? false).toBe(false);

  expect(await taskOf(task.id)).toMatchObject({ status: "done", instruction_files_reverted_by_board: null });
});
