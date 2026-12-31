import { renameSync } from "node:fs";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { createRemoteFailures } from "../src/lasting-failures.js";
import { setPaused } from "../src/pause.js";
import { openQuarantineQuestion, openQuarantineValues, registerQuarantine } from "../src/quarantine.js";
import { startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { cancelTaskDirectly, getTask, issueRepoOf, registerTask } from "../src/tasks.js";
import { queueReturnHandler } from "../src/watchdog.js";
import { UnknownWorkspaceError, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeRemoteBackedWorkspace, makeWorkspace } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// ADR 0553 決定2・4・9・10 の、pickup の workspace の fetch の確かめ直しと、時間の線(ADR 0107 のドメイン層)。task・行・人間の扉から見えることは
// workspace-fetch-wait.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const MINUTE = 60_000;
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

/** remote を持つ reef と、手元だけの lagoon を持つ盤面。remote は落ちて始まる。`opened` は scheduler を組む前に置く記録。 */
async function board({ opened }: { opened?: (db: Db, reef: WorkspaceConfig) => void } = {}) {
  const { workspace: reef } = await makeRemoteBackedWorkspace("reef");
  const places: Record<string, WorkspaceConfig> = { reef, lagoon: await makeWorkspace("lagoon") };
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const clock = new FakeClock();
  const slot = new Slot();
  const worker = new ScriptedWorker(clock);
  const containers = fakeContainers();
  const github = new FakeGitHubClient();
  const resolveWorkspace = (name: string | null): WorkspaceConfig => {
    const place = places[name ?? "reef"];
    if (!place) throw new UnknownWorkspaceError(name!);
    return place;
  };
  opened?.(db, reef);
  const failures = createRemoteFailures({ db, clock, github, rechecks: () => [scheduler.recheckIssueReads, scheduler.workspaceFetches.recheck] });
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db, clock, slot, worker, containers, github, resolveWorkspace, remoteFailures: failures, workspace: reef,
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler({ db, clock, slot, resolve: resolveWorkspace, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: "reef" }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspacesDir: await tempDir("workspace-fetch-recheck-"),
  });
  onTestFinished(() => scheduler.stop());
  const down = () => renameSync(reef.repo!, `${reef.repo}.down`);
  const up = () => renameSync(`${reef.repo}.down`, reef.repo!);
  down();
  const register = (workspace = "reef") => registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", workspace }, clock.now(), ...HUMAN_WEBUI);
  return {
    db, clock, reef, places, github, worker, scheduler, failures, down, up, register,
    /** 1分ごとの確かめ直しを `count` 回、その pickup の終わりまで。毎分ほかの契機も来る。 */
    minutes: async (count: number) => {
      for (let i = 0; i < count; i++) {
        await clock.advance(MINUTE);
        await scheduler.workspaceFetches.recheckAll();
        await scheduler.rerunPoll();
      }
    },
    pickups: (id: string) => listEvents(db, id).filter(({ kind }) => kind === "task_picked_up").length,
    question: () => {
      const id = openQuarantineQuestion(db, "remoteFailure", issueRepoOf(reef)!)?.id;
      return id === undefined ? undefined : getTask(db, id)!;
    },
    started: () => worker.started.map(({ id }) => id),
  };
}

it("remote が落ち続ければ、10分で repo の question が1枚立ち、本物の fetch が通れば task が始まって question は閉じる", async () => {
  const b = await board();
  const task = b.register();
  await b.scheduler.rerunPoll();

  await b.minutes(9);
  expect(b.question()).toBeUndefined();
  await b.minutes(1);
  const question = b.question()!;
  expect(question.purpose).toContain(`The board's tries to fetch workspace reef from ${b.reef.repo} have failed`);
  expect(b.scheduler.workspaceFetches.stops()).toEqual([{ scope: "place", name: "reef", by: expect.objectContaining({ question_id: question.id }) }]);
  expect([b.pickups(task.id), openQuarantineValues(b.db, "workspace")]).toEqual([1, []]);

  b.up();
  await b.minutes(1);
  expect(b.started()).toEqual([task.id]);
  expect(b.question()).toBeUndefined();
  expect(getTask(b.db, question.id)!.status).toBe("done");
});

it("同じ repo の issue の読みも落ちていれば、1枚の question に両方が載る", async () => {
  const b = await board();
  b.register();
  await b.scheduler.rerunPoll();
  b.github.scriptIssueFailure(new Error("the issue API is down"));
  registerTask(b.db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: issueRepoOf(b.reef)! }, b.clock.now(), ...HUMAN_WEBUI);
  await b.scheduler.recheckIssueReads(issueRepoOf(b.reef)!, () => {});

  await b.minutes(12);

  expect(openQuarantineValues(b.db, "remoteFailure")).toEqual([issueRepoOf(b.reef)]);
  for (const said of ["fetch workspace reef from", "reads of the GitHub issues of"]) expect(b.question()!.purpose).toContain(said);
});

