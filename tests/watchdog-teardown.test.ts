import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { boardHalts } from "../src/board-halt.js";
import { type Db, openDb } from "../src/db.js";
import { DEFAULT_INTERVIEWER_NAME } from "../src/defaults.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents } from "../src/events.js";
import { applyExecutionSettingsChange, loadExecutionSettingTable } from "../src/execution-setting.js";
import { quarantineFailedTeardown } from "../src/failed-teardown.js";
import type { GitHubAuth } from "../src/github-auth.js";
import { ProcessContainers } from "../src/process-container.js";
import { FAILED_TEARDOWN_QUESTION_TITLE, openQuarantineQuestion, openQuarantineValues, quarantineStops, registerQuarantine, registerResourceStop } from "../src/quarantine.js";
import { questionKindOf } from "../src/question-kind.js";
import { Slot } from "../src/slot.js";
import { cancelTaskDirectly, DROP_TARGET_OPTION, escalateTask, getTask, listBoard, moveTask, nextSlotTask, pickupTask, registerTask, resolveTaskAgent, returnToQueue, type Task, unrowedTarget } from "../src/tasks.js";
import { sessionInTeardown as markedSession, markTeardown, resumeUnfinishedTeardown, runTeardown, teardownStep } from "../src/teardown.js";
import { RecordContainerError } from "../src/transcript-store.js";
import { queueReturnHandler, recordContainerHaltHandler, recordHumanStop, spawnFailureHandler, startWatchdog, transcriptFailureHandler, type Watchdog } from "../src/watchdog.js";
import type { WorkerExitFacts } from "../src/worker.js";
import {
  acceptWorkerTip,
  openInterviewRoom,
  quarantineWorkspace,
  type RunPlace,
  resolveOrQuarantine,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  workspaceNeedsHuman,
} from "../src/workspace.js";
import { FakeClock, FakeContainerRuntime, FakeWorkerArea, ScriptedWorker } from "./fakes.js";
import { answerQuestionViaWebui, commitWork, completeAtGate, completeOnTaskBranch, exitToWatchdog, failTeardownMark, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, interviewExaminee, makeRemoteBackedWorkspace, makeWorkspace, POSED_HEAD, poseAccepted, prepareAtPickup, QUIET_EXIT, sessionId, unhandledRejectionsDuring, WORKER_SPAWNED } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 後始末の時限(ADR 0109 決定5)と、その底に落ちた完了済み session(ADR 0099 決定3)。
 *  梯子の底では**解放の門は確認 question ただ1つ**であり、遅れて届いた回収済み観測が
 *  それを跨いではならない —— 跨げば確認 question が開いたまま workspace と slot が動く。 */

const MIN = 60 * 1000;
const CONFIG = { timeLimits: { work: 90 * MIN }, grace: 30 * MIN, reclaimTimeout: 5 * MIN };
/** 後始末は fire-and-forget の `void` の先にある。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** workspace の Quarantine の本文の固定の文(ADR 0369 決定6)。 */
const OWED_RELEASE_SENTENCE = "Accepting the answer also finishes the releases this workspace kept from finishing, bringing each such task's last session's work to its task branch.";

interface Fixture {
  db: Db;
  clock: FakeClock;
  slot: Slot;
  task: Task;
  ws: WorkspaceConfig;
  place: RunPlace;
  runtime: FakeContainerRuntime;
  containers: ProcessContainers;
  worker: ScriptedWorker;
  watchdog: Watchdog;
  spawned: number;
  /** watchdog の後始末が撃った pickup の契機 —— 着地はこの契機が突く収束が撃つ(ADR 0241 決定5)。 */
  triggered: string[];
}

/** 最終 verb が着地し、後始末に入ったところで止まっている完了済み session。容器は
 *  `hold` されている = root が exit しても空にならないホスト。`exit` は最終 verb なしに
 *  root が exit した session(ADR 0145)。`watchdog` はまだ走っている session で、
 *  watchdog の時間制限の梯子に乗せるのは `reclaimTimesOut`。 */
async function sessionInTeardown(
  route: "complete" | "cap" | "escalate" | "exit" | "watchdog" = "complete",
  given?: WorkspaceConfig,
): Promise<Fixture> {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const ws = given ?? (await makeWorkspace("sandbox"));
  const slot = new Slot();
  const runtime = new FakeContainerRuntime();
  const containers = new ProcessContainers(runtime, new FakeWorkerArea());
  const registered = registerTask(
    db,
    { type: "work", title: "one", purpose: "why", completion_criteria: "done" },
    clock.now(),
    ...HUMAN_WEBUI,
  );
  const picked = pickupTask(db, registered, "deckhand", clock.now())!;
  const spawned = appendEvent(db, { taskId: picked.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: clock.now() });
  slot.occupy(picked.id, sessionId(db, picked.id));
  const place = await prepareAtPickup(db, ws, picked);
  // 盤面は pickup 時に session の容器を作る。このホストでは force だけでは空にならない
  containers.open(String(sessionId(db, picked.id)), "worker_session");
  runtime.hold(String(sessionId(db, picked.id)));
  commitWork(place.path, "deliverable.txt", "the real work\n");
  // 完了の門は worker の tip を名前の場所へ引いてから done にする(ADR 0356 決定3)
  const task = route === "complete" ? completeAtGate(db, picked, acceptWorkerTip(db, place, picked.id, clock.now(), "completion_gate").tip, clock.now(), "deckhand") : picked;
  if (route === "escalate") {
    escalateTask(db, picked, {
      context: "need a decision",
      questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }],
    }, "deckhand", clock.now(), "worker");
  }
  if (route === "complete" || route === "escalate") {
    markTeardown(db, task.id, clock.now());
    slot.enterTeardown();
  }

  const triggered: string[] = [];
  const worker = new ScriptedWorker(clock);
  const watchdog = startWatchdog({
    db,
    clock,
    slot,
    worker,
    containers,
    workspace: ws,
    pollNow: () => triggered.push("pollNow"),
    config: CONFIG,
  });
  if (route === "cap") {
    watchdog.onWorkerExited(task.id, QUIET_EXIT, { sessionId: sessionId(db, task.id), workerSpawnedEventId: spawned, turnRan: true, writes: [], classification: { capInterrupted: true } });
    containers.forceReclaim(String(sessionId(db, task.id)));
  }
  if (route === "exit") watchdog.onWorkerExited(task.id, { ...QUIET_EXIT, exit_code: 1 }, { sessionId: sessionId(db, task.id), workerSpawnedEventId: spawned, turnRan: true, writes: [], classification: { capInterrupted: false } });
  return { db, clock, slot, task, ws, place, runtime, containers, worker, watchdog, triggered, spawned };
}

/** 後始末の backstop を超え、回収も観測できないまま梯子の底まで落とす。 */
async function fallToTheBottom(f: Fixture): Promise<void> {
  await f.clock.advance(5 * MIN); // backstop 超過 → 強制回収
  expect(f.runtime.forceReclaims).toEqual([String(sessionId(f.db, f.task.id))]);
  await f.clock.advance(5 * MIN); // 回収 timeout → Containment quarantine
  expect(f.watchdog.heldForContainment(f.task.id)).toBe(true);
}

/** 時間制限 → 猶予 → 強制回収 → 回収 timeout まで、容器の空を観測できないまま進める。 */
async function reclaimTimesOut(f: Fixture): Promise<void> {
  await f.clock.advance(CONFIG.timeLimits.work + CONFIG.grace + CONFIG.reclaimTimeout);
  expect(f.runtime.forceReclaims).toEqual([String(sessionId(f.db, f.task.id))]);
  expect(f.watchdog.heldForContainment(f.task.id)).toBe(true);
}

const questions = (db: Db) => listBoard(db).filter((t) => t.type === "question");

it.each([false, true])("非同期の Provider 認証の停止は解決してから決め、turnRan=%s なら資源と task の question を分ける(ADR 0348 / ADR 0331)", async (turnRan) => {
  const f = await sessionInTeardown("watchdog");
  let resolve!: (facts: WorkerExitFacts) => void;
  const classification = new Promise<WorkerExitFacts>((ready) => { resolve = ready; });
  const stop = { kind: "session_stopped_by_resource", quarantine: "providerAuth", value: "openai", reason: "probe rejected with HTTP 401", worker_spawned_event_id: f.spawned } as const;
  f.watchdog.onWorkerExited(f.task.id, { ...QUIET_EXIT, exit_code: 1 }, { sessionId: sessionId(f.db, f.task.id),
    workerSpawnedEventId: f.spawned, turnRan, classification,
    writes: [() => registerResourceStop(f.db, stop.quarantine, stop.value, stop.reason, f.clock.now())],
  });
  await settle();
  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(questions(f.db)).toEqual([]);

  resolve({ capInterrupted: false, stop: { registered: stop } });
  await settle();
  expect(getTask(f.db, f.task.id)).toMatchObject({ status: "todo", sort_key: f.task.sort_key });
  expect(listEvents(f.db, f.task.id).filter((event) => event.kind === "session_stopped_by_resource").map((event) => event.payload)).toEqual(turnRan ? [] : [stop]);
  expect(questions(f.db).filter((q) => q.question_quarantine_kind === "providerAuth")).toHaveLength(1);
  expect(questions(f.db).filter((q) => q.parent_id === f.task.id)).toHaveLength(turnRan ? 1 : 0);
  expect(questions(f.db)).toHaveLength(turnRan ? 2 : 1);
});

/** 取り分に当たった session の exit(ADR 0477 決定6)。 */
async function hitThenExit(f: Fixture, facts: { turnRan?: boolean; capInterrupted?: boolean; stop?: WorkerExitFacts["stop"] } = {}): Promise<void> {
  f.runtime.hitAllotment(String(sessionId(f.db, f.task.id)), "memory");
  f.watchdog.onWorkerExited(f.task.id, { ...QUIET_EXIT, exit_code: null, signal: "SIGKILL" }, {
    sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: facts.turnRan ?? true, writes: [],
    classification: { capInterrupted: facts.capInterrupted ?? false, stop: facts.stop },
  });
  await settle();
}
const returns = (f: Fixture) => listEvents(f.db, f.task.id).map((e) => e.payload).filter((p) => ["session_stopped_by_resource", "row_refused", "cap_interrupted"].includes(p.kind));

