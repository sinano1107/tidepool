import { realpathSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { getTask, recordPrOpened, registerResolver, registerTask } from "../src/tasks.js";
import { queueReturnHandler, spawnFailureHandler } from "../src/watchdog.js";
import { recordTaskCheckoutTip, releaseWorkspace, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { commitWork, completeAtGate, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, makeRemoteBackedWorkspace, makeWorkspace, prepareAtPickup, quarantineQuestion, settleReviews, shimGit } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// ADR 0482 決定6: 解き手の pickup の入口で相手側を引き直すのに落ちても、その名前の場所だけを止め、盤面全体の pickup は止めない

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-12T00:00:00.000Z");

it("入口で解き手の相手側の fetch が落ちれば、その workspace だけを Quarantine にして head を外し、別の workspace の task は拾われる", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const { workspace: broken, publish } = await makeRemoteBackedWorkspace("resolver-entrance-fetch-fails");
  const other = await makeWorkspace("resolver-entrance-other");
  const workspaces: Record<string, WorkspaceConfig> = { [broken.name]: broken, [other.name]: other };
  // 基準を撮っていない workspace は、別の workspace の Quarantine の間も待つ(ADR 0373 決定13)—— other は撮り済みにする
  await leaveBaseline(db, other);
  // 書く先の持ち主: broken で完了して休止位置へ戻った根
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", workspace: broken.name }, NOW, ...HUMAN_WEBUI);
  const place = await prepareAtPickup(db, broken, root);
  commitWork(place.path, "root.txt", "root\n");
  completeAtGate(db, root, recordTaskCheckoutTip(db, place, root.id, NOW), NOW);
  releaseWorkspace(db, place, getTask(db, root.id)!, NOW, false, undefined, undefined, true);
  settleReviews(db, NOW);
  const resolver = registerResolver(db, getTask(db, root.id)!, { mark: { target: `task/${root.id}`, counterpart: "refs/remotes/origin/main" }, conflicted: ["root.txt"], prNumber: null }, NOW)!;
  const next = registerTask(db, { type: "work", title: "elsewhere", purpose: "p", completion_criteria: "c", workspace: other.name }, NOW, ...HUMAN_WEBUI);
  // origin の保護ブランチは進み、名前の場所でのその fetch だけが落ちる —— 入口の項(ls-remote)は通り、相手側の引き直しが落ちる
  publish("later.txt", "later\n", "advance origin's main");
  await shimGit({ fails: ["fetch", "fatal: unable to access the origin", realpathSync(broken.path)] });
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const slot = new Slot();
  const containers = fakeContainers();
  const resolve = (name: string | null) => workspaces[name ?? other.name]!;
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot,
    worker,
    containers,
    github: new FakeGitHubClient(),
    onSpawnFailed: spawnFailureHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: other.name }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspace: other,
    resolveWorkspace: resolve,
    workspacesDir: await tempDir("resolver-entrance-rooms-"),
  });
  onTestFinished(() => scheduler.stop());

  await clock.advance(HOURLY);

  await vi.waitFor(() => expect(worker.started.map((s) => s.id)).toContain(next.id));
  expect(quarantineQuestion(db, "workspace", broken.name)).toBeDefined();
  expect(quarantineQuestion(db, "workspace", other.name)).toBeUndefined();
  expect(getTask(db, resolver.id)?.status).toBe("todo");
});

