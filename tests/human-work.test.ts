import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { quarantineContainment } from "../src/containment.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, keptWorkRefPrefix, latestEventOfTask, listEvents, listEventsOfKinds } from "../src/events.js";
import { applyExecutionSettingsChange } from "../src/execution-setting.js";
import { quarantineFailedTeardown, quarantineUnclosedSession } from "../src/failed-teardown.js";
import { GitToolError } from "../src/git.js";
import { type GitHubAuth, networkDestination } from "../src/github-auth.js";
import { completeThroughHumanDoor, decomposeThroughHumanDoor, type HumanCompletionInput, startWorkThroughHumanDoor, submitAnswer, takeInWorkThroughHumanDoor } from "../src/human-verbs.js";
import { createLanding, landingBlock } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openQuarantineValues } from "../src/quarantine.js";
import { REVIEWER_AUTHORITY_PROFILE, UnknownAgentError } from "../src/registry.js";
import { startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { SkillNameOverlapError } from "../src/skill-injection.js";
import { Slot } from "../src/slot.js";
import { type CompletionReviewRequest, cancelTaskDirectly, decomposeTask, editTask, getTask, listBoard, listChildren, pickupTask, presentTask, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
import { markTeardown, runTeardown, teardownStep } from "../src/teardown.js";
import { WithheldSectionsMismatchError } from "../src/withheld-sections.js";
import { workbenchCommands, workbenchPath } from "../src/workbench.js";
import {
  acceptWorkerTip,
  boardRefWriter,
  branchMergeEffect,
  completeHumanWork,
  holdsBaseline,
  humanWorkbenchDisplay,
  mergeTaskToProtected,
  orHumanWorkRefusal,
  prepareHumanWork,
  prepareWorkspaceAtPickup,
  quarantineWorkspace,
  recordPublishedDeclaredRepo,
  refreshProtectedBranch,
  releaseWorkspace,
  startHumanWork,
  takeInHumanWork,
  takeWorkspaceInFlightKey,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
} from "../src/workspace.js";
import { BoardStateOverlapError } from "../src/workspace-create.js";
import { type Break, danglingSymref, garbage, packedLine } from "./broken-ref.js";
import { FakeClock, FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker, unusedLanding } from "./fakes.js";
import { CLEAN_LANDING_INTAKE, commitWork, completeAtGate, completeOnTaskBranch, decomposeTaskViaWorker, deliverMergeBacksNow, failEventInsert, failRefWrite, failRemovalOf, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, HUMAN_WORK_COMPLETION, leaveBaseline, makeRemoteBackedWorkspace, makeShallowWorkspace, makeWorkspace, newTreePointsAtDamagedNamedBlob, notRemoved, prepareAtPickup, quarantineQuestion, SETUP_REF_WRITE, seedZeroPaddedTree, sessionId, WORKER_SPAWNED, whenPrepared, withHistoryOnlyBlob, withPushDuringWrap } from "./harness.js";
import { openLocalMergeQuestions, resolversOf } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";
import { answer, openReceiver, openReceivers, receivingLanding, takeInReceiver } from "./workbench-fixture.js";

// ADR 0374 決定1〜11 / spec #3273 group C(#3293・#3294): 人間担当の work の書き始める(`start_work`)・完了を伴わない取り込み
// (`take_in_work`)・完了の扉と、分解の警告、作業台の表示(`humanWorkbenchDisplay`・`workbenchCommands`)。domain 層の釘(ADR 0107)。

// ADR 0486 決定2: 削除の手は木の中の mode では止まらない —— 作業台を消せない形は手の差し替え(`failRemovalOf`)で起こす
vi.mock("../src/remove-tree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/remove-tree.js")>();
  return { ...actual, removeTree: vi.fn(actual.removeTree) };
});
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Board = { db: Db; clock: FakeClock; ws: WorkspaceConfig; base: string };

async function board(name: string): Promise<Board> {
  return { db: openDb(":memory:"), clock: new FakeClock(), ws: await makeWorkspace(name), base: await tempDir("tidepool-task-checkouts-") };
}

function work(b: Board, title: string, extra: Partial<RegisterTaskInput> = {}): Task {
  const workspace = extra.parent_id ? undefined : b.ws.name;
  return registerTask(b.db, { type: "work", title, purpose: "why", completion_criteria: "done", workspace, ...extra }, b.clock.now(), ...HUMAN_WEBUI);
}

const deps = ({ db, ws, base }: Board) => ({ db, pollNow: () => {}, workspace: ws, workspacesDir: base, agentRegistered: (name: string) => ["deckhand", "auditor"].includes(name) });

async function startWork(b: Board, task: Task) {
  return startWorkThroughHumanDoor(deps(b), task.id, () => b.clock.now(), "webui");
}

/** 人間担当の work の完了の扉と、それが突く収束の書く先の pass —— 扉は帰り先へ自分で merge back しない(ADR 0492 決定4)。 */
async function complete(b: Board, task: Task, input: HumanCompletionInput = HUMAN_WORK_COMPLETION, review?: CompletionReviewRequest) {
  const result = await completeThroughHumanDoor(deps(b), task.id, { ...input, ...review }, () => b.clock.now(), "webui");
  if (result.ok) deliverMergeBacksNow(b.db, b.ws, b.clock.now(), b.base);
  return result;
}

async function takeIn(b: Board, task: Task) {
  return takeInWorkThroughHumanDoor(deps(b), task.id, () => b.clock.now(), "webui");
}

/** ADR 0390 決定3 / spec #3365: 帰り先の持ち主 `owner` が解放を負う間の拒否(`verb` は答え直す行為)。 */
const ownerOwesRelease = (owner: Task, verb: string) =>
  `task ${owner.id} "${owner.title}", whose branch this task returns to, is still running or being torn down — ${verb} again once it has finished.`;

const refused = (error: string) => ({ ok: false, failure: { kind: "domain_error", error } });

/** 名前の場所の全 ref(HEAD を含む)と作業ツリーの状態 —— 盤面が名前の場所に書いていないことの観測。 */
const namedPlace = (ws: WorkspaceConfig) => [git(ws.path, "symbolic-ref", "HEAD"), git(ws.path, "for-each-ref"), git(ws.path, "status", "--porcelain")];

const kinds = (db: Db, taskId: string) => listEvents(db, taskId).map((e) => e.kind);

const humanWorkbench = (b: Board, task: Task) => workbenchPath(b.base, { task: task.id });

/** agent の task を拾い、task の checkout を開く(pickup の準備 —— 未着手の祖先を固定する)。 */
async function picked(b: Board, task: Task) {
  const { db, clock, ws, base } = b;
  const pickedUp = pickupTask(db, getTask(db, task.id)!, "deckhand", clock.now())!;
  const place = await prepareAtPickup(db, ws, pickedUp, { now: clock.now(), workspacesBaseDir: base, defaultWorkspaceName: ws.name });
  appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: clock.now() });
  return { task: pickedUp, place };
}

const pickedAgentChild = (b: Board, parent: Task) => picked(b, work(b, "child", { parent_id: parent.id }));

/** 後始末の印が立った task の後始末(解放)を、slot を握った形で通し、後始末が突く収束で帰り先へ運ぶ(ADR 0492 決定4)。 */
async function runMarkedTeardown(b: Board, taskId: string): Promise<void> {
  const slot = new Slot();
  slot.occupy(taskId, sessionId(b.db, taskId));
  slot.enterTeardown();
  await runTeardown({ db: b.db, clock: b.clock, slot, resolve: () => b.ws, pollNow: () => {} }, taskId, teardownStep(b.db, taskId));
  await receivingLanding(b).converge();
}

/** 拾った子の task の checkout で `file` を書いて完了させ、後始末と収束の merge back まで通す。 */
async function finishAgentChild(b: Board, { task, place }: Awaited<ReturnType<typeof pickedAgentChild>>, file: string, body: string): Promise<Task> {
  const { db, clock } = b;
  commitWork(place.path, file, body);
  completeAtGate(db, task, acceptWorkerTip(db, place, task.id, clock.now(), "completion_gate").tip, clock.now());
  markTeardown(db, task.id, clock.now());
  await runMarkedTeardown(b, task.id);
  return getTask(db, task.id)!;
}

const completedAgentChild = async (b: Board, parent: Task, file: string, body: string) => finishAgentChild(b, await pickedAgentChild(b, parent), file, body);

async function expectReviewPickedUp(b: Board, reviewId: string) {
  const worker = new ScriptedWorker(b.clock);
  const scheduler = startScheduler({
    db: b.db, clock: b.clock, slot: new Slot(), worker, containers: fakeContainers(),
    workspace: b.ws, workspacesDir: b.base,
    retrospectiveCalls: noRetrospectiveCalls, converge: async () => [],
    onSpawnFailed: () => {}, onRecordContainerFailed: () => {}, onPickupStopped: () => {}, onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(b.db),
  });
  try {
    scheduler.pollNow();
    await vi.waitFor(() => expect(worker.started.map((task) => task.id)).toEqual([reviewId]));
  } finally {
    scheduler.stop();
  }
}

it("a human root's completion can be picked up for review without a parent pickup or worker spawn", async () => {
  const b = await board("human-review-pickup");
  const root = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  expect((await startWork(b, root)).ok).toBe(true);
  expect((await complete(b, root)).ok).toBe(true);
  expect(kinds(b.db, root.id)).toEqual(["task_registered", "ref_written", "task_branch_created", "task_work_started", "completion_reported", "task_completed"]);
  const [review] = listChildren(b.db, root.id);
  expect(review).toMatchObject({ type: "review", status: "todo" });
  await expectReviewPickedUp(b, review!.id);
});

it("invalid reviewer designations leave a human workbench's commits and completion untouched", async () => {
  const b = await board("human-review-refusal");
  applyExecutionSettingsChange(b.db, { setting: "insert_tier", name: "retired", description: "an obsolete tier", position: 0 }, "webui", b.clock.now());
  applyExecutionSettingsChange(b.db, { setting: "delete_tier", name: "retired" }, "webui", b.clock.now());
  const root = work(b, "pending intake", { assignee: HUMAN_ACTOR_ID });
  const started = await startWork(b, root);
  if (!started.ok) throw new Error(started.failure.error);
  commitWork(started.value.path, "new.txt", "work to take in\n");
  const branchBefore = namedPlace(b.ws);
  const workbenchBefore = namedPlace({ ...b.ws, path: started.value.path });
  const taskBefore = getTask(b.db, root.id);
  const eventsBefore = listEvents(b.db, root.id);

  for (const [input, error] of [
    [{ review_by: ["human"] }, /^unknown agent: human$/],
    [{ review_by: ["unknown"] }, /^unknown agent: unknown$/],
    [{ review_by: ["deckhand", " deckhand "] }, /names the same reviewer twice/],
    [{ review_tier: "retired" }, /unknown review_tier "retired"/],
  ] satisfies [CompletionReviewRequest, RegExp][]) {
    expect(await complete(b, root, HUMAN_WORK_COMPLETION, input)).toMatchObject({
      ok: false, failure: { error: expect.stringMatching(error) },
    });
    expect(getTask(b.db, root.id)).toEqual(taskBefore);
    expect(listEvents(b.db, root.id)).toEqual(eventsBefore);
    expect(listChildren(b.db, root.id)).toEqual([]);
    expect(takenIn(b.db)).toEqual([]);
    expect(namedPlace(b.ws)).toEqual(branchBefore);
    expect(namedPlace({ ...b.ws, path: started.value.path })).toEqual(workbenchBefore);
  }
});

it("an invalid reviewer is refused before dirty named-place preparation can raise Quarantine", async () => {
  const b = await board("human-review-dirty-named-place");
  const root = work(b, "pending review", { assignee: HUMAN_ACTOR_ID });
  expect((await startWork(b, root)).ok).toBe(true);
  writeFileSync(join(b.ws.path, "dirty.txt"), "outside the board\n");
  const before = untouched(b, root);

  expect(await complete(b, root, HUMAN_WORK_COMPLETION, { review_by: ["unknown"] })).toEqual(refused("unknown agent: unknown"));
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  expect(untouched(b, root)).toEqual(before);

  const valid = await complete(b, root, HUMAN_WORK_COMPLETION, { review_by: ["auditor"] });
  const question = quarantineQuestion(b.db, "workspace", b.ws.name);
  expect(question).toBeDefined();
  expect(valid).toEqual(refused(`cannot complete: workspace ${b.ws.name} is quarantined — answer question ${question!.id} first.`));
});

it("branchless human work refuses a completion review designation and completes without raising a review", async () => {
  const b = await board("human-review-no-branch");
  const root = work(b, "no task branch", { assignee: HUMAN_ACTOR_ID });
  const before = getTask(b.db, root.id);
  const inputs = [{ review_by: ["auditor"] }, { review_tier: "standard" }, { review_flag: true }];
  for (const review of inputs) {
    expect(await completeThroughHumanDoor(deps(b), root.id, review, () => b.clock.now(), "webui")).toEqual(refused(
      "this task has no task branch, so its completion raises no review — complete it without `review_by`, `review_tier` or `review_flag`.",
    ));
  }
  expect(getTask(b.db, root.id)).toEqual(before);
  expect(kinds(b.db, root.id)).toEqual(["task_registered"]);

  expect((await completeThroughHumanDoor(deps(b), root.id, { conclusion: "done" }, () => b.clock.now(), "webui")).ok).toBe(true);
  expect(listChildren(b.db, root.id)).toEqual([]);
});

it("the human completion door uses individual review choices and risk without storing the designation", async () => {
  const b = await board("human-review-child");
  const root = work(b, "plan", { assignee: HUMAN_ACTOR_ID, risk_flag: true });
  const individual = work(b, "review it separately", { assignee: HUMAN_ACTOR_ID, parent_id: root.id });
  const risky = work(b, "risky work", { assignee: HUMAN_ACTOR_ID, parent_id: root.id, risk_flag: true });
  for (const task of [individual, risky]) expect((await startWork(b, task)).ok).toBe(true);

  expect(await complete(b, individual, HUMAN_WORK_COMPLETION, { review_by: ["deckhand"] })).toMatchObject({
    ok: false, failure: { error: expect.stringContaining("set review_flag") },
  });
  expect((await complete(b, individual, HUMAN_WORK_COMPLETION, { review_flag: true, review_by: [" deckhand ", "auditor"], review_tier: "standard" })).ok).toBe(true);
  expect((await complete(b, risky, HUMAN_WORK_COMPLETION, { review_by: ["auditor"], review_tier: "standard" })).ok).toBe(true);

  expect(listChildren(b.db, individual.id)).toMatchObject([
    { type: "review", assignee: "deckhand", review_tier: "standard" },
    { type: "review", assignee: "auditor", review_tier: "standard" },
  ]);
  expect(listChildren(b.db, risky.id)).toMatchObject([{ type: "review", assignee: "auditor", review_tier: "standard" }]);
  for (const task of [individual, risky]) {
    expect(getTask(b.db, task.id)).toMatchObject({ status: "done", review_flag: 0, review_by: null, review_tier: null });
  }
});

// ADR 0459 決定2: 系譜の読みは作業台を開いた(start_work)人間の work を実行済みに数える
it("人間が作業台を開いた work の分解の子は、担当を省くと人間で登録される", async () => {
  const b = await board("human-started-children");
  const root = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  expect((await startWork(b, root)).ok).toBe(true);

  const decomposed = decomposeThroughHumanDoor(deps(b), root.id, { reason: "split", children: [{ title: "slice", purpose: "p", completion_criteria: "c" }] }, () => b.clock.now(), "webui");

  expect(decomposed).toMatchObject({ ok: true, value: { children: [{ assignee: HUMAN_ACTOR_ID }] } });
});