it("remote が答えるのに fetch が断られ続ければ、契機が何度来ても次の fetch は10分後で、続いた時間は数え続けて10分で question が立つ", async () => {
  const b = await board();
  const task = b.register();
  await b.scheduler.rerunPoll();
  b.up();
  git(b.reef.repo!, "update-ref", "-d", "refs/heads/main");

  await b.minutes(1);
  expect(b.pickups(task.id)).toBe(2);
  await b.minutes(8);
  expect([b.pickups(task.id), b.question()]).toEqual([2, undefined]);
  await b.minutes(1);
  expect(b.question()?.purpose).toContain("origin has no branch main");
  expect(b.pickups(task.id)).toBe(2);
  await b.minutes(1);
  expect(b.pickups(task.id)).toBe(3);
  await b.minutes(9);
  expect(b.pickups(task.id)).toBe(3);

  // 人間の回答は間隔を待たずに撃ち、間隔はそこから取り直す
  b.scheduler.workspaceFetches.humanAnswered(issueRepoOf(b.reef)!);
  await b.scheduler.rerunPoll();
  expect(b.pickups(task.id)).toBe(4);
  await b.minutes(9);
  expect(b.pickups(task.id)).toBe(4);
});

it.each<[string, (b: Awaited<ReturnType<typeof board>>) => Promise<unknown>]>([
  ["slot が埋まっていて", async (b) => {
    const running = b.register("lagoon");
    await b.scheduler.rerunPoll();
    expect(b.started()).toEqual([running.id]);
  }],
  ["Pause で", async (b) => setPaused(b.db, true, "webui", b.clock.now())],
])("%s、答える remote へ fetch を撃てなければ、続いた時間は次の失敗から数え直し、その間の行は remote を待つと言わない", async (_, hold) => {
  const b = await board();
  b.register();
  await b.scheduler.rerunPoll();
  await hold(b);
  await b.minutes(5);

  b.up();
  await b.minutes(1);
  expect(b.scheduler.workspaceFetches.stops()).toEqual([]);
  b.down();
  await b.minutes(10);
  expect(b.scheduler.workspaceFetches.stops()).toHaveLength(1);
  expect(b.question()).toBeUndefined();
  await b.minutes(1);
  expect(b.question()).toBeDefined();
});

it.each<[string, (b: Awaited<ReturnType<typeof board>>, id: string) => unknown]>([
  ["待つ task が無くなれ", (b, id) => cancelTaskDirectly(b.db, getTask(b.db, id)!, null, b.clock.now(), {}, "webui")],
  ["workspace が削除されれ", (b) => delete b.places.reef],
  ["宣言の repo が変われ", (b) => (b.places.reef = { ...b.reef, repo: `${b.reef.repo}.moved` })],
])("%sば、次の確かめ直しが用途を外し、残りが無いので question は閉じる", async (_, change) => {
  const b = await board();
  const task = b.register();
  await b.scheduler.rerunPoll();
  await b.minutes(10);
  expect(b.question()).toBeDefined();

  change(b, task.id);
  await b.clock.advance(MINUTE);
  await b.scheduler.workspaceFetches.recheckAll();

  expect(b.question()).toBeUndefined();
});

it("起動の前から開いている question は、workspace の fetch も確かめ直す: 落ちれば計測がそこから始まって task は待ち、通れば閉じる", async () => {
  const opened = (db: Db, reef: WorkspaceConfig) => registerQuarantine(db, "remoteFailure", issueRepoOf(reef)!, "it was down.", new Date(0));
  const failing = await board({ opened });
  const task = failing.register();
  await failing.failures.resume();
  await failing.scheduler.rerunPoll();
  expect(failing.question()).toBeDefined();
  expect(failing.scheduler.workspaceFetches.stops()).toHaveLength(1);
  expect(failing.pickups(task.id)).toBe(0);

  const passing = await board({ opened });
  passing.register();
  passing.up();
  await passing.failures.resume();
  expect(passing.question()).toBeUndefined();
});

it("GitHub でない remote の資格情報は、question の値にも本文にも、待つ理由と pickup の停止の記録にも出ない", async () => {
  const b = await board();
  const repo = "http://diver:s3cret@127.0.0.1:1/reef.git";
  git(b.reef.path, "remote", "set-url", "origin", repo);
  b.places.reef = { ...b.reef, repo };
  const task = b.register();
  await b.scheduler.rerunPoll();
  await b.minutes(10);

  expect(openQuarantineValues(b.db, "remoteFailure")).toEqual(["http://127.0.0.1:1/reef.git"]);
  const question = getTask(b.db, openQuarantineQuestion(b.db, "remoteFailure", "http://127.0.0.1:1/reef.git")!.id)!;
  const stops = listEvents(b.db, task.id).filter(({ kind }) => kind === "pickup_stopped");
  expect(stops).toHaveLength(1);
  expect(JSON.stringify([question, stops, b.scheduler.workspaceFetches.stops()])).not.toMatch(/diver|s3cret/);
});
