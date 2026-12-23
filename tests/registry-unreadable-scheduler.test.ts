import { expect, it, onTestFinished } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { openQuarantineQuestion, openQuarantineValues } from "../src/quarantine.js";
import { loadRegistry, refreshRegistry } from "../src/registry.js";
import { loadRegistryOrStop } from "../src/registry-unreadable.js";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import type { ServerOptions } from "../src/server.js";
import { buildServerOptions, implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { getTask, listBoard, pickupTask, registerTask, type Task } from "../src/tasks.js";
import { queueReturnHandler, spawnFailureHandler } from "../src/watchdog.js";
import type { WorkerAdapter } from "../src/worker.js";
import { withRememberedRepoCheck } from "../src/workspace.js";
import { composition } from "./board-composition.js";
import { FakeClock, FakeGitHubClient, fakeContainers, healthyUsageText, noRetrospectiveCalls, ScriptedWorker, unusedLanding } from "./fakes.js";
import { completeOnTaskBranch, HUMAN_WEBUI, humanDecomposeTaskViaWebui, makeIssueWorkspace, makeWorkspace, seedTaskBranch } from "./harness.js";
import { breakRegistry, makeRegistry, makeRemoteBackedRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

// ここが測るのは**ゲートが spawn の手前で実際に fetch を撃つこと**である。worker は
// fake なので、実 worker がどの ref を読むかはここでは測れない —— それは
// tests/claude-worker.test.ts の「remote-backed 盤面の spawn は…」が測る。2つ揃って
// 初めて ADR 0052 決定2 の「観測点と refresh 点は同じ」が閉じる。
it("次の pickup は spawn の手前で registry を refresh する(ADR 0052)", async () => {
  // リモートにだけ merge が載り、clone の origin/main はまだ古い —— ゲートが
  // fetch を撃たなければ spawn は古い定義を読む、という状態を作る
  const { registryDir, publish } = await makeRemoteBackedRegistry();
  publish(
    "agents/deckhand.md",
    `---\ndescription: Definition merged on remote\nversion: 0.4.0\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\n---\nRemote definition.\n`,
    "merged registry change",
  );
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const spawnedVersions: string[] = [];
  const worker: WorkerAdapter = {
    id: "deckhand",
    start(_task: Task) {
      spawnedVersions.push(loadRegistry(registryDir, "remote-backed").agents.deckhand!.version);
    },
    gracefulStop(_taskId: string) {},
    async checkUsage() {
      return healthyUsageText(clock.now());
    },
  };
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot: new Slot(),
    worker,
    containers: fakeContainers(),
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    // GitHub 身元なしの盤面(ローカルの bare remote なので認証は要らない)
    registryAvailability: async () => refreshRegistry(registryDir, undefined),
  });
  registerTask(
    db,
    {
      type: "work",
      title: "use the merged registry definition",
      purpose: "prove the pickup refreshes the registry cache",
      completion_criteria: "the spawned worker observes version 0.4.0",
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );

  await clock.advance(HOURLY);

  expect(spawnedVersions).toEqual(["0.4.0"]);
  scheduler.stop();
});

it("registry に到達できない間は盤面全体の pickup を止め、確認 question を1枚だけ立てる(ADR 0052)", async () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot: new Slot(),
    worker,
    containers: fakeContainers(),
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    registryAvailability: async () => ({
      available: false,
      reason: "origin is unreachable",
    }),
  });
  registerTask(
    db,
    {
      type: "work",
      title: "first queued task",
      purpose: "must wait for the registry source of truth",
      completion_criteria: "runs after repair",
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );
  registerTask(
    db,
    {
      type: "work",
      title: "second queued task",
      purpose: "proves the stop is board-wide",
      completion_criteria: "runs after repair",
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );

  await clock.advance(HOURLY * 3);

  const questions = listBoard(db).filter((task) => task.type === "question");
  expect({ started: worker.started, questionTitles: questions.map((task) => task.title) }).toEqual({
    started: [],
    questionTitles: ["registry is unavailable — pickup and landing are stopped"],
  });
  // ADR 0093 決定7: user token の失効はまずここに出るので、再ログインのコマンドを名指しする
  expect(questions[0]?.purpose).toContain("npm run github-login");
  scheduler.stop();
});

type SchedulerDeps = Parameters<typeof startScheduler>[0];

/** registry を読めなくした盤面と、合成 root が組んだ読み口で動く scheduler。`remote` なら remote の main を壊し、無ければ
 *  purely-local な registry の main を壊す。 */