// ADR 0459 決定1: ADR 0374 決定16 の特例でなく一般則 —— 担い手はレビュー対象の work を実行した人間
// ADR 0468 決定3: review の分解は修理子1つ —— 担当の3つの形は review ごとに1つずつ
it.each([
  ["omitted assignee", {}, true],
  ["explicit human", { assignee: "human" }, true],
  ["explicit agent", { assignee: "deckhand" }, false],
] as const)("a human completion review's repair child with an %s goes to the human, or needs approval when it names an agent", async (title, assignee, direct) => {
  const b = await board(`human-review-repairs-${title.replace(" ", "-")}`);
  const root = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  expect((await startWork(b, root)).ok).toBe(true);
  expect((await complete(b, root)).ok).toBe(true);
  const [review] = listChildren(b.db, root.id);
  const finding = { purpose: "fix a review finding", completion_criteria: "finding fixed" };
  expect(landingBlock(b.db, root.id)).toBeNull();
  appendEvent(b.db, { taskId: review!.id, actorId: "auditor", origin: "board", payload: WORKER_SPAWNED, at: b.clock.now() });

  const registered = decomposeTask(b.db, review!, {
    reason: "one fix",
    children: [{ ...finding, title, ...assignee }],
  }, "auditor", b.clock.now(), REVIEWER_AUTHORITY_PROFILE, undefined, "worker", {});

  expect(registered.map((child) => ({ title: child.title, assignee: child.assignee }))).toEqual(direct ? [{ title, assignee: "human" }] : []);
  expect(listChildren(b.db, review!.id).filter((child) => child.type === "question")).toMatchObject(
    direct ? [] : [{ question_pending_child: { title, assignee: "deckhand" } }],
  );
  expect(landingBlock(b.db, root.id)).toEqual({ kind: "attached_children", count: 1 });
});

/** 扉を準備の fetch(token の取得)で待たせ、その await の間に `during` を走らせてから続けさせる —— 最後の await の後の読みの観測。 */
async function duringPreparation<T>(door: (githubAuth: GitHubAuth) => Promise<T>, during: () => void | Promise<void>): Promise<T> {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const reached = new Promise<void>((resolve) => (held = resolve));
  const result = door({ ensureToken: () => (held(), hold), env: () => process.env } as unknown as GitHubAuth);
  await reached;
  await during();
  release();
  return result;
}

it("start_work は pickup の準備を通して task/<H> を保護ブランチから作り、作業台を開いて task_work_started を残す —— 名前の場所の作業ツリーも HEAD も動かさず、status は todo のまま(pin C2)", async () => {
  const b = await board("start-work");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const before = namedPlace(b.ws);

  const started = await startWork(b, h);

  const path = realpathSync(humanWorkbench(b, h));
  expect(started).toEqual({ ok: true, value: { path } });
  expect(git(b.ws.path, "rev-parse", `task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", "main"));
  expect([git(path, "symbolic-ref", "HEAD"), git(path, "rev-parse", "HEAD")]).toEqual([`refs/heads/task/${h.id}`, git(b.ws.path, "rev-parse", "main")]);
  expect(git(path, "rev-parse", `board/task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", "main"));
  expect(kinds(b.db, h.id)).toEqual(["task_registered", "ref_written", "task_branch_created", "task_work_started"]);
  expect(getTask(b.db, h.id)!.status).toBe("todo");
  const [head, refs, status] = namedPlace(b.ws);
  expect([head, status]).toEqual([before[0], before[2]]);
  expect(refs).toBe(`${before[1]}\n${git(b.ws.path, "for-each-ref", `refs/heads/task/${h.id}`)}`);
});

it("2回目の start_work は同じ在り処を返して board/* を引き直し、disk から消えた作業台は task/<H> から開き直す —— event は増えない(pin C2)", async () => {
  const b = await board("start-work-again");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const first = await startWork(b, h);
  const path = realpathSync(humanWorkbench(b, h));
  commitWork(path, "draft.txt", "kept while open\n");

  const sibling = work(b, "write another", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, sibling);
  expect(() => git(path, "rev-parse", "--verify", `board/task/${sibling.id}`)).toThrow();

  expect(await startWork(b, h)).toEqual(first);
  expect(git(path, "show", "HEAD:draft.txt")).toBe("kept while open");
  expect(git(path, "rev-parse", `board/task/${sibling.id}`)).toBe(git(b.ws.path, "rev-parse", `task/${sibling.id}`));

  rmSync(path, { recursive: true, force: true });
  expect(await startWork(b, h)).toEqual(first);
  expect(git(path, "rev-parse", "HEAD")).toBe(git(b.ws.path, "rev-parse", `task/${h.id}`));
  expect(kinds(b.db, h.id)).toEqual(["task_registered", "ref_written", "task_branch_created", "task_work_started"]);
});

// ADR 0486: 削除の手は mode を戻して消し切る —— 見えない作業台を「無い」と読んで消さない
it("作業台の根が mode 000 で中が見えなければ、2回目の start_work は開けないと拒み、作業台と人間の commit を残す", async () => {
  const b = await board("start-work-unreadable");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  chmodSync(path, 0o000);
  onTestFinished(() => chmodSync(path, 0o755));

  expect(await startWork(b, h)).toMatchObject({ ok: false, failure: { kind: "domain_error", error: expect.stringContaining("could not open the workbench") } });

  chmodSync(path, 0o755);
  expect(git(path, "show", "HEAD:mine.txt")).toBe("mine");
});

it("remote-backed では start_work の準備が origin の保護ブランチを fetch し、task/<H> は origin の今の値から切られる(ADR 0374 決定2)", async () => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("start-work-remote");
  const b = { ...(await board("start-work-remote-board")), ws: workspace };
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  publish("upstream.txt", "merged on origin\n", "upstream");

  expect((await startWork(b, h)).ok).toBe(true);

  expect(git(workspace.path, "show", `task/${h.id}:upstream.txt`)).toBe("merged on origin");
});

it("registry の無い盤面では、task の列がどの名前でも唯一の workspace で書き始める —— 導く名前が準備の間に変わったときだけ拒む", async () => {
  const b = await board("start-work-no-registry");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID, workspace: "a-name-this-board-does-not-know" });

  expect((await startWork(b, h)).ok).toBe(true);
  expect(git(b.ws.path, "rev-parse", `task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", "main"));
});

it("start_work は人間担当の work だけを受け、ほかは何も書かずに拒む", async () => {
  const b = await board("start-work-gate");
  const agent = work(b, "an agent's task", { assignee: "deckhand" });

  expect(await startWork(b, agent)).toEqual(refused("only a work task assigned to the human can start work here"));
  expect(kinds(b.db, agent.id)).toEqual(["task_registered"]);
});

it("導ける workspace が無ければ start_work は text C1b で拒み、何も書かない(pin C2)", async () => {
  const b = await board("start-work-nowhere");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });

  const result = await startWorkThroughHumanDoor({ db: b.db, pollNow: () => {} }, h.id, () => b.clock.now(), "webui");

  expect(result).toEqual(refused("cannot start work: no workspace can be derived for this task — set its workspace with Edit first."));
  expect(kinds(b.db, h.id)).toEqual(["task_registered"]);
});

// ADR 0384 決定1: 子は workspace の欄を持たないので、text C1b は子には根の workspace を Edit するよう案内する
it("導ける workspace が無い子の start_work は、根の workspace を Edit するよう案内する text C1b で拒み、何も書かない", async () => {
  const b = await board("start-work-nowhere-child");
  const root = work(b, "the whole change", { assignee: HUMAN_ACTOR_ID });
  const child = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID, parent_id: root.id });

  const result = await startWorkThroughHumanDoor({ db: b.db, pollNow: () => {} }, child.id, () => b.clock.now(), "webui");

  expect(result).toEqual(refused("cannot start work: no workspace can be derived for this task — set its root task's workspace with Edit first."));
  expect(kinds(b.db, child.id)).toEqual(["task_registered"]);
});

it("その workspace の Quarantine が開いている間、start_work・take_in_work・完了は text C1a で拒まれ task に何も書かない —— 回答の後は通る(#3155 の追加要件)", async () => {
  const b = await board("start-work-quarantined");
  await leaveBaseline(b.db, b.ws);
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, h);
  const other = work(b, "not started yet", { assignee: HUMAN_ACTOR_ID });
  quarantineWorkspace(b.db, b.ws.name, new Error("a hand edit"), b.clock.now());
  const question = quarantineQuestion(b.db, "workspace", b.ws.name)!.id;
  const main = git(b.ws.path, "rev-parse", "main");

  expect(await startWork(b, other)).toEqual(refused(`cannot start work: workspace ${b.ws.name} is quarantined — answer question ${question} first.`));
  expect(await complete(b, h)).toEqual(refused(`cannot complete: workspace ${b.ws.name} is quarantined — answer question ${question} first.`));
  expect(await takeIn(b, h)).toEqual(refused(`cannot take in: workspace ${b.ws.name} is quarantined — answer question ${question} first.`));
  expect(kinds(b.db, other.id)).toEqual(["task_registered"]);
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${other.id}`)).toBe("");
  expect([getTask(b.db, h.id)!.status, git(b.ws.path, "rev-parse", `task/${h.id}`)]).toEqual(["todo", main]);

  await answer(b);

  expect((await startWork(b, other)).ok).toBe(true);
  expect((await complete(b, h)).ok).toBe(true);
});

/** 人間担当の work の扉の準備。GitHub の repo を宣言した名前の場所で、準備の門の最初の項が `failure` で落ち、`lasting` は落ち続ける。 */
async function doorPreparationFails(failure: Error, { lasting = false, unreachable = false } = {}) {
  const b = await board("door-guidance");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const github = new FakeGitHubClient();
  if (unreachable) github.scriptUnreachable("acme/widget");
  let thrown = false;
  const place: WorkspaceConfig = {
    ...b.ws,
    repo: "https://github.com/acme/widget.git",
    checkRememberedRepo: (current) => {
      if (thrown && !lasting) return current;
      thrown = true;
      throw failure;
    },
  };
  const refusal = await prepareHumanWork(b.db, place, h, "start work", { workspacesBaseDir: b.base, now: () => b.clock.now(), resolveRegistered: undefined, defaultWorkspaceName: b.ws.name, github })
    .then(() => undefined, (err: unknown) => err as Error);
  return { b, refusal, asked: github.repoAccessCalls, question: quarantineQuestion(b.db, "workspace", b.ws.name) };
}

// ADR 0067 決定2 / ADR 0378 決定3・8 / ADR 0436 決定4: the door asks for repo access unless the repair is local. The pickup asks for less: not for
// the rest of the named place's side
it.each([
  ["git の道具の失敗", new GitToolError("Command failed: git rev-list"), 1],
  ["宣言が覚えた repo と違う失敗", new WorkspaceRepoMismatchError("workspace reef remembers another repo."), 0],
  ["宣言と実態のずれ", new RemoteRepositoryMismatchError("the registered checkout path changed"), 0],
  ["所属の印の食い違い", new BelongingMarkMismatchError("/reef", "home-b", "home-a"), 0],
  ["盤面の固定点との交差", new BoardStateOverlapError("reef overlaps the registry clone"), 0],
  ["worker に届けない節の宣言の不一致", new WithheldSectionsMismatchError("the declared heading is gone", "the declared heading is gone"), 0],
  ["保護ブランチの skill の名前の重なり", new SkillNameOverlapError("two skills share a name"), 0],
])("人間担当の work の準備が%sで落ちれば、名前の場所を止めてその Quarantine を名指して拒み、repo アクセスを訊くのは案内が直しうるときだけである", async (_family, failure, asked) => {
  const door = await doorPreparationFails(failure);

  expect(door.question?.purpose).toContain(failure.message);
  expect(door.refusal?.message).toBe(`cannot start work: workspace ${door.b.ws.name} is quarantined — answer question ${door.question!.id} first.`);
  expect(door.asked).toBe(asked);
});

// ADR 0067 決定2
it("人間担当の work の準備が git の道具の失敗で落ち、仲介が宣言の repo の token を出せなければ、Quarantine の question は元の原因と repo アクセスの修復案内を載せる", async () => {
  const door = await doorPreparationFails(new GitToolError("Command failed: git rev-list"), { unreachable: true });

  expect(door.question?.purpose).toContain("Command failed: git rev-list");
  expect(door.question?.purpose).toContain("/installations/new");
});

// ADR 0427 決定3 / ADR 0433 決定1: a board bug says nothing about a named place, so the door only refuses
it("人間担当の work の準備が型の無い失敗で落ちれば、Quarantine を立てず、repo アクセスも訊かずに、その理由を言って拒む", async () => {
  const door = await doorPreparationFails(new TypeError("a board bug"));

  expect(door).toMatchObject({ asked: 0, question: undefined });
  expect(door.refusal).toBeInstanceOf(DomainError);
  expect(door.refusal?.message).toMatch(/^cannot start work: a board bug/);
});

it("最初の撮りの前の基準の比較が型の無い失敗で落ちれば、start_work はどの名前の Quarantine も立てずに拒む", async () => {
  const b = await board("start-work-comparison-bug");
  await leaveBaseline(b.db, await makeWorkspace("held"));
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const held: WorkspaceConfig = { name: "held", get path(): string { throw new TypeError("a board bug"); } };
  const preparation = { workspacesBaseDir: b.base, now: () => b.clock.now(), resolveRegistered: () => held, defaultWorkspaceName: b.ws.name };

  const start = startHumanWork(b.db, b.ws, h, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, preparation, () => h);

  await expect(start).rejects.toThrow(new DomainError("cannot start work: a board bug"));
  expect(openQuarantineValues(b.db, "workspace")).toEqual([]);
  expect(kinds(b.db, h.id)).toEqual(["task_registered"]);
});

it("人間担当の work の準備の間に名前が registry から消えていれば、Quarantine を立てずにその失敗のまま投げる", async () => {
  const gone = new UnknownWorkspaceError("reef");

  expect(await doorPreparationFails(gone, { lasting: true })).toMatchObject({ refusal: gone, asked: 0, question: undefined });
});