it.each([
  ["上限到達と重なっても", { capInterrupted: true }],
  ["行の拒否と重なっても", "refusal"],
  ["時間制限の畳み込み停止の後でも", "ladder"],
] as const)("取り分に当たった session の task は、%s取り分の停止で todo へ戻り、failure question は立たない(ADR 0477 決定6)", async (_, overlap) => {
  const f = await sessionInTeardown("watchdog");
  const { provider, model } = loadExecutionSettingTable(f.db)[0]!;
  if (overlap === "ladder") await f.clock.advance(CONFIG.timeLimits.work);

  if (overlap === "refusal") await hitThenExit(f, { turnRan: false, stop: { refusal: { provider, model, cause: "api_404", worker_spawned_event_id: f.spawned } } });
  else await hitThenExit(f, overlap === "ladder" ? {} : overlap);

  expect(getTask(f.db, f.task.id)).toMatchObject({ status: "todo", sort_key: f.task.sort_key });
  expect(returns(f)).toEqual([expect.objectContaining({ kind: "session_stopped_by_resource", quarantine: "workerAllotment", worker_spawned_event_id: f.spawned })]);
  // 行の拒否は別の資源の事実なので、その Quarantine も立つ
  expect(questions(f.db).map((q) => q.question_quarantine_kind).sort()).toEqual(overlap === "refusal" ? ["tableRow", "workerAllotment"] : ["workerAllotment"]);
});

it("人間が止めた session が取り分に当たっても、停止は立たず人間の停止だけが残る", async () => {
  const f = await sessionInTeardown("watchdog");
  f.watchdog.stopSession(f.task.id, () => recordHumanStop(f.db, f.task.id, "enough", f.clock.now(), "webui"));

  await hitThenExit(f);

  expect(questions(f.db).map((q) => q.title)).toEqual([`stopped by human: ${f.task.title}`]);
  expect(returns(f)).toEqual([]);
});

it("決着した後に取り分に当たった session は停止を立てない —— 走らせ直す task が無い", async () => {
  const f = await sessionInTeardown("complete");

  await hitThenExit(f);

  expect(questions(f.db)).toEqual([]);
  expect(getTask(f.db, f.task.id)?.status).toBe("done");
});

it("exit の分類待ちは slot を握り、解決後に逐語付きの failure question を1枚立てる(ADR 0309)", async () => {
  const f = await sessionInTeardown("watchdog");
  let classify!: (facts: WorkerExitFacts) => void;
  const classification = new Promise<WorkerExitFacts>((resolve) => { classify = resolve; });
  f.watchdog.onWorkerExited(f.task.id, { ...QUIET_EXIT, last_message: "LAST", reported_error: "ERROR", stderr_tail: "STDERR" }, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: classification });
  await settle();
  expect(questions(f.db)).toEqual([]);
  expect(f.slot.currentTaskId).toBe(f.task.id);
  expect(markedSession(f.db)).toBeUndefined();

  classify({ capInterrupted: false });
  await settle();
  const [question, ...more] = questions(f.db);
  expect(more).toEqual([]);
  expect(question?.title).toBe("worker exited without reporting: one");
  expect(question?.purpose).toContain("last message from the worker:\nLAST\n\nerror reported by the CLI:\nERROR\n\nstderr tail:\nSTDERR");
});

it("満杯の分類は in_progress のまま後始末へ入り、空の観測で todo へ戻る(ADR 0309)", async () => {
  const f = await sessionInTeardown("watchdog");
  registerTask(f.db, { type: "work", title: "next", purpose: "why", completion_criteria: "done" }, f.clock.now(), ...HUMAN_WEBUI);
  let classify!: (facts: WorkerExitFacts) => void;
  f.watchdog.onWorkerExited(f.task.id, QUIET_EXIT, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: new Promise<WorkerExitFacts>((resolve) => { classify = resolve; }) });
  classify({ capInterrupted: true });
  await settle();
  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(markedSession(f.db)?.taskId).toBe(f.task.id);
  expect(f.slot.inTeardown).toBe(true);
  expect(questions(f.db)).toEqual([]);
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await vi.waitFor(() => expect(f.slot.currentTaskId).toBeNull());
  expect(nextSlotTask(f.db)?.id).toBe(f.task.id);
  expect(listEvents(f.db, f.task.id).some((event) => event.kind === "cap_interrupted")).toBe(true);
});

it.each([false, true])("人間の停止後の分類 %s は何も書かない(ADR 0309)", async (cap) => {
  const f = await sessionInTeardown("watchdog");
  let classify!: (facts: WorkerExitFacts) => void;
  f.watchdog.onWorkerExited(f.task.id, QUIET_EXIT, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: new Promise<WorkerExitFacts>((resolve) => { classify = resolve; }) });
  f.watchdog.stopSession(f.task.id, () => recordHumanStop(f.db, f.task.id, "stop now", f.clock.now(), "webui"));
  const events = listEvents(f.db, f.task.id);
  const before = questions(f.db);
  classify({ capInterrupted: cap });
  await settle();
  expect(listEvents(f.db, f.task.id)).toEqual(events);
  expect(questions(f.db)).toEqual(before);
  expect(before).toHaveLength(1);
  expect(before[0]?.title).toBe("stopped by human: one");
});

it.each(["before-timeout", "timeout", "empty-before-stop"] as const)("%s: 人間の停止の後始末と同じ task の再 pickup 後も、旧 session の満杯の分類を捨てる(ADR 0309)", async (order) => {
  const f = await sessionInTeardown("watchdog");
  await f.clock.advance(CONFIG.timeLimits.work + CONFIG.grace);
  if (order !== "before-timeout") await f.clock.advance(CONFIG.reclaimTimeout - 1);
  let classify!: (facts: WorkerExitFacts) => void;
  f.watchdog.onWorkerExited(f.task.id, QUIET_EXIT, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: new Promise<WorkerExitFacts>((resolve) => { classify = resolve; }) });
  if (order === "empty-before-stop") {
    f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
    await settle();
  }
  if (order === "timeout") await f.clock.advance(1);
  f.watchdog.stopSession(f.task.id, () => recordHumanStop(f.db, f.task.id, "stop now", f.clock.now(), "webui"));
  if (order === "empty-before-stop") {
    await settle();
    expect(f.slot.currentTaskId).toBeNull();
    expect(openQuarantineQuestion(f.db, "containment", null)).toBeUndefined();
  } else f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await vi.waitFor(() => expect(f.slot.currentTaskId).toBeNull());
  const failure = questions(f.db).find((question) => question.parent_id === f.task.id)!;
  answerQuestionViaWebui(f.db, getTask(f.db, failure.id)!, ["retry"], f.clock.now());
  await f.clock.advance(1);
  const retried = pickupTask(f.db, getTask(f.db, f.task.id)!, "deckhand", f.clock.now())!;
  expect(retried.status).toBe("in_progress");
  f.slot.occupy(retried.id, sessionId(f.db, retried.id));
  f.containers.open(String(sessionId(f.db, retried.id)), "worker_session");
  f.runtime.hold(String(sessionId(f.db, retried.id)));
  const events = listEvents(f.db, f.task.id);

  classify({ capInterrupted: true });
  await settle();

  expect(listEvents(f.db, f.task.id)).toEqual(events);
  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(f.slot.currentTaskId).toBe(f.task.id);
  expect(f.slot.inTeardown).toBe(false);
  expect(markedSession(f.db)).toBeUndefined();
});

it.each([
  [false, ["worker exited without reporting: one"]],
  [true, []],
] as const)("exit の後、分類を待つ間に時間制限を越えた session の分類 %s は、満杯なら todo へ戻り、そうでなければ報告なき exit の failure question を1枚立てる(issue #2005 / ADR 0145 決定4)", async (cap, titles) => {
  const f = await sessionInTeardown("watchdog");
  let classify!: (facts: WorkerExitFacts) => void;
  f.watchdog.onWorkerExited(f.task.id, QUIET_EXIT, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: new Promise<WorkerExitFacts>((resolve) => { classify = resolve; }) });
  await f.clock.advance(CONFIG.timeLimits.work);
  expect(f.worker.gracefulStops).toEqual([f.task.id]);
  classify({ capInterrupted: cap });
  await settle();
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await f.clock.advance(CONFIG.grace);
  await vi.waitFor(() => expect(f.slot.currentTaskId).toBeNull());

  expect(questions(f.db).map((q) => q.title)).toEqual(titles);
  expect(nextSlotTask(f.db)?.id).toBe(cap ? f.task.id : undefined);
});

it.each([false, true])("時間制限の停止後の分類 %s は満杯なら cap、そうでなければ梯子だけが受ける(ADR 0309)", async (cap) => {
  const f = await sessionInTeardown("watchdog");
  await f.clock.advance(CONFIG.timeLimits.work);
  expect(f.worker.gracefulStops).toEqual([f.task.id]);
  let classify!: (facts: WorkerExitFacts) => void;
  f.watchdog.onWorkerExited(f.task.id, QUIET_EXIT, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: new Promise<WorkerExitFacts>((resolve) => { classify = resolve; }) });
  classify({ capInterrupted: cap });
  await settle();
  expect(questions(f.db)).toEqual([]);
  expect(f.slot.inTeardown).toBe(cap);
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  if (!cap) await f.clock.advance(CONFIG.grace);
  await vi.waitFor(() => expect(f.slot.currentTaskId).toBeNull());
  if (cap) {
    expect(questions(f.db)).toEqual([]);
    expect(nextSlotTask(f.db)?.id).toBe(f.task.id);
    expect(listEvents(f.db, f.task.id).some((event) => event.kind === "cap_interrupted")).toBe(true);
  } else {
    expect(questions(f.db)).toHaveLength(1);
    expect(questions(f.db)[0]?.title).toBe("watchdog killed task: one");
  }
});

it.each(["slot", "status", "teardown"] as const)("分類解決時に %s を再観測し、既に決着した session を動かさない(ADR 0309)", async (gate) => {
  const f = await sessionInTeardown("watchdog");
  let classify!: (facts: WorkerExitFacts) => void;
  f.watchdog.onWorkerExited(f.task.id, QUIET_EXIT, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: new Promise<WorkerExitFacts>((resolve) => { classify = resolve; }) });
  if (gate === "slot") {
    f.slot.release();
    f.slot.occupy("another-task", sessionId(f.db, "another-task"));
  } else if (gate === "status") {
    completeOnTaskBranch(f.db, f.task, "deckhand", f.clock.now());
  } else {
    markTeardown(f.db, f.task.id, f.clock.now());
  }
  const before = listEvents(f.db, f.task.id);
  classify({ capInterrupted: true });
  await settle();
  expect(listEvents(f.db, f.task.id)).toEqual(before);
  expect(questions(f.db)).toEqual([]);
});

