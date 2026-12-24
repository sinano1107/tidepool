import { expect, it, onTestFinished, vi } from "vitest";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { CheckoutHostError, CheckoutUnreadableError, GitToolError } from "../src/git.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { SkillNameOverlapError } from "../src/skill-injection.js";
import { Slot } from "../src/slot.js";
import { getTask, listChildren, registerTask, type Task } from "../src/tasks.js";
import { RecordContainerError } from "../src/transcript-store.js";
import { queueReturnHandler, recordContainerHaltHandler, spawnFailureHandler } from "../src/watchdog.js";
import { WithheldSectionsMismatchError } from "../src/withheld-sections.js";
import { NamedPlaceFetchError, NamedPlaceSideError, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { BoardStateOverlapError } from "../src/workspace-create.js";
import { FakeClock, FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeRemoteBackedWorkspace, makeWorkspace, shimGit } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// Where the slot-held pickup's stages (gate, interview room, preparation, outer catch) send the failures no other test covers. This pins
// today's behaviour: #3945 flips the destinations that lag ADR 0433, and #5099 decides the ones marked "copied" in the table.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const REPO = "https://github.com/acme/widget.git";

/** A directly built scheduler. Once the slot is held, a gate predicate (`checkRememberedRepo`) or the preparation (`listAgents`, read by the
 *  skill check before the branch is fixed) throws `failure`. `lasting` keeps throwing: a name gone from the registry stays gone. */
async function board(workspace: WorkspaceConfig, inject: { at?: "gate" | "preparation"; failure?: Error; lasting?: boolean } = {}) {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  const clock = new FakeClock();
  const slot = new Slot();
  const worker = new ScriptedWorker(clock);
  const containers = fakeContainers();
  const github = new FakeGitHubClient();
  let thrown = false;
  const failAt = (at: "gate" | "preparation") => {
    if (slot.currentTaskId === null || !inject.failure) return;
    if (thrown ? !inject.lasting : inject.at !== at) return;
    thrown = true;
    throw inject.failure;
  };
  const resolveWorkspace = (): WorkspaceConfig => ({
    ...workspace,
    checkRememberedRepo: (place) => {
      failAt("gate");
      return place;
    },
  });
  const teardown = { db, clock, slot, resolve: resolveWorkspace, pollNow: () => scheduler.pollNow() };
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db, clock, slot, worker, containers, github, workspace, resolveWorkspace,
    onSpawnFailed: spawnFailureHandler(teardown, containers),
    onRecordContainerFailed: recordContainerHaltHandler(teardown, containers),
    onPickupStopped: queueReturnHandler(teardown, containers, { defaultWorkspaceName: workspace.name }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspacesDir: await tempDir("slot-held-pickup-"),
    listAgents: () => {
      failAt("preparation");
      return [];
    },
  });
  onTestFinished(() => scheduler.stop());
  const register = () => registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", workspace: workspace.name }, clock.now(), ...HUMAN_WEBUI);
  /** What a human and the record show after one poll. `guided`: the repair guidance asked for repo access (ADR 0067 決定2). */
  const pickUp = async (task: Task) => {
    await scheduler.rerunPoll();
    const settled = ["pickup_stopped", "spawn_failed", "record_container_unwritable"];
    expect(getTask(db, task.id)!.status).toBe("todo");
    expect(slot.currentTaskId).toBeNull();
    return {
      events: listEvents(db, task.id).map(({ kind }) => kind).filter((kind) => settled.includes(kind)),
      stopped: openQuarantineValues(db, "workspace"),
      guided: github.repoAccessCalls > 0,
      options: listChildren(db, task.id).filter(({ type }) => type === "question").map((question) => question.question_items?.[0]?.options),
    };
  };
  return { db, clock, worker, register, pickUp };
}

/** A named place on GitHub, which the repair guidance can ask about. Its fetches reach a local bare origin. */
async function gitHubWorkspace(): Promise<WorkspaceConfig> {
  const { workspace } = await makeRemoteBackedWorkspace("reef");
  git(workspace.path, "remote", "set-url", "origin", REPO);
  await shimGit({ route: [REPO, workspace.repo!] });
  return { ...workspace, repo: REPO };
}

const placeStopped = (guided: boolean) => ({ events: ["pickup_stopped"], stopped: ["reef"], guided, options: [] });
const spawnFailed = { events: ["spawn_failed"], stopped: [], guided: false, options: [["retry", "abandon"]] };