async function brokenRegistryBoard(readers: (options: ServerOptions) => Partial<SchedulerDeps>, { remote = false } = {}) {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const board = { ...composition(), clock, workspaceName: "tidepool", defaultAgentName: "deckhand" };
  let options: ServerOptions;
  if (remote) {
    const { registryDir, publish } = await makeRemoteBackedRegistry();
    options = await buildServerOptions({ ...board, registryDir, registryMode: "remote-backed" }, db);
    publish("workspaces.yaml", "tidepool: [unclosed\n", "break workspaces.yaml on remote main");
  } else {
    const registryDir = await makeRegistry();
    options = await buildServerOptions({ ...board, registryDir }, db);
    breakRegistry(registryDir);
  }
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot: new Slot(),
    worker,
    containers: fakeContainers(),
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    ...readers(options),
  });
  registerTask(
    db,
    { type: "work", title: "queued while the registry is broken", purpose: "waits for the registry", completion_criteria: "runs after repair" },
    clock.now(),
    ...HUMAN_WEBUI,
  );
  return { db, clock, worker, scheduler };
}

const gateOnly = (options: ServerOptions): Partial<SchedulerDeps> => ({ registryAvailability: options.registryAvailability });

// ADR 0403 決定5: 判定は remote の到達に「読み込みと検査が通るか」を足し、registry を持つ盤面すべてに置く
it.each([
  ["remote の無い盤面で registry を壊すと", false],
  ["remote に届いても remote の main の registry が読めなければ", true],
])("%s、pickup の門が止まり registryUnreadable が1枚立つ", async (_, remote) => {
  const { db, clock, worker, scheduler } = await brokenRegistryBoard(gateOnly, { remote });

  await clock.advance(HOURLY * 2);

  expect({ started: worker.started, stops: openQuarantineValues(db, "registryUnreadable") }).toEqual({ started: [], stops: [null] });
  scheduler.stop();
});

// ADR 0403 決定5: 重複を避ける判定は poll の catch —— 開いていれば ADR 0294 の行にも計測にも数えない
it("todo の候補を読む poll が registry の読み込みで投げても、registryUnreadable が開いていれば poll の失敗の行にも計測にも数えない", async () => {
  const { db, clock, worker, scheduler } = await brokenRegistryBoard((options) => ({
    registryAvailability: options.registryAvailability,
    taskExecutionCandidates: options.taskExecutionCandidates,
  }));

  await clock.advance(HOURLY * 3);

  expect({
    started: worker.started,
    lastPollFailure: scheduler.lastPollFailure(),
    pollFailures: openQuarantineValues(db, "pollFailure"),
    stops: openQuarantineValues(db, "registryUnreadable"),
  }).toEqual({ started: [], lastPollFailure: undefined, pollFailures: [], stops: [null] });
  scheduler.stop();
});

it("門を通った後の worker.start で registry が読めなくなると、開くのは registry の止まり1枚だけで、task は spawn の失敗にならず todo の元の位置へ戻る(ADR 0444 決定3)", async () => {
  const registryDir = await makeRegistry();
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const containers = fakeContainers();
  const worker = new (class extends ScriptedWorker {
    override start(...args: Parameters<ScriptedWorker["start"]>): void {
      super.start(...args);
      breakRegistry(registryDir);
      loadRegistryOrStop(db, { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME }, clock);
    }
  })(clock);
  const teardown = { db, clock, slot, resolve: undefined, pollNow: () => scheduler.pollNow() };
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot,
    worker,
    containers,
    onSpawnFailed: spawnFailureHandler(teardown, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler(teardown, containers, { defaultWorkspaceName: "tidepool" }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
  });
  const register = (title: string) => registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c" }, clock.now(), ...HUMAN_WEBUI);
  const head = register("picked up while the registry breaks");
  register("next in line");

  await clock.advance(HOURLY * 2);

  expect(worker.started.map((task) => task.id)).toEqual([head.id]);
  expect(listBoard(db).filter((task) => task.type === "question").map((task) => task.title)).toEqual(["registry is unavailable — pickup and landing are stopped"]);
  const events = listEvents(db, head.id);
  expect(events.filter((event) => event.kind === "pickup_stopped").map((event) => event.payload)).toEqual([
    { kind: "pickup_stopped", quarantine: "registryUnreadable", value: null, reason: expect.stringContaining("tidepool: [unclosed") },
  ]);
  expect(events.map((event) => event.kind)).not.toContain("spawn_failed");
  expect(getTask(db, head.id)).toMatchObject({ status: "todo", sort_key: head.sort_key });
  expect(slot.currentTaskId).toBeNull();
  scheduler.stop();
});

/** registry を持つ盤面の scheduler。`failOneRead` は壊れた registry を盤面の読み込みの1点で1回読み(止まりを立てて投げる)、registry を
 *  直しておく —— 次の読みは通るので、失敗を受けた catch の行き先だけが残る。 */
async function readableRegistryBoard(depsOf: (registry: { db: Db; clock: FakeClock; failOneRead: () => void }) => Partial<SchedulerDeps>) {
  const registryDir = await makeRegistry();
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const slot = new Slot();
  const containers = fakeContainers();
  const worker = new ScriptedWorker(clock);
  const failOneRead = () => {
    const repair = breakRegistry(registryDir);
    try {
      loadRegistryOrStop(db, { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME }, clock);
    } finally {
      repair();
    }
  };
  const teardown = { db, clock, slot, resolve: undefined, pollNow: () => scheduler.pollNow() };
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot,
    worker,
    containers,
    onSpawnFailed: spawnFailureHandler(teardown, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler(teardown, containers, { defaultWorkspaceName: "tidepool" }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    ...depsOf({ db, clock, failOneRead }),
  });
  onTestFinished(() => scheduler.stop());
  /** 1時間進めて、契機の poll の終わりを待つ。 */
  const poll = async () => {
    await clock.advance(HOURLY);
    await scheduler.idle();
  };
  return { db, clock, scheduler, poll };
}