it("cap settlement supersedes an already pending watchdog reclaim callback", async () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const runtime = new FakeContainerRuntime();
  const containers = new ProcessContainers(runtime, new FakeWorkerArea());
  const task = pickupTask(db, registerTask(db, { type: "work", title: "one", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI), "deckhand", clock.now())!;
  slot.occupy(task.id, sessionId(db, task.id));
  containers.open(String(sessionId(db, task.id)), "worker_session");
  runtime.hold(String(sessionId(db, task.id)));
  const watchdog = startWatchdog({ db, clock, slot, containers, worker: new ScriptedWorker(clock), pollNow: () => {}, config: { timeLimits: { work: MIN }, grace: MIN, reclaimTimeout: 5 * MIN } });
  await clock.advance(2 * MIN);
  expect(runtime.forceReclaims).toEqual([String(sessionId(db, task.id))]);
  watchdog.onWorkerExited(task.id, QUIET_EXIT, { sessionId: sessionId(db, task.id), workerSpawnedEventId: appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: clock.now() }), turnRan: true, writes: [], classification: { capInterrupted: true } });
  runtime.fireEmpty(String(sessionId(db, task.id)));
  await settle();
  expect(questions(db)).toEqual([]);
  expect(getTask(db, task.id)?.status).toBe("todo");
  expect(slot.currentTaskId).toBeNull();
});

it("走っている間に表から消えた行の 404 は行の Quarantine を立てず、row_refused を残して failure question 無しに位置を変えずに todo へ戻る(issue #1265 / ADR 0333 決定1)", async () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const { provider, model, effort } = loadExecutionSettingTable(db)[0]!;
  const task = pickupTask(db, registerTask(db, { type: "work", title: "refused", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI), "deckhand", clock.now())!;
  slot.occupy(task.id, sessionId(db, task.id));
  // 走っている間に別のタスクを先頭へ置く —— 断られたタスクがその前へ割り込まないことを見るため
  const other = moveTask(db, registerTask(db, { type: "work", title: "queued after", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI), null, clock.now(), ...HUMAN_WEBUI);
  applyExecutionSettingsChange(db, { setting: "delete_row", provider, model, effort }, "webui", clock.now());

  const containers = new ProcessContainers(new FakeContainerRuntime(), new FakeWorkerArea());
  containers.open(String(sessionId(db, task.id)), "worker_session");
  exitToWatchdog({ db, clock, slot, containers }, task.id, { turnRan: false, stop: { refusal: { provider, model, cause: "api_404", worker_spawned_event_id: 1 } }, writes: [], classification: { capInterrupted: false } });
  await settle();

  expect(openQuarantineValues(db, "tableRow")).toEqual([]);
  expect(listEvents(db, task.id).some((e) => e.kind === "row_refused")).toBe(true);
  expect(nextSlotTask(db)?.id).toBe(other.id);
  expect(getTask(db, task.id)?.sort_key).toBe(task.sort_key);
  expect(questions(db)).toEqual([]);
});

it("ターンが走った後の 404 は行の Quarantine を立て、todo へ戻らず報告なき exit の failure question と2枚になる(ADR 0338 決定3)", async () => {
  const f = await sessionInTeardown("watchdog");
  const { provider, model } = loadExecutionSettingTable(f.db)[0]!;

  f.watchdog.onWorkerExited(f.task.id, { ...QUIET_EXIT, exit_code: 1 }, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, stop: { refusal: { provider, model, cause: "api_404", worker_spawned_event_id: 1 } }, writes: [], classification: { capInterrupted: false } });
  await settle();

  expect(openQuarantineValues(f.db, "tableRow")).toEqual([`${provider}/${model}`]);
  expect(questions(f.db).map((q) => q.title)).toContain("worker exited without reporting: one");
  expect(questions(f.db)).toHaveLength(2);
  expect(listBoard(f.db).find((t) => t.id === f.task.id)?.status).toBe("blocked");
  // todo へ戻っていないので、戻りの event(row_refused)は書かない
  expect(listEvents(f.db, f.task.id).map((e) => e.kind)).not.toContain("row_refused");
});

it("時間制限の停止の梯子の途中でターンが走った session が 404 で終わると、行の Quarantine だけを先に立て、失敗の記録は梯子に任せる(ADR 0338 決定2・3)", async () => {
  const f = await sessionInTeardown("watchdog");
  const { provider, model } = loadExecutionSettingTable(f.db)[0]!;
  await f.clock.advance(CONFIG.timeLimits.work);
  expect(f.worker.gracefulStops).toEqual([f.task.id]);

  f.watchdog.onWorkerExited(f.task.id, { ...QUIET_EXIT, exit_code: 1 }, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, stop: { refusal: { provider, model, cause: "api_404", worker_spawned_event_id: 1 } }, writes: [], classification: { capInterrupted: false } });
  await settle();

  expect(openQuarantineValues(f.db, "tableRow")).toEqual([`${provider}/${model}`]);
  expect(questions(f.db).map((q) => q.title)).not.toContain("worker exited without reporting: one");
  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
});

it("ターンが走った後に行でない Interview の対象が 404 で断られると、対象の question と failure question の2枚になり、todo へ戻らず target_refused を証拠に残す(ADR 0338 決定3 / ADR 0199 決定4)", () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const containers = new ProcessContainers(new FakeContainerRuntime(), new FakeWorkerArea());
  const examinee = pickupTask(db, interviewExaminee(db, clock.now()), "deckhand", clock.now())!;
  // 対象の opus / high は種の表の行ではない —— 行でない対象(ADR 0199 決定2)
  const target = unrowedTarget(db, examinee)!;
  slot.occupy(examinee.id, sessionId(db, examinee.id));
  containers.open(String(sessionId(db, examinee.id)), "worker_session");

  exitToWatchdog({ db, clock, slot, containers }, examinee.id, { turnRan: true, stop: { refusal: { provider: target.provider, model: target.model, cause: "api_404", worker_spawned_event_id: 1 } }, writes: [], classification: { capInterrupted: false } });

  expect(questions(db).map((q) => q.question_quarantine_kind ?? q.title)).toEqual(expect.arrayContaining(["interviewTarget", `worker exited without reporting: ${examinee.title}`]));
  expect(questions(db)).toHaveLength(2);
  expect(listBoard(db).find((t) => t.id === examinee.id)?.status).toBe("blocked");
  expect(listEvents(db, examinee.id).find((e) => e.kind === "target_refused")?.payload).toMatchObject({ cause: "api_404" });
});

it("ターン後に断られた行でない対象を「この対象は測らない」で外すと、その受験者の failure question も倒れ、兄弟の root は残る(ADR 0338 決定3 / ADR 0199 決定4、issue #2824)", () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const containers = new ProcessContainers(new FakeContainerRuntime(), new FakeWorkerArea());
  // 対象を2つ持つ Interview —— 外した後も兄弟の受験者が root を残すので、root の cancel の連鎖に頼らず受験者の cancel だけを見る
  const root = registerTask(
    db,
    { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }, { provider: "anthropic", model: "claude-sonnet-5-5", effort: "high" }] },
    clock.now(),
    ...HUMAN_WEBUI,
  );
  const examinees = poseAccepted(db, root, { title: "add a parser", probe: "write a parser", completion_criteria: "the parser works", rubric: "tests pass" }, "auditor", clock.now(), "worker", POSED_HEAD);
  const examinee = pickupTask(db, examinees.find((e) => unrowedTarget(db, e) !== undefined)!, "deckhand", clock.now())!;
  const target = unrowedTarget(db, examinee)!;
  slot.occupy(examinee.id, sessionId(db, examinee.id));
  containers.open(String(sessionId(db, examinee.id)), "worker_session");
  exitToWatchdog({ db, clock, slot, containers }, examinee.id, { turnRan: true, stop: { refusal: { provider: target.provider, model: target.model, cause: "api_404", worker_spawned_event_id: 1 } }, writes: [], classification: { capInterrupted: false } });
  const targetQuestion = questions(db).find((q) => q.question_quarantine_kind === "interviewTarget")!;
  const failureQuestion = questions(db).find((q) => q.title === `worker exited without reporting: ${examinee.title}`)!;

  answerQuestionViaWebui(db, getTask(db, targetQuestion.id)!, [DROP_TARGET_OPTION], clock.now());

  expect(getTask(db, examinee.id)?.status).toBe("cancelled");
  expect(getTask(db, failureQuestion.id)?.status).toBe("cancelled");
  expect(questions(db).filter((q) => q.status === "todo")).toEqual([]);
  expect(getTask(db, root.id)?.status).not.toBe("cancelled");
});

it("資源の停止と上限到達の分類の Promise が同じ束で届くと、Promise の解決後に1度だけ決め、0ターンの session は todo へ戻る(ADR 0338 決定2)", async () => {
  const f = await sessionInTeardown("watchdog");
  const spawned = appendEvent(f.db, { taskId: f.task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: f.clock.now() });
  let classify!: (facts: WorkerExitFacts) => void;
  const stop = { kind: "session_stopped_by_resource", quarantine: "workerMcpReachability", value: "codex", reason: "exited with code 1", worker_spawned_event_id: spawned } as const;

  f.watchdog.onWorkerExited(f.task.id, { ...QUIET_EXIT, exit_code: 1 }, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: false, stop: { registered: stop }, writes: [], classification: new Promise<WorkerExitFacts>((resolve) => { classify = resolve; }) });
  await settle();
  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");

  classify({ capInterrupted: false });
  await settle();
  expect(getTask(f.db, f.task.id)?.status).toBe("todo");
  expect(listEvents(f.db, f.task.id).filter((e) => e.kind === "session_stopped_by_resource").map((e) => e.payload)).toEqual([stop]);
  expect(questions(f.db)).toEqual([]);
});