it("準備が落ちれば start_work は pickup と同じ workspace の Quarantine を立てて text C1a で拒み、task に何も書かない —— 準備がした最初の撮りは残る(pin C2)", async () => {
  const b = await board("start-work-resting");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  writeFileSync(join(b.ws.path, "resting.txt"), "written while resting\n");

  const result = await startWork(b, h);

  const question = quarantineQuestion(b.db, "workspace", b.ws.name);
  expect(question?.purpose).toMatch(/uncommitted changes while resting/);
  expect(result).toEqual(refused(`cannot start work: workspace ${b.ws.name} is quarantined — answer question ${question!.id} first.`));
  expect(kinds(b.db, h.id)).toEqual(["task_registered"]);
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${h.id}`)).toBe("");
  expect(existsSync(humanWorkbench(b, h))).toBe(false);
  expect(holdsBaseline(b.db, b.ws.name)).toBe(true);
});

it("基準の行の無い workspace の最初の撮りは、基準の行を持つ別の workspace の Quarantine が開いている間、理由を問わず待つ —— start_work は止めた Quarantine を名指して拒む(ADR 0373 決定13 追記)", async () => {
  const b = await board("start-work-first-capture");
  const held = await makeWorkspace("start-work-held");
  await leaveBaseline(b.db, held);
  quarantineWorkspace(b.db, held.name, new Error("a hand edit"), b.clock.now());
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });

  const result = await startWork(b, h);

  expect(result).toEqual(refused(`cannot start work: workspace ${held.name} is quarantined — answer question ${quarantineQuestion(b.db, "workspace", held.name)!.id} first.`));
  expect(holdsBaseline(b.db, b.ws.name)).toBe(false);
  expect(kinds(b.db, h.id)).toEqual(["task_registered"]);
});

it("start_work・take_in_work・完了は workspace の in-flight の鍵を取り、別の回答か操作が検査中なら text B5 で拒まれる(pin B12)", async () => {
  const b = await board("start-work-in-flight");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, h);
  const other = work(b, "not started yet", { assignee: HUMAN_ACTOR_ID });
  const release = takeWorkspaceInFlightKey(b.db, b.ws.name)!;
  const busy = refused(`another answer or operation for workspace ${b.ws.name} is being checked — try again once it has finished.`);

  expect(await startWork(b, other)).toEqual(busy);
  expect(await complete(b, h)).toEqual(busy);
  expect(await takeIn(b, h)).toEqual(busy);
  expect(kinds(b.db, other.id)).toEqual(["task_registered"]);
  expect(getTask(b.db, h.id)!.status).toBe("todo");
  release();
});

const branchEvents = (db: Db, taskId: string) => listEvents(db, taskId).filter((e) => e.kind === "task_branch_created").map((e) => e.payload);

/** ADR 0414 決定1: 固定(列・ref・event)を、未固定の親 `parent` と H の両方について読む。 */
const fixing = (b: Board, parent: Task, h: Task) => ({
  columns: [getTask(b.db, parent.id)!.workspace, getTask(b.db, h.id)!.workspace],
  parentBranchEvents: branchEvents(b.db, parent.id),
  hKinds: kinds(b.db, h.id),
  refs: git(b.ws.path, "for-each-ref", `refs/heads/task/${parent.id}`, `refs/heads/task/${h.id}`),
});
const NOTHING_FIXED = { columns: [null, null], parentBranchEvents: [], hKinds: ["task_registered"], refs: "" };

it("start_work は同じ固定の瞬間に、タスクブランチを持たない未着手の work の祖先を上から固定し、task/<H> をその系譜から切って自分の空の列を書く(pin C1)", async () => {
  const b = await board("start-work-fixes");
  const parent = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID });
  const main = git(b.ws.path, "rev-parse", "main");

  expect((await startWork(b, h)).ok).toBe(true);

  expect(branchEvents(b.db, parent.id)).toEqual([{ kind: "task_branch_created", sha: main, workspace: b.ws.name }]);
  expect(branchEvents(b.db, h.id)).toEqual([{ kind: "task_branch_created", sha: main, workspace: b.ws.name, column_filled_from: parent.id }]);
  expect([getTask(b.db, h.id)!.workspace, git(b.ws.path, "rev-parse", `task/${parent.id}`)]).toEqual([b.ws.name, main]);
});

it("祖先のブランチを作れなければ start_work は pickup と同じく Quarantine を立てて拒み、その祖先の列・ref・event も task/<H> も残らない(pin C1)", async () => {
  const b = await board("start-work-fix-fails");
  const parent = registerTask(b.db, { type: "work", title: "plan", purpose: "why", completion_criteria: "done" }, b.clock.now(), ...HUMAN_WEBUI);
  const h = work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID });
  // 最初の撮りより前に置く —— 基準に入るので、門でなく task/<parent> の作成(D/F の衝突)で落ちる
  git(b.ws.path, "branch", `task/${parent.id}/blocker`);

  const result = await startWork(b, h);

  expect(result).toEqual(refused(`cannot start work: workspace ${b.ws.name} is quarantined — answer question ${quarantineQuestion(b.db, "workspace", b.ws.name)!.id} first.`));
  expect([getTask(b.db, parent.id)!.workspace, getTask(b.db, h.id)!.workspace]).toEqual([null, null]);
  expect([branchEvents(b.db, parent.id), kinds(b.db, h.id)]).toEqual([[], ["task_registered"]]);
  expect(git(b.ws.path, "for-each-ref", "--format=%(refname)", `refs/heads/task/${parent.id}`, `refs/heads/task/${h.id}`)).toBe(`refs/heads/task/${parent.id}/blocker`);
});

it("人間担当の親の下の agent の子は、子の pickup が固定した task/<H> から切られてそこへ帰り、2つの兄弟は task/<H> で互いの成果を見る(pin C5、#3418 のレビューの形 1b)", async () => {
  const b = await board("human-parent");
  const h = work(b, "integrate it myself", { assignee: HUMAN_ACTOR_ID });

  await completedAgentChild(b, h, "first.txt", "first\n");

  expect(branchEvents(b.db, h.id)).toEqual([{ kind: "task_branch_created", sha: git(b.ws.path, "rev-parse", "main"), workspace: b.ws.name }]);
  expect(git(b.ws.path, "show", `task/${h.id}:first.txt`)).toBe("first");
  const second = pickupTask(b.db, work(b, "second", { parent_id: h.id }), "deckhand", b.clock.now())!;
  const place = await prepareAtPickup(b.db, b.ws, second, { now: b.clock.now(), workspacesBaseDir: b.base, defaultWorkspaceName: b.ws.name });
  expect(git(place.path, "show", "HEAD:first.txt")).toBe("first");
});

it("agent の親の下の人間担当の子の書き始めるは、親が解放を負う間(session 中・後始末の印)は拒まれ何も書かない —— 解放の後は親の commit を含む task/<親> の今の値から切られる(pin C20、ADR 0390 決定1・2)", async () => {
  const b = await board("agent-parent");
  const parent = work(b, "plan");
  const { task, place } = await picked(b, parent);
  commitWork(place.path, "plan.txt", "plan\n");
  const h = work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID });
  const before = [namedPlace(b.ws), kinds(b.db, h.id)];

  expect(await startWork(b, h)).toEqual(refused(ownerOwesRelease(parent, "start work")));
  decomposeTaskViaWorker(b.db, task, { reason: "split", children: [{ title: "later", purpose: "p", completion_criteria: "c" }] }, "deckhand", b.clock.now());
  markTeardown(b.db, parent.id, b.clock.now());
  expect(await startWork(b, h)).toEqual(refused(ownerOwesRelease(parent, "start work")));
  expect([namedPlace(b.ws), kinds(b.db, h.id)]).toEqual(before);
  expect(existsSync(humanWorkbench(b, h))).toBe(false);

  await runMarkedTeardown(b, parent.id);
  expect((await startWork(b, h)).ok).toBe(true);

  expect(git(b.ws.path, "rev-parse", `task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", `task/${parent.id}`));
  expect(git(b.ws.path, "show", `task/${h.id}:plan.txt`)).toBe("plan");
});

it("Edit: 子の pickup でタスクブランチだけできた未着手の親の assignee は替えられ、task_work_started の後は替えられない(pin C3・C9、ADR 0374 決定4)", async () => {
  const b = await board("edit-freeze");
  const h = work(b, "integrate it myself", { assignee: HUMAN_ACTOR_ID });
  await completedAgentChild(b, h, "first.txt", "first\n");
  const started = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, started);

  expect(editTask(b.db, getTask(b.db, h.id)!, { assignee: "deckhand" }, b.clock.now(), "webui").assignee).toBe("deckhand");
  expect(() => editTask(b.db, getTask(b.db, started.id)!, { assignee: "deckhand" }, b.clock.now(), "webui")).toThrow(/whose work has been started keeps its assignee/);
  expect(() => editTask(b.db, getTask(b.db, started.id)!, { workspace: "elsewhere" }, b.clock.now(), "webui")).toThrow(/has a task branch keeps its workspace/);
});

/** 書き始めた人間担当の work と、その作業台で人間が書いて commit したもの。 */
async function startedWithCommit(b: Board, h: Task, file = "mine.txt", body = "mine\n"): Promise<string> {
  await startWork(b, h);
  const path = realpathSync(humanWorkbench(b, h));
  commitWork(path, file, body);
  return path;
}

/** 拒まれた完了が task に何も書いていないことの観測: `task/<H>` の値、status、event の kind。 */
const untouched = (b: Board, h: Task) => [git(b.ws.path, "rev-parse", `task/${h.id}`), getTask(b.db, h.id)!.status, kinds(b.db, h.id)];

const takenIn = (db: Db) => listEventsOfKinds(db, ["workbench_taken_in"]).map((e) => e.payload);

it("タスクブランチを持つ H の完了は作業台の tip を包む commit で task/<H> に取り込み、done にし、作業台を消す —— 結論と確かめたことが要る(pin C7・C11)", async () => {
  const b = await board("complete-intake");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const tip = git(path, "rev-parse", "HEAD");
  const main = git(b.ws.path, "rev-parse", "main");
  const before = untouched(b, h);

  expect(await complete(b, h, {})).toEqual(refused("completion requires: conclusion, checked"));
  expect(untouched(b, h)).toEqual(before);
  expect(existsSync(path)).toBe(true);

  const done = await complete(b, h);

  expect(done.ok && done.value.status).toBe("done");
  const wrapped = git(b.ws.path, "rev-parse", `task/${h.id}`);
  expect(git(b.ws.path, "rev-parse", `${wrapped}^1`, `${wrapped}^2`)).toBe(`${main}\n${tip}`);
  expect(takenIn(b.db)).toEqual([{ kind: "workbench_taken_in", workspace: b.ws.name, target: `refs/heads/task/${h.id}`, tip, commit: wrapped, entry: "complete_task" }]);
  // ADR 0478 決定5: 記録の tip は完了が task/<H> に書いた包む commit
  expect(latestEventOfTask(b.db, h.id, "task_completed")?.payload.recorded_tip).toBe(wrapped);
  expect(existsSync(path)).toBe(false);
});

it("人間担当の work の完了の記録は、親のブランチへ merge back する前に解いた fork 元を持つ(ADR 0457 決定2)", async () => {
  const b = await board("complete-frozen-fork-source");
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);
  const cut = git(b.ws.path, "rev-parse", `task/${root.id}`);

  expect((await complete(b, h)).ok).toBe(true);

  expect(git(b.ws.path, "show", `task/${root.id}:mine.txt`)).toBe("mine");
  expect(latestEventOfTask(b.db, h.id, "task_completed")?.payload).toMatchObject({ fork_source: cut });
});

it("tip が task/<H> と同じなら取り込まずに完了する —— 包む commit も workbench_taken_in も無い", async () => {
  const b = await board("complete-nothing-new");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, h);

  expect((await complete(b, h)).ok).toBe(true);

  expect(git(b.ws.path, "rev-parse", `task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", "main"));
  expect(takenIn(b.db)).toEqual([]);
  // ADR 0478 決定5: 取り込まなければ記録の tip は task/<H> の今の値
  expect(latestEventOfTask(b.db, h.id, "task_completed")?.payload.recorded_tip).toBe(git(b.ws.path, "rev-parse", "main"));
  expect(existsSync(humanWorkbench(b, h))).toBe(false);
});

it("子孫だけが走った H(タスクブランチあり・作業台なし)は取り込まずに完了し、兄弟の session が走っていても H の merge back を撃つ —— 兄弟の H2 も書き始められる(pin C7、#3418 のレビューの形 2、ADR 0390 決定2)", async () => {
  const b = await board("complete-children-only");
  const root = work(b, "plan");
  const h = work(b, "integrate it", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const child = await completedAgentChild(b, h, "child.txt", "child\n");
  const sibling = pickupTask(b.db, work(b, "sibling", { parent_id: root.id }), "deckhand", b.clock.now())!;
  await prepareAtPickup(b.db, b.ws, sibling, { now: b.clock.now(), workspacesBaseDir: b.base, defaultWorkspaceName: b.ws.name });

  expect(branchEvents(b.db, root.id).map((e) => (e as { sha: string }).sha)).toEqual([git(b.ws.path, "rev-parse", "main")]);
  expect(git(b.ws.path, "merge-base", `task/${h.id}`, `task/${root.id}`)).toBe(git(b.ws.path, "rev-parse", "main"));
  expect(git(b.ws.path, "rev-parse", `task/${child.id}^`)).toBe(git(b.ws.path, "rev-parse", "main"));

  // 帰り先の持ち主でない兄弟の session は見ない(ADR 0374 決定9)
  expect((await startWork(b, work(b, "write it too", { parent_id: root.id, assignee: HUMAN_ACTOR_ID }))).ok).toBe(true);
  expect((await complete(b, h)).ok).toBe(true);

  expect(getTask(b.db, h.id)!.status).toBe("done");
  expect(listChildren(b.db, h.id).filter((task) => task.type === "review")).toEqual([]);
  expect(takenIn(b.db)).toEqual([]);
  expect(git(b.ws.path, "show", `task/${root.id}:child.txt`)).toBe("child");
  expect(getTask(b.db, sibling.id)!.status).toBe("in_progress");
});

it("拒まれた完了は task に何も書かない: tip が task/<H> の今の値を欠く(text C2a)—— 人間が merge すれば通る(pin C6)", async () => {
  const b = await board("complete-moved-on");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  await completedAgentChild(b, h, "child.txt", "child\n");
  const before = untouched(b, h);

  const result = await complete(b, h);

  expect(result).toEqual(refused(
    `task/${h.id} has moved on since your tip (work of its children arrived). In the workbench at ${path}, on task/${h.id}, run \`git merge board/task/${h.id}\` ` +
      `(or, in your own clone with the workbench as a remote: fetch it, \`git merge <remote>/board/task/${h.id}\`, and push task/${h.id} to it), then complete again.`,
  ));
  expect(untouched(b, h)).toEqual(before);
  expect(git(path, "rev-parse", `board/task/${h.id}`)).toBe(before[0]);

  git(path, "merge", "--no-edit", `board/task/${h.id}`);
  expect((await complete(b, h)).ok).toBe(true);
  expect([git(b.ws.path, "show", `task/${h.id}:mine.txt`), git(b.ws.path, "show", `task/${h.id}:child.txt`)]).toEqual(["mine", "child"]);
});

it("拒まれた完了は task に何も書かない: 帰り先と conflict する(text C2b)—— 盤面が帰り先の値を作業台に引き、人間が解けば通る(pin C6)", async () => {
  const b = await board("complete-conflict");
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h, "work.txt", "human\n");
  await completedAgentChild(b, root, "work.txt", "sibling\n");
  const before = untouched(b, h);

  const result = await complete(b, h);

  expect(result).toEqual(refused(
    `task/${h.id} does not merge cleanly into 'task/${root.id}'. In the workbench at ${path}, on task/${h.id}, run \`git merge board/task/${root.id}\` and resolve the conflict ` +
      `(or, in your own clone with the workbench as a remote: fetch it, \`git merge <remote>/board/task/${root.id}\`, and push task/${h.id} to it), then complete again.`,
  ));
  expect(untouched(b, h)).toEqual(before);
  expect(takenIn(b.db)).toEqual([]);
  expect(git(path, "rev-parse", `board/task/${root.id}`)).toBe(git(b.ws.path, "rev-parse", `task/${root.id}`));

  expect(() => git(path, "merge", `board/task/${root.id}`)).toThrow();
  writeFileSync(join(path, "work.txt"), "human\nsibling\n");
  git(path, "commit", "-am", "resolve");
  expect((await complete(b, h)).ok).toBe(true);
  expect(git(b.ws.path, "show", `task/${root.id}:work.txt`)).toBe("human\nsibling");
});