it("issue の展開の中で registry が読めなくても展開の失敗に数えず、止まりの受理の後に GitHub が落ち続けたときの issueExpansion の question は GitHub の失敗から数える(ADR 0444 決定1・4)", async () => {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  const github = new FakeGitHubClient();
  const b = await readableRegistryBoard(({ failOneRead }) => {
    github.getIssue = async () => {
      failOneRead();
      throw new Error("unreachable: the registry read throws");
    };
    return { github, workspace, resolveWorkspace: () => workspace };
  });
  registerTask(b.db, { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo }, b.clock.now(), ...HUMAN_WEBUI);

  await b.poll();

  expect(openQuarantineValues(b.db, "registryUnreadable")).toEqual([null]);
  expect(b.scheduler.lastIssueExpansionFailure()).toBeUndefined();
  expect(b.scheduler.lastPollFailure()).toBeUndefined();

  await submitAnswer(
    { db: b.db, pollNow() {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: b.db, clock: b.clock, registryAvailability: async () => ({ available: true }) }) },
    getTask(b.db, openQuarantineQuestion(b.db, "registryUnreadable", null)!.id)!,
    ["repaired by hand"],
    undefined,
    () => b.clock.now(),
    "webui",
  );
  github.getIssue = async () => {
    throw new Error("GitHub is down");
  };
  await b.poll();
  expect(openQuarantineValues(b.db, "issueExpansion")).toEqual([]);
  await b.poll();

  const question = getTask(b.db, openQuarantineQuestion(b.db, "issueExpansion", null)!.id)!;
  expect(question.purpose).toContain("First exception: GitHub is down");
});

it("pickup の門の述語の中で registry が読めなくても workspace の Quarantine は立たず、task は spawn の失敗にならず todo へ戻る(ADR 0444 決定3・4)", async () => {
  const workspace = await makeWorkspace("tidepool");
  let broken = true;
  const b = await readableRegistryBoard(({ db, clock, failOneRead }) => ({
    workspace,
    // 合成 root の resolver と同じく、覚えた repo の確かめが registry を読み直す —— その最初の読み直しが門の述語の中
    resolveWorkspace: () => withRememberedRepoCheck(db, workspace, () => clock.now(), () => {
      if (broken) {
        broken = false;
        failOneRead();
      }
      return workspace;
    }),
  }));
  const task = registerTask(b.db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, b.clock.now(), ...HUMAN_WEBUI);

  await b.poll();

  expect({ workspaces: openQuarantineValues(b.db, "workspace"), stops: openQuarantineValues(b.db, "registryUnreadable") }).toEqual({ workspaces: [], stops: [null] });
  const kinds = listEvents(b.db, task.id).map((event) => event.kind);
  expect(kinds).toContain("pickup_stopped");
  expect(kinds).not.toContain("spawn_failed");
  expect(getTask(b.db, task.id)!.status).toBe("todo");
});

it("入口を通った head の内容の床を読む間に registry が読めなくても workspace の Quarantine は立たず、task を拾わない(ADR 0444 決定4)", async () => {
  const workspace = await makeWorkspace("tidepool");
  let broken = false;
  const b = await readableRegistryBoard(({ db, clock, failOneRead }) => ({
    workspace,
    resolveWorkspace: () => withRememberedRepoCheck(db, workspace, () => clock.now(), () => {
      if (broken) {
        broken = false;
        failOneRead();
      }
      return workspace;
    }),
    // 入口の後、床の前に撃たれる
    cancelResolverBeforePickup: async () => {
      broken = true;
      return false;
    },
  }));
  const task = registerTask(b.db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, b.clock.now(), ...HUMAN_WEBUI);
  seedTaskBranch(b.db, workspace, task.id);
  // 床は done の子の帰り先を読む
  const [child] = humanDecomposeTaskViaWebui(b.db, task, { reason: "split", children: [{ title: "c", purpose: "p", completion_criteria: "c" }] }, b.clock.now());
  const picked = pickupTask(b.db, child!, "deckhand", b.clock.now())!;
  seedTaskBranch(b.db, workspace, picked.id);
  completeOnTaskBranch(b.db, picked, "deckhand", b.clock.now());

  await b.poll();

  expect({ workspaces: openQuarantineValues(b.db, "workspace"), stops: openQuarantineValues(b.db, "registryUnreadable") }).toEqual({ workspaces: [], stops: [null] });
  expect(listEvents(b.db, task.id).map((event) => event.kind)).not.toContain("task_picked_up");
});