it("行の拒否で後始末の印の書き込みが落ちると、行の Quarantine も row_refused も残らず、タスクは in_progress のまま、落ちた後始末が1枚立つ(issue #1935 / ADR 0342 決定6)", () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const { provider, model } = loadExecutionSettingTable(db)[0]!;
  const task = pickupTask(db, registerTask(db, { type: "work", title: "refused", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI), "deckhand", clock.now())!;
  slot.occupy(task.id, sessionId(db, task.id));
  failTeardownMark(db);

  const containers = new ProcessContainers(new FakeContainerRuntime(), new FakeWorkerArea());

  expect(() =>
    exitToWatchdog({ db, clock, slot, containers }, task.id, { turnRan: false, stop: { refusal: { provider, model, cause: "api_404", worker_spawned_event_id: 1 } }, writes: [], classification: { capInterrupted: false } }),
  ).not.toThrow();

  expect(getTask(db, task.id)?.status).toBe("in_progress");
  expect(listEvents(db, task.id).some((e) => e.kind === "row_refused")).toBe(false);
  expect(questions(db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
});

/** 準備まで済んで worker を起動する前に資源が止めた pickup(ADR 0274)。容器は盤面が開いたまま空 —— process は1つも無い。
 *  先頭に別のタスクを置くのは、戻ったタスクがその前へ割り込まないことを見るため(ADR 0333 決定1)。 */
async function stoppedBeforeSpawn(taskWorkspace?: string) {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const ws = await makeWorkspace("sandbox");
  const slot = new Slot();
  const runtime = new FakeContainerRuntime();
  const containers = new ProcessContainers(runtime, new FakeWorkerArea());
  const registered = registerTask(db, { type: "work", title: "stopped", purpose: "why", completion_criteria: "done", workspace: taskWorkspace }, clock.now(), ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, "deckhand", clock.now(), { assignee: "deckhand", workspace: ws.name })!;
  slot.occupy(task.id, sessionId(db, task.id));
  containers.open(String(sessionId(db, task.id)), "worker_session");
  const place = taskWorkspace ? undefined : await prepareAtPickup(db, ws, task);
  moveTask(db, registerTask(db, { type: "work", title: "queued after", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI), null, clock.now(), ...HUMAN_WEBUI);
  const triggered: string[] = [];
  const resolve = (name: string | null) => {
    if (name === "ghost") throw new UnknownWorkspaceError(name);
    return ws;
  };
  const handler = queueReturnHandler({ db, clock, slot, resolve, pollNow: () => triggered.push("pollNow") }, containers, { defaultWorkspaceName: ws.name });
  return { db, clock, ws, place, slot, runtime, containers, task, triggered, resolve, handler };
}

it("worker を起動する前に資源の Quarantine が止めた pickup は、failure question も spawn_failed も無く位置を変えずに todo へ戻り、後始末が休止位置へ戻して枠と容器を空ける(ADR 0274 / ADR 0333 決定1)", async () => {
  const f = await stoppedBeforeSpawn();
  const branch = `task/${f.task.id}`;
  const tip = git(f.ws.path, "rev-parse", branch);
  // ADR 0356 決定1・2: 準備は名前の場所の HEAD を動かさず task の checkout を開く(旧: 名前の場所の HEAD がタスクブランチに乗った)
  expect(existsSync(join(f.place!.path, ".git"))).toBe(true);
  const stop = { quarantine: "workspaceContainment", value: "codex/sandbox", reason: "Codex still reports these skills enabled" } as const;
  registerQuarantine(f.db, stop.quarantine, stop.value, stop.reason, f.clock.now());

  f.handler(f.task.id, sessionId(f.db, f.task.id), { kind: "pickup_stopped", ...stop });
  await settle();

  const returned = getTask(f.db, f.task.id)!;
  expect(returned.status).toBe("todo");
  expect(returned.sort_key).toBe(f.task.sort_key);
  expect(nextSlotTask(f.db)?.title).toBe("queued after");
  // pickup が書いた assignee / workspace は戻すときに消さない(ADR 0274 決定5)
  expect([returned.assignee, returned.workspace]).toEqual(["deckhand", f.ws.name]);
  const kinds = listEvents(f.db, f.task.id).map((e) => e.kind);
  expect(kinds).not.toContain("spawn_failed");
  expect(listEvents(f.db, f.task.id).filter((e) => e.kind === "pickup_stopped").map((e) => e.payload)).toEqual([{ kind: "pickup_stopped", ...stop }]);
  expect(questions(f.db).map((q) => q.id)).toEqual([openQuarantineQuestion(f.db, "workspaceContainment", "codex/sandbox")!.id]);
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(git(f.ws.path, "rev-parse", branch)).toBe(tip);
  expect(existsSync(f.place!.path)).toBe(false);
  expect(f.slot.currentTaskId).toBeNull();
  expect(markedSession(f.db)).toBeUndefined();
  expect(f.runtime.forceReclaims).toEqual([String(sessionId(f.db, f.task.id))]);
  f.containers.preflight();
  expect(f.runtime.preflightLive.at(-1)).toEqual(new Set());
  expect(f.triggered).toEqual(["pollNow"]);
});

it.each([
  { quarantine: "workspace", value: "other", reason: "unknown workspace: other" },
  { quarantine: "agent", value: "other-agent", reason: "unknown agent: other-agent" },
  { quarantine: "workspaceContainment", value: "codex/other", reason: "unsafe settings" },
] as const)("停止の門が外さない $quarantine の停止は spawn_failed と failure question になり、task は blocked になる(ADR 0368 決定1・2)", async (stop) => {
  const f = await stoppedBeforeSpawn("sandbox");
  registerQuarantine(f.db, stop.quarantine, stop.value, stop.reason, f.clock.now());

  f.handler(f.task.id, sessionId(f.db, f.task.id), { kind: "pickup_stopped", ...stop });
  await settle();

  expect(listBoard(f.db).find(({ id }) => id === f.task.id)?.status).toBe("blocked");
  const events = listEvents(f.db, f.task.id);
  const message = `the stop gate does not exclude this task for ${stop.quarantine} "${stop.value}"`;
  expect(events.filter(({ kind }) => kind === "spawn_failed").map(({ payload }) => payload)).toEqual([
    { kind: "spawn_failed", error_code: null, message },
  ]);
  expect(events.map(({ kind }) => kind)).not.toContain("pickup_stopped");
  const [question] = questions(f.db).filter(({ parent_id }) => parent_id === f.task.id);
  expect(questionKindOf(question!).kind).toBe("failure");
  expect(question!.purpose).toContain(message);
});

/** 準備が task ブランチへの checkout より前に落ちた pickup(ADR 0274 決定3)。git は動く —— remote 正本の宣言に origin が無く、
 *  準備は checkout の前に fetch で投げる(宣言と clone の照合は手前の pickup の門、ADR 0329 追記 決定7)。`prior` は同じ workspace で別の task が先に拾われ、後始末まで終えていたか。 */
async function stoppedBeforeCheckout(prior: boolean) {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const ws = await makeWorkspace("sandbox");
  const slot = new Slot();
  const runtime = new FakeContainerRuntime();
  const containers = new ProcessContainers(runtime, new FakeWorkerArea());
  const triggered: string[] = [];
  const deps = { db, clock, slot, resolve: () => ws, pollNow: () => triggered.push("pollNow") };
  if (prior) {
    const earlier = pickupTask(db, registerTask(db, { type: "work", title: "earlier", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI), "deckhand", clock.now())!;
    slot.occupy(earlier.id, sessionId(db, earlier.id));
    await prepareAtPickup(db, ws, earlier);
    escalateTask(db, earlier, { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] }, "deckhand", clock.now(), "worker");
    markTeardown(db, earlier.id, clock.now());
    slot.enterTeardown();
    await runTeardown(deps, earlier.id, teardownStep(db, earlier.id));
    expect(slot.currentTaskId).toBeNull();
    triggered.length = 0;
  }
  const task = pickupTask(db, registerTask(db, { type: "work", title: "stopped", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI), "deckhand", clock.now(), { assignee: "deckhand", workspace: ws.name })!;
  slot.occupy(task.id, sessionId(db, task.id));
  containers.open(String(sessionId(db, task.id)), "worker_session");
  const failure = await prepareAtPickup(db, { ...ws, repo: "https://github.com/acme/elsewhere.git" }, task).then(() => undefined, (err: unknown) => err);
  expect(failure).toBeInstanceOf(Error);
  const stop = quarantineWorkspace(db, ws.name, failure, clock.now());
  const handler = queueReturnHandler(deps, containers, { defaultWorkspaceName: ws.name });
  return { db, clock, ws, slot, runtime, containers, task, triggered, deps, stop, handler };
}

/** 触っていない checkout は休止位置のまま、止めた Quarantine は止めた理由だけを持ち、task は拾われる前の位置の todo、枠と印は空き、契機は1回。 */
function expectUntouchedReturn(f: Awaited<ReturnType<typeof stoppedBeforeCheckout>>, slot: Slot = f.slot): void {
  const question = openQuarantineQuestion(f.db, "workspace", f.ws.name)!;
  expect(listEvents(f.db, question.id).map((e) => e.kind)).not.toContain("quarantine_refired");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  const returned = getTask(f.db, f.task.id)!;
  expect(returned.status).toBe("todo");
  expect(returned.sort_key).toBe(f.task.sort_key);
  expect(listEvents(f.db, f.task.id).filter((e) => e.kind === "pickup_stopped").map((e) => e.payload)).toEqual([{ kind: "pickup_stopped", ...f.stop }]);
  expect(slot.currentTaskId).toBeNull();
  expect(markedSession(f.db)).toBeUndefined();
  expect(f.triggered).toEqual(["pollNow"]);
}

it.each([
  ["別の task の pickup と後始末の後", true],
  ["1度も拾われていない workspace", false],
])("準備が checkout より前に落ちた pickup の後始末は checkout に触れず、止めた Quarantine に偽の理由を積まずに枠を空ける —— %s(ADR 0274 決定3)", async (_, prior) => {
  const f = await stoppedBeforeCheckout(prior);

  f.handler(f.task.id, sessionId(f.db, f.task.id), { kind: "pickup_stopped", ...f.stop });
  await settle();

  expectUntouchedReturn(f);
});

/** 盤面がこの後始末の途中で落ちた: 回収済み観測は届かず(容器が空にならないホスト)、新しい盤面の枠で起動時の復旧が走らせる。 */
function restartMidTeardown(f: { db: Db; clock: FakeClock; triggered: string[] }, resolve: (name: string | null) => WorkspaceConfig): Slot {
  const slot = new Slot();
  void resumeUnfinishedTeardown({ db: f.db, clock: f.clock, slot, resolve, pollNow: () => f.triggered.push("pollNow") });
  return slot;
}

it.each([
  ["そのまま", false],
  ["再起動を跨いで", true],
])("registry drift で止まった pickup の後始末は、解決できない workspace の開いた quarantine に何も足さずに枠を空ける —— %s(ADR 0274 決定3)", async (_, restart) => {
  const f = await stoppedBeforeSpawn("ghost");
  expect(resolveOrQuarantine(f.db, f.resolve, "ghost", f.clock.now())).toBeUndefined();
  const question = openQuarantineQuestion(f.db, "workspace", "ghost")!;
  if (restart) f.runtime.hold(String(sessionId(f.db, f.task.id)));

  f.handler(f.task.id, sessionId(f.db, f.task.id), { kind: "pickup_stopped", quarantine: "workspace", value: "ghost", reason: "unknown workspace: ghost" });
  await settle();
  const slot = restart ? restartMidTeardown(f, f.resolve) : f.slot;
  await settle();

  expect(getTask(f.db, f.task.id)?.status).toBe("todo");
  expect(questions(f.db).map((q) => q.id)).toEqual([question.id]);
  expect(listEvents(f.db, question.id).map((e) => e.kind)).not.toContain("quarantine_refired");
  expect(slot.currentTaskId).toBeNull();
  expect(markedSession(f.db)).toBeUndefined();
  expect(f.triggered).toEqual(["pollNow"]);
});

/** task の checkout を開いた後に registry から名前が消えた(drift)session と、その名前を解けない resolver。 */
async function driftedAfterCheckout() {
  const f = await stoppedBeforeSpawn();
  const gone = (name: string | null): WorkspaceConfig => {
    throw new UnknownWorkspaceError(name ?? f.ws.name);
  };
  return { ...f, checkout: f.place!.path, gone, deps: { db: f.db, clock: f.clock, slot: f.slot, resolve: gone, pollNow: () => f.triggered.push("pollNow") } };
}

/** 後始末が drift の観測者として Quarantine を1枚だけ立て、解放は飛ばして checkout を残し、枠と印を空けた。理由は解決の失敗だけで在り処を書かず、
 *  本文は受理が済まなかった解放をやり直すと告げる(ADR 0369 決定6 —— 旧: 理由に在り処を書いた ADR 0363 決定4 の前半)。 */
function expectDriftObservedOnce(f: Awaited<ReturnType<typeof driftedAfterCheckout>>, slot: Slot): void {
  const question = openQuarantineQuestion(f.db, "workspace", f.ws.name)!;
  expect(questions(f.db).filter((q) => q.question_quarantine_kind === "workspace").map((q) => q.id)).toEqual([question.id]);
  expect(getTask(f.db, question.id)?.purpose).toContain(`unknown workspace: ${f.ws.name}`);
  expect(getTask(f.db, question.id)?.purpose).not.toContain("The board kept the task checkout");
  expect(getTask(f.db, question.id)?.purpose).not.toContain(f.checkout);
  expect(getTask(f.db, question.id)?.purpose).toContain(OWED_RELEASE_SENTENCE);
  expect(listEvents(f.db, question.id).map((e) => e.kind)).not.toContain("quarantine_refired");
  expect(existsSync(f.checkout)).toBe(true);
  expect(slot.currentTaskId).toBeNull();
  expect(markedSession(f.db)).toBeUndefined();
  expect(f.triggered).toEqual(["pollNow"]);
}

it.each([
  ["そのまま", false],
  ["再起動を跨いで", true],
])("門が成功した後、後始末までの間に drift した完了の後始末は、Quarantine を1枚立てて解放を飛ばし、checkout を残す —— %s(ADR 0363 決定2 / ADR 0369 決定6)", async (_, restart) => {
  const f = await driftedAfterCheckout();
  completeOnTaskBranch(f.db, f.task, "deckhand", f.clock.now());
  markTeardown(f.db, f.task.id, f.clock.now());
  f.slot.enterTeardown();

  const slot = restart ? restartMidTeardown(f, f.gone) : f.slot;
  if (!restart) await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));
  await settle();

  expect(getTask(f.db, f.task.id)?.status).toBe("done");
  expectDriftObservedOnce(f, slot);
});

it.each([
  ["そのまま", false],
  ["再起動を跨いで", true],
])("エスカレーションした session の後始末は drift の最初の観測者なので、解決できない workspace を quarantine し、checkout を残す —— %s(ADR 0363 決定2 / ADR 0369 決定6)", async (_, restart) => {
  const f = await driftedAfterCheckout();
  escalateTask(f.db, f.task, { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] }, "deckhand", f.clock.now(), "worker");
  markTeardown(f.db, f.task.id, f.clock.now());
  f.slot.enterTeardown();
  expect(openQuarantineQuestion(f.db, "workspace", f.ws.name)).toBeUndefined();

  const slot = restart ? restartMidTeardown(f, f.gone) : f.slot;
  if (!restart) await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));
  await settle();

  expectDriftObservedOnce(f, slot);
});