it("作業台の無い H の帰り先との conflict は、盤面がその拒否の中で作業台を開く —— task_work_started は残らず assignee は替えられる(pin C9)", async () => {
  const b = await board("complete-conflict-opens");
  const root = work(b, "plan");
  const h = work(b, "integrate it", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  await completedAgentChild(b, h, "work.txt", "child\n");
  await completedAgentChild(b, root, "work.txt", "sibling\n");

  const result = await complete(b, h);

  const path = realpathSync(humanWorkbench(b, h));
  expect(result).toEqual(refused(
    `task/${h.id} does not merge cleanly into 'task/${root.id}'. The board opened the workbench at ${path} for it., on task/${h.id}, run \`git merge board/task/${root.id}\` and resolve the conflict ` +
      `(or, in your own clone with the workbench as a remote: fetch it, \`git merge <remote>/board/task/${root.id}\`, and push task/${h.id} to it), then complete again.`,
  ));
  expect(kinds(b.db, h.id)).not.toContain("task_work_started");
  expect(editTask(b.db, getTask(b.db, h.id)!, { assignee: "deckhand" }, b.clock.now(), "webui").assignee).toBe("deckhand");
});

it("拒まれた完了は task に何も書かない: 子孫の後始末が済んでいない(text C2c)・未 commit の変更がある(text C2d)(pin C6)", async () => {
  const b = await board("complete-teardown");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const child = pickupTask(b.db, work(b, "child", { parent_id: h.id }), "deckhand", b.clock.now())!;
  await prepareAtPickup(b.db, b.ws, child, { now: b.clock.now(), workspacesBaseDir: b.base });
  completeOnTaskBranch(b.db, child, "worker", b.clock.now());
  markTeardown(b.db, child.id, b.clock.now());
  const before = untouched(b, h);

  expect(await complete(b, h)).toEqual(refused(`task ${child.id} "child" under this task is still being torn down — complete again once it has finished.`));
  expect(untouched(b, h)).toEqual(before);

  b.db.prepare("UPDATE tasks SET teardown_started_at = NULL WHERE id = ?").run(child.id);
  writeFileSync(join(path, "mine.txt"), "not committed\n");
  expect(await complete(b, h)).toEqual(refused(`the workbench at ${path} has uncommitted changes — commit or discard them, then complete again.`));
  expect(untouched(b, h)).toEqual(before);
});

/** 帰り先の持ち主 P(agent の work)と、P を塞がない書き始め済みの人間担当の子 H(`mine.txt` を commit 済み)を作り、P を拾って P の
 *  checkout で `plan.txt` を commit する —— P の session の間。 */
async function ownerSessionOverStartedChild(b: Board) {
  const p = work(b, "plan");
  // 親を塞がない子(分解の決定を持たない)—— P は H を待たずに拾われる
  const h = work(b, "write it myself", { parent_id: p.id, assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);
  const { task, place } = await picked(b, p);
  commitWork(place.path, "plan.txt", "plan\n");
  return { p, h, task, place };
}

/** P の session を分解で終える(後始末の印は呼び手が立てる —— 立てなければ解放待ち)。 */
const decomposeOwner = (b: Board, task: Task) =>
  decomposeTaskViaWorker(b.db, task, { reason: "split", children: [{ title: "later", purpose: "p", completion_criteria: "c" }] }, "deckhand", b.clock.now());

/** H と帰り先 `task/<P>` の観測 —— 拒まれた扉がどちらにも書いていないこと。 */
const untouchedWithReturn = (b: Board, h: Task, p: Task) => [...untouched(b, h), git(b.ws.path, "rev-parse", `task/${p.id}`)];

it("帰り先の持ち主 P に後始末の印がある間、書き始め済みの H の完了は拒まれ何も書かない —— P の解放の後は通り、task/<P> は P の commit と H の両方を含む(ADR 0390 決定1・2)", async () => {
  const b = await board("return-owner-teardown");
  const { p, h, task } = await ownerSessionOverStartedChild(b);
  decomposeOwner(b, task);
  markTeardown(b.db, p.id, b.clock.now());
  const before = untouchedWithReturn(b, h, p);

  expect(await complete(b, h)).toEqual(refused(ownerOwesRelease(p, "complete")));
  expect(untouchedWithReturn(b, h, p)).toEqual(before);

  await runMarkedTeardown(b, p.id);
  expect((await complete(b, h)).ok).toBe(true);
  expect([git(b.ws.path, "show", `task/${p.id}:plan.txt`), git(b.ws.path, "show", `task/${p.id}:mine.txt`)]).toEqual(["plan", "mine"]);
});

it("H が開いたまま拾われた帰り先の持ち主 P の session の間、H の完了は拒まれる —— P の完了の後は通り、task/<P> は P の門の tip と H の両方を含む(ADR 0390 決定1・2)", async () => {
  const b = await board("return-owner-session");
  const { p, h, task, place } = await ownerSessionOverStartedChild(b);
  const before = untouchedWithReturn(b, h, p);

  expect(await complete(b, h)).toEqual(refused(ownerOwesRelease(p, "complete")));
  expect(untouchedWithReturn(b, h, p)).toEqual(before);

  acceptWorkerTip(b.db, place, p.id, b.clock.now(), "completion_gate");
  const gateTip = git(b.ws.path, "rev-parse", `task/${p.id}`);
  completeAtGate(b.db, task, gateTip, b.clock.now());
  markTeardown(b.db, p.id, b.clock.now());
  expect(await complete(b, h)).toEqual(refused(ownerOwesRelease(p, "complete")));
  await runMarkedTeardown(b, p.id);

  expect((await complete(b, h)).ok).toBe(true);
  expect(git(b.ws.path, "merge-base", "--is-ancestor", gateTip, `task/${p.id}`)).toBe("");
  expect(git(b.ws.path, "show", `task/${p.id}:mine.txt`)).toBe("mine");
});

it("解放待ち(印は消え、解放が済んでいない)の帰り先の持ち主 P の間、完了も書き始めるも拒まれる —— Quarantine が立てばその question を名指し、受理が解放をやり直した後は通る(ADR 0390 決定1〜3)", async () => {
  const b = await board("return-owner-owed-release");
  const { p, h, task } = await ownerSessionOverStartedChild(b);
  decomposeOwner(b, task);
  const before = untouchedWithReturn(b, h, p);

  // poll が Quarantine を立て直す前
  expect(await complete(b, h)).toEqual(refused(ownerOwesRelease(p, "complete")));
  expect(await startWork(b, h)).toEqual(refused(ownerOwesRelease(p, "start work")));
  expect(untouchedWithReturn(b, h, p)).toEqual(before);

  // 準備の await の間に Quarantine が立った形 —— 書く区間の読みがその question を名指す。能力検査が立てた封じ込めの確認は解放を止めないので名指さない
  quarantineContainment(b.db, "the host's containment check failed", b.clock.now());
  quarantineWorkspace(b.db, b.ws.name, `The release of task ${p.id} is unfinished and answering this question retries it`, b.clock.now());
  const question = quarantineQuestion(b.db, "workspace", b.ws.name)!;
  expect(() => completeHumanWork(b.db, b.ws, getTask(b.db, h.id)!, b.base, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, b.clock.now(), () => {})).toThrow(
    `${ownerOwesRelease(p, "complete")} Answer question ${question.id} first.`,
  );
  // 扉を通れば、準備の前の Quarantine の拒否(text C1a)が同じ question を名指す
  expect(await startWork(b, h)).toEqual(refused(`cannot start work: workspace ${b.ws.name} is quarantined — answer question ${question.id} first.`));
  expect(untouchedWithReturn(b, h, p)).toEqual(before);

  expect((await answer(b)).status).toBe("done");
  expect((await complete(b, h)).ok).toBe(true);
  expect([git(b.ws.path, "show", `task/${p.id}:plan.txt`), git(b.ws.path, "show", `task/${p.id}:mine.txt`)]).toEqual(["plan", "mine"]);
});

it("解放待ちの帰り先の持ち主 P の記録が今の宣言と食い違えば、誰もその解放をやり直さないので、H の完了は待たずに通る(ADR 0435 決定1)", async () => {
  const b = await board("return-owner-stale-record");
  const { p, h, task, place } = await ownerSessionOverStartedChild(b);
  completeAtGate(b.db, task, acceptWorkerTip(b.db, place, p.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  expect(await complete(b, h)).toEqual(refused(ownerOwesRelease(p, "complete")));
  recordPublishedDeclaredRepo(b.db, p.id, networkDestination("https://github.com/sinano/former.git", b.ws.path));

  expect((await complete(b, h)).ok).toBe(true);
});

it("帰り先の持ち主 P の後始末を止めている開いた question(封じ込めの確認・落ちた後始末)があれば、拒否文がその id を名指す(ADR 0390 決定3)", async () => {
  const b = await board("return-owner-question");
  const { p, h, task } = await ownerSessionOverStartedChild(b);
  decomposeOwner(b, task);
  markTeardown(b.db, p.id, b.clock.now());

  quarantineContainment(b.db, `the worker session for task ${p.id} is settled`, b.clock.now());
  const containment = quarantineQuestion(b.db, "containment", null)!;
  expect(await complete(b, h)).toEqual(refused(`${ownerOwesRelease(p, "complete")} Answer question ${containment.id} first.`));

  quarantineFailedTeardown(b.db, p.id, new Error("boom"), b.clock.now());
  const failed = quarantineQuestion(b.db, "failedTeardown", p.id)!;
  expect(await startWork(b, h)).toEqual(refused(`${ownerOwesRelease(p, "start work")} Answer question ${failed.id} first.`));
});

it("帰り先の持ち主 P の今の session が閉じ切らなかった question があれば、session 中も後始末の印の後も拒否文がその id を名指す —— 封じ込めの確認より先(ADR 0390 決定3)", async () => {
  const b = await board("return-owner-unclosed");
  const { p, h, task } = await ownerSessionOverStartedChild(b);
  const spawn = latestEventOfTask(b.db, p.id, "worker_spawned")!.id;
  quarantineUnclosedSession(b.db, spawn, p.id, new Error("boom"), b.clock.now());
  const unclosed = quarantineQuestion(b.db, "unclosedSession", String(spawn))!;

  expect(await complete(b, h)).toEqual(refused(`${ownerOwesRelease(p, "complete")} Answer question ${unclosed.id} first.`));

  decomposeOwner(b, task);
  markTeardown(b.db, p.id, b.clock.now());
  quarantineContainment(b.db, `the worker session for task ${p.id} is settled`, b.clock.now());
  expect(await startWork(b, h)).toEqual(refused(`${ownerOwesRelease(p, "start work")} Answer question ${unclosed.id} first.`));
});

it("書き始めるは最後の await の後に帰り先の持ち主を読む —— 準備の fetch を待つ間に P が拾われれば拒み、task/<H> を作らない(ADR 0390 決定2)", async () => {
  const b = await board("return-owner-after-await");
  const p = work(b, "plan");
  // 兄弟の書き始めるが P のタスクブランチを固定する(ADR 0374 決定3)—— 系譜はタスクブランチを持つ祖先だけを数える
  expect((await startWork(b, work(b, "fix it first", { parent_id: p.id, assignee: HUMAN_ACTOR_ID }))).ok).toBe(true);
  const h = work(b, "write it myself", { parent_id: p.id, assignee: HUMAN_ACTOR_ID });

  const result = await duringPreparation(
    (githubAuth) => startWorkThroughHumanDoor({ ...deps(b), githubAuth }, h.id, () => b.clock.now(), "webui"),
    () => {
      pickupTask(b.db, getTask(b.db, p.id)!, "deckhand", b.clock.now());
    },
  );

  expect(result).toEqual(refused(ownerOwesRelease(p, "start work")));
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${h.id}`)).toBe("");
  expect(kinds(b.db, h.id)).toEqual(["task_registered"]);
});

it("書き始めるが帰り先を git で読めなければ、固定の失敗と同じく workspace の Quarantine を立てて text C1a で拒む(ADR 0374 決定2)", async () => {
  const b = await board("return-owner-unreadable");
  const p = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: p.id, assignee: HUMAN_ACTOR_ID });
  const { task, place } = await picked(b, p);
  commitWork(place.path, "plan.txt", "plan\n");
  completeAtGate(b.db, task, acceptWorkerTip(b.db, place, p.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  markTeardown(b.db, p.id, b.clock.now());
  await runMarkedTeardown(b, p.id);

  // 完了した P の系譜の読みは task/<P> を git で当てる —— 準備の後にその ref が消えた形
  const result = await duringPreparation(
    (githubAuth) => startWorkThroughHumanDoor({ ...deps(b), githubAuth }, h.id, () => b.clock.now(), "webui"),
    () => {
      git(b.ws.path, "update-ref", "-d", `refs/heads/task/${p.id}`);
    },
  );

  const question = quarantineQuestion(b.db, "workspace", b.ws.name);
  expect(question).toBeDefined();
  expect(result).toEqual(refused(`cannot start work: workspace ${b.ws.name} is quarantined — answer question ${question!.id} first.`));
  expect(kinds(b.db, h.id)).toEqual(["task_registered"]);
});

it("tip が task/<H> のままで作業ツリーが汚れていれば、完了は答え直しに complete again を言って拒み、何も書かない(text C2d)", async () => {
  const b = await board("complete-dirty-no-commit");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, h);
  const path = realpathSync(humanWorkbench(b, h));
  writeFileSync(join(path, "README.md"), "not committed\n");
  const before = untouched(b, h);

  expect(await complete(b, h)).toEqual(refused(
    `the workbench at ${path} has nothing new on task/${h.id}, but it has uncommitted changes — commit them on task/${h.id} or discard them. Then complete again.`,
  ));
  expect(untouched(b, h)).toEqual(before);
});

it("最後の await の後に動いた ref も見る —— 準備の fetch を待つ間に task/<H> が進めば、書く区間の検査が拒む(pin C10)", async () => {
  const b = await board("complete-after-await");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);

  const result = await duringPreparation(
    (githubAuth) => completeThroughHumanDoor({ ...deps(b), githubAuth }, h.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui"),
    () => {
      git(b.ws.path, "update-ref", `refs/heads/task/${h.id}`, git(b.ws.path, "commit-tree", "-p", `task/${h.id}`, "-m", "moved", `task/${h.id}^{tree}`));
    },
  );

  expect(!result.ok && result.failure.error).toMatch(new RegExp(`^task/${h.id} has moved on since your tip`));
  expect(getTask(b.db, h.id)!.status).toBe("todo");
});

// #3384: 準備の await の後に書く記録は、書く同期区間で読んだ時刻を持つ —— 扉の先頭で読んだ時刻ではない
const createdAt = (db: Db, taskId: string | null, kinds: Parameters<typeof listEventsOfKinds>[1]) =>
  listEventsOfKinds(db, kinds).filter((e) => e.task_id === taskId).map(({ payload, created_at }) => [payload.kind, created_at]);
const AFTER_THE_PREPARATION = new Date(60_000).toISOString();

it("start_work が準備を待った後に残す task_branch_created と task_work_started の時刻は、準備を待った後の時刻", async () => {
  const b = await board("start-work-time");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });

  await duringPreparation((githubAuth) => startWorkThroughHumanDoor({ ...deps(b), githubAuth }, h.id, () => b.clock.now(), "webui"), () => b.clock.advance(60_000));

  expect(createdAt(b.db, h.id, ["task_branch_created", "task_work_started"])).toEqual([
    ["task_branch_created", AFTER_THE_PREPARATION],
    ["task_work_started", AFTER_THE_PREPARATION],
  ]);
});

it("pickup の準備を待った後に残す task_branch_created と task_checkout_opened の時刻は、準備を待った後の時刻", async () => {
  const b = await board("pickup-time");
  const task = pickupTask(b.db, work(b, "an agent's task", { assignee: "deckhand" }), "deckhand", b.clock.now())!;

  await duringPreparation(
    (githubAuth) => prepareWorkspaceAtPickup(b.db, b.ws, task, { githubAuth, workspacesBaseDir: b.base, area: b.base, now: () => b.clock.now(), resolveRegistered: undefined, defaultWorkspaceName: b.ws.name }),
    () => b.clock.advance(60_000),
  );

  expect(createdAt(b.db, task.id, ["task_branch_created", "task_checkout_opened"])).toEqual([
    ["task_branch_created", AFTER_THE_PREPARATION],
    ["task_checkout_opened", AFTER_THE_PREPARATION],
  ]);
});

it("take_in_work が準備を待った後に残す workbench_taken_in の時刻は、準備を待った後の時刻", async () => {
  const b = await board("take-in-time");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);

  await duringPreparation((githubAuth) => takeInWorkThroughHumanDoor({ ...deps(b), githubAuth }, h.id, () => b.clock.now(), "webui"), () => b.clock.advance(60_000));

  expect(createdAt(b.db, null, ["workbench_taken_in"])).toEqual([["workbench_taken_in", AFTER_THE_PREPARATION]]);
});

it("タスクブランチを持つ H の完了が準備を待った後に残す workbench_taken_in と task_completed の時刻は、準備を待った後の時刻", async () => {
  const b = await board("complete-time");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);

  await duringPreparation(
    (githubAuth) => completeThroughHumanDoor({ ...deps(b), githubAuth }, h.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui"),
    () => b.clock.advance(60_000),
  );

  expect(createdAt(b.db, null, ["workbench_taken_in"])).toEqual([["workbench_taken_in", AFTER_THE_PREPARATION]]);
  expect(createdAt(b.db, h.id, ["task_completed"])).toEqual([["task_completed", AFTER_THE_PREPARATION]]);
});

it("completion rechecks the review tier after waiting for workspace preparation", async () => {
  const b = await board("human-review-tier-changed");
  const root = work(b, "pending intake", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, root);
  const before = untouched(b, root);
  applyExecutionSettingsChange(b.db, { setting: "insert_tier", name: "temporary", description: "a temporary tier", position: 0 }, "webui", b.clock.now());

  const result = await duringPreparation(
    (githubAuth) => completeThroughHumanDoor({ ...deps(b), githubAuth }, root.id, { ...HUMAN_WORK_COMPLETION, review_tier: "temporary" }, () => b.clock.now(), "webui"),
    () => {
      applyExecutionSettingsChange(b.db, { setting: "delete_tier", name: "temporary" }, "webui", b.clock.now());
    },
  );

  expect(result).toMatchObject({ ok: false, failure: { error: expect.stringContaining('unknown review_tier "temporary"') } });
  expect(untouched(b, root)).toEqual(before);
  expect(takenIn(b.db)).toEqual([]);
});

it("準備の fetch を待つ間に cancel された H には、start_work も完了も扉の門を掛け直して何も書かない(Edit・cancel は in-flight の鍵を取らない)", async () => {
  const b = await board("gate-after-await");
  const started = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, started);
  const fresh = work(b, "not started yet", { assignee: HUMAN_ACTOR_ID });
  const branch = git(b.ws.path, "rev-parse", `task/${started.id}`);

  const startResult = await duringPreparation(
    (githubAuth) => startWorkThroughHumanDoor({ ...deps(b), githubAuth }, fresh.id, () => b.clock.now(), "webui"),
    () => {
      cancelTaskDirectly(b.db, getTask(b.db, fresh.id)!, null, b.clock.now(), {}, "webui");
    },
  );
  const completeResult = await duringPreparation(
    (githubAuth) => completeThroughHumanDoor({ ...deps(b), githubAuth }, started.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui"),
    () => {
      cancelTaskDirectly(b.db, getTask(b.db, started.id)!, null, b.clock.now(), {}, "webui");
    },
  );

  expect(startResult).toEqual(refused("a settled task cannot be started"));
  expect(completeResult).toEqual(refused("a settled task cannot be completed"));
  expect(kinds(b.db, fresh.id)).not.toContain("task_work_started");
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${fresh.id}`)).toBe("");
  expect([getTask(b.db, started.id)!.status, git(b.ws.path, "rev-parse", `task/${started.id}`), takenIn(b.db)]).toEqual(["cancelled", branch, []]);
});

it("done の後に作業台の tip が読んだものから動いていれば、作業台を残して text C7 を返す —— task の表示は在り処だけを言い、書き込みを誘うコマンドを出さない(pin C11)", async () => {
  const b = await board("complete-kept");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  expect(humanWorkbenchDisplay(b.base, getTask(b.db, h.id)!)).toEqual({ workbench: path, workbench_commands: workbenchCommands(path) });
  await prepareHumanWork(b.db, b.ws, h, "complete", { workspacesBaseDir: b.base, now: () => b.clock.now(), resolveRegistered: undefined, defaultWorkspaceName: b.ws.name });

  const notice = completeHumanWork(b.db, b.ws, getTask(b.db, h.id)!, b.base, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, b.clock.now(), () => {
    completeOnTaskBranch(b.db, getTask(b.db, h.id)!, HUMAN_ACTOR_ID, b.clock.now(), HUMAN_WORK_COMPLETION, "webui");
    commitWork(path, "late.txt", "arrived after the read\n");
  });

  expect(humanWorkbenchDisplay(b.base, getTask(b.db, h.id)!)).toEqual({ workbench: path });
  expect(notice).toBe(`completed. Commits reached the workbench at ${path} after the board read it and were not taken in; the workbench is kept. The task is done, so they do not enter through it.`);
  expect([getTask(b.db, h.id)!.status, existsSync(join(path, "late.txt"))]).toEqual(["done", true]);
  expect(() => git(b.ws.path, "show", `task/${h.id}:late.txt`)).toThrow();
});

// ADR 0401 決定1 の (3): `done` と merge back を書いた後に作業台を消せなくても完了は拒まず、作業台の在り処と原因を言う
it("done の後に作業台を消せなければ、完了は通って task は done のまま、notice が作業台を消せなかったことと在り処を言う", async () => {
  const b = await board("complete-unremovable");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  failRemovalOf(path, { midway: true });
  await prepareHumanWork(b.db, b.ws, h, "complete", { workspacesBaseDir: b.base, now: () => b.clock.now(), resolveRegistered: undefined, defaultWorkspaceName: b.ws.name });

  const notice = completeHumanWork(b.db, b.ws, getTask(b.db, h.id)!, b.base, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, b.clock.now(), () => {
    completeOnTaskBranch(b.db, getTask(b.db, h.id)!, HUMAN_ACTOR_ID, b.clock.now(), HUMAN_WORK_COMPLETION, "webui");
  });

  expect(getTask(b.db, h.id)!.status).toBe("done");
  const [said, exit] = notRemoved("completed.", path);
  expect(notice).toContain(said);
  expect(notice?.endsWith(exit)).toBe(true);
});

// ADR 0401 決定1 の (3): `done` を書いた後は作業台の在り処を読み直さない —— 消えた作業台は消せた作業台と同じに終える(#3778)
it("done の後に作業台のディレクトリが消えていても、完了は投げずに task は done、notice は無い", async () => {
  const b = await board("complete-vanished");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  await prepareHumanWork(b.db, b.ws, h, "complete", { workspacesBaseDir: b.base, now: () => b.clock.now(), resolveRegistered: undefined, defaultWorkspaceName: b.ws.name });

  const notice = completeHumanWork(b.db, b.ws, getTask(b.db, h.id)!, b.base, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, b.clock.now(), () => {
    completeOnTaskBranch(b.db, getTask(b.db, h.id)!, HUMAN_ACTOR_ID, b.clock.now(), HUMAN_WORK_COMPLETION, "webui");
    rmSync(path, { recursive: true, force: true });
  });

  expect([notice, getTask(b.db, h.id)!.status]).toEqual([undefined, "done"]);
});

// ADR 0401 決定1 の (3): 消えた判定は `.git` でなくディレクトリの有無 —— 残ったディレクトリを消せたかのように黙らない(#3778)
it("done の後に作業台の .git だけが消えていれば、完了は投げずに task は done、notice は作業台を読めずに残したことと在り処を言う", async () => {
  const b = await board("complete-git-vanished");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  await prepareHumanWork(b.db, b.ws, h, "complete", { workspacesBaseDir: b.base, now: () => b.clock.now(), resolveRegistered: undefined, defaultWorkspaceName: b.ws.name });

  const notice = completeHumanWork(b.db, b.ws, getTask(b.db, h.id)!, b.base, { actorId: HUMAN_ACTOR_ID, origin: "webui" }, b.clock.now(), () => {
    completeOnTaskBranch(b.db, getTask(b.db, h.id)!, HUMAN_ACTOR_ID, b.clock.now(), HUMAN_WORK_COMPLETION, "webui");
    rmSync(join(path, ".git"), { recursive: true, force: true });
  });

  expect(notice?.startsWith(`completed. The board could not read the workbench at ${path} (`)).toBe(true);
  expect(notice?.endsWith("), so it is kept.")).toBe(true);
  expect([getTask(b.db, h.id)!.status, existsSync(path)]).toEqual(["done", true]);
});

it("done の後に作業台に stash が残っていれば、作業台を残してそれを言う —— text C7 ではない(pin C11)", async () => {
  const b = await board("complete-kept-stash");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  writeFileSync(join(path, "mine.txt"), "parked\n");
  git(path, "stash");

  const done = await complete(b, h);

  expect(done.ok && done.value.notice).toBe(
    `completed. The workbench at ${path} is kept: the stash holds commits that task/${h.id} does not have — merge them into task/${h.id}, or delete them. The task is done, so nothing enters through it.`,
  );
  expect([getTask(b.db, h.id)!.status, git(b.ws.path, "show", `task/${h.id}:mine.txt`), existsSync(path)]).toEqual(["done", "mine", true]);
});

// #3752: 開けない段を数えずに作業台を消すと、その stash は取り消せない形で失われる
it("done の後に作業台の stash の途中の段の object が作業台に無くても、作業台を残して stash が残っていると言う", async () => {
  const b = await board("complete-kept-stash-missing-entry");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  git(path, "update-ref", "--create-reflog", "-m", "at the bottom", "refs/stash", "HEAD");
  writeFileSync(join(path, "mine.txt"), "parked\n");
  git(path, "stash");
  const middle = git(path, "rev-parse", "refs/stash");
  git(path, "update-ref", "-m", "on top", "refs/stash", "HEAD");
  rmSync(join(path, ".git", "objects", middle.slice(0, 2), middle.slice(2)));

  const done = await complete(b, h);

  expect(done.ok && done.value.notice).toBe(
    `completed. The workbench at ${path} is kept: the stash holds commits that task/${h.id} does not have — merge them into task/${h.id}, or delete them. The task is done, so nothing enters through it.`,
  );
  expect([getTask(b.db, h.id)!.status, existsSync(path)]).toEqual(["done", true]);
});

it("cancel は取り込まず、ブランチも作業台も動かさない(pin C11、ADR 0374 決定11)", async () => {
  const b = await board("cancel-keeps");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const branch = git(b.ws.path, "rev-parse", `task/${h.id}`);

  cancelTaskDirectly(b.db, getTask(b.db, h.id)!, null, b.clock.now(), {}, "webui");

  expect([git(b.ws.path, "rev-parse", `task/${h.id}`), git(path, "show", "HEAD:mine.txt"), takenIn(b.db)]).toEqual([branch, "mine", []]);
});

it("書き始めたのに作業台が disk から消えていれば、完了は start_work を指して拒まれ(text C2e)、開き直せば通る(pin C12)", async () => {
  const b = await board("complete-gone");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  rmSync(path, { recursive: true, force: true });
  const before = untouched(b, h);

  expect(await complete(b, h)).toEqual(refused(
    `the workbench of this task is gone from ${humanWorkbench(b, h)}; commits that were not taken in are lost. Run start_work to open it again from task/${h.id}, then complete again.`,
  ));
  expect(untouched(b, h)).toEqual(before);

  await startWork(b, h);
  expect((await complete(b, h)).ok).toBe(true);
});

it("帰り先から入った人間しか書けない path の変更を merge した tip は通る —— 帰り先の値も入力の tip(pin C18、ADR 0374 決定6)", async () => {
  const b = await board("complete-human-only-path");
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  // 帰り先に人間しか書けない path の変更が入る(盤面の口を通して書く —— 基準どおりの値)
  const scratch = await tempDir("tidepool-scratch-");
  git(scratch, "clone", "--quiet", "--branch", `task/${root.id}`, b.ws.path, ".");
  commitWork(scratch, ".mcp.json", "{}\n");
  git(b.ws.path, "fetch", "--quiet", scratch, `task/${root.id}`);
  const advanced = git(b.ws.path, "rev-parse", "FETCH_HEAD");
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(`refs/heads/task/${root.id}`, advanced, () => git(b.ws.path, "update-ref", `refs/heads/task/${root.id}`, advanced));
  await startWork(b, h);
  git(path, "merge", "--no-edit", `board/task/${root.id}`);

  expect((await complete(b, h)).ok).toBe(true);
  expect(git(b.ws.path, "show", `task/${root.id}:mine.txt`)).toBe("mine");
});

it("書き始めた H の task/<H> への子の merge back の conflict は Quarantine を立てず H 自身の作業台と question で受け、H は blocked —— 盤面の配達と人間の取り込みは人間の tip を先に取り込む順で交互に書き、取り込みの回答は人間の書きかけの commit も取り込む(pin C20・C6、ADR 0492 決定5・7)", async () => {
  const b = await board("child-conflict-into-human");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const first = await pickedAgentChild(b, h);
  const second = await pickedAgentChild(b, h);
  await finishAgentChild(b, first, "work.txt", "first\n");
  await finishAgentChild(b, second, "work.txt", "second\n");

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  // 盤面の配達が先の子を運び、後の子は作業台と question が受ける
  expect(git(b.ws.path, "show", `task/${h.id}:work.txt`)).toBe("first");
  const [question, ...more] = openReceivers(b.db, { target: `task/${h.id}` });
  expect(more).toEqual([]);
  expect(question).toMatchObject({ parent_id: h.id, question_merge_back_carried: `task/${second.task.id}` });
  expect(question!.purpose).toContain(
    `task/${second.task.id} does not merge cleanly into 'task/${h.id}'. The board opened the workbench at ${path} for it; its tip does not contain task/${second.task.id}.`,
  );
  expect(presentTask(b.db, getTask(b.db, h.id)!).status).toBe("blocked");
  const before = untouched(b, h);
  expect((await complete(b, h)).ok).toBe(false);
  expect(untouched(b, h)).toEqual(before);

  git(path, "merge", "--no-edit", `board/task/${h.id}`);
  expect(() => git(path, "merge", `board/task/${second.task.id}`)).toThrow();
  writeFileSync(join(path, "work.txt"), "first\nsecond\n");
  git(path, "commit", "-am", "resolve");
  await takeInReceiver(b, question!.id);

  expect(getTask(b.db, question!.id)!.status).toBe("done");
  expect([git(b.ws.path, "show", `task/${h.id}:mine.txt`), git(b.ws.path, "show", `task/${h.id}:work.txt`)]).toEqual(["mine", "first\nsecond"]);
  expect(existsSync(path)).toBe(true);
  expect((await complete(b, h)).ok).toBe(true);
  expect(existsSync(path)).toBe(false);
});

// ADR 0382 追記(#3769): `task/*` へ書く入口は、作業台の tip が他の task のブランチの commit を持てば拒む —— 範囲はすべての task
// (決着済み・cancel 済みを含む)。数えないのは書く先・帰り先・保護ブランチの今の値にある commit

/** registry と同じく、名前 tako だけが解決する —— `human` は agent として引かれない。 */
const takoOnly = (assignee: string | null) => {
  if (assignee !== "tako") throw new UnknownAgentError(String(assignee));
  return { name: "standard", guidance: "", merge: "auto_if_ci_green" as const, outward_ceiling: "read" as const };
};

const localLanding = (b: Board) => createLanding({ defaultAgentName: "tako", db: b.db, clock: b.clock, workspace: b.ws, github: null, resolveAuthority: takoOnly });

/** local merge question `questionId` への `merge` の回答。 */
const answerLocalMerge = (b: Board, questionId: string) =>
  submitAnswer({ db: b.db, pollNow: () => {}, landing: unusedLanding, workspace: b.ws, workspacesDir: b.base }, getTask(b.db, questionId)!, ["merge"], undefined, () => b.clock.now(), "webui");

/** 人間担当の根を書き始めて commit し、完了させる —— そのブランチは着地を待つ(未着地)。 */
async function completedHumanRoot(b: Board, title: string): Promise<Task> {
  const root = work(b, title, { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, root, `${title}.txt`, `${title}\n`);
  expect((await complete(b, root)).ok).toBe(true);
  return root;
}

/** 人間担当の根を書き始めて commit し、take_in_work で task/<X> へ取り込んでから cancel する。 */
async function cancelledHumanRoot(b: Board, title: string): Promise<Task> {
  const root = work(b, title, { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, root, `${title}.txt`, `${title}\n`);
  expect((await takeIn(b, root)).ok).toBe(true);
  cancelTaskDirectly(b.db, getTask(b.db, root.id)!, null, b.clock.now(), {}, "webui");
  return root;
}

const carriesWork = (path: string, branch: string) =>
  `the tip of the workbench at ${path} contains commits of ${branch}, and the board carries a task's work itself — a child's by its merge back, a root's by its landing.`;
const cancelledWork = (path: string, branch: string) => `the tip of the workbench at ${path} contains commits of ${branch}, which was cancelled, so the board does not carry its work.`;
const keepOwnCommits = (h: Task, again: string) =>
  ` To keep only your own commits, start task/${h.id} in the workbench over with \`git reset --hard board/task/${h.id}\` and commit them again — \`git cherry-pick\` copies a change you still want without its history — then ${again}.`;

/** 拒まれた取り込みが何も書いていないことの観測: task、名前の場所の ref と作業ツリー、取り込みの event。 */
const nothingWritten = (b: Board, h: Task) => [untouched(b, h), namedPlace(b.ws), takenIn(b.db)];

const intakeDoors = [
  ["完了", complete, "complete again", "complete"],
  ["take_in_work", takeIn, "take in again", "take-in"],
] as const;

it.each(intakeDoors)("人間担当の work の%sは、未着地の別の根の board/task/<A> を merge した作業台の tip を拒み何も書かない(ADR 0382 追記、#3769)", async (_, door, again, slug) => {
  const b = await board(`carry-unlanded-root-${slug}`);
  const a = await completedHumanRoot(b, "a");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  git(path, "merge", "--no-edit", `board/task/${a.id}`);
  const before = nothingWritten(b, h);

  expect(await door(b, h)).toEqual(refused(carriesWork(path, `task/${a.id}`) + keepOwnCommits(h, again)));
  expect(nothingWritten(b, h)).toEqual(before);
});

it.each(intakeDoors)("人間担当の work の%sは、cancel 済みの根の board/task/<X> を merge した作業台の tip を、cancel 済みと言って拒み何も書かない(ADR 0382 追記、#3769)", async (_, door, again, slug) => {
  const b = await board(`carry-cancelled-root-${slug}`);
  const x = await cancelledHumanRoot(b, "x");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  git(path, "merge", "--no-edit", `board/task/${x.id}`);
  const before = nothingWritten(b, h);

  expect(await door(b, h)).toEqual(refused(cancelledWork(path, `task/${x.id}`) + keepOwnCommits(h, again)));
  expect(nothingWritten(b, h)).toEqual(before);
});

it("人間担当の work の take_in_work は、運ばれる側でない自分の子の board/task/<C> を merge した作業台の tip を拒み何も書かない —— 子の成果は merge back でだけ届く(ADR 0382 追記、#3769)", async () => {
  const b = await board("carry-own-child");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const { task: child, place } = await pickedAgentChild(b, h);
  commitWork(place.path, "child.txt", "child\n");
  acceptWorkerTip(b.db, place, child.id, b.clock.now(), "completion_gate");
  await startWork(b, h);
  git(path, "merge", "--no-edit", `board/task/${child.id}`);
  const before = nothingWritten(b, h);

  expect(await takeIn(b, h)).toEqual(refused(carriesWork(path, `task/${child.id}`) + keepOwnCommits(h, "take in again")));
  expect(nothingWritten(b, h)).toEqual(before);
});

it("人間担当の work の完了は、帰り先に merge back の届いた兄弟のブランチの merge、着地済みの根のブランチの merge、未着地の根の commit の cherry-pick を持つ作業台の tip を取り込む(ADR 0382 追記、#3769)", async () => {
  const b = await board("carry-allowed-forms");
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const sibling = await completedAgentChild(b, root, "sibling.txt", "sibling\n");
  // 帰り先は次の兄弟の後の値 —— tip が帰り先の今の値を丸ごと含まなくても、届いた兄弟の commit は数えない
  await completedAgentChild(b, root, "later.txt", "later\n");
  const landed = await completedHumanRoot(b, "landed");
  await localLanding(b).converge();
  const question = listBoard(b.db).find((q) => q.question_pending_local_merge_task_id === landed.id)!;
  expect((await answerLocalMerge(b, question.id)).status).toBe("done");
  const unlanded = await completedHumanRoot(b, "unlanded");
  await startWork(b, h);
  git(path, "merge", "--no-edit", `board/task/${sibling.id}`);
  git(path, "merge", "--no-edit", `board/task/${landed.id}`);
  // 第2親が人間の commit(第1親は包む commit の前の値)。`-x` で写しの message を変える —— 同じ親・同じ秒の cherry-pick は元と同じ commit になる
  git(path, "cherry-pick", "-x", `board/task/${unlanded.id}^2`);

  expect((await complete(b, h)).ok).toBe(true);
  expect(["sibling.txt", "landed.txt", "unlanded.txt", "mine.txt"].map((file) => git(b.ws.path, "show", `task/${root.id}:${file}`))).toEqual(["sibling", "landed", "unlanded", "mine"]);
});

it("祖先が cancel された done の task のブランチの merge も、cancel 済みと言って拒まれる(ADR 0382 追記、#3769)", async () => {
  const b = await board("carry-under-cancelled-root");
  const root = work(b, "plan");
  const child = await completedAgentChild(b, root, "child.txt", "child\n");
  cancelTaskDirectly(b.db, getTask(b.db, root.id)!, null, b.clock.now(), {}, "webui");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  git(path, "merge", "--no-edit", `board/task/${child.id}`);
  const before = nothingWritten(b, h);

  const sentences = [root, child].map(({ id }) => `task/${id}`).sort().map((branch) => cancelledWork(path, branch));
  expect(await takeIn(b, h)).toEqual(refused(sentences.join(" ") + keepOwnCommits(h, "take in again")));
  expect(nothingWritten(b, h)).toEqual(before);
});

it("remote-backed では、盤面が読んだ origin の保護ブランチに載った task のブランチの merge を持つ作業台の tip を完了が取り込む(ADR 0382 追記、#3769)", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("carry-landed-remote");
  const b = { ...(await board("carry-landed-remote-board")), ws: workspace };
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const { task: landed, place } = await picked(b, work(b, "landed on GitHub"));
  commitWork(place.path, "landed.txt", "landed\n");
  acceptWorkerTip(b.db, place, landed.id, b.clock.now(), "completion_gate");
  // GitHub が merge commit で着地させる —— task のブランチの commit がそのまま origin の保護ブランチに載る
  const merger = await tempDir("tidepool-github-merge-");
  git(merger, "clone", "--quiet", workspace.repo!, ".");
  git(merger, "fetch", "--quiet", workspace.path, `task/${landed.id}`);
  git(merger, "merge", "--no-ff", "--no-edit", "FETCH_HEAD");
  git(merger, "push", "--quiet", "origin", "main");
  await refreshProtectedBranch(b.db, workspace, undefined, () => b.clock.now(), null);
  await startWork(b, h);
  git(path, "merge", "--no-edit", `board/task/${landed.id}`);

  expect((await complete(b, h)).ok).toBe(true);
  expect(git(workspace.path, "show", `task/${root.id}:landed.txt`)).toBe("landed");
});

it("H 自身の作業台で子の merge back の conflict を受けた tip が別の根のブランチも merge していれば、回答は書きかけの commit も落ちると言って拒まれ何も書かない(ADR 0382 追記、#3769)", async () => {
  const b = await board("child-conflict-carries-other-root");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const a = await completedHumanRoot(b, "a");
  const first = await pickedAgentChild(b, h);
  const second = await pickedAgentChild(b, h);
  await finishAgentChild(b, first, "work.txt", "first\n");
  await finishAgentChild(b, second, "work.txt", "second\n");
  git(path, "merge", "--no-edit", `board/task/${h.id}`);
  git(path, "merge", "--no-edit", `board/task/${a.id}`);
  expect(() => git(path, "merge", `board/task/${second.task.id}`)).toThrow();
  writeFileSync(join(path, "work.txt"), "first\nsecond\n");
  git(path, "commit", "-am", "resolve");
  const before = nothingWritten(b, h);

  await expect(answer(b)).rejects.toThrow(
    `${carriesWork(path, `task/${a.id}`)} Start task/${h.id} in the workbench over with \`git reset --hard board/task/${h.id}\` — this drops your merge and your own commits ` +
      `not taken in yet there too — then merge only \`board/task/${second.task.id}\`, resolve its conflict again and answer again.`,
  );
  expect(nothingWritten(b, h)).toEqual(before);
});

it("非根の H が帰り先 task/<P> を merge した書きかけを持つ作業台で、子の merge back の conflict を受けて答えた回答は通る —— H の帰り先の commit を数えない(ADR 0382 追記、#3769)", async () => {
  const b = await board("child-conflict-over-return-merge");
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  await completedAgentChild(b, root, "sibling.txt", "sibling\n");
  await startWork(b, h);
  git(path, "merge", "--no-edit", `board/task/${root.id}`);
  const first = await pickedAgentChild(b, h);
  const second = await pickedAgentChild(b, h);
  await finishAgentChild(b, first, "work.txt", "first\n");
  await finishAgentChild(b, second, "work.txt", "second\n");
  expect(openReceiver(b.db)?.purpose).toContain(`The board opened the workbench at ${path} for it`);

  git(path, "merge", "--no-edit", `board/task/${h.id}`);
  expect(() => git(path, "merge", `board/task/${second.task.id}`)).toThrow();
  writeFileSync(join(path, "work.txt"), "first\nsecond\n");
  git(path, "commit", "-am", "resolve");
  expect((await answer(b)).status).toBe("done");

  expect(["mine.txt", "sibling.txt", "work.txt"].map((file) => git(b.ws.path, "show", `task/${h.id}:${file}`))).toEqual(["mine", "sibling", "first\nsecond"]);
});

// ADR 0492 決定4・ADR 0374 決定8 の上書き: 扉は done の後に帰り先へ merge back せず、収束が運ぶ。運ぶ書き込みが落ちれば今どおり workspace の Quarantine(決定1)
it("人間担当の work の完了の扉は done の後に帰り先へ自分で merge back しない —— 収束の書く先の pass が運び、その ref の書き込みが落ちれば workspace の Quarantine で、受理のやり直しが運ぶ", async () => {
  const b = await board("complete-leftover");
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);

  expect((await completeThroughHumanDoor(deps(b), h.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui")).ok).toBe(true);

  expect(getTask(b.db, h.id)!.status).toBe("done");
  expect(() => git(b.ws.path, "show", `task/${root.id}:mine.txt`)).toThrow();
  expect(existsSync(path)).toBe(false);
  // 帰り先の ref を塞ぐ(盤面の外の故障)
  writeFileSync(join(b.ws.path, ".git", "refs", "heads", "task", `${root.id}.lock`), "");
  await receivingLanding(b).converge();
  expect(() => git(b.ws.path, "show", `task/${root.id}:mine.txt`)).toThrow();
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)?.purpose).toMatch(new RegExp(`task/${root.id}`));

  rmSync(join(b.ws.path, ".git", "refs", "heads", "task", `${root.id}.lock`));
  expect((await answer(b)).status).toBe("done");
  expect(git(b.ws.path, "show", `task/${root.id}:mine.txt`)).toBe("mine");
});

it("親が別の workspace に固定された H は根として完了する —— 帰り先は保護ブランチ(pin C8)", async () => {
  const b = await board("complete-as-root");
  const parent = registerTask(b.db, { type: "work", title: "plan", purpose: "why", completion_criteria: "done", workspace: "elsewhere" }, b.clock.now(), ...HUMAN_WEBUI);
  appendEvent(b.db, { taskId: parent.id, actorId: "board", origin: "board", payload: { kind: "task_branch_created", sha: "0".repeat(40), workspace: "elsewhere" }, at: b.clock.now() });
  const h = work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID });
  b.db.prepare("UPDATE tasks SET workspace = ? WHERE id = ?").run(b.ws.name, h.id);
  const path = await startedWithCommit(b, h, "README.md", "human\n");
  const scratch = await tempDir("tidepool-scratch-");
  git(scratch, "clone", "--quiet", b.ws.path, ".");
  commitWork(scratch, "README.md", "protected moved\n");
  git(b.ws.path, "fetch", "--quiet", scratch, "main");
  const moved = git(b.ws.path, "rev-parse", "FETCH_HEAD");
  // 名前の場所は main に居るので、作業ツリーも追わせる(盤面の口の advance と同じ姿)
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)("refs/heads/main", moved, () => git(b.ws.path, "update-ref", "refs/heads/main", moved));
  git(b.ws.path, "read-tree", "-u", "--reset", "HEAD");

  const result = await complete(b, h);

  expect(!result.ok && result.failure.error).toMatch(new RegExp(`^task/${h.id} does not merge cleanly into 'main'\\. In the workbench at ${path}, on task/${h.id}, run \`git merge board/main\``));
});