const gitTool = () => Object.assign(new GitToolError("Command failed: git rev-list"), { status: 128 });
const rememberedRepo = () => new WorkspaceRepoMismatchError("workspace reef remembers another repo.");

it.each([
  ["git の道具の失敗", gitTool, placeStopped(true)],
  ["宣言が覚えた repo と違う失敗", rememberedRepo, placeStopped(false)],
  ["所属の印の食い違い", () => new BelongingMarkMismatchError("/reef", "home-b", "home-a"), placeStopped(false)],
  ["盤面の固定点との交差", () => new BoardStateOverlapError("reef overlaps the registry clone"), placeStopped(false)],
  ["型の無い失敗", () => new TypeError("a board bug"), placeStopped(true)],
  ["host の失敗", () => new CheckoutHostError("the host is out of space"), spawnFailed],
])("門の項が%sで落ちたときの行き先", async (_family, failure, outcome) => {
  const b = await board(await gitHubWorkspace(), { at: "gate", failure: failure() });

  expect(await b.pickUp(b.register())).toEqual(outcome);
});

it.each([
  ["git の道具の失敗", gitTool, placeStopped(true)],
  ["名前の場所の側の失敗", () => new NamedPlaceSideError("the protected branch cannot be checked out"), placeStopped(true)],
  ["宣言が覚えた repo と違う失敗", rememberedRepo, placeStopped(false)],
  ["宣言と実態のずれ", () => new RemoteRepositoryMismatchError("the registered checkout path changed"), placeStopped(false)],
  ["worker に届けない節の宣言の不一致", () => new WithheldSectionsMismatchError("the declared heading is gone", "the declared heading is gone"), placeStopped(false)],
  ["保護ブランチの skill の名前の重なり", () => new SkillNameOverlapError("two skills share a name"), placeStopped(false)],
  ["型の無い失敗", () => new TypeError("a board bug"), placeStopped(true)],
])("準備が%sで落ちたときの行き先", async (_family, failure, outcome) => {
  const b = await board(await gitHubWorkspace(), { at: "preparation", failure: failure() });

  expect(await b.pickUp(b.register())).toEqual(outcome);
});

it.each(["gate", "preparation"] as const)("slot を握った後の %s で workspace の名前が registry から消えていれば、名前の Quarantine でなく走らなかった pickup の失敗になる", async (at) => {
  const b = await board(await gitHubWorkspace(), { at, failure: new UnknownWorkspaceError("reef"), lasting: true });

  expect(await b.pickUp(b.register())).toEqual(spawnFailed);
});

it("面接室を開く git が disk の満杯で落ちると、面接室の Quarantine で止まる", async () => {
  const b = await board(await makeWorkspace("reef"));
  const root = registerTask(b.db, {
    type: "interview", title: "interview", hypothesis: "h", tier: "standard", workspace: "reef",
    interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }],
  }, b.clock.now(), ...HUMAN_WEBUI);
  await shimGit({ fails: ["--allow-empty", "fatal: unable to write new index file: No space left on device"] });

  expect(await b.pickUp(root)).toEqual({ ...placeStopped(false), stopped: [root.id] });
});

it.each([
  ["git の道具の失敗", gitTool],
  ["読めない checkout", () => new CheckoutUnreadableError("the task checkout cannot be read")],
  ["名前の場所の側の失敗", () => new NamedPlaceFetchError("the posed head cannot be fetched")],
  ["宣言が覚えた repo と違う失敗", rememberedRepo],
  ["宣言と実態のずれ", () => new RemoteRepositoryMismatchError("the registered checkout path changed")],
])("worker の起動が%sで落ちると、資源を止めず、やり直せる走らなかった pickup の失敗になる", async (_family, failure) => {
  const b = await board(await makeWorkspace("reef"));
  b.worker.scriptStartFailure(failure());

  expect(await b.pickUp(b.register())).toEqual(spawnFailed);
});

it("worker の起動が記録の器に書けずに落ちると、task の失敗でなく盤面全体の停止になる(ADR 0266 決定3・4)", async () => {
  const b = await board(await makeWorkspace("reef"));
  const task = b.register();
  b.worker.scriptStartFailure(new RecordContainerError(task.id, "/worker-logs", "EACCES"));

  expect(await b.pickUp(task)).toEqual({ events: ["record_container_unwritable"], stopped: [], guided: false, options: [] });
  expect(openQuarantineValues(b.db, "recordContainer")).toEqual([null]);
});
