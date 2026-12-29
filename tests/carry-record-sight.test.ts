import { cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { appendEvent } from "../src/events.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { currentDeclarations } from "../src/memory.js";
import { startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { cancelTaskDirectly, getTask, pickupTask, registerTask, releasePickup, returnToQueue } from "../src/tasks.js";
import { redoReleasesOverLimit } from "../src/teardown.js";
import { quarantineWorkspace, releaseWorkspace, type WorkspaceConfig } from "../src/workspace.js";
import { fakeContainers, noRetrospectiveCalls, ScriptedWorker, unusedLanding } from "./fakes.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, quarantineQuestion } from "./harness.js";
import { loseTaskBranch } from "./kept-work-fixture.js";
import { openBoard, registeredReef, reRegister } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0435 決定1: 登録し直した名前の今の checkout を、記録が今の宣言と食い違う旧い task の解放は動かさない。

/** `reef` の session の済まなかった解放を残して cancel された task。Quarantine を立てる poll より前なので、本物の削除の扉が通る。
 *  `reRegisterAs` は扉を通って登録し直す: `another` は同じ名前の別の project、`moved` は同じ履歴の別の path。 */
async function cancelledWithOwedRelease() {
  const { db, clock } = await openBoard();
  const old = await makeWorkspace("reef");
  commitWork(old.path, "old.txt", "old project\n");
  const reef = await registeredReef(old, clock);
  const workspacesDir = await tempDir("tidepool-task-checkouts-");
  const registered = registerTask(db, { type: "work", title: "old work", purpose: "why", completion_criteria: "done", workspace: "reef" }, clock.now(), ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, "deckhand", clock.now())!;
  const place = await prepareAtPickup(db, old, task, { now: clock.now(), workspacesBaseDir: workspacesDir });
  const checkout = place.path;
  writeFileSync(join(checkout, "wip.txt"), "wip\n");
  returnToQueue(db, task, { kind: "cap_interrupted" }, clock.now());
  cancelTaskDirectly(db, getTask(db, task.id)!, null, clock.now(), {}, "webui");

  async function reRegisterAs(to: "another" | "moved"): Promise<WorkspaceConfig> {
    const next = to === "another" ? await makeWorkspace("reef") : { ...old, path: join(await tempDir("tidepool-reef-moved-"), "reef") };
    if (to === "moved") cpSync(old.path, next.path, { recursive: true });
    await reRegister(db, reef, next);
    return reef.resolve("reef");
  }
  const answerQuarantine = () => {
    const checks = quarantineChecks({ quarantineResolvers: {}, db, resolveWorkspace: reef.resolve, workspacesDir, clock });
    const deps = { db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: checks };
    return submitAnswer(deps, quarantineQuestion(db, "workspace", "reef")!, ["repaired by hand"], undefined, () => clock.now(), "webui");
  };
  const poll = () => {
    const scheduler = startScheduler({
      db, clock, slot: new Slot(), worker: new ScriptedWorker(clock), resolveWorkspace: reef.resolve, workspacesDir,
      containers: fakeContainers(),
      retrospectiveCalls: noRetrospectiveCalls,
      converge: async () => [],
      onSpawnFailed: () => {},
      onRecordContainerFailed: () => {},
      onPickupStopped: () => {},
      onInstructionStop: () => {},
      taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    });
    onTestFinished(() => scheduler.stop());
    return scheduler.rerunPoll();
  };
  return { db, clock, old, reef, task, place, checkout, reRegisterAs, answerQuarantine, poll };
}

/** 名前の場所にある、旧い task の ref(タスクブランチと取り置き)。 */
const refsOf = ({ path }: WorkspaceConfig, taskId: string) => git(path, "for-each-ref", "--format=%(refname)").split("\n").filter((ref) => ref.includes(taskId));

it("別の project で登録し直した名前の Quarantine の受理は、旧い task の済んでいない解放を運ばずに通り、その checkout を残す", async () => {
  const b = await cancelledWithOwedRelease();
  const another = await b.reRegisterAs("another");
  quarantineWorkspace(b.db, "reef", new Error("an unrelated failure"), b.clock.now());

  await b.answerQuarantine();

  expect(quarantineQuestion(b.db, "workspace", "reef")).toBeUndefined();
  expect(refsOf(another, b.task.id)).toEqual([]);
  expect(existsSync(join(b.checkout, "wip.txt"))).toBe(true);
});

it("path だけを移した登録し直しでは、受理が旧い task の済んでいない解放を今の checkout へ運ぶ", async () => {
  const b = await cancelledWithOwedRelease();
  const moved = await b.reRegisterAs("moved");
  quarantineWorkspace(b.db, "reef", new Error("an unrelated failure"), b.clock.now());

  await b.answerQuarantine();

  expect(git(moved.path, "show", `task/${b.task.id}:wip.txt`)).toBe("wip");
  expect(existsSync(b.checkout)).toBe(false);
});

it("解放の後にタスクブランチが失われた旧い task の、disk に残った checkout も、別の project で登録し直した名前へは運び直さずに残す", async () => {
  const b = await cancelledWithOwedRelease();
  const left = `${b.checkout}-left`;
  cpSync(b.checkout, left, { recursive: true });
  releaseWorkspace(b.db, b.place, getTask(b.db, b.task.id)!, b.clock.now());
  cpSync(left, b.checkout, { recursive: true });
  loseTaskBranch(b.db, b.old, b.task.id, b.clock.now());
  const another = await b.reRegisterAs("another");
  quarantineWorkspace(b.db, "reef", new Error("an unrelated failure"), b.clock.now());

  await b.answerQuarantine();

  expect(refsOf(another, b.task.id)).toEqual([]);
  expect(existsSync(join(b.checkout, "wip.txt"))).toBe(true);
});

it.each([
  ["another", false],
  ["moved", true],
] as const)("poll は、登録し直した名前(%s)の Quarantine を、旧い task の解放を今の checkout へ運べるときだけ立てる", async (to, raised) => {
  const b = await cancelledWithOwedRelease();
  await b.reRegisterAs(to);

  await b.poll();

  expect(quarantineQuestion(b.db, "workspace", "reef") !== undefined).toBe(raised);
});

it("写しの上限を超えて済まなかった旧い task の解放は、取り分の停止への回答のやり直しでも、別の project で登録し直した名前へ運ばない", async () => {
  const b = await cancelledWithOwedRelease();
  const pickup = releasePickup(b.db, b.task.id)!;
  appendEvent(b.db, { taskId: b.task.id, actorId: "board", origin: "board", at: b.clock.now(), payload: { kind: "task_checkout_over_copy_limit", pickup, limit: 1 } });
  const another = await b.reRegisterAs("another");

  const left = redoReleasesOverLimit({ db: b.db, clock: b.clock, resolve: b.reef.resolve, githubAuth: undefined, boardHomeId: undefined, declarations: currentDeclarations({ resolveWorkspace: b.reef.resolve }) }, undefined, () => ({ set_aside: true }));

  expect(left).toEqual([]);
  expect(refsOf(another, b.task.id)).toEqual([]);
  expect(existsSync(join(b.checkout, "wip.txt"))).toBe(true);
});