it("子が走った後に assignee を human に替えた根は、タスクブランチを持つので完了に結論と確かめたことが要り、取り込まずに閉じて子の成果は task/<根> に残り、registry の盤面でも purely-local の local merge question で着地する(#3418 のレビューの形 1a、pin C8・C16)", async () => {
  const b = await board("root-switched-to-human");
  const root = work(b, "plan");
  await completedAgentChild(b, root, "child.txt", "child\n");
  editTask(b.db, getTask(b.db, root.id)!, { assignee: HUMAN_ACTOR_ID }, b.clock.now(), "webui");
  const branch = git(b.ws.path, "rev-parse", `task/${root.id}`);

  expect(!(await complete(b, root, {})).ok).toBe(true);
  expect((await complete(b, root)).ok).toBe(true);
  expect([git(b.ws.path, "rev-parse", `task/${root.id}`), git(b.ws.path, "show", `task/${root.id}:child.txt`), takenIn(b.db)]).toEqual([branch, "child", []]);
  const review = listChildren(b.db, root.id).find((task) => task.type === "review");
  expect(review).toMatchObject({ status: "todo" });

  const landing = localLanding(b);
  expect((await landing.converge()).find((r) => r.taskId === root.id)?.verdict).toEqual({ kind: "landed", form: "local_merge_question" });
  const question = listBoard(b.db).find((q) => q.question_pending_local_merge_task_id === root.id)!;
  expect(question.purpose).toBe('"plan" was completed by a human. A human-completed root is merged only on your answer. Merge it into main, or hold?');
  expect(listBoard(b.db).filter((q) => q.question_quarantine_kind === "agent")).toEqual([]);

  expect((await answerLocalMerge(b, question.id)).status).toBe("done");
  expect(git(b.ws.path, "show", "main:child.txt")).toBe("child");
  await expectReviewPickedUp(b, review!.id);
});