// ADR 0482 決定4: pickup の直前の読み直しで盤面が解き手を cancel したら、その解き手の session は始まらず、次の task が拾われる
it("pickup の直前の読み直しで外の変化を読んだ解き手は拾われず、次の task が拾われる", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const ws = await makeWorkspace("resolver-entrance-outside-change");
  await leaveBaseline(db, ws);
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c", workspace: ws.name }, NOW, ...HUMAN_WEBUI);
  const place = await prepareAtPickup(db, ws, root);
  commitWork(place.path, "root.txt", "root\n");
  completeAtGate(db, root, recordTaskCheckoutTip(db, place, root.id, NOW), NOW);
  releaseWorkspace(db, place, getTask(db, root.id)!, NOW, false, undefined, undefined, true);
  settleReviews(db, NOW);
  const tip = git(ws.path, "rev-parse", `task/${root.id}`);
  const resolver = registerResolver(db, getTask(db, root.id)!, { mark: { target: `task/${root.id}`, counterpart: "refs/heads/main" }, conflicted: ["root.txt"], prNumber: 1 }, NOW)!;
  const next = registerTask(db, { type: "work", title: "next", purpose: "p", completion_criteria: "c", workspace: ws.name }, NOW, ...HUMAN_WEBUI);
  const reread: string[] = [];
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const slot = new Slot();
  const containers = fakeContainers();
  const resolve = () => ws;
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    cancelResolverOnOutsideChange: async (head) => {
      reread.push(head.id);
      return head.id === resolver.id;
    },
    db,
    clock,
    slot,
    worker,
    containers,
    onSpawnFailed: spawnFailureHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: ws.name }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspace: ws,
    resolveWorkspace: resolve,
    workspacesDir: await tempDir("resolver-entrance-rooms-"),
  });
  onTestFinished(() => scheduler.stop());

  await clock.advance(HOURLY);

  await vi.waitFor(() => expect(worker.started.map((s) => s.id)).toContain(next.id));
  // 拾わない解き手(読み直しが確かめられなかったときも同じ true)はその回に1度だけ読み、同じ回の次の task が拾われる —— 読み直しは後の pickup の回だけ
  expect(reread.filter((id) => id === resolver.id)).toHaveLength(1);
  expect(worker.started.map((s) => s.id)).not.toContain(resolver.id);
  // 読み直しは入口の clean な merge より先 —— 外で決着した PR の根の task/<root> を盤面が進めない
  expect(git(ws.path, "rev-parse", `task/${root.id}`)).toBe(tip);
  expect(getTask(db, resolver.id)?.status).toBe("todo");
});

// ADR 0482 決定7: path が重なり無人 merge のキューにいる根がある間、根の解き手は拾われず、次の task が拾われる —— 待つ相手の読みは
// `resolverPickupAwaits` のテストにある
it("path が重なる根が無人 merge のキューにいる間、解き手は拾われず、次の task が拾われる", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const { workspace: ws, publish } = await makeRemoteBackedWorkspace("resolver-entrance-overlap");
  await leaveBaseline(db, ws);
  const doneRoot = async (title: string) => {
    const root = registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", workspace: ws.name }, NOW, ...HUMAN_WEBUI);
    const place = await prepareAtPickup(db, ws, root);
    commitWork(place.path, "shared.txt", `${title}\n`);
    completeAtGate(db, root, recordTaskCheckoutTip(db, place, root.id, NOW), NOW);
    releaseWorkspace(db, place, getTask(db, root.id)!, NOW, false, undefined, undefined, true);
    settleReviews(db, NOW);
    return getTask(db, root.id)!;
  };
  const root = await doneRoot("root");
  const landing = await doneRoot("landing");
  recordPrOpened(db, landing, 2, git(ws.path, "rev-parse", `task/${landing.id}`), NOW, { merge: "auto_if_ci_green" }, undefined);
  // 保護ブランチは同じ file で進み、解き手の merge は conflict する —— 待たなければ拾われる
  publish("shared.txt", "protected\n", "advance origin's main");
  const resolver = registerResolver(db, root, { mark: { target: `task/${root.id}`, counterpart: "refs/remotes/origin/main" }, conflicted: ["shared.txt"], prNumber: null }, NOW)!;
  const next = registerTask(db, { type: "work", title: "next", purpose: "p", completion_criteria: "c", workspace: ws.name }, NOW, ...HUMAN_WEBUI);
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const slot = new Slot();
  const containers = fakeContainers();
  const resolve = () => ws;
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot,
    worker,
    containers,
    onSpawnFailed: spawnFailureHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: ws.name }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspace: ws,
    resolveWorkspace: resolve,
    workspacesDir: await tempDir("resolver-entrance-rooms-"),
  });
  onTestFinished(() => scheduler.stop());

  await clock.advance(HOURLY);

  await vi.waitFor(() => expect(worker.started.map((s) => s.id)).toEqual([next.id]));
  expect(getTask(db, resolver.id)?.status).toBe("todo");
  expect(quarantineQuestion(db, "workspace", ws.name)).toBeUndefined();
});
