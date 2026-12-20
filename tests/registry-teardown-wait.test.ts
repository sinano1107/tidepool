import { beforeEach, expect, it, vi } from "vitest";
import { boardHalts } from "../src/board-halt.js";
import { type Db, openDb } from "../src/db.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { ProcessContainers } from "../src/process-container.js";
import { FAILED_TEARDOWN_QUESTION_TITLE, openQuarantineQuestion } from "../src/quarantine.js";
import { loadRegistryOrStop, RegistryUnreadableError } from "../src/registry-unreadable.js";
import { Slot } from "../src/slot.js";
import { getTask, listBoard, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { acceptRegistryWait, markTeardown, resumeUnfinishedTeardown, runTeardown, type TeardownDeps, teardownStep } from "../src/teardown.js";
import { startWatchdog } from "../src/watchdog.js";
import { recordTaskCheckoutTip, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, FakeContainerRuntime, ScriptedWorker, unusedLanding } from "./fakes.js";
import { commitWork, completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, sessionId } from "./harness.js";
import { breakRegistry, makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** registry の止まりを立て済みの失敗で止まった後始末は、落ちた後始末を重ねずに止まりの受理を待つ(ADR 0444 決定1・2)。 */

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const STOP_TITLE = "registry is unavailable — pickup and landing are stopped";

const questions = (db: Db) => listBoard(db).filter((t) => t.type === "question");

interface Fixture {
  db: Db;
  clock: FakeClock;
  slot: Slot;
  task: Task;
  ws: WorkspaceConfig;
  deps: TeardownDeps;
  triggered: string[];
  registryDir: string;
  repair: () => void;
  /** registry と無関係な盤面のバグで workspace の解決が投げる。 */
  explode: () => void;
}

/** 後始末に入った完了済み session。workspace の解決は盤面の registry を本物の読み込みの1点で読み、その registry は壊れている。 */
async function brokenSession(): Promise<Fixture> {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const ws = await makeWorkspace("sandbox");
  const registryDir = await makeRegistry();
  const slot = new Slot();
  const registered = registerTask(db, { type: "work", title: "one", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI);
  const picked = pickupTask(db, registered, "deckhand", clock.now())!;
  slot.occupy(picked.id, sessionId(db, picked.id));
  const place = await prepareAtPickup(db, ws, picked);
  commitWork(place.path, "deliverable.txt", "the real work\n");
  recordTaskCheckoutTip(db, place, picked.id, clock.now());
  const task = completeOnTaskBranch(db, picked, "deckhand", clock.now());
  markTeardown(db, task.id, clock.now());
  slot.enterTeardown();

  let exploding = false;
  const triggered: string[] = [];
  const deps: TeardownDeps = {
    db,
    clock,
    slot,
    resolve: () => {
      loadRegistryOrStop(db, { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME }, clock);
      if (exploding) throw new Error("resolve exploded");
      return ws;
    },
    pollNow: () => triggered.push("pollNow"),
  };
  const repair = breakRegistry(registryDir);
  return { db, clock, slot, task, ws, deps, triggered, registryDir, repair, explode: () => (exploding = true) };
}

const registryAvailability = (f: Fixture) => async () => {
  try {
    loadRegistryOrStop(f.db, { dir: f.registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME }, f.clock);
    return { available: true };
  } catch (err) {
    if (!(err instanceof RegistryUnreadableError)) throw err;
    return { available: false, reason: err.reason };
  }
};

const stopQuestion = (f: Fixture) => getTask(f.db, openQuarantineQuestion(f.db, "registryUnreadable", null)!.id)!;

const answer = (f: Fixture, deps: TeardownDeps = f.deps) =>
  submitAnswer(
    {
      db: f.db,
      pollNow() {},
      landing: unusedLanding,
      quarantineChecks: quarantineChecks({
        quarantineResolvers: {},
        db: f.db,
        registryAvailability: registryAvailability(f),
        teardownAwaitingRegistry: () => acceptRegistryWait(deps, () => true),
      }),
    },
    stopQuestion(f),
    ["repaired by hand"],
    undefined,
    () => f.clock.now(),
    "webui",
  );

it("registry が読めないまま後始末を回すと、開いた question は registry の止まり1枚で、枠の主はその task のまま", async () => {
  const f = await brokenSession();

  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));

  expect(questions(f.db).map((q) => q.title)).toEqual([STOP_TITLE]);
  expect(f.slot.currentTaskId).toBe(f.task.id);
});

it("registry の止まりの本文は、回答の受理が registry を待っていた後始末も撃ち直すと言う", async () => {
  const f = await brokenSession();

  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));

  expect(stopQuestion(f).purpose).toContain("Accepting the answer also re-runs any teardown that was waiting for the registry.");
});

