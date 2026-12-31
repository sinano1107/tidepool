import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { openDb } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { CheckoutHostError, CheckoutUnreadableError, GitToolError } from "../src/git.js";
import { GitDirNotADirectoryError, NoOwnGitDirError, RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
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
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, makeRemoteBackedWorkspace, makeWorkspace, quarantineQuestion, shimGit } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// Where the slot-held pickup's stages (gate, interview room, preparation, outer catch) send the failures no other test covers. #5099
// decides the ones marked "copied" in the table.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const REPO = "https://github.com/acme/widget.git";

type InjectionPoint = "gate" | "readPlace" | "firstCapture" | "preparation";

/** A directly built scheduler. Once the slot is held, a gate predicate (`checkRememberedRepo`) or the preparation (`listAgents`, read by the
 *  skill check before the branch is fixed) or, for an Interview root, the comparison of the real environment it reads throws `failure`.
 *  So does the comparison of `held`, a name the test gave a baseline, before the workspace's first capture (`firstCapture`). `lasting` keeps throwing: a name gone from the registry stays gone. */
async function board(workspace: WorkspaceConfig, inject: { at?: InjectionPoint; failure?: Error; lasting?: boolean } = {}) {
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
  const failAt = (at: InjectionPoint) => {
    if (slot.currentTaskId === null || !inject.failure) return;
    if (thrown ? !inject.lasting : inject.at !== at) return;
    thrown = true;
    throw inject.failure;
  };
  const held: WorkspaceConfig = {
    name: "held",
    get path(): string {
      failAt("firstCapture");
      return workspace.path;
    },
  };
  const resolveWorkspace = (name?: string | null): WorkspaceConfig => name === "held" ? held : ({
    ...workspace,
    checkRememberedRepo: (place) => {
      // the room opens after the gate and before the places the root reads are compared
      const roomOpen = slot.currentTaskId !== null && listEvents(db, slot.currentTaskId).some(({ kind }) => kind === "interview_room_opened");
      failAt(roomOpen ? "readPlace" : "gate");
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
  const registerInterview = () => registerTask(db, {
    type: "interview", title: "interview", hypothesis: "h", tier: "standard", workspace: workspace.name,
    interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }],
  }, clock.now(), ...HUMAN_WEBUI);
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
  return { db, worker, register, registerInterview, pickUp };
}

/** A named place on GitHub, which the repair guidance can ask about. Its fetches reach a local bare origin, or `at`. */
async function gitHubWorkspace(at?: string): Promise<WorkspaceConfig> {
  const { workspace } = await makeRemoteBackedWorkspace("reef");
  git(workspace.path, "remote", "set-url", "origin", REPO);
  await shimGit({ route: [REPO, at ?? workspace.repo!] });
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
  ["ディレクトリでない .git", () => new GitDirNotADirectoryError("/reef"), placeStopped(false)],
  ["別の repo の部分ディレクトリ", () => new NoOwnGitDirError("/outer/reef", "/outer"), placeStopped(false)],
  ["型の無い失敗", () => new TypeError("a board bug"), spawnFailed],
  ["host の失敗", () => new CheckoutHostError("the host is out of space"), spawnFailed],
])("門の項が%sで落ちたときの行き先", async (_family, failure, outcome) => {
  const b = await board(await gitHubWorkspace(), { at: "gate", failure: failure() });

  expect(await b.pickUp(b.register())).toEqual(outcome);
});

it.each([
  ["git の道具の失敗", gitTool, placeStopped(true)],
  ["名前の場所の側の失敗", () => new NamedPlaceSideError("the protected branch cannot be checked out"), placeStopped(false)],
  ["宣言が覚えた repo と違う失敗", rememberedRepo, placeStopped(false)],
  ["宣言と実態のずれ", () => new RemoteRepositoryMismatchError("the registered checkout path changed"), placeStopped(false)],
  ["worker に届けない節の宣言の不一致", () => new WithheldSectionsMismatchError("the declared heading is gone", "the declared heading is gone"), placeStopped(false)],
  ["保護ブランチの skill の名前の重なり", () => new SkillNameOverlapError("two skills share a name"), placeStopped(false)],
  ["型の無い失敗", () => new TypeError("a board bug"), spawnFailed],
])("準備が%sで落ちたときの行き先", async (_family, failure, outcome) => {
  const b = await board(await gitHubWorkspace(), { at: "preparation", failure: failure() });

  expect(await b.pickUp(b.register())).toEqual(outcome);
});

it("最初の撮りの前の基準の比較が型の無い失敗で落ちれば、どの名前も止めず、走らなかった pickup の失敗になる(ADR 0433 決定2)", async () => {
  const b = await board(await makeWorkspace("reef"), { at: "firstCapture", failure: new TypeError("a board bug") });
  await leaveBaseline(b.db, await makeWorkspace("held"));

  expect(await b.pickUp(b.register())).toEqual(spawnFailed);
});

it.each(["gate", "preparation"] as const)("slot を握った後の %s で workspace の名前が registry から消えていれば、名前の Quarantine でなく走らなかった pickup の失敗になる", async (at) => {
  const b = await board(await gitHubWorkspace(), { at, failure: new UnknownWorkspaceError("reef"), lasting: true });

  expect(await b.pickUp(b.register())).toEqual(spawnFailed);
});

it("準備の fetch が remote に届かなければ、名前の場所を止めず、修復案内も引かずに todo へ戻る(ADR 0553 決定2)", async () => {
  const b = await board(await gitHubWorkspace("/no/such/origin.git"));

  expect(await b.pickUp(b.register())).toEqual({ ...placeStopped(false), stopped: [] });
});

