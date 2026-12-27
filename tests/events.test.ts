import { afterEach, expect, it } from "vitest";
import { appendEvent, currentAttributions, type EventPayload, type EventRow, hideTaskCheckoutLocations, latestEventOfTask, listEventsOfKinds, SESSION_WINDOW_KINDS, sessionOf, sessionWindow } from "../src/events.js";
import { api, bootTidepool, bundledObjection, FIXTURE_OTHER_TASK, FIXTURE_TASK, HOUR, mcpClient, QUIET_EXIT, seedFixtureBoard, type Tidepool, WORKER_SPAWNED } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("every state change is appended as a typed event, readable via the events API", async () => {
  t = await bootTidepool();
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "traceable task",
      purpose: "prove the event trail",
      completion_criteria: "events recorded",
    })
  ).json;
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    await client.callTool({
      name: "complete_task",
      arguments: {
        completion_report: "done as specified",
        tree_context: { verification: "checked the result" },
      },
    });
  } finally {
    await client.close();
  }

  const res = await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`);
  expect(res.status).toBe(200);
  const events = res.json;
  expect(events.map((e: any) => e.kind)).toEqual([
    "task_registered",
    "task_picked_up",
    "completion_reported",
    "task_completed",
    // ADR 0429 決定1: 完了レビューが門を閉じている間、落ちた着地は失敗 question を立てずに待つ
    "landing_deferred",
  ]);

  const [registered, pickedUp, reported, completed] = events;
  // registration through the bare JSON API is attributed to the human worker
  expect(registered.actor_id).toBe("human");
  expect(registered.origin).toBe("webui");
  expect(registered.payload.type).toBe("work");
  expect(pickedUp.actor_id).toBe(t.worker.id);
  expect(pickedUp.origin).toBe("board");
  for (const completion of [reported, completed]) {
    expect(completion.actor_id).toBe(t.worker.id);
    expect(completion.origin).toBe("worker");
  }
  // append-only trail: every event carries its task and a timestamp
  for (const e of events) {
    expect(e.task_id).toBe(task.id);
    expect(e.created_at).toBeTruthy();
  }
});

it("kind で引く読み口は、指定した kind の event だけを盤面全体から id 順で返す(issue #1073)", () => {
  const db = seedFixtureBoard();
  // kind の並びを id の並びと逆にして渡す —— 返す順は kind の順でなく id の順
  expect(listEventsOfKinds(db, ["worker_exited", "decision_logged"]).map((e) => [e.id, e.kind])).toEqual([
    [6, "decision_logged"],
    [7, "decision_logged"],
    [8, "decision_logged"],
    [11, "worker_exited"],
  ]);
});

it("kind で引く読み口の id の範囲は、下限の id ちょうどを含まず上限の id ちょうどを含み、省略すれば全件(issue #1126)", () => {
  const db = seedFixtureBoard();
  const ids = (range?: { after?: number; upTo?: number }) => listEventsOfKinds(db, ["worker_exited", "decision_logged"], range).map((e) => e.id);
  expect(ids({ after: 7 })).toEqual([8, 11]);
  expect(ids({ upTo: 7 })).toEqual([6, 7]);
  expect(ids({ after: 6, upTo: 8 })).toEqual([7, 8]);
  expect(ids({})).toEqual([6, 7, 8, 11]);
});

it("タスク単位の最新1件の読み口は、同じタスク・同じ kind の後の方を返し、他タスクの event は返さず、無ければ undefined(issue #1126)", () => {
  const db = seedFixtureBoard();
  const later = appendEvent(db, {
    taskId: FIXTURE_OTHER_TASK,
    actorId: "tidepool",
    origin: "worker",
    payload: { kind: "decision_logged", line: "other task" },
    at: new Date("2026-09-28T00:00:00.000Z"),
  });
  // FIXTURE_TASK の decision_logged は 6 / 7 / 8。他タスクの後の event(later)は返さない
  expect(latestEventOfTask(db, FIXTURE_TASK, "decision_logged")?.id).toBe(8);
  expect(latestEventOfTask(db, FIXTURE_OTHER_TASK, "decision_logged")?.id).toBe(later);
  expect(latestEventOfTask(db, FIXTURE_OTHER_TASK, "worker_spawned")).toBeUndefined();
});

it("今の判定の読み口は、同じ異議群に initial と after_rca の帰責があるとき after_rca を返す(ADR 0170 / issue #1073)", () => {
  const db = seedFixtureBoard();
  const at = new Date("2026-09-28T00:00:00.000Z");
  const objection = bundledObjection(db, FIXTURE_TASK, 7, at);
  const attribute = (cause: "uncertain" | "preference", round: "initial" | "after_rca") =>
    appendEvent(db, {
      taskId: FIXTURE_TASK,
      actorId: "tidepool",
      origin: "board",
      payload: { kind: "objection_attributed", entry_id: 7, objection_event_ids: [objection], cause, evidence: "e", wrong_memory_entries: null, round },
      at,
    });
  attribute("uncertain", "initial");
  const later = attribute("preference", "after_rca");

  expect(currentAttributions(db).get(7)).toMatchObject({ id: later, cause: "preference", round: "after_rca" });
});

/** 1つの task の event 列(id は 1 から順)。 */
const taskEvents = (...payloads: EventPayload[]): EventRow[] =>
  payloads.map((payload, i) => ({ id: i + 1, task_id: "t", actor_id: "deckhand", origin: "board", kind: payload.kind, payload, created_at: "2026-10-27T00:00:00Z" }));
const exitOf = (spawnedId: number): EventPayload => ({ kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: spawnedId, output_closed: true, usage: null });
const SPAWN_FAILED: EventPayload = { kind: "spawn_failed", error_code: "ENOENT", message: "spawn claude ENOENT" };
const UNWRITABLE: EventPayload = { kind: "record_container_unwritable", path: "/logs", reason: "EACCES" };

it.each([
  ["spawn_failed", SPAWN_FAILED],
  ["record_container_unwritable", UNWRITABLE],
])("never-ran の決着(%s)は session の窓を閉じ、決着の後・次の spawn の前の event は窓の外(ADR 0316 決定4)", (_, settled) => {
  const events = taskEvents(WORKER_SPAWNED, settled, { kind: "task_picked_up" }, WORKER_SPAWNED);
  const window = sessionWindow(events, events[0]!);

  expect(events.map((e) => window.inSession(e))).toEqual([false, true, false, false]);
  expect({ exited: window.exited, neverRan: window.neverRan, hasNextSpawn: window.hasNextSpawn }).toEqual({ exited: undefined, neverRan: true, hasNextSpawn: true });
});

it("exit と never-ran の決着が両方あれば exit で閉じ、never-ran ではない(ADR 0316 決定4)", () => {
  const events = taskEvents(WORKER_SPAWNED, SPAWN_FAILED, exitOf(1), { kind: "task_picked_up" });
  const window = sessionWindow(events, events[0]!);

  expect(events.map((e) => window.inSession(e))).toEqual([false, true, true, false]);
  expect({ exited: window.exited?.id, neverRan: window.neverRan }).toEqual({ exited: 3, neverRan: false });
});

it("後の pickup の never-ran の決着は前の session の決着ではなく、後の pickup の event は前の窓に入らない(issue #2932)", () => {
  const events = taskEvents(WORKER_SPAWNED, { kind: "decision_logged", line: "old" }, { kind: "task_picked_up" }, SPAWN_FAILED, { kind: "task_escalated", question_id: "q" });
  const window = sessionWindow(events, events[0]!);

  expect(events.map((e) => window.inSession(e))).toEqual([false, true, false, false, false]);
  expect({ exited: window.exited, neverRan: window.neverRan, hasNextSpawn: window.hasNextSpawn }).toEqual({ exited: undefined, neverRan: false, hasNextSpawn: false });
});

it("SESSION_WINDOW_KINDS で絞って引く呼び手も、後の pickup の決着を前の session の決着と読まない(issue #2932)", () => {
  const events = taskEvents(WORKER_SPAWNED, { kind: "task_picked_up" }, SPAWN_FAILED).filter((e) => SESSION_WINDOW_KINDS.includes(e.kind));

  expect(sessionWindow(events, events[0]!).neverRan).toBe(false);
});

it("次の spawn の後の決着は前の session を never-ran にしない —— 窓は次の spawn で閉じる", () => {
  const events = taskEvents(WORKER_SPAWNED, WORKER_SPAWNED, SPAWN_FAILED);

  expect(sessionWindow(events, events[0]!).neverRan).toBe(false);
  expect(sessionWindow(events, events[1]!).neverRan).toBe(true);
});


it("a delayed exit keeps its observation but closes the old session window at the next spawn", () => {
  const events = taskEvents(WORKER_SPAWNED, { kind: "decision_logged", line: "old" }, WORKER_SPAWNED, { kind: "decision_logged", line: "new" }, exitOf(1));
  const window = sessionWindow(events, events[0]!);

  expect(events.map((event) => window.inSession(event))).toEqual([false, true, false, false, false]);
  expect(window.exited?.id).toBe(5);
});

it("遅れて書かれた前の session の exit は次の session の窓に入らない —— 読み手は exit をポインタで引く(ADR 0344 決定5)", () => {
  const events = taskEvents(WORKER_SPAWNED, { kind: "decision_logged", line: "old" }, WORKER_SPAWNED, { kind: "decision_logged", line: "new" }, exitOf(1));
  const window = sessionWindow(events, events[2]!);

  expect(events.map((event) => window.inSession(event))).toEqual([false, false, false, true, false]);
  expect(window.exited).toBeUndefined();
});

const REPORTED = (completion_report: string | null): EventPayload => ({ kind: "completion_reported", completion_report, tree_context: null });

it("session の完了は窓の中の最初の completion_reported —— 完了の門を通した盤面の task_completed は exit の後で、どの窓にも入らない(ADR 0466 決定1・3)", () => {
  const events = taskEvents(WORKER_SPAWNED, REPORTED("tidied the docs"), exitOf(1), { kind: "task_completed" });

  expect(sessionOf(events, events[0]!)?.completed).toMatchObject({ id: 2, payload: { completion_report: "tidied the docs" } });
  expect(sessionOf(events, events[3]!)).toBeUndefined();
});

it("完了報告が null の経路でも completion_reported があれば session は完了を出しており、rework の後の2つ目の completion_reported は後の session の完了(ADR 0466 決定1)", () => {
  const events = taskEvents(WORKER_SPAWNED, REPORTED(null), exitOf(1), { kind: "task_picked_up" }, WORKER_SPAWNED, REPORTED("second try"), { kind: "task_completed" });

  expect(sessionOf(events, events[0]!)?.completed).toMatchObject({ id: 2, payload: { completion_report: null } });
  expect(sessionOf(events, events[4]!)?.completed).toMatchObject({ id: 6, payload: { completion_report: "second try" } });
});


// ADR 0485 決定3: 盤面が人間に書く文から task の checkout の在り処を伏せる
it("hiding a task's checkout locations drops the location after its subject, marks it inside a path, and hides the longer of two prefixed locations first", () => {
  const db = seedFixtureBoard();
  try {
    for (const path of ["/base/t/1", "/base/t/12"]) appendEvent(db, { taskId: FIXTURE_TASK, actorId: "tidepool", origin: "board", payload: { kind: "task_checkout_opened", path }, at: new Date(0) });
    const text = "the task checkout at /base/t/1 cannot be read: fatal: '/base/t/1/.git/HEAD' is broken; the next session's checkout at /base/t/12: fine, as at /base/t/1.";

    expect(hideTaskCheckoutLocations(db, FIXTURE_TASK, text)).toBe(
      "the task checkout cannot be read: fatal: '<task checkout>/.git/HEAD' is broken; the next session's checkout: fine, as.",
    );
  } finally {
    db.close();
  }
});
