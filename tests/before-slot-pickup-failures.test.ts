import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { type Db, openDb } from "../src/db.js";
import { standingCommit } from "../src/declarations.js";
import { listEvents } from "../src/events.js";
import { git as boardGit, CheckoutHostError, GitOutOfSpaceError, GitToolError } from "../src/git.js";
import { RemoteSideError } from "../src/github-auth.js";
import { createRemoteFailures } from "../src/lasting-failures.js";
import { assertOwnGitDirectory, RemoteRepositoryMismatchError, safeRealpath } from "../src/pickup-predicates.js";
import { openQuarantineValues, registerResourceStop } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { issueRepoOf, listChildren, pickupTask, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
import { DeclaredRepoMismatchError, RefsMovedError, taskRecordStamp, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { BoardStateOverlapError } from "../src/workspace-create.js";
import { FakeClock, FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, humanDecomposeTaskViaWebui, makeRemoteBackedWorkspace, quarantineQuestion, seedTaskBranch, shimGit } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// Where the pickup's stages before the slot send the failures no other test covers. This pins today's behaviour: #5081 decides what the two
// gates do with a failure they do not look at, and #4091 what the issue read counts as GitHub's weather.

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const REPO = "https://github.com/acme/widget.git";

/** `entrance`: the first check of the head's place, in the entrance's gate (in the issue read's reference for a head without a task branch).
 *  `place`: the first check after the entrance passed, in the content floor. `reply`: the check after an issue read answered. */
type At = "entrance" | "place" | "reply";
/** What the check throws; built on the spot when throwing it also raises a stop. */
type Failure = Error | ((db: Db) => Error);

/** A directly built scheduler whose workspace checks its remembered repo, the one read each of these stages makes of the place. From `at` on,
 *  that check throws `failures` in order; `lasting` repeats the last one: a name gone from the registry stays gone. */
async function board({ at, failures = [], lasting = false }: { at?: At; failures?: Failure[]; lasting?: boolean } = {}) {
  const { workspace: local } = await makeRemoteBackedWorkspace("reef");
  git(local.path, "remote", "set-url", "origin", REPO);
  await shimGit({ route: [REPO, local.repo!] });
  const workspace: WorkspaceConfig = { ...local, repo: REPO };
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => void vi.restoreAllMocks());
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const github = new FakeGitHubClient();
  const queued = [...failures];
  let armed = false;
  const arm = (stage: At) => {
    if (stage === at) armed = true;
  };
  const resolveWorkspace = (): WorkspaceConfig => ({
    ...workspace,
    checkRememberedRepo: (place) => {
      const failure = armed && (lasting && queued.length === 1 ? queued[0] : queued.shift());
      if (failure) throw typeof failure === "function" ? failure(db) : failure;
      return place;
    },
  });
  const read = github.getIssue.bind(github);
  vi.spyOn(github, "getIssue").mockImplementation(async (ref) => {
    const issue = await read(ref);
    arm("reply");
    return issue;
  });
  const remoteFailures = createRemoteFailures({ db, clock, github, rechecks: () => [] });
  const scheduler = startScheduler({
    remoteFailures,
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db, clock, slot: new Slot(), worker, containers: fakeContainers(), github, workspace, resolveWorkspace,
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
    workspacesDir: await tempDir("before-slot-pickup-"),
    // the last step before the head's gates
    registryAvailability: async () => {
      arm("entrance");
      return { available: true };
    },
    // runs between the entrance and the reads of the head's place
    cancelResolverBeforePickup: async () => {
      arm("place");
      return false;
    },
  });
  onTestFinished(() => scheduler.stop());
  const register = (input: Partial<RegisterTaskInput> = {}) =>
    registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", workspace: "reef", ...input } as RegisterTaskInput, clock.now(), ...HUMAN_WEBUI);
  /** A head the entrance compares, with a done child whose content the floor reads. */
  const branchedHead = () => {
    const task = register();
    seedTaskBranch(db, workspace, task.id);
    const [child] = humanDecomposeTaskViaWebui(db, task, { reason: "split", children: [{ title: "c", purpose: "p", completion_criteria: "c" }] }, clock.now());
    const picked = pickupTask(db, child!, "deckhand", clock.now())!;
    seedTaskBranch(db, workspace, picked.id);
    completeOnTaskBranch(db, picked, "deckhand", clock.now());
    return task;
  };
  const issueHead = () => {
    github.scriptIssue(49, { title: "the issue", body: "the work", comments: [] });
    return register({ title: undefined, purpose: undefined, completion_criteria: undefined, github_issue_number: 49, issue_repo: issueRepoOf(workspace) });
  };
  /** What a human and the record show after one poll. `guided`: the repair guidance asked for repo access (ADR 0067 決定2). */
  const pickUp = async (task: Task) => {
    const { outcome } = await scheduler.rerunPoll();
    return {
      outcome,
      pickedUp: listEvents(db, task.id).some(({ kind }) => kind === "task_picked_up"),
      stopped: openQuarantineValues(db, "workspace"),
      guided: github.repoAccessCalls > 0,
      questions: listChildren(db, task.id).filter(({ type }) => type === "question").map((question) => question.question_items?.[0]?.options),
      pollFailure: scheduler.lastPollFailure()?.message,
      issueFailure: remoteFailures.issueReadWaits()[0]?.cause,
    };
  };
  return { db, clock, github, workspace, worker, scheduler, register, branchedHead, issueHead, pickUp };
}

const skipped = { outcome: "succeeded", pickedUp: false, stopped: [], guided: false, questions: [], pollFailure: undefined, issueFailure: undefined };
const placeStopped = (guided: boolean) => ({ ...skipped, stopped: ["reef"], guided });
const pollFailed = (failure: Error) => ({ ...skipped, outcome: "threw", pollFailure: failure.message });

const gitTool = new GitToolError("Command failed: git rev-list");
const host = new CheckoutHostError("the host is out of space");
const drift = new UnknownWorkspaceError("reef");
const rememberedRepo = new WorkspaceRepoMismatchError("workspace reef remembers another repo.");
const remoteMismatch = new RemoteRepositoryMismatchError("the registered checkout path changed");
const boardBug = new TypeError("a board bug");
/** As the board's one registry load does: the stop first, then the throw. */
const registryStop = (db: Db) => new RegistryUnreadableError(registerResourceStop(db, "registryUnreadable", null, "the registry does not parse", new Date(0)));
const refsMoved = new RefsMovedError("refs/heads/task/x moved");

it.each([
  ["git の道具の失敗", gitTool, placeStopped(true)],
  ["型の無い失敗", boardBug, placeStopped(true)],
  ["宣言が覚えた repo と違う失敗", rememberedRepo, placeStopped(false)],
  ["宣言と実態のずれ", remoteMismatch, placeStopped(false)],
  ["所属の印の食い違い", new BelongingMarkMismatchError("/reef", "home-b", "home-a"), placeStopped(false)],
  ["盤面の固定点との交差", new BoardStateOverlapError("reef overlaps the registry clone"), placeStopped(false)],
  ["host の失敗", host, pollFailed(host)],
])("slot を握る前の入口の門の項が%sで落ちたときの行き先", async (_family, failure, outcome) => {
  const b = await board({ at: "entrance", failures: [failure] });

  expect(await b.pickUp(b.branchedHead())).toEqual(outcome);
});

it.each([
  ["git の道具の失敗", gitTool, placeStopped(true)],
  ["host の失敗", host, placeStopped(true)],
  ["動いた ref", refsMoved, placeStopped(true)],
  ["型の無い失敗", boardBug, placeStopped(true)],
  ["宣言と実態のずれ", remoteMismatch, placeStopped(false)],
  ["宣言が覚えた repo と違う失敗", rememberedRepo, skipped],
  ["repo の食い違い", new DeclaredRepoMismatchError("the task's repo differs from the declaration"), { ...skipped, questions: [["abandon"]] }],
])("入口を通った head の名前の場所の読みが%sで落ちたときの行き先", async (_family, failure, outcome) => {
  const b = await board({ at: "place", failures: [failure] });

  expect(await b.pickUp(b.branchedHead())).toEqual(outcome);
});

it("入口を通った head の名前の場所の読みが remote に届かなければ、場所を止めず、その場所を開く task は拾われずに remote を待つ(ADR 0553 決定2)", async () => {
  const b = await board({ at: "place", failures: [new RemoteSideError("HTTP 502")] });
  const head = b.branchedHead();
  const other = b.register();

  expect(await b.pickUp(head)).toEqual(skipped);
  expect(await b.pickUp(other)).toEqual(skipped);
  expect(b.scheduler.workspaceFetches.stops()).toEqual([
    { scope: "place", name: "reef", by: { kind: "remote", reason: "workspace_fetch", repo: "acme/widget", since: b.clock.now().toISOString(), cause: "HTTP 502", question_id: null } },
  ]);
});

it.each(["entrance", "place"] as const)("%s で workspace の名前が registry から消えていれば、修復案内の行き先も引けず、名前の Quarantine でなく poll の失敗になる", async (at) => {
  const b = await board({ at, failures: [drift], lasting: true });

  expect(await b.pickUp(b.branchedHead())).toEqual(pollFailed(drift));
});

it.each(["entrance", "place"] as const)("%s で一度だけ引けなかった名前は、修復案内の行き先が引ければ名前の場所の Quarantine になる", async (at) => {
  const b = await board({ at, failures: [drift] });

  expect(await b.pickUp(b.branchedHead())).toEqual(placeStopped(true));
});

it.each([
  ["宣言が覚えた repo と違う失敗", rememberedRepo],
  ["宣言と実態のずれ", remoteMismatch],
])("修復案内の行き先を引く間に%sに当たれば、案内を足さず、その失敗を理由に名前の場所を止める", async (_family, failure) => {
  const b = await board({ at: "entrance", failures: [gitTool, failure] });

  expect(await b.pickUp(b.branchedHead())).toEqual(placeStopped(false));
  const { purpose } = quarantineQuestion(b.db, "workspace", "reef")!;
  expect(purpose).toContain(failure.message);
  expect(purpose).not.toContain(gitTool.message);
});

it.each([
  ["入口の門の項", "entrance", []],
  ["入口を通った head の名前の場所の読み", "place", []],
  ["入口の修復案内の行き先の読み", "entrance", [gitTool]],
  ["名前の場所の修復案内の行き先の読み", "place", [gitTool]],
] as const)("%sの中で registry が読めなければ、場所を止めず、poll の失敗の行にも残さない", async (_read, at, before) => {
  const b = await board({ at, failures: [...before, registryStop] });

  expect(await b.pickUp(b.branchedHead())).toEqual({ ...skipped, outcome: "threw" });
  expect(openQuarantineValues(b.db, "registryUnreadable")).toEqual([null]);
});

it("修復案内の行き先を引く間の型の無い失敗は、場所を止めず poll の失敗になる", async () => {
  const b = await board({ at: "entrance", failures: [gitTool, boardBug] });

  expect(await b.pickUp(b.branchedHead())).toEqual(pollFailed(boardBug));
});

// The issue read's reference compares the workspace's remembered repo first, outside the entrance's gate and the read itself
it.each([
  ["宣言が覚えた repo と違う失敗は head を外すだけで", rememberedRepo, skipped],
  ["drift は poll の失敗になり", drift, pollFailed(drift)],
  ["宣言と実態のずれは poll の失敗になり", remoteMismatch, pollFailed(remoteMismatch)],
  ["型の無い失敗は poll の失敗になり", boardBug, pollFailed(boardBug)],
])("issue を読む前の場所の確かめが落ちたとき、%s、issue は読まれない", async (_family, failure, outcome) => {
  const b = await board({ at: "entrance", failures: [failure] });

  expect(await b.pickUp(b.issueHead())).toEqual(outcome);
  expect(b.github.issueFetches).toEqual([]);
});

it.each([
  ["drift", drift, { ...skipped, issueFailure: drift.message }],
  ["宣言と実態のずれ", remoteMismatch, { ...skipped, issueFailure: remoteMismatch.message }],
  ["宣言が覚えた repo と違う失敗", rememberedRepo, skipped],
  ["repo の食い違い", new DeclaredRepoMismatchError("the task's repo differs from the declaration"), { ...skipped, questions: [["abandon"]] }],
])("issue の読みが%sで落ちたときに、GitHub の一時的な失敗に数えるか", async (_family, failure, outcome) => {
  const b = await board();
  const task = b.issueHead();
  b.github.scriptIssueFailure(failure);

  expect(await b.pickUp(task)).toEqual(outcome);
});

it.each([
  ["drift", drift, { ...skipped, pickedUp: true }],
  ["宣言が覚えた repo と違う失敗", rememberedRepo, skipped],
  ["型の無い失敗", boardBug, pollFailed(boardBug)],
])("issue の答えが届いた後の宣言の確かめが%sで落ちたとき、届いた答えを使うか", async (_family, failure, outcome) => {
  const b = await board({ at: "reply", failures: [failure] });
  const task = b.issueHead();
  seedTaskBranch(b.db, b.workspace, task.id);

  expect(await b.pickUp(task)).toEqual(outcome);
});

it("自分の `.git` を持たず、git がどの repo も見つけられない path は、部分ディレクトリの拒否を受けない(ADR 0146 追記)", async () => {
  const path = await tempDir("no-repository-");

  expect(() => assertOwnGitDirectory(path)).not.toThrow();
});

// git that dies on a full disk is the host's failure (ADR 0433 決定5), and these reads count it as their answer too
it("disk の満杯で落ちた git も、外側の repo が見つからないことに数え、task の記録は立つ commit を持たずに済ませる", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("reef");
  const outside = await tempDir("no-repository-");
  const head = git(workspace.path, "rev-parse", "HEAD");
  const full = "fatal: write error: No space left on device";
  const local = { name: workspace.name, path: workspace.path };

  await shimGit({ fails: ["merge-base", full] });
  expect(() => standingCommit(local, head)).toThrow(GitOutOfSpaceError);
  expect(() => taskRecordStamp(local, head)).not.toThrow();
  await shimGit({ fails: ["rev-parse", full] });
  expect(() => boardGit(workspace.path, "rev-parse", "HEAD")).toThrow(GitOutOfSpaceError);
  expect(() => standingCommit(local, head)).toThrow(GitOutOfSpaceError);
  expect(() => taskRecordStamp(local, head)).not.toThrow();
  expect(() => assertOwnGitDirectory(outside)).not.toThrow();
});

it("実体の綴りを引けない path は、渡された綴りのまま返る", async () => {
  const path = join(await tempDir("no-such-path-"), "gone");

  expect(safeRealpath(path)).toBe(path);
});