// ADR 0374 決定5 / spec #3273 group C: 完了を伴わない取り込み(`take_in_work`)
it("take_in_work は作業台の tip を包む commit で task/<H> に取り込み、完了せず、作業台の branch を包む commit へ進めて clean のまま残す —— 後で登録した子はそこから切られる(pin C6・A15)", async () => {
  const b = await board("take-in");
  const h = work(b, "lay the groundwork", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h, "ground.txt", "groundwork\n");
  const tip = git(path, "rev-parse", "HEAD");
  const main = git(b.ws.path, "rev-parse", "main");

  const result = await takeIn(b, h);

  const wrapped = git(b.ws.path, "rev-parse", `task/${h.id}`);
  expect(result).toEqual({
    ok: true,
    value: { message: `took ${tip} in as ${wrapped} on task/${h.id}. In a clone, fetch the workbench and fast-forward to \`board/task/${h.id}\` before you write on.` },
  });
  expect(git(b.ws.path, "rev-parse", `${wrapped}^1`, `${wrapped}^2`)).toBe(`${main}\n${tip}`);
  expect(takenIn(b.db)).toEqual([{ kind: "workbench_taken_in", workspace: b.ws.name, target: `refs/heads/task/${h.id}`, tip, commit: wrapped, entry: "take_in_work" }]);
  expect(getTask(b.db, h.id)!.status).toBe("todo");
  expect([git(path, "rev-parse", `task/${h.id}`), git(path, "rev-parse", `board/task/${h.id}`), git(path, "status", "--porcelain")]).toEqual([wrapped, wrapped, ""]);
  const { place } = await pickedAgentChild(b, h);
  expect(git(place.path, "show", "HEAD:ground.txt")).toBe("groundwork");
});

// ADR 0485 決定3: 取り置きは完了の門を通らないので、人間の checkout(作業台を含む)に出さない
it("名前の場所に取り置きがあっても、作業台を開いた時点にも `take_in_work` で取り込んだ後にも、取り置きの ref も commit も作業台に無い", async () => {
  const b = await board("kept-stays-out");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const ref = `${keptWorkRefPrefix(h.id)}1/0`;
  const kept = git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "kept off the task branch");
  git(b.ws.path, "update-ref", ref, kept);
  const absentFrom = (workbench: string) => {
    expect(git(b.ws.path, "rev-parse", ref)).toBe(kept);
    expect(git(workbench, "for-each-ref", "--format=%(refname)").split("\n").filter((name) => name.includes("kept"))).toEqual([]);
    expect(() => git(workbench, "cat-file", "-e", kept)).toThrow();
  };

  const path = await startedWithCommit(b, h, "ground.txt", "groundwork\n");
  absentFrom(path);

  expect((await takeIn(b, h)).ok).toBe(true);
  absentFrom(path);
});

// ADR 0411 決定2・4: 作業台は閉包を全部持つ複製 —— 運んだ後の確かめが閉包の全部を数え、名前の場所で欠けた blob を作業台の写しから入れ直す
it("take_in_work は作業台の新しい tree が名前の場所で欠けた blob を直に指しても取り込み、名前の場所でその blob が読める(ADR 0411 決定2・4)", async () => {
  const b = await board("take-in-named-place");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, h);
  const workbench = realpathSync(humanWorkbench(b, h));
  const { blob } = newTreePointsAtDamagedNamedBlob(b.ws.path, workbench);
  const tip = git(workbench, "rev-parse", `task/${h.id}`);

  expect(await takeIn(b, h)).toEqual({ ok: true, value: { message: expect.stringContaining(`took ${tip} in as `) } });
  expect(git(b.ws.path, "rev-parse", `task/${h.id}^2`)).toBe(tip);
  expect(git(b.ws.path, "cat-file", "-p", blob)).toBe("workspace");
});

it("take_in_work は tip が task/<H> と同じなら取り込むものが無いと拒み、タスクブランチがあって作業台の無い H は start_work を指して拒む —— どちらも何も書かない(pin C19)", async () => {
  const b = await board("take-in-nothing");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, h);
  const path = realpathSync(humanWorkbench(b, h));
  const childrenOnly = work(b, "integrate it", { assignee: HUMAN_ACTOR_ID });
  await completedAgentChild(b, childrenOnly, "child.txt", "child\n");
  const unstarted = work(b, "not started yet", { assignee: HUMAN_ACTOR_ID });
  const before = [untouched(b, h), untouched(b, childrenOnly), kinds(b.db, unstarted.id)];

  expect(await takeIn(b, h)).toEqual(refused(`nothing to take in: task/${h.id} in the workbench at ${path} is the value the board already has.`));
  expect(await takeIn(b, childrenOnly)).toEqual(refused("this task has no workbench — run start_work first."));
  // タスクブランチの無い H も作業台は無い —— 同じ文で、名前の場所に触れる前に拒む
  expect(await takeIn(b, unstarted)).toEqual(refused("this task has no workbench — run start_work first."));
  expect([untouched(b, h), untouched(b, childrenOnly), kinds(b.db, unstarted.id)]).toEqual(before);
  expect(takenIn(b.db)).toEqual([]);
});