it("process を持たなかった session の後始末も、開いた question が無ければ drift の観測者として Quarantine を1枚立て、checkout を残す(ADR 0366 決定3 / ADR 0369 決定6)", async () => {
  const f = await driftedAfterCheckout();
  expect(openQuarantineQuestion(f.db, "workspace", f.ws.name)).toBeUndefined();

  recordContainerHaltHandler(f.deps, f.containers)(f.task.id, sessionId(f.db, f.task.id), new RecordContainerError(f.task.id, "/logs", "EACCES"));
  await settle();

  expect(getTask(f.db, f.task.id)?.status).toBe("todo");
  expectDriftObservedOnce(f, f.slot);
});

// issue #3121 の観測: 後始末が drift の Quarantine を commit した後、印を消す前に process が落ちた盤面
it.each([
  ["エスカレーション", "escalate"],
  ["完了", "complete"],
] as const)("drift の Quarantine を立てた後で印を消す前に落ちた%sの後始末の起動時の復旧は、開いた question に何も足さずに枠と印を空ける(ADR 0366 決定1)", async (_, settle_) => {
  const f = await driftedAfterCheckout();
  if (settle_ === "escalate") escalateTask(f.db, f.task, { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] }, "deckhand", f.clock.now(), "worker");
  else completeOnTaskBranch(f.db, f.task, "deckhand", f.clock.now());
  markTeardown(f.db, f.task.id, f.clock.now());
  quarantineWorkspace(f.db, f.ws.name, new UnknownWorkspaceError(f.ws.name), f.clock.now());
  const question = openQuarantineQuestion(f.db, "workspace", f.ws.name)!;

  const slot = restartMidTeardown(f, f.gone);
  await settle();

  expect(listEvents(f.db, question.id).map((e) => e.kind)).toEqual(["task_registered"]);
  expect(slot.currentTaskId).toBeNull();
  expect(markedSession(f.db)).toBeUndefined();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("準備が checkout より前に落ちた pickup の後始末が再起動で途切れても、起動時の復旧は途切れなかった後始末と同じところへ着く(ADR 0274 決定3)", async () => {
  const f = await stoppedBeforeCheckout(true);
  f.runtime.hold(String(sessionId(f.db, f.task.id)));

  f.handler(f.task.id, sessionId(f.db, f.task.id), { kind: "pickup_stopped", ...f.stop });
  await settle();
  expect(markedSession(f.db)?.taskId).toBe(f.task.id);
  const slot = restartMidTeardown(f, () => f.ws);
  await settle();

  expectUntouchedReturn(f, slot);
});

/** 準備が checkout より前に落ちた pickup の後始末を、容器で止めたままにする(issue #2257)。 */
async function heldMidTeardown() {
  const f = await stoppedBeforeCheckout(true);
  f.runtime.hold(String(sessionId(f.db, f.task.id)));
  f.handler(f.task.id, sessionId(f.db, f.task.id), { kind: "pickup_stopped", ...f.stop });
  await settle();
  expect(markedSession(f.db)?.taskId).toBe(f.task.id);
  return f;
}

const cancelDefaults = (f: Awaited<ReturnType<typeof stoppedBeforeCheckout>>) => ({ defaultWorkspaceName: f.ws.name, defaultAgentName: "deckhand", quarantined: quarantineStops(f.db) });

it.each([
  ["回収済み観測で", false],
  ["再起動を跨いで", true],
])("準備が checkout より前に落ちた pickup が後始末の途中で直接 cancel されても、修理したばかりの workspace に偽の Quarantine を立てずに枠を空ける —— %s(ADR 0274 決定3 / issue #2257)", async (_, restart) => {
  const f = await heldMidTeardown();
  answerQuestionViaWebui(f.db, getTask(f.db, openQuarantineQuestion(f.db, "workspace", f.ws.name)!.id)!, ["repaired by hand"], f.clock.now());
  cancelTaskDirectly(f.db, getTask(f.db, f.task.id)!, null, f.clock.now(), cancelDefaults(f), "webui");

  let slot = f.slot;
  if (restart) slot = restartMidTeardown(f, () => f.ws);
  else f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();

  expect(openQuarantineQuestion(f.db, "workspace", f.ws.name)).toBeUndefined();
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(getTask(f.db, f.task.id)?.status).toBe("cancelled");
  expect(markedSession(f.db)).toBeUndefined();
  expect(slot.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("issue #2257 の対照: 止めた workspace の question を回答する前は、後始末の途中の直接 cancel そのものが資源の門で拒まれる(issue #130)", async () => {
  const f = await heldMidTeardown();

  const cancel = () => cancelTaskDirectly(f.db, getTask(f.db, f.task.id)!, null, f.clock.now(), cancelDefaults(f), "webui");
  expect(cancel).toThrow(DomainError);
  expect(cancel).toThrow(/quarantine confirmation/);
});

/** Interview の root の pickup が面接室を開けず(ADR 0277)、面接室(root id)の quarantine に落ちて後始末に入り、容器で止まったまま
 *  (issue #2271)。`mkdir` は規約の基点がファイルで落ちる(開いた event 無し)、`git` は番地に `.git` という名のファイルがあって
 *  `git init` が落ちる(開いた event 無し)。 */
async function rootHeldMidTeardown(roomBroken: "mkdir" | "git") {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const ws = await makeWorkspace("sandbox");
  const slot = new Slot();
  const runtime = new FakeContainerRuntime();
  const containers = new ProcessContainers(runtime, new FakeWorkerArea());
  const triggered: string[] = [];
  const deps = { db, clock, slot, resolve: () => ws, pollNow: () => triggered.push("pollNow") };
  const registered = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }] }, clock.now(), ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, resolveTaskAgent(registered, "deckhand", "fugu", DEFAULT_INTERVIEWER_NAME), clock.now(), { workspace: ws.name })!;
  slot.occupy(task.id, sessionId(db, task.id));
  containers.open(String(sessionId(db, task.id)), "worker_session");
  const base = join(mkdtempSync(join(tmpdir(), "tidepool-rooms-")), "workspaces");
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  if (roomBroken === "mkdir") writeFileSync(base, "not a directory\n");
  else {
    mkdirSync(join(base, task.id), { recursive: true });
    writeFileSync(join(base, task.id, ".git"), "not a gitfile\n");
  }
  const failure = await Promise.resolve().then(() => openInterviewRoom(db, task, base, clock.now())).then(() => undefined, (err: unknown) => err);
  expect(failure).toBeInstanceOf(Error);
  expect(listEvents(db, task.id).filter((e) => e.kind === "interview_room_opened")).toHaveLength(0);
  const stop = quarantineWorkspace(db, task.id, failure, clock.now());
  runtime.hold(String(sessionId(db, task.id)));
  queueReturnHandler(deps, containers, { defaultWorkspaceName: ws.name })(task.id, sessionId(db, task.id), { kind: "pickup_stopped", ...stop });
  await settle();
  expect(markedSession(db)?.taskId).toBe(task.id);
  return { db, clock, ws, slot, runtime, task, triggered };
}