it("registry を直して止まりに答えると、question が閉じ、tree rule・slot の解放・pickup の契機まで完走する", async () => {
  const f = await brokenSession();
  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));
  const question = stopQuestion(f);
  f.repair();

  await answer(f);

  expect(getTask(f.db, question.id)?.status).toBe("done");
  expect(boardHalts(f.db)).toEqual([]);
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(git(f.ws.path, "show", `task/${f.task.id}:deliverable.txt`)).toBe("the real work");
  expect(f.slot.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("再起動を越えた止まりの受理(新しい枠)でも後始末が完走し、枠が空く", async () => {
  const f = await brokenSession();
  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));
  const question = stopQuestion(f);
  f.repair();
  const restarted = new Slot();

  await answer(f, { ...f.deps, slot: restarted });

  expect(getTask(f.db, question.id)?.status).toBe("done");
  expect(git(f.ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(restarted.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("起動時の復旧が registry の読みで止まっても question を重ねず、枠を握ったまま止まりの受理を待つ", async () => {
  const f = await brokenSession();
  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));
  const restarted = new Slot();
  const restartedDeps = { ...f.deps, slot: restarted };

  await resumeUnfinishedTeardown(restartedDeps);

  expect(questions(f.db).map((q) => q.title)).toEqual([STOP_TITLE]);
  expect(restarted.currentTaskId).toBe(f.task.id);
  f.repair();
  await answer(f, restartedDeps);
  expect(restarted.currentTaskId).toBeNull();
});

it("registry を直さずに答えると回答が拒まれ、止まりは開いたまま、後始末の残りは枠に保持される", async () => {
  const f = await brokenSession();
  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));
  const question = stopQuestion(f);

  await expect(answer(f)).rejects.toThrow(/^registry is still unavailable: the board could not read the registry: /);

  expect(getTask(f.db, question.id)?.status).toBe("todo");
  expect(f.slot.currentTaskId).toBe(f.task.id);
  // 保持した残りは次の受理が撃つ
  f.repair();
  await answer(f);
  expect(f.slot.currentTaskId).toBeNull();
  expect(f.triggered).toEqual(["pollNow"]);
});

it("止まりの受理の後の撃ち直しが registry と無関係な例外で投げると、落ちた後始末が立つ", async () => {
  const f = await brokenSession();
  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));
  f.repair();
  f.explode();

  await answer(f);

  expect(questions(f.db).map((q) => q.title)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]);
  expect(f.slot.currentTaskId).toBe(f.task.id);
});

it("止まりが開いている間に後始末が registry と無関係な例外で投げると、落ちた後始末が立つ", async () => {
  const f = await brokenSession();
  // 止まりは別の読み手が立てた。直った registry の上で、後始末は盤面のバグで投げる
  await registryAvailability(f)();
  f.repair();
  f.explode();

  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));

  expect(questions(f.db).map((q) => q.title).sort()).toEqual([FAILED_TEARDOWN_QUESTION_TITLE, STOP_TITLE].sort());
});

it("registry を待つ後始末の間、後始末の時限は強制回収を撃たない", async () => {
  const f = await brokenSession();
  const runtime = new FakeContainerRuntime();
  const containers = new ProcessContainers(runtime);
  containers.open(String(sessionId(f.db, f.task.id)));
  runtime.hold(String(sessionId(f.db, f.task.id)));
  const watchdog = startWatchdog({
    db: f.db,
    clock: f.clock,
    slot: f.slot,
    worker: new ScriptedWorker(f.clock),
    containers,
    workspace: f.ws,
    pollNow: () => {},
    config: { timeLimits: { work: 90 * 60_000 }, grace: 30 * 60_000, reclaimTimeout: 5 * 60_000 },
  });
  await runTeardown(f.deps, f.task.id, teardownStep(f.db, f.task.id));

  await f.clock.advance(60 * 60_000);

  expect(runtime.forceReclaims).toEqual([]);
  expect(questions(f.db).map((q) => q.title)).toEqual([STOP_TITLE]);
  watchdog.stop();
});