it.each(["take in", "complete"])("%s は作業台の読めない task ブランチを消えたとは言わず、直した後に通る", async (verb) => {
  const b = await board("broken-tip");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const before = untouched(b, h);
  const ref = `refs/heads/task/${h.id}`;
  const repair = packedLine({ path }, ref);
  const run = () => verb === "complete" ? complete(b, h) : takeIn(b, h);

  expect(await run()).toEqual(refused(`the workbench at ${path} cannot be read: ${ref} is not a direct ref; repair it by hand, then ${verb} again.`));
  expect(untouched(b, h)).toEqual(before);
  repair();
  expect((await run()).ok).toBe(true);
});

it("書き始めたのに作業台が disk から消えた H と、書く先の branch の無い作りかけの作業台は、take_in_work が text C2e で拒み何も書かない(ADR 0382 決定6)", async () => {
  const b = await board("take-in-gone");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const before = untouched(b, h);
  const gone = refused(
    `the workbench of this task is gone from ${humanWorkbench(b, h)}; commits that were not taken in are lost. Run start_work to open it again from task/${h.id}, then take in again.`,
  );

  git(path, "checkout", "--quiet", "--detach");
  git(path, "branch", "-D", `task/${h.id}`);
  expect(await takeIn(b, h)).toEqual(gone);
  rmSync(path, { recursive: true, force: true });
  expect(await takeIn(b, h)).toEqual(gone);
  expect(untouched(b, h)).toEqual(before);
});

it("拒否の後の `board/*` の引き直しが名前の場所の側で落ちれば、拒否の文は `board/*` の merge を言ったまま、`board/*` が消えた理由を足し、何も書かない(ADR 0411 決定5)", async () => {
  const b = await board("take-in-refused-strict");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  await completedAgentChild(b, h, "child.txt", "child\n");
  seedStrictFailingSide(b);
  const before = untouched(b, h);

  const result = await takeIn(b, h);

  expect(result).toEqual(refused(expect.stringMatching(new RegExp(`^task/${h.id} has moved on since your tip [\\s\\S]*then take in again\\. workspace ${b.ws.name}: the board cannot give the named workspace's branches to the workbench as \`board/\\*\``))));
  expect(git(path, "for-each-ref", "refs/heads/board/")).toBe("");
  expect(untouched(b, h)).toEqual(before);
});

it("shallow な名前の場所の start_work は作業台を開かず、名前の場所を名指して `git fetch --unshallow` を言い、答え直しを誘わない(ADR 0411 決定5)", async () => {
  const ws = await makeShallowWorkspace("start-work-shallow");
  const b: Board = { db: openDb(":memory:"), clock: new FakeClock(), ws, base: await tempDir("tidepool-task-checkouts-") };
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });

  const result = await startWork(b, h);

  expect(result).toEqual(refused(expect.stringMatching(new RegExp(`^cannot start work: workspace ${ws.name}: ${ws.path} is a shallow clone [\\s\\S]*\`git fetch --unshallow\`\\.$`))));
  expect(!result.ok && result.failure.error).not.toContain("again");
  expect(existsSync(humanWorkbench(b, h))).toBe(false);
});

// ADR 0414 決定1・4: shallow の確かめは準備より前 —— 拒んだ扉は固定も基準の行も残さない
it("shallow な名前の場所で拒んだ start_work は、task/<H> の ref・task_branch_created・列の埋め・作業台・基準の行を残さない(ADR 0414 決定1・4)", async () => {
  const ws = await makeShallowWorkspace("start-work-shallow-nothing");
  const b: Board = { db: openDb(":memory:"), clock: new FakeClock(), ws, base: await tempDir("tidepool-task-checkouts-") };
  const { parent, h } = underUnfixedParent(b);

  expect((await startWork(b, h)).ok).toBe(false);

  expect(fixing(b, parent, h)).toEqual(NOTHING_FIXED);
  expect(existsSync(humanWorkbench(b, h))).toBe(false);
  expect(holdsBaseline(b.db, ws.name)).toBe(false);
});

/** `task` の `task/<id>` を盤面の口で今の main に書き、event を残さない(ADR 0329 決定2 の、ref を書いて event の前に落ちた作成)。その後に
 *  盤面の口で main を1つ進める。返すのは ref の値。 */
function crashLeftBranch(b: Board, task: Task): string {
  const old = git(b.ws.path, "rev-parse", "main");
  const ref = `refs/heads/task/${task.id}`;
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, old, () => git(b.ws.path, "update-ref", ref, old, ""));
  const next = git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "landed");
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)("refs/heads/main", next, () => git(b.ws.path, "update-ref", "refs/heads/main", next, old));
  return old;
}

// ADR 0414 決定4 / ADR 0411 追記(#3763): 準備より前の shallow の拒否も、名前の場所の側で落ちた引き直しと同じく作業台の古い `board/*` を消す
it("書き始めた後に名前の場所が shallow になれば、start_work は shallow を言って拒み、disk にある作業台の board/* を消し、人間の commit は残す(ADR 0414 決定4)", async () => {
  const b = await board("start-work-became-shallow");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const tip = git(path, "rev-parse", "HEAD");
  writeFileSync(join(b.ws.path, ".git", "shallow"), `${git(b.ws.path, "rev-parse", "main")}\n`);

  expect(await startWork(b, h)).toEqual(refused(expect.stringMatching(new RegExp(`^cannot start work: workspace ${b.ws.name}: ${b.ws.path} is a shallow clone`))));
  expect([git(path, "for-each-ref", "refs/heads/board/"), git(path, "rev-parse", "HEAD")]).toEqual(["", tip]);
});

// ADR 0414 決定4: shallow の確かめは Quarantine の待ちの後 —— pickup と同じ順
it("Quarantine が開いている shallow な名前の場所の start_work は、shallow でなく Quarantine を名指して拒む(text C1a)", async () => {
  const ws = await makeShallowWorkspace("start-work-shallow-held");
  const b: Board = { db: openDb(":memory:"), clock: new FakeClock(), ws, base: await tempDir("tidepool-task-checkouts-") };
  quarantineWorkspace(b.db, ws.name, new Error("a hand edit"), b.clock.now());
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });

  expect(await startWork(b, h)).toEqual(refused(`cannot start work: workspace ${ws.name} is quarantined — answer question ${quarantineQuestion(b.db, "workspace", ws.name)!.id} first.`));
});

/** 未固定の親の下の H —— 親は列を持たず、H の列も空。 */
function underUnfixedParent(b: Board) {
  const parent = registerTask(b.db, { type: "work", title: "plan", purpose: "why", completion_criteria: "done" }, b.clock.now(), ...HUMAN_WEBUI);
  return { parent, h: work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID }) };
}

// ADR 0414 決定1・2: 複製(作業台)を先に作り、通ってから固定を書く —— 閉包が読めない名前の場所で拒んだ扉は、祖先の分も含めて何も固定しない
it("履歴の object を欠く名前の場所で拒んだ start_work は、未固定の祖先の分も含めて ref・task_branch_created・列の埋め・作業台を残さない —— 直した後は通り、event は1つずつ(ADR 0414 決定1・2)", async () => {
  const b = await board("start-work-closure-unreadable");
  withHistoryOnlyBlob(b.ws);
  const blob = git(b.ws.path, "rev-parse", "HEAD~1:old.txt");
  const object = join(b.ws.path, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  const content = readFileSync(object);
  rmSync(object);
  const { parent, h } = underUnfixedParent(b);

  // 名指すのは fork 元を読んだ branch —— `task/<H>` はまだ無い
  expect(await startWork(b, h)).toEqual(refused(expect.stringMatching(new RegExp(`^cannot start work: workspace ${b.ws.name}: main in the named workspace does not read whole[\\s\\S]*${blob}`))));
  expect(fixing(b, parent, h)).toEqual(NOTHING_FIXED);
  expect(existsSync(humanWorkbench(b, h))).toBe(false);

  writeFileSync(object, content);
  expect((await startWork(b, h)).ok).toBe(true);
  expect(kinds(b.db, h.id)).toEqual(["task_registered", "ref_written", "task_branch_created", "task_work_started"]);
});

// ADR 0414 決定2 / ADR 0329 決定2: 固定より前に読む fork 元は、同じ瞬間の固定が採る(ref を書いて event の前に落ちた)祖先のブランチも数える ——
// 作業台が受け取る commit と、固定が書く `task/<H>` が同じ
it("ref だけ残って event の無い祖先の下の start_work は、その祖先の ref の値から task/<H> を切り、作業台も同じ commit を持つ —— 保護ブランチが進んでいても(ADR 0414 決定2)", async () => {
  const b = await board("start-work-adopts-parent");
  const parent = work(b, "plan");
  const old = crashLeftBranch(b, parent);
  const h = work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID });

  const started = await startWork(b, h);

  expect(started.ok).toBe(true);
  expect([git(b.ws.path, "rev-parse", `task/${parent.id}`), git(b.ws.path, "rev-parse", `task/${h.id}`)]).toEqual([old, old]);
  expect(git(realpathSync(humanWorkbench(b, h)), "rev-parse", "HEAD")).toBe(old);
});

/** 盤面の口で、strict な検査を通らない object を持つ branch `side` を名前の場所に置く —— 準備の基準の比較には当たらない。 */
function seedStrictFailingSide(b: Board): void {
  seedZeroPaddedTree(b.ws, "refs/heads/side");
  const side = git(b.ws.path, "rev-parse", "side");
  git(b.ws.path, "update-ref", "-d", "refs/heads/side");
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)("refs/heads/side", side, () => git(b.ws.path, "update-ref", "refs/heads/side", side));
}

// ADR 0414 決定1・2 / ADR 0411 追記(#3763): `board/*` の受け取りも複製の一部 —— 書く先でない branch の strict な検査の失敗でも何も固定しない
it("書く先でない branch に strict な検査を通らない object を持つ名前の場所で拒んだ start_work は、ref・task_branch_created・列の埋め・作業台を残さない(ADR 0414 決定1)", async () => {
  const b = await board("start-work-strict-side");
  seedZeroPaddedTree(b.ws, "refs/heads/side");
  const { parent, h } = underUnfixedParent(b);

  expect(await startWork(b, h)).toEqual(refused(expect.stringMatching(new RegExp(`^cannot start work: workspace ${b.ws.name}: the board cannot give the named workspace's branches to the workbench`))));
  expect(fixing(b, parent, h)).toEqual(NOTHING_FIXED);
  expect(existsSync(humanWorkbench(b, h))).toBe(false);
});

/** give-up が書く、`task` の失われた event(今の `task/<id>` の値)。ref は動かさない。 */
const recordLost = (b: Board, task: Task) =>
  appendEvent(b.db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: b.clock.now(), payload: { kind: "task_branch_lost", sha: git(b.ws.path, "rev-parse", `task/${task.id}`) } });

// ADR 0414 決定2: タスクブランチを持つ H も順は同じ —— 作業台を `task/<H>` から作って `board/*` まで受け取ってから固定する(同じ瞬間の固定は
// 失われた祖先を作り直しうる)
it("タスクブランチを持ち作業台が disk に無い H の start_work が名前の場所の側で拒めば、失われた祖先のブランチを作り直さず、その event も足さない(ADR 0414 決定2)", async () => {
  const b = await board("start-work-again-strict-side");
  const { parent, h } = underUnfixedParent(b);
  expect((await startWork(b, h)).ok).toBe(true);
  // give-up の後の形: 祖先の失われた event が効き、ref は盤面の口で消えている
  const ref = `refs/heads/task/${parent.id}`;
  recordLost(b, parent);
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, "", () => git(b.ws.path, "update-ref", "-d", ref));
  rmSync(humanWorkbench(b, h), { recursive: true, force: true });
  seedStrictFailingSide(b);

  expect(await startWork(b, h)).toEqual(refused(expect.stringContaining(`workspace ${b.ws.name}: the board cannot give the named workspace's branches to the workbench`)));
  expect([git(b.ws.path, "for-each-ref", ref), branchEvents(b.db, parent.id)]).toEqual(["", [expect.objectContaining({ kind: "task_branch_created" })]]);
  expect(existsSync(humanWorkbench(b, h))).toBe(false);
});

it.each([
  { outcome: "removes the new workbench", existing: false },
  { outcome: "keeps the existing workbench", existing: true },
])("start_work $outcome when fixing fails (ADR 0414 decision 2)", async ({ existing }) => {
  const b = await board("start-work-fixing-failed");
  const { parent, h } = underUnfixedParent(b);
  const path = await startedWithCommit(b, h);
  const tip = git(path, "rev-parse", "HEAD");
  const ref = `refs/heads/task/${parent.id}`;
  recordLost(b, parent);
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, "", () => git(b.ws.path, "update-ref", "-d", ref));
  if (!existing) rmSync(path, { recursive: true, force: true });
  const allowInsert = failEventInsert(b.db, "task_branch_created");

  // ADR 0433 決定1: the board's own write failed, not the named place, so the door only refuses
  expect(await startWork(b, h)).toEqual(refused("cannot start work: task_branch_created write failed"));
  allowInsert();

  expect(openQuarantineValues(b.db, "workspace")).toEqual([]);
  if (existing) expect(git(path, "rev-parse", "HEAD")).toBe(tip);
  else expect(existsSync(path)).toBe(false);
});

it("拒まれた take_in_work は task に何も書かない: tip が task/<H> の今の値を欠く(text C2a)・未 commit の変更がある(text C2d)—— 子孫の後始末が済んでいなくても通る(pin C6)", async () => {
  const b = await board("take-in-refused");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  await completedAgentChild(b, h, "child.txt", "child\n");
  const before = untouched(b, h);

  expect(await takeIn(b, h)).toEqual(refused(
    `task/${h.id} has moved on since your tip (work of its children arrived). In the workbench at ${path}, on task/${h.id}, run \`git merge board/task/${h.id}\` ` +
      `(or, in your own clone with the workbench as a remote: fetch it, \`git merge <remote>/board/task/${h.id}\`, and push task/${h.id} to it), then take in again.`,
  ));
  expect(untouched(b, h)).toEqual(before);

  git(path, "merge", "--no-edit", `board/task/${h.id}`);
  writeFileSync(join(path, "mine.txt"), "not committed\n");
  expect(await takeIn(b, h)).toEqual(refused(`the workbench at ${path} has uncommitted changes — commit or discard them, then take in again.`));
  expect(untouched(b, h)).toEqual(before);

  git(path, "checkout", "--", "mine.txt");
  const tearing = pickupTask(b.db, work(b, "child", { parent_id: h.id }), "deckhand", b.clock.now())!;
  await prepareAtPickup(b.db, b.ws, tearing, { now: b.clock.now(), workspacesBaseDir: b.base });
  completeOnTaskBranch(b.db, tearing, "worker", b.clock.now());
  markTeardown(b.db, tearing.id, b.clock.now());
  expect((await takeIn(b, h)).ok).toBe(true);
  expect([git(b.ws.path, "show", `task/${h.id}:mine.txt`), git(b.ws.path, "show", `task/${h.id}:child.txt`)]).toEqual(["mine", "child"]);
});

// pin A15(この鍵の分): 読んだ tip からの CAS —— 包む commit を作る間に作業台へ push が着けば、作業台の branch は人間のまま残し、
// 応答が `board/task/<H>` の merge を言う
it("take_in_work の間に作業台へ push が着けば、作業台の branch は進めず、応答が board/task/<H> の merge を言い、board/task/<H> は包む commit になる", async () => {
  const b = await board("take-in-pushed");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const tip = git(path, "rev-parse", "HEAD");
  // 包む commit を作る瞬間に、人間の clone からの push を模して作業台の task/<H> に commit を足す
  const result = await withPushDuringWrap(path, () => takeIn(b, h));

  const wrapped = git(b.ws.path, "rev-parse", `task/${h.id}`);
  expect(result).toEqual({
    ok: true,
    value: {
      message:
        `took ${tip} in as ${wrapped} on task/${h.id}. In a clone, fetch the workbench and fast-forward to \`board/task/${h.id}\` before you write on. ` +
        `Merge \`board/task/${h.id}\` into your branch before the next take-in.`,
    },
  });
  expect([git(path, "rev-parse", `task/${h.id}^`), git(path, "log", "-1", "--format=%s", `task/${h.id}`)]).toEqual([tip, "pushed"]);
  expect(git(path, "rev-parse", `board/task/${h.id}`)).toBe(wrapped);
});