it("休止中の名前の場所に未 commit の変更があれば、修復案内の無い名前の場所の Quarantine になる", async () => {
  const workspace = await gitHubWorkspace();
  writeFileSync(join(workspace.path, "resting.txt"), "written while resting\n");
  const b = await board(workspace);

  expect(await b.pickUp(b.register())).toEqual(placeStopped(false));
});

it("名前の場所の file system が .git を読ませなければ、盤面のバグでなく名前の場所の Quarantine になる", async () => {
  const workspace = await makeWorkspace("reef");
  chmodSync(workspace.path, 0o000);
  onTestFinished(() => chmodSync(workspace.path, 0o755));
  const b = await board(workspace);

  expect(await b.pickUp(b.register())).toEqual(placeStopped(false));
});

it("保護ブランチの skill の blob が名前の場所に欠けていれば、盤面のバグでなく名前の場所の Quarantine になる(ADR 0526 決定1)", async () => {
  const workspace = await makeWorkspace("reef");
  mkdirSync(join(workspace.path, ".agents/skills/dive"), { recursive: true });
  commitWork(workspace.path, ".agents/skills/dive/SKILL.md", "---\nname: dive\n---\n");
  const sha = git(workspace.path, "rev-parse", "HEAD:.agents/skills/dive/SKILL.md");
  rmSync(join(workspace.path, ".git/objects", sha.slice(0, 2), sha.slice(2)));
  const b = await board(workspace);

  expect(await b.pickUp(b.register())).toEqual(placeStopped(false));
  expect(quarantineQuestion(b.db, "workspace", "reef")?.purpose).toContain(`cannot read blob ${sha}`);
});

it.each([
  ["HEAD を保護ブランチへ戻す", "resting_position", async () => {
    const workspace = await makeWorkspace("reef");
    git(workspace.path, "checkout", "--quiet", "-b", "elsewhere");
    return workspace;
  }],
  ["保護ブランチを remote に追いつかせる", "protected_branch_follow", async () => {
    const { workspace, publish } = await makeRemoteBackedWorkspace("reef");
    publish("remote.txt", "remote\n", "remote commit");
    return workspace;
  }],
])("%s手が型の無い失敗で落ちると、名前の場所を止めずに走らなかった pickup の失敗になる(ADR 0433 決定2)", async (_step, reason, make) => {
  const b = await board(await make());
  b.db.exec(`CREATE TRIGGER board_bug BEFORE INSERT ON events WHEN json_extract(NEW.payload, '$.reason') = '${reason}' BEGIN SELECT RAISE(ABORT, 'a board bug'); END`);
  const task = b.register();

  expect(await b.pickUp(task)).toEqual(spawnFailed);
  expect(listEvents(b.db, task.id).find(({ kind }) => kind === "spawn_failed")?.payload).toMatchObject({ message: expect.stringMatching(/^a board bug/) });
});

it("HEAD を保護ブランチへ戻す git と、その巻き戻しの git が続けて落ちれば、名前の場所の Quarantine になる", async () => {
  const workspace = await makeWorkspace("reef");
  const main = git(workspace.path, "rev-parse", "HEAD");
  git(workspace.path, "checkout", "--quiet", "-b", "elsewhere");
  commitWork(workspace.path, "elsewhere.txt", "elsewhere\n");
  const elsewhere = git(workspace.path, "rev-parse", "HEAD");
  const b = await board(workspace);
  writeFileSync(join(workspace.path, ".git", "HEAD.lock"), "");
  await shimGit({ fails: [`-m ${main} ${elsewhere}`, "fatal: the rollback failed"] });

  expect(await b.pickUp(b.register())).toEqual(placeStopped(false));
  expect(quarantineQuestion(b.db, "workspace", "reef")?.purpose).toMatch(/protected branch 'main' cannot be checked out: .*HEAD\.lock.*worktree rollback failed: .*the rollback failed/s);
});

it.each([
  ["git の道具の失敗", gitTool, placeStopped(true)],
  ["型の無い失敗", () => new TypeError("a board bug"), spawnFailed],
])("Interview の root が読む場所の比較が%sで落ちたときの行き先", async (_family, failure, outcome) => {
  const b = await board(await gitHubWorkspace(), { at: "readPlace", failure: failure() });

  expect(await b.pickUp(b.registerInterview())).toEqual(outcome);
});

it.each([
  ["git の道具の失敗", "fatal: unable to auto-detect email address", true],
  ["disk の満杯", "fatal: unable to write new index file: No space left on device", false],
])("面接室を開く git が%sで落ちたとき、面接室を止めるのは git の道具の失敗だけである(ADR 0433 決定3・5)", async (_family, stderr, stopsRoom) => {
  const b = await board(await makeWorkspace("reef"));
  const root = b.registerInterview();
  await shimGit({ fails: ["--allow-empty", stderr] });

  expect(await b.pickUp(root)).toEqual(stopsRoom ? { ...placeStopped(false), stopped: [root.id] } : spawnFailed);
});

it("面接室を開く段が型の無い失敗で落ちると、面接室を止めずに走らなかった pickup の失敗になる", async () => {
  const b = await board(await makeWorkspace("reef"));
  const root = b.registerInterview();
  b.db.exec("CREATE TRIGGER board_bug BEFORE INSERT ON events WHEN NEW.kind = 'interview_room_opened' BEGIN SELECT RAISE(ABORT, 'a board bug'); END");

  expect(await b.pickUp(root)).toEqual(spawnFailed);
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
