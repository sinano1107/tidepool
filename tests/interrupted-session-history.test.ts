import { expect, it, onTestFinished } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type EventPayload, listEvents, type TaskScopedPayload } from "../src/events.js";
import type { AllotmentHit } from "../src/process-container.js";
import { registerAllotmentStop } from "../src/quarantine.js";
import { getTask, logDecision, pickupTask, type QueueReturnPayload, registerTask, returnToQueue, type Task, taskHistoryRows } from "../src/tasks.js";
import { decomposeTaskViaWorker, HUMAN_WEBUI, QUIET_EXIT, WORKER_SPAWNED } from "./harness.js";

// ADR 0104 決定4 / ADR 0487 決定1・5: ターンの走った session が上限で切られて todo へ戻ると、次の session が読む history に1行出る

const at = new Date("2026-12-30T00:00:00.000Z");
const MIB = 1024 ** 2;

function board(): { db: Db; task: Task } {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const task = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c", assignee: "deckhand" }, at, ...HUMAN_WEBUI);
  return { db, task };
}

const append = (db: Db, task: Task, payload: TaskScopedPayload) => appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload });

type Observation = Partial<Pick<Extract<EventPayload, { kind: "worker_exited" }>, "turn_ran" | "output_closed">>;

/** pickup から exit までの1つの session。返り値は spawn の event id。 */
function runSession(db: Db, task: Task, observation: Observation = { turn_ran: true }): number {
  pickupTask(db, getTask(db, task.id)!, "deckhand", at);
  const spawned = append(db, task, WORKER_SPAWNED);
  append(db, task, { kind: "worker_exited", ...QUIET_EXIT, worker_spawned_event_id: spawned, output_closed: true, usage: null, model_swaps: [], refusals: [], ...observation });
  return spawned;
}

/** 盤面が書くのと同じ形の、取り分の停止による復帰。 */
const allotmentStop = (db: Db, task: Task, spawned: number, resource: AllotmentHit["resource"] = "memory", amount = 5511 * MIB): QueueReturnPayload => ({
  kind: "session_stopped_by_resource",
  worker_spawned_event_id: spawned,
  ...registerAllotmentStop(db, { unit: "worker_session", resource, amount, task_id: task.id }, "The worker session", at),
});

/** 復帰の event を刻み、その id を返す。 */
function returned(db: Db, task: Task, payload: QueueReturnPayload): number {
  returnToQueue(db, task, payload, at);
  return listEvents(db, task.id).at(-1)!.id;
}

const entries = (db: Db, task: Task, reader?: string) => taskHistoryRows(db, task.id, reader).map(({ entry }) => entry);

it("上限で切られた session ごとに、自分の event の id を持つ行が event の順の位置に1行出て、切った上限とその時の値だけを言う", () => {
  const { db, task } = board();
  runSession(db, task);
  const capped = returned(db, task, { kind: "cap_interrupted" });
  const decided = logDecision(db, getTask(db, task.id)!, "read the module", "deckhand", at, "worker");
  const stopped = returned(db, task, allotmentStop(db, task, runSession(db, task)));

  const rows = taskHistoryRows(db, task.id);

  expect(rows.map(({ entry }) => entry)).toEqual([
    { id: capped, interrupted_by_limit: { limit: "usage" } },
    { id: decided, decision: "read the module", children: [] },
    { id: stopped, interrupted_by_limit: { limit: "memory", amount_at_that_time: "5511 MiB of memory" } },
  ]);
  // 行の `id` は続きの読みの鍵(ADR 0195)
  expect(rows.map(({ id }) => id)).toEqual([capped, decided, stopped]);
});

it.each(["transcript", "stderr", "hook_ledger", "subagent_ledger"] as const)("記録の file %s の上限で切られた行は、どの file かを言わない —— file の名から Harness が分かる(ADR 0111 決定6)", (file) => {
  const { db, task } = board();
  const stopped = returned(db, task, allotmentStop(db, task, runSession(db, task), file, 500 * MIB));

  expect(entries(db, task)).toEqual([{ id: stopped, interrupted_by_limit: { limit: "session_records", amount_at_that_time: "500 MiB of session records" } }]);
});

it("子が読む親の history にも同じ行が出る", () => {
  const { db, task } = board();
  runSession(db, task);
  const capped = returned(db, task, { kind: "cap_interrupted" });
  const [child] = decomposeTaskViaWorker(db, getTask(db, task.id)!, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, "deckhand", at);

  expect(entries(db, task, child!.id)[0]).toEqual({ id: capped, interrupted_by_limit: { limit: "usage" } });
});

it.each([
  ["0ターン", { turn_ran: false }, 0],
  ["ターン不明", {}, 1],
  ["live で読み切れず応答は未観測", { turn_ran: false, output_closed: false }, 1],
] as const)("%s の session は、上限到達でも取り分の停止でも同じ数の行を出す(観測 %o、%i 行。ADR 0487 決定1・5)", (_, observation, count) => {
  const capped = board();
  runSession(capped.db, capped.task, observation);
  returned(capped.db, capped.task, { kind: "cap_interrupted" });
  expect(entries(capped.db, capped.task)).toHaveLength(count);

  const stopped = board();
  returned(stopped.db, stopped.task, allotmentStop(stopped.db, stopped.task, runSession(stopped.db, stopped.task, observation)));
  expect(entries(stopped.db, stopped.task)).toHaveLength(count);
});

it("spawn に着かなかった pickup の復帰を、前の session が切られたとは読まない", () => {
  const { db, task } = board();
  runSession(db, task);
  const capped = returned(db, task, { kind: "cap_interrupted" });
  pickupTask(db, getTask(db, task.id)!, "deckhand", at);
  returned(db, task, { kind: "cap_interrupted" });

  expect(entries(db, task)).toEqual([{ id: capped, interrupted_by_limit: { limit: "usage" } }]);
});

it.each<[string, (spawned: number) => QueueReturnPayload]>([
  ["row_refused", (spawned) => ({ kind: "row_refused", provider: "anthropic", model: "fable", cause: "api_404", worker_spawned_event_id: spawned })],
  ["target_refused", (spawned) => ({ kind: "target_refused", provider: "anthropic", model: "fable", cause: "api_404", worker_spawned_event_id: spawned })],
  ["record_container_unwritable", () => ({ kind: "record_container_unwritable", path: "/records", reason: "ENOSPC" })],
  ["pickup_stopped", () => ({ kind: "pickup_stopped", quarantine: "providerAuth", value: "anthropic", reason: "401" })],
  ["取り分でない資源の session_stopped_by_resource", (spawned) => ({ kind: "session_stopped_by_resource", quarantine: "providerAuth", value: "anthropic", reason: "401", worker_spawned_event_id: spawned })],
])("%s による復帰は、ターンが走っていても行を出さない", (_, payload) => {
  const { db, task } = board();
  returned(db, task, payload(runSession(db, task)));

  expect(entries(db, task)).toEqual([]);
});