// ADR 0374 決定2 / spec #3273 group C(Surfaces): 作業台へ移るコマンドと、自前の clone の remote に足すコマンド。ssh の名前は盤面が知らないので
// `<name>` と `<ssh-host>` は人間が埋める。Lima の guest(host 名 `lima-<instance>`)で動く盤面だけが VM に入るコマンドを先に足す
it("作業台の表示のコマンドは cd と git remote add で、Lima の guest で動く盤面だけ limactl shell <instance> を先に足す", () => {
  expect(workbenchCommands("/srv/checkouts/@workbench/t1", "board-host")).toEqual(["cd /srv/checkouts/@workbench/t1", "git remote add <name> <ssh-host>:/srv/checkouts/@workbench/t1"]);
  expect(workbenchCommands("/srv/checkouts/@workbench/t1", "lima-tidepool")).toEqual([
    "limactl shell tidepool",
    "cd /srv/checkouts/@workbench/t1",
    "git remote add <name> <ssh-host>:/srv/checkouts/@workbench/t1",
  ]);
});

it("作業台の tip が task/<H> に無い commit を持つ H の分解は拒まれず、子は task/<H> から切られて N 個の commit がまだ取り込まれていないと1行警告する —— 取り込めば警告は消える(pin C17)", async () => {
  const b = await board("decompose-warning");
  const h = work(b, "lay the groundwork", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h, "one.txt", "one\n");
  const decompose = (title: string) =>
    decomposeThroughHumanDoor(deps(b), h.id, { reason: "split", children: [{ title, purpose: "p", completion_criteria: "c", assignee: "deckhand" }] }, () => b.clock.now(), "webui");
  const branch = git(b.ws.path, "rev-parse", `task/${h.id}`);

  const single = decompose("first child");
  commitWork(path, "two.txt", "two\n");
  const warned = decompose("first child");

  expect(single.ok && single.value.warning).toBe(`the children fork from task/${h.id}, and 1 commit in the workbench at ${path} is not taken in yet.`);
  expect(warned.ok && warned.value.warning).toBe(`the children fork from task/${h.id}, and 2 commits in the workbench at ${path} are not taken in yet.`);
  expect(warned.ok && warned.value.children.map((child) => child.title)).toEqual(["first child"]);
  expect([git(b.ws.path, "rev-parse", `task/${h.id}`), takenIn(b.db)]).toEqual([branch, []]);

  expect((await takeIn(b, h)).ok).toBe(true);
  const quiet = decompose("second child");
  expect(quiet.ok && quiet.value.warning).toBeUndefined();
});

// ADR 0374 決定7: 拒否のたびに task/<H> の今の値を作業台の ref に引き直す —— 取り込むものが無い拒否も
it("子の成果が届いた後、人間の commit が無い作業台の take_in_work は取り込むものが無いと拒み、board/task/<H> を今の task/<H> に引き直す", async () => {
  const b = await board("take-in-nothing-repoints");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startWork(b, h);
  const path = realpathSync(humanWorkbench(b, h));
  await completedAgentChild(b, h, "child.txt", "child\n");
  git(path, "update-ref", `refs/heads/board/task/${h.id}`, git(path, "rev-parse", `task/${h.id}`));

  expect(await takeIn(b, h)).toEqual(refused(`nothing to take in: task/${h.id} in the workbench at ${path} is the value the board already has.`));
  expect(git(path, "rev-parse", `board/task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", `task/${h.id}`));
});

it("帰り先から入った人間しか書けない path の変更を merge した tip は take_in_work でも取り込まれる —— 帰り先の値も入力の tip(pin C18、ADR 0374 決定6)", async () => {
  const b = await board("take-in-human-only-path");
  const root = work(b, "plan");
  const h = work(b, "write it myself", { parent_id: root.id, assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  // 帰り先に人間しか書けない path の変更が入る(盤面の口を通して書く —— 基準どおりの値)
  const scratch = await tempDir("tidepool-scratch-");
  git(scratch, "clone", "--quiet", "--branch", `task/${root.id}`, b.ws.path, ".");
  commitWork(scratch, ".mcp.json", "{}\n");
  git(b.ws.path, "fetch", "--quiet", scratch, `task/${root.id}`);
  const advanced = git(b.ws.path, "rev-parse", "FETCH_HEAD");
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(`refs/heads/task/${root.id}`, advanced, () => git(b.ws.path, "update-ref", `refs/heads/task/${root.id}`, advanced));
  await startWork(b, h);
  git(path, "merge", "--no-edit", `board/task/${root.id}`);

  expect((await takeIn(b, h)).ok).toBe(true);
  expect(git(b.ws.path, "show", `task/${h.id}:.mcp.json`)).toBe("{}");
});

// ADR 0482 決定5・10: 人間担当の根のローカル着地の conflict は解き手を立てず、今どおり作業台が受ける
it("人間担当の根のローカル着地の merge が conflict しても、解き手を立てず作業台を開いて拒む", async () => {
  const b = await board("human-root-local-landing-conflict");
  const roots: Task[] = [];
  for (const title of ["first", "second"]) {
    const root = work(b, title, { assignee: HUMAN_ACTOR_ID });
    await startedWithCommit(b, root, "same.txt", `${title}\n`);
    expect((await complete(b, root)).ok).toBe(true);
    roots.push(root);
  }
  await localLanding(b).converge();
  const [first, second] = roots as [Task, Task];
  expect((await answerLocalMerge(b, openLocalMergeQuestions(b.db, first.id)[0]!.id)).status).toBe("done");

  await expect(answerLocalMerge(b, openLocalMergeQuestions(b.db, second.id)[0]!.id)).rejects.toThrow(
    `task/${second.id} does not merge cleanly into 'main'. The board opened the workbench at`,
  );
  expect(resolversOf(b.db, second.id)).toEqual([]);
});

// ADR 0418 決定1・2 / ADR 0401 決定4(#3646): 保護ブランチを動かした後・記録の前に死んだ根 A の着地の後に、人間担当の根 H が保護ブランチを
// 作業台へ merge して完了・着地しても、A の答え直しが刻むのは A 自身の着地の commit —— H の着地は保護ブランチの first-parent の列から A の着地を外さない
it.each([
  ["ff できる場合で", false],
  ["ff できない場合で", true],
])("A の着地が%s、着地の記録の前に死んだ後に H が保護ブランチを merge して着地しても、A の merge の答え直しは A 自身の着地の commit を local_merge_executed に刻む", async (_form, otherFirst) => {
  const b = await board("dead-landing-then-human-root");
  const h = work(b, "h", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h, "h.txt", "h\n");
  const others = otherFirst ? [await completedHumanRoot(b, "other")] : [];
  const a = await completedHumanRoot(b, "a");
  await localLanding(b).converge();
  const questionOf = (root: Task) => openLocalMergeQuestions(b.db, root.id)[0]!;
  for (const other of others) expect((await answerLocalMerge(b, questionOf(other).id)).status).toBe("done");
  const aQuestion = questionOf(a);
  // 死: 着地は保護ブランチを動かし、回答の記録は刻まれない
  const { landed } = mergeTaskToProtected(b.db, b.ws, a.id, { ...CLEAN_LANDING_INTAKE, workbenchBase: b.base });
  await startWork(b, h);
  git(path, "merge", "--no-edit", "board/main");
  expect((await complete(b, h)).ok).toBe(true);
  await localLanding(b).converge();
  expect((await answerLocalMerge(b, questionOf(h).id)).status).toBe("done");

  expect((await answerLocalMerge(b, aQuestion.id)).status).toBe("done");

  const executed = (root: Task) => listEventsOfKinds(b.db, ["local_merge_executed"]).filter((e) => e.task_id === root.id).map((e) => e.payload.sha);
  expect(executed(a)).toEqual([landed]);
  expect(executed(h)).toHaveLength(1);
  expect(executed(h)).not.toEqual(executed(a));
});

// ADR 0374 決定9 / ADR 0492 決定4: 下の done の task の内容は収束が運ぶ —— 届く前の完了は子の成果を落として帰るので拒む
it("下の done の子の内容が task/<H> に届く前の完了は拒まれ何も書かず、収束が運んだ後は通る", async () => {
  const b = await board("complete-before-delivery");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h);
  const { task, place } = await pickedAgentChild(b, h);
  commitWork(place.path, "child.txt", "child\n");
  completeAtGate(b.db, task, acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now(), true, undefined, undefined, true);
  const before = untouched(b, h);

  expect(await completeThroughHumanDoor(deps(b), h.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui")).toEqual(
    refused(`the work of task ${task.id} "child" under this task has not reached task/${h.id} yet — complete again in a moment.`),
  );
  expect(untouched(b, h)).toEqual(before);

  deliverMergeBacksNow(b.db, b.ws, b.clock.now(), b.base);
  // 届いた子の内容を作業台で merge してから(text C2a の拒否が `board/*` を引き直す)
  expect((await complete(b, h)).ok).toBe(false);
  git(path, "merge", "--no-edit", `board/task/${h.id}`);
  expect((await complete(b, h)).ok).toBe(true);
});

// ADR 0492 決定9: 内容の床は残り、配達を止めた question が開いている間の拒否は、待っている理由としてその question を名指す
it("配達を止めた question が開いている間の完了は、その question を名指して拒まれる", async () => {
  const b = await board("complete-under-delivery-stop");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);
  const { task, place } = await pickedAgentChild(b, h);
  commitWork(place.path, "child.txt", "child\n");
  completeAtGate(b.db, task, acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now(), true, undefined, undefined, true);
  failRefWrite(b.db, `refs/heads/task/${h.id}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  deliverMergeBacksNow(b.db, b.ws, b.clock.now(), b.base);
  const question = presentTask(b.db, h).delivery_stopped_by;

  expect(await completeThroughHumanDoor(deps(b), h.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui")).toEqual(
    refused(
      `the work of task ${task.id} "child" under this task has not reached task/${h.id}: the board stopped delivering to task/${h.id} on a failure of its own — ` +
        `answer question ${question} (\`retry\` or \`abandon\`), then complete again.`,
    ),
  );
});

// ADR 0427 決定3: 準備の比較の後に名前の場所の ref が壊れた窓 —— 完了と取り込みの同期区間は、素のエラーでなく ref を名指す拒否で返す
it.each<[verb: "complete" | "take in", which: string, form: string, broken: (ids: { parent: Task; child: Task; h: Task }) => Task, breaks: Break]>([
  ["complete", "人間の task 自身のブランチ", "ゴミの入った loose ref", ({ h }) => h, garbage],
  ["complete", "人間の task 自身のブランチ", "行き先の無い symref", ({ h }) => h, danglingSymref],
  ["take in", "人間の task 自身のブランチ", "行き先の無い symref", ({ h }) => h, danglingSymref],
  ["complete", "帰り先のブランチ", "ゴミの入った loose ref", ({ parent }) => parent, garbage],
  ["complete", "帰り先のブランチ", "packed-refs の壊れた行", ({ parent }) => parent, packedLine],
  ["complete", "帰り先のブランチ", "行き先の無い symref", ({ parent }) => parent, danglingSymref],
  ["complete", "届いた子のブランチ", "ゴミの入った loose ref", ({ child }) => child, garbage],
  ["take in", "帰り先のブランチ", "ゴミの入った loose ref", ({ parent }) => parent, garbage],
  ["take in", "帰り先のブランチ", "行き先の無い symref", ({ parent }) => parent, danglingSymref],
])("人間の作業の扉(%s)は、%sが壊れていれば(%s)、ref を名指して拒み、task・記録・`task/<H>` を変えず Quarantine も立てない", async (verb, _, _form, broken, breaks) => {
  const b = await board("human-door-unreadable-ref");
  const parent = work(b, "the owner");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID, parent_id: parent.id });
  await startedWithCommit(b, h);
  const child = await completedAgentChild(b, h, "child.txt", "child\n");
  const ref = `refs/heads/task/${broken({ parent, child, h }).id}`;
  const before = [getTask(b.db, h.id), listEvents(b.db, h.id), takenIn(b.db), git(b.ws.path, "rev-parse", `task/${h.id}`)];
  const repair = breaks(b.ws, ref);
  const caller = { actorId: HUMAN_ACTOR_ID, origin: "webui" } as const;
  const door = () =>
    verb === "complete"
      ? completeHumanWork(b.db, b.ws, getTask(b.db, h.id)!, b.base, caller, b.clock.now(), () => { throw new Error("must not finish"); })
      : takeInHumanWork(b.db, b.ws, getTask(b.db, h.id)!, b.base, caller, b.clock.now());

  let refusal: unknown;
  try {
    door();
  } catch (error) {
    refusal = error;
  }

  expect(refusal).toBeInstanceOf(DomainError);
  expect((refusal as Error).message).toMatch(/^git could not read /);
  expect((refusal as Error).message).toContain(ref);
  expect((refusal as Error).message).toContain(b.ws.path);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  repair();
  expect([getTask(b.db, h.id), listEvents(b.db, h.id), takenIn(b.db), git(b.ws.path, "rev-parse", `task/${h.id}`)]).toEqual(before);
});

// 系譜の読みは git に短い名前と範囲(`<保護ブランチ>..task/<id>`)を渡す —— それが名指す行き先の無い symref も、場所を添えて名指す
it("人間の作業の扉の段が短い名前の範囲で読んだタスクブランチも、行き先の無い symref なら ref を名指す拒否になる", async () => {
  const b = await board("human-door-dangling-range");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);
  danglingSymref(b.ws, `refs/heads/task/${h.id}`);

  const step = () => orHumanWorkRefusal(b.ws, () => branchMergeEffect(b.ws, "refs/heads/main", `task/${h.id}`));

  expect(step).toThrow(DomainError);
  expect(step).toThrow(`git could not read refs/heads/task/${h.id} in ${b.ws.path}`);
});

// ADR 0405: 人間の書いた指示の file の記録は `done` と同じ transaction —— ref を読めずに落ちれば、完了ごと巻き戻して拒む
it("人間の書いた指示の file を記録する間に ref が読めなくなれば、完了は ref を名指して拒まれ、task は done にならない", async () => {
  const b = await board("human-door-unreadable-at-record");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  await startedWithCommit(b, h);
  let repair = () => {};
  whenPrepared(b.db, "UPDATE tasks SET status = 'done', completion_report", () => {
    repair = garbage(b.ws, `refs/heads/task/${h.id}`);
  });

  const result = await completeThroughHumanDoor(deps(b), h.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui");

  expect(result).toEqual(refused(expect.stringMatching(new RegExp(`^git could not read .*refs/heads/task/${h.id}`, "s")) as unknown as string));
  expect(getTask(b.db, h.id)!.status).toBe("todo");
  expect(kinds(b.db, h.id)).not.toContain("completion_reported");
  repair();
  expect((await completeThroughHumanDoor(deps(b), h.id, HUMAN_WORK_COMPLETION, () => b.clock.now(), "webui")).ok).toBe(true);
});

// ADR 0405 決定3(a): 取り込みは書き終えている —— 記録だけが落ちたのに「読めなかった」とだけ返せば、人間は何も起きなかったと読む
it("take_in_work が取り込んだ後、指示の file を記録する間に ref が読めなくなれば、取り込んだことと、ref を名指して記録できなかったことを返し、直した後の完了が通る", async () => {
  const b = await board("take-in-unreadable-at-record");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const path = await startedWithCommit(b, h, "CLAUDE.md", "Follow the house rules.\n");
  const tip = git(path, "rev-parse", "HEAD");
  let repair: (() => void) | undefined;
  const now = () => {
    if (takenIn(b.db).length > 0) repair ??= garbage(b.ws, `refs/heads/task/${h.id}`);
    return b.clock.now();
  };

  const result = await takeInWorkThroughHumanDoor(deps(b), h.id, now, "webui");

  expect(result).toEqual({
    ok: true,
    value: { message: expect.stringMatching(new RegExp(`^took ${tip} in as .*could not record .*git could not read .*refs/heads/task/${h.id}`, "s")) },
  });
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeUndefined();
  repair!();
  expect((await complete(b, h)).ok).toBe(true);
});
