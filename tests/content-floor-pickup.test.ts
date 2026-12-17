import { expect, it, onTestFinished, vi } from "vitest";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { getTask, registerTask, type Task } from "../src/tasks.js";
import { queueReturnHandler, spawnFailureHandler } from "../src/watchdog.js";
import { releaseWorkspace } from "../src/workspace.js";
import { FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, HUMAN_WEBUI, quarantineQuestion, shimGit } from "./harness.js";
import { type Board, boardWithParent, completedChild } from "./workbench-fixture.js";

// ADR 0492 決定6: 内容の床 —— 未決着の D は、帰り先が D である子孫の done の work の内容が `task/<D>` に届くまで pickup されない。
// 床は pickup の時点で読む —— 収束の pass の間に走る pickup(#4585 の最初のコメントの窓)でも、受け手が立つ前の D を拾わない。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 子の内容が `task/<親>` に届いていない盤面と、その後に登録した同じ workspace の根。収束は何も運ばない —— 収束の pass の間の pickup。 */
async function undeliveredChild() {
  const b = await boardWithParent();
  // 完了の後始末そのもの(解放)—— 帰り先へ運ぶのは収束だけ
  const child = await completedChild(b, {
    file: "child.txt",
    release: (place, task) => releaseWorkspace(b.db, place, task, b.clock.now(), true, undefined, undefined, true),
  });
  const later = registerTask(b.db, { type: "work", title: "later", purpose: "why", completion_criteria: "done" }, b.clock.now(), ...HUMAN_WEBUI);
  return { ...b, child, later };
}

function schedule({ db, clock, ws, base }: Board) {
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
    github: new FakeGitHubClient(),
    onSpawnFailed: spawnFailureHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler({ db, clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: ws.name }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspace: ws,
    resolveWorkspace: resolve,
    workspacesDir: base,
  });
  onTestFinished(() => scheduler.stop());
  return worker;
}

it("子の内容が届いていない親は pickup されず、床で止まる先頭の候補の後ろの根が拾われる", async () => {
  const b = await undeliveredChild();
  const worker = schedule(b);

  await b.clock.advance(HOURLY);

  await vi.waitFor(() => expect(worker.started.map((s) => s.id)).toEqual([b.later.id]));
  expect(getTask(b.db, b.parent.id)?.status).toBe("todo");
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
});

it("子の内容を比べられなければ、その workspace の Quarantine にして親を拾わない", async () => {
  const b = await undeliveredChild();
  // ADR 0507 決定1: 床の読みは子の tip を `task/<親>` の履歴で比べる
  await shimGit({ fails: ["--is-ancestor", "fatal: the object store cannot be read"] });
  const worker = schedule(b);

  await b.clock.advance(HOURLY);

  await vi.waitFor(() => expect(quarantineQuestion(b.db, "workspace", b.ws.name)?.purpose).toContain("the object store cannot be read"));
  expect(worker.started).toEqual([]);
  expect((getTask(b.db, b.parent.id) as Task).status).toBe("todo");
});