it.each([
  ["mkdir で落ちた面接室(開いた event 無し)を回収済み観測で", "mkdir", false],
  ["mkdir で落ちた面接室(開いた event 無し)を再起動を跨いで", "mkdir", true],
  ["git init で落ちた面接室(開いた event 無し)を回収済み観測で", "git", false],
  ["git init で落ちた面接室(開いた event 無し)を再起動を跨いで", "git", true],
] as const)("面接室が開けず止まった Interview の root が後始末の途中で直接 cancel されても、後始末は落ちず面接室の Quarantine に偽の理由を積まずに枠を空ける —— %s(ADR 0274 決定3 / ADR 0277 決定3 / issue #2271)", async (_, broken, restart) => {
  const f = await rootHeldMidTeardown(broken);
  const room = openQuarantineQuestion(f.db, "workspace", f.task.id)!;
  // 面接室の quarantine は root id で立ち、root の workspace 列は実環境なので、直接 cancel の門(issue #130)は掛からない —— setup であって釘ではない
  cancelTaskDirectly(f.db, getTask(f.db, f.task.id)!, null, f.clock.now(), { defaultWorkspaceName: f.ws.name, defaultAgentName: "deckhand", interviewerName: DEFAULT_INTERVIEWER_NAME, quarantined: quarantineStops(f.db) }, "webui");
  expect(getTask(f.db, f.task.id)?.status).toBe("cancelled");

  let slot = f.slot;
  if (restart) slot = restartMidTeardown(f, () => f.ws);
  else f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();

  expect(questions(f.db).filter((q) => q.status === "todo").map((q) => q.id)).toEqual([room.id]);
  expect(listEvents(f.db, room.id).map((e) => e.kind)).not.toContain("quarantine_refired");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(getTask(f.db, f.task.id)?.status).toBe("cancelled");
  expect(markedSession(f.db)).toBeUndefined();
  expect(slot.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("準備が task の checkout を開いた後で spawn が落ちた pickup の後始末は、今日どおり退避して task の checkout を消し、名前の場所は休止位置に居る(ADR 0274 決定3 / ADR 0052 決定7 / ADR 0356 決定2)", async () => {
  const f = await stoppedBeforeSpawn();
  // ADR 0356 決定1・2: 準備は task の checkout を開く(旧: 名前の場所の HEAD がタスクブランチに乗った)
  expect(existsSync(join(f.place!.path, ".git"))).toBe(true);
  const failure = { error_code: "ENOENT", message: "spawn claude ENOENT" };
  // 観測点が event を書いてから盤面の一撃を呼ぶ(scheduler / adapter と同じ順)
  appendEvent(f.db, { taskId: f.task.id, actorId: "deckhand", origin: "board", payload: { kind: "spawn_failed", ...failure }, at: f.clock.now() });

  spawnFailureHandler({ db: f.db, clock: f.clock, slot: f.slot, resolve: f.resolve, pollNow: () => f.triggered.push("pollNow") }, f.containers)(f.task.id, sessionId(f.db, f.task.id), failure);
  await settle();

  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(f.place!.path)).toBe(false);
  expect(workspaceNeedsHuman(f.db, f.ws.name)).toBe(false);
  expect(f.slot.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("1度目の pickup で止まり、2度目の pickup で走ってエスカレーションした session は、走った session として退避を通る —— 同じ commit の別ブランチに残した worktree を WIP に載せる(ADR 0274 決定3 / ADR 0481 決定4)", async () => {
  const f = await stoppedBeforeSpawn("sandbox");
  registerQuarantine(f.db, "agent", "deckhand", "unknown agent", f.clock.now());
  f.handler(f.task.id, sessionId(f.db, f.task.id), { kind: "pickup_stopped", quarantine: "agent", value: "deckhand", reason: "unknown agent" });
  await settle();
  expect(f.slot.currentTaskId).toBeNull();

  const picked = pickupTask(f.db, getTask(f.db, f.task.id)!, "deckhand", f.clock.now())!;
  f.slot.occupy(picked.id, sessionId(f.db, picked.id));
  f.containers.open(String(sessionId(f.db, picked.id)), "worker_session");
  const place = await prepareAtPickup(f.db, f.ws, picked);
  // 走った worker が task の checkout で自分のブランチを離れ、成果を別の位置に残した
  git(place.path, "checkout", "--quiet", "-b", "elsewhere");
  await writeFile(`${place.path}/wip.txt`, "work left elsewhere\n");
  appendEvent(f.db, { taskId: picked.id, actorId: "deckhand", origin: "board", at: f.clock.now(), payload: WORKER_SPAWNED });
  escalateTask(f.db, picked, { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] }, "deckhand", f.clock.now(), "worker");
  markTeardown(f.db, picked.id, f.clock.now());
  f.slot.enterTeardown();
  expect(markedSession(f.db)?.settlement).toBe("ended");

  await runTeardown({ db: f.db, clock: f.clock, slot: f.slot, resolve: f.resolve, pollNow: () => {} }, picked.id, teardownStep(f.db, picked.id));

  expect(openQuarantineQuestion(f.db, "workspace", f.ws.name)).toBeUndefined();
  expect(git(f.ws.path, "show", `task/${picked.id}:wip.txt`)).toBe("work left elsewhere");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(place.path)).toBe(false);
});

it.each([
  { kind: "pickup_stopped", quarantine: "agent", value: "deckhand", reason: "unknown agent" },
  { kind: "session_stopped_by_resource", quarantine: "providerAuth", value: "anthropic", reason: "401", worker_spawned_event_id: 1 },
] as const)("資源の停止で後始末の印の書き込みが落ちると、$kind は残らず、タスクは in_progress のまま、落ちた後始末が1枚立つ(issue #1935 / ADR 0342 決定6)", async (payload) => {
  const f = await stoppedBeforeSpawn();
  failTeardownMark(f.db);

  expect(() =>
    payload.kind === "pickup_stopped"
      ? f.handler(f.task.id, sessionId(f.db, f.task.id), payload)
      : exitToWatchdog({ ...f, resolveWorkspace: f.resolve, pollNow: () => f.triggered.push("pollNow") }, f.task.id, { turnRan: false, stop: { registered: payload }, writes: [], classification: { capInterrupted: false } }),
  ).not.toThrow();

  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(listEvents(f.db, f.task.id).map((e) => e.kind)).not.toContain(payload.kind);
  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
});

it.each([
  ["そのまま", false],
  ["再起動を跨いで", true],
])("0ターンで終わった session の todo への復帰は、走った session と同じく退避して休止位置へ戻し、止めた資源の Quarantine を撃ち直さずに枠を空ける —— %s(ADR 0331 決定2・9)", async (_, restart) => {
  const f = await stoppedBeforeSpawn();
  const spawnedId = appendEvent(f.db, { taskId: f.task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: f.clock.now() });
  appendEvent(f.db, { taskId: f.task.id, actorId: "deckhand", origin: "board", payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, exit_code: 1, worker_spawned_event_id: spawnedId, output_closed: true, usage: null }, at: f.clock.now() });
  await writeFile(`${f.place!.path}/wip.txt`, "left by the session\n");
  const stop = { quarantine: "providerAuth", value: "anthropic", reason: "401" } as const;
  registerQuarantine(f.db, stop.quarantine, stop.value, stop.reason, f.clock.now());
  const question = openQuarantineQuestion(f.db, "providerAuth", "anthropic")!;
  if (restart) f.runtime.hold(String(sessionId(f.db, f.task.id)));

  exitToWatchdog({ ...f, resolveWorkspace: f.resolve, pollNow: () => f.triggered.push("pollNow") }, f.task.id, { turnRan: false, stop: { registered: { kind: "session_stopped_by_resource", ...stop, worker_spawned_event_id: spawnedId } }, writes: [], classification: { capInterrupted: false } });
  await settle();
  const slot = restart ? restartMidTeardown(f, f.resolve) : f.slot;
  await settle();

  const returned = getTask(f.db, f.task.id)!;
  expect(returned.status).toBe("todo");
  expect(returned.sort_key).toBe(f.task.sort_key);
  expect(git(f.ws.path, "show", `task/${f.task.id}:wip.txt`)).toBe("left by the session");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(questions(f.db).map((q) => q.id)).toEqual([question.id]);
  expect(listEvents(f.db, question.id).map((e) => e.kind)).not.toContain("quarantine_refired");
  expect(slot.currentTaskId).toBeNull();
  expect(markedSession(f.db)).toBeUndefined();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("回収済み観測が中断の一撃より先に届いていても(Codex の読み直しの順)、中断は failure question を立てず、task を todo へ戻して cap_interrupted を残す(ADR 0261 / ADR 0333 決定1)", async () => {
  const f = await sessionInTeardown("watchdog");
  registerTask(f.db, { type: "work", title: "next", purpose: "why", completion_criteria: "done" }, f.clock.now(), ...HUMAN_WEBUI);

  // 分類が揃った時点で既に空でも、cap の後始末が todo へ戻す。
  f.containers.forceReclaim(String(sessionId(f.db, f.task.id)));
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();
  f.watchdog.onWorkerExited(f.task.id, {
    ...QUIET_EXIT,
    exit_code: 1,
    reported_error: "You've hit your usage limit.",
    usage_recheck: { result: "full", windows: [{ name: "primary", used_percent: 100, resets_at: "2026-10-15T12:00:00.000Z" }] },
  }, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: { capInterrupted: true } });
  await settle();

  expect(questions(f.db)).toEqual([]);
  expect(getTask(f.db, f.task.id)?.status).toBe("todo");
  expect(nextSlotTask(f.db)?.id).toBe(f.task.id);
  expect(listEvents(f.db, f.task.id).some((e) => e.kind === "cap_interrupted")).toBe(true);
  expect(f.slot.currentTaskId).toBeNull();
});

it("使用量を読み直せなかった報告なき exit の failure question は、確かめられなかったことと理由を1行添える(ADR 0261 決定6)", async () => {
  const f = await sessionInTeardown("watchdog");

  f.watchdog.onWorkerExited(f.task.id, {
    ...QUIET_EXIT,
    exit_code: 1,
    usage_recheck: { result: "unreadable", reason: "App Server probe failed: timeout" },
  }, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: { capInterrupted: false } });

  const [question, ...more] = questions(f.db);
  expect(more).toEqual([]);
  expect(question?.title).toBe("worker exited without reporting: one");
  expect(question?.purpose).toContain(
    "\n\nthe board could not check whether a usage cap ended this session: App Server probe failed: timeout",
  );
});

it("cap teardown reaches containment in one reclaim timeout without running the task-type ladder", async () => {
  const f = await sessionInTeardown("cap");
  await f.clock.advance(4 * MIN);
  expect(questions(f.db)).toEqual([]);
  await f.clock.advance(MIN);
  expect(questions(f.db)).toHaveLength(1);
  expect(questions(f.db)[0]?.purpose).toContain("usage cap");
  expect(questions(f.db)[0]?.purpose).toContain("will go back to the queue in its current place after teardown");
  expect(questions(f.db)[0]?.purpose).toContain("may still be running");
  expect(f.runtime.forceReclaims).toEqual([String(sessionId(f.db, f.task.id))]);
  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(f.slot.currentTaskId).toBe(f.task.id);
  await f.clock.advance(180 * MIN);
  expect(questions(f.db)).toHaveLength(1);
  expect(f.runtime.forceReclaims).toEqual([String(sessionId(f.db, f.task.id))]);
  expect(f.worker.gracefulStops).toEqual([]);
});

it("cap reclaim arriving after containment waits for acceptance before stashing WIP and returning the task to todo (ADR 0333 決定1)", async () => {
  const f = await sessionInTeardown("cap");
  registerTask(f.db, { type: "work", title: "next", purpose: "why", completion_criteria: "done" }, f.clock.now(), ...HUMAN_WEBUI);
  await writeFile(`${f.place.path}/wip.txt`, "unfinished work\n");
  await f.clock.advance(5 * MIN);
  expect(f.watchdog.pendingReclaim()).toBe(`the container for task ${f.task.id}`);
  f.watchdog.acceptReclaimed();
  expect(f.slot.currentTaskId).toBe(f.task.id);
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();
  expect(f.slot.currentTaskId).toBe(f.task.id);
  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(git(f.place.path, "status", "--porcelain")).toContain("wip.txt");

  f.watchdog.acceptReclaimed();
  await settle();
  expect(getTask(f.db, f.task.id)?.status).toBe("todo");
  expect(nextSlotTask(f.db)?.id).toBe(f.task.id);
  expect(git(f.ws.path, "show", `task/${f.task.id}:wip.txt`)).toBe("unfinished work");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(workspaceNeedsHuman(f.db, f.ws.name)).toBe(false);
  expect(f.slot.currentTaskId).toBeNull();
});

it("acceptance of an escalated session stashes WIP without completion inspection or merge-back", async () => {
  const f = await sessionInTeardown("escalate");
  await writeFile(`${f.place.path}/wip.txt`, "unfinished work\n");
  await fallToTheBottom(f);
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();
  f.watchdog.acceptReclaimed();
  await settle();
  expect(getTask(f.db, f.task.id)?.status).toBe("todo");
  expect(git(f.ws.path, "show", `task/${f.task.id}:wip.txt`)).toBe("unfinished work");
  expect(workspaceNeedsHuman(f.db, f.ws.name)).toBe(false);
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(f.slot.currentTaskId).toBeNull();
});

it("最終 verb 着地後に root が exit しないまま時限を超えると既存の梯子に乗る —— failure question は立たず task は done のまま", async () => {
  const f = await sessionInTeardown();

  // backstop(既定は回収 timeout と同じ尺度)まではまだ何も起きない
  await f.clock.advance(4 * MIN);
  expect(boardHalts(f.db)).toEqual([]);
  expect(f.runtime.forceReclaims).toEqual([]);

  await fallToTheBottom(f);

  const containment = questions(f.db).find((q) => q.title.includes("containment"));
  expect(containment?.purpose).toContain("is settled");
  // ADR 0112: 同じ観測に対する断言の強さを盤面の中で揃える —— `in_progress` 側と同じ
  // 「残っているかもしれない」であって、「残っている」とは断言しない
  expect(containment?.purpose).toContain("may still be running");
  // タスクの決着は host 側の事情で覆らない
  expect(questions(f.db).some((q) => q.title.includes("watchdog killed"))).toBe(false);
  expect(getTask(f.db, f.task.id)?.status).toBe("done");
  expect(boardHalts(f.db)).toEqual([{ kind: "containment" }]);
});

it("落ちた後始末の question が開いている間、後始末の時限は強制回収を撃たない", async () => {
  const f = await sessionInTeardown();
  // 盤面自身のコードが投げた = 容器はもう空である。ここで梯子に入れると、no-op の強制
  // 回収に続いて「プロセスが残っている」と断言する偽の Containment question が立つ
  quarantineFailedTeardown(f.db, f.task.id, new Error("resolve exploded"), f.clock.now());

  await f.clock.advance(60 * MIN);

  expect(f.runtime.forceReclaims).toEqual([]);
  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
  expect(boardHalts(f.db)).toEqual([{ kind: "failedTeardown" }]);
});

it("梯子の底まで落ちた完了済み session でも、確認回答で後始末が完走して、pickup の契機まで走る", async () => {
  const f = await sessionInTeardown();
  await fallToTheBottom(f);

  // 人間が手で残存 process を片付けた = 容器の空が観測できるようになった
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();
  f.watchdog.acceptReclaimed();
  await settle();

  // 検査(退避ではない)→ merge-back → 休止位置 → slot 解放 → **契機**(ADR 0109 決定1 / ADR 0241 決定5)
  expect(workspaceNeedsHuman(f.db, f.ws.name)).toBe(false);
  expect(git(f.ws.path, "log", "--oneline", `task/${f.task.id}`)).not.toContain("WIP");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(f.slot.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("梯子の底に落ちた後で届いた回収済み観測は解放しない —— 門は確認 question ただ1つである", async () => {
  const f = await sessionInTeardown();
  await fallToTheBottom(f);

  // 遅れて容器の空が観測される。これが最終 verb の `void reclaimed.then(...)` で、
  // watchdog の梯子を知らないまま同じ後始末を撃つ
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();
  const teardownDeps = {
    db: f.db,
    clock: f.clock,
    slot: f.slot,
    resolve: () => f.ws,
    heldForContainment: f.watchdog.heldForContainment,
    pollNow: () => {},
  };
  await runTeardown(teardownDeps, f.task.id, { completion: true, workspace: f.ws });

  // 確認 question は開いたまま。workspace も slot も動かない
  expect(existsSync(join(f.place.path, ".git"))).toBe(true);
  expect(f.slot.currentTaskId).toBe(f.task.id);
  expect(f.triggered).toEqual([]);
  expect(boardHalts(f.db)).toEqual([{ kind: "containment" }]);

  // 回答で初めて走る —— どちらの順でもちょうど1回
  f.watchdog.acceptReclaimed();
  await settle();
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(f.place.path)).toBe(false);
  expect(f.slot.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("再起動を越えた後始末の再開は、この run で待っている回収を解放しない —— 容器が空になっていても、解放の門は Containment question だけ(issue #1937)", async () => {
  const f = await sessionInTeardown();
  await fallToTheBottom(f);
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();

  f.watchdog.resumeTeardown();
  await settle();

  expect(f.watchdog.heldForContainment(f.task.id)).toBe(true);
  expect(existsSync(join(f.place.path, ".git"))).toBe(true);
  expect(f.slot.currentTaskId).toBe(f.task.id);
  expect(f.triggered).toEqual([]);

  // 確認回答の受理なら同じ待ちが解ける
  f.watchdog.acceptReclaimed();
  await settle();
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(f.place.path)).toBe(false);
  expect(f.slot.currentTaskId).toBeNull();
});

it("報告なき exit が梯子の底に落ちた後で届いた回収済み観測は解放しない —— 確認回答で tree rule が走る(issue #1380)", async () => {
  const f = await sessionInTeardown("exit");
  await writeFile(`${f.place.path}/wip.txt`, "unfinished work\n");
  await fallToTheBottom(f);

  // 遅れて容器の空が観測される。報告なき exit の `void reclaimed.then(...)` が後始末を撃つ
  f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
  await settle();
  expect(f.slot.currentTaskId).toBe(f.task.id);
  expect(git(f.place.path, "status", "--porcelain")).toContain("wip.txt");
  expect(boardHalts(f.db)).toEqual([{ kind: "containment" }]);

  f.watchdog.acceptReclaimed();
  await settle();
  expect(git(f.ws.path, "show", `task/${f.task.id}:wip.txt`)).toBe("unfinished work");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(f.slot.currentTaskId).toBeNull();
});

it("回収 timeout に落ちた watchdog の session は後始末へ入り、続く tick で同じ session の梯子をもう一度回さない(issue #648)", async () => {
  const f = await sessionInTeardown("watchdog");
  await reclaimTimesOut(f);

  expect(markedSession(f.db)?.taskId).toBe(f.task.id);
  expect(f.slot.currentTaskId).toBe(f.task.id);
  expect(f.slot.inTeardown).toBe(true);

  const containment = questions(f.db).find((q) => q.title.includes("containment"))!;
  await f.clock.advance(60 * MIN);
  // 開いている question への撃ち直しは2枚目を刷らず何も足さない(ADR 0366 決定1)
  expect(listEvents(f.db, containment.id).map((e) => e.kind)).not.toContain("quarantine_refired");
  expect(questions(f.db).filter((q) => q.title.includes("containment"))).toHaveLength(1);
  expect(f.runtime.forceReclaims).toEqual([String(sessionId(f.db, f.task.id))]);
});

it("回収 timeout で後始末の印の書き込みが落ちると、failure question も Containment quarantine も残らず、タスクは in_progress のまま、落ちた後始末が1枚立つ(issue #1935 / ADR 0342 決定6)", async () => {
  const f = await sessionInTeardown("watchdog");
  failTeardownMark(f.db);

  await f.clock.advance(CONFIG.timeLimits.work + CONFIG.grace + CONFIG.reclaimTimeout);

  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
});

it("1度も走らなかった pickup で後始末の印の書き込みが落ちると、failure question は残らず、タスクは in_progress のまま、落ちた後始末が1枚立つ(issue #1935 / ADR 0342 決定6)", async () => {
  const f = await sessionInTeardown("watchdog");
  const deps = { db: f.db, clock: f.clock, slot: f.slot, resolve: () => f.ws, pollNow: () => {} };
  failTeardownMark(f.db);

  expect(() => spawnFailureHandler(deps, f.containers)(f.task.id, sessionId(f.db, f.task.id), { error_code: "ENOENT", message: "spawn claude ENOENT" })).not.toThrow();

  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
});

it("transcript が書けなくなった session で後始末の印の書き込みが落ちると、failure question は残らず、タスクは in_progress のまま、落ちた後始末が1枚立つ(issue #1935 / ADR 0342 決定6)", async () => {
  const f = await sessionInTeardown("watchdog");
  const deps = { db: f.db, clock: f.clock, slot: f.slot, resolve: () => f.ws, pollNow: () => {} };
  // handler は worker_spawned の worker id を引くだけなので、pickup の event で足りる
  const spawned = listEvents(f.db, f.task.id).at(-1)!.id;
  failTeardownMark(f.db);

  expect(() =>
    transcriptFailureHandler(deps, f.containers)({ sessionId: sessionId(f.db, f.task.id), taskId: f.task.id, workerSpawnedEventId: spawned, file: "stream", error_code: "ENOSPC", message: "no space left", path: "/records/x.stream.jsonl" }),
  ).not.toThrow();

  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
});

it("報告なき exit で後始末の印の書き込みが落ちると、failure question は残らず、タスクは in_progress のまま、落ちた後始末が1枚立つ(issue #1935 / ADR 0342 決定6)", async () => {
  const f = await sessionInTeardown("watchdog");
  failTeardownMark(f.db);

  expect(() => f.watchdog.onWorkerExited(f.task.id, { ...QUIET_EXIT, exit_code: 1 }, { sessionId: sessionId(f.db, f.task.id), workerSpawnedEventId: f.spawned, turnRan: true, writes: [], classification: { capInterrupted: false } })).not.toThrow();

  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
});

it("時間制限の梯子で容器の空を観測したときに後始末の印の書き込みが落ちると、failure question は残らず、タスクは in_progress のまま、落ちた後始末が1枚立つ(issue #1935 / ADR 0342 決定6)", async () => {
  const f = await sessionInTeardown("watchdog");
  await f.clock.advance(CONFIG.timeLimits.work + CONFIG.grace);
  expect(f.runtime.forceReclaims).toEqual([String(sessionId(f.db, f.task.id))]);
  failTeardownMark(f.db);

  // 観測は `void reclaimed.then(...)` の先に届く —— 落ちた書き込みは runner が受け、未処理の reject に上げない
  const rejections = await unhandledRejectionsDuring(async () => {
    f.runtime.fireEmpty(String(sessionId(f.db, f.task.id)));
    await settle();
  });
  expect(rejections).toEqual([]);

  expect(getTask(f.db, f.task.id)?.status).toBe("in_progress");
  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
});

/** 盤面の再起動: 同じ DB に新しい watchdog と空の `Slot` を作る。前提検査が落ちた起動を表す
 *  —— 起動時の復旧は枠を握らず、後始末の印だけが行に残っている(ADR 0254 決定2)。 */
function restart(f: Fixture, githubAuth?: GitHubAuth): { slot: Slot; watchdog: Watchdog; triggered: string[]; containers: ProcessContainers } {
  f.watchdog.stop();
  const slot = new Slot();
  const containers = new ProcessContainers(new FakeContainerRuntime(), new FakeWorkerArea());
  const triggered: string[] = [];
  const watchdog = startWatchdog({
    db: f.db,
    clock: f.clock,
    slot,
    worker: new ScriptedWorker(f.clock),
    containers,
    workspace: f.ws,
    githubAuth,
    pollNow: () => triggered.push("pollNow"),
    config: CONFIG,
  });
  return { slot, watchdog, triggered, containers };
}

it("再起動後の確認回答が、回収 timeout に落ちた watchdog の session の後始末を走らせる —— WIP はタスクブランチへ退避され、枠が空く(issue #648)", async () => {
  const f = await sessionInTeardown("watchdog");
  await writeFile(`${f.place.path}/wip.txt`, "unfinished work\n");
  await reclaimTimesOut(f);
  const restarted = restart(f);

  restarted.watchdog.acceptReclaimed();
  await settle();

  expect(git(f.ws.path, "show", `task/${f.task.id}:wip.txt`)).toBe("unfinished work");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(workspaceNeedsHuman(f.db, f.ws.name)).toBe(false);
  expect(markedSession(f.db)).toBeUndefined();
  expect(restarted.slot.currentTaskId).toBeNull();
  expect(restarted.triggered).toEqual(["pollNow"]);
});

it("再起動後の確認回答が、梯子の底に落ちた完了済み session の後始末を走らせる —— 検査と merge-back を経て枠が空く(issue #648)", async () => {
  const f = await sessionInTeardown();
  await fallToTheBottom(f);
  const restarted = restart(f);

  restarted.watchdog.acceptReclaimed();
  await settle();

  expect(workspaceNeedsHuman(f.db, f.ws.name)).toBe(false);
  expect(git(f.ws.path, "log", "--oneline", `task/${f.task.id}`)).not.toContain("WIP");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(markedSession(f.db)).toBeUndefined();
  expect(restarted.slot.currentTaskId).toBeNull();
  expect(restarted.triggered).toEqual(["pollNow"]);
});

it("再起動後の確認回答は、起動時の復旧がすでに枠を握っているなら何もしない(issue #648)", async () => {
  const f = await sessionInTeardown("watchdog");
  await reclaimTimesOut(f);
  const restarted = restart(f);
  // 前提検査が通った起動の復旧が、後始末の途中で枠を握っている
  restarted.slot.occupy(f.task.id, sessionId(f.db, f.task.id));
  restarted.slot.enterTeardown();

  expect(() => restarted.watchdog.acceptReclaimed()).not.toThrow();
  await settle();

  expect(markedSession(f.db)?.taskId).toBe(f.task.id);
  expect(restarted.slot.currentTaskId).toBe(f.task.id);
  expect(restarted.triggered).toEqual([]);
});

it.each([
  ["回答済みでも、新しい Containment question を立てない", true],
  ["未回答でも、開いた question に何も足さず後始末を保留にしない", false],
])("再起動後、容器が帳簿に無い session の後始末が回収 timeout を超えて終わらなくても梯子は回らない —— Containment question が%s(ADR 0254)", async (_, answered) => {
  const f = await sessionInTeardown("complete", (await makeRemoteBackedWorkspace("sandbox")).workspace);
  await fallToTheBottom(f);
  const containment = questions(f.db).find((q) => q.title.includes("containment"))!;
  if (answered) answerQuestionViaWebui(f.db, getTask(f.db, containment.id)!, ["repaired by hand"], f.clock.now());
  const recorded = listEvents(f.db, containment.id);
  const ensureToken = vi.fn(() => new Promise<void>(() => {}));
  const restarted = restart(f, { ensureToken, env: () => process.env } as unknown as GitHubAuth);
  // 空の帳簿への強制回収は容器機構まで届かないので、呼び口で見る
  const forceReclaim = vi.spyOn(restarted.containers, "forceReclaim");

  restarted.watchdog.resumeTeardown();
  await settle();
  expect(ensureToken).toHaveBeenCalled();
  await f.clock.advance(4 * CONFIG.reclaimTimeout);

  expect(restarted.slot.currentTaskId).toBe(f.task.id);
  expect(questions(f.db).filter((q) => q.title.includes("containment")).map((q) => q.id)).toEqual(answered ? [] : [containment.id]);
  expect(listEvents(f.db, containment.id)).toEqual(recorded);
  expect(restarted.watchdog.heldForContainment(f.task.id)).toBe(false);
  expect(boardHalts(f.db)).toEqual(answered ? [] : [{ kind: "containment" }]);
  expect(forceReclaim).not.toHaveBeenCalled();
});

it.each([
  ["exit が無ければ process を持たなかった session", false, "never_ran"],
  ["exit があれば走った session —— exit が never-ran の決着に勝つ", true, "ended"],
] as const)("spawn の後に記録の器の失敗で todo へ戻った pickup の後始末は、%s(ADR 0316 決定4)", (_, exited, settlement) => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const at = new Date("2026-10-27T00:00:00Z");
  const task = pickupTask(db, registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI), "deckhand", at)!;
  const spawned = appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  if (exited) appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: spawned, output_closed: true, usage: null } });
  returnToQueue(db, task, { kind: "record_container_unwritable", path: "/logs", reason: "EACCES" }, at);
  markTeardown(db, task.id, at);

  expect(markedSession(db)?.settlement).toBe(settlement);
});
