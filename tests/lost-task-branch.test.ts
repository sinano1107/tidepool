import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, keptWorktreeRef, latestEventOfTask, listEvents, listEventsOfKinds, type TaskScopedPayload } from "../src/events.js";
import { completeThroughHumanDoor, quarantineChecks, startWorkThroughHumanDoor, submitAnswer, takeInWorkThroughHumanDoor } from "../src/human-verbs.js";
import { blockingRootOf, contentLeftBehindLocally, createLanding, type Landing, landingInWorkspaceRefusal, landingState, prInFlightRefusal, registerLocalMergeQuestion, registerPrPromotionFailureQuestion, settledByObservation, taskIdsAwaitingLandingInWorkspace } from "../src/landing.js";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { countUnsettledTasksReferencing, editTask, fillEmptyWorkspace, getTask, listBoard, listChildren, liveCatchUpWorkbench, pickupTask, placeInAnotherWorkspace, presentTask, type RegisterTaskInput, recordPrOpened, registerTask, type Task, taskBranchLostInForce, whyNoReturnDestination } from "../src/tasks.js";
import { queueReturnHandler, spawnFailureHandler } from "../src/watchdog.js";
import { workbenchPath } from "../src/workbench.js";
import { acceptWorkerTip, boardRefWriter, dropWorkspaceState, excludeWorkspaceProjectSettings, quarantineWorkspace, RefsMovedError, releaseWorkspace, removeReleasedTaskCheckoutsOn, resolveTaskBranchLineage, stampTaskRecord, type WorkspaceConfig } from "../src/workspace.js";
import { FakeClock, FakeGitHubClient, FakeWorkerArea, fakeContainers, noRetrospectiveCalls, ScriptedWorker, unusedLanding } from "./fakes.js";
import { commitWork, completeAsEarlierVersion, completeAtGate, completeOnTaskBranch, decomposeTaskViaWorker, deliverMergeBacksNow, dropBoardBeforeFold, failEventInsert, failRefWrite, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, HUMAN_WORK_COMPLETION, headRepoRecord, leaveBaseline, makeLandingWorkspace, makeWorkspace, pickUpInterviewRoot, prepareAtPickup, quarantineQuestion, recordTaskBranchCreated, restedInterviewRoom, SETUP_REF_WRITE, settleReviews, WORKER_SPAWNED } from "./harness.js";
import { failureQuestionOf, heldEvents, keptQuestions, keptEvents as keptWorkEvents, leaveUntreeablePath, loseTaskBranch, releaseStoppedBefore } from "./kept-work-fixture.js";
import { attachUnsettledChild, catchUpConflictRoot, commitThroughTaskCheckout, completeThroughTaskCheckout, convergeOn, failPrepareOnce, fellMergeBackResolver, finish, landingWork, openBoard, promotionFailures } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";
import { openReceiver, receivingLanding } from "./workbench-fixture.js";

// 失われたタスクブランチを系譜が記録で読む(ADR 0375 決定1・2、ADR 0380 決定1・3、spec #3273 group H、#3297)。domain 層の釘(ADR 0107)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** git の呼び出しの引数の記録 —— 失われた `task/<id>` を git で読む経路が無いことの釘(ADR 0407 決定1)。既定は素通し。 */
const gitCalls = vi.hoisted(() => [] as string[][]);
const afterGit = vi.hoisted(() => ({ run: undefined as ((cwd: string, args: string[]) => void) | undefined }));
vi.mock("../src/git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/git.js")>();
  return {
    ...actual,
    git: (cwd: string, ...args: string[]) => {
      gitCalls.push(args);
      const result = actual.git(cwd, ...args);
      afterGit.run?.(cwd, args);
      return result;
    },
    // ADR 0409 決定2: 手元の object の読みは stderr を取る runner を通る
    gitReporting: (...call: Parameters<typeof actual.gitReporting>) => {
      gitCalls.push(call[1]);
      return actual.gitReporting(...call);
    },
    // The baseline comparison lists the refs through this runner.
    everyRef: (...call: Parameters<typeof actual.everyRef>) => {
      const result = actual.everyRef(...call);
      afterGit.run?.(call[0], ["for-each-ref", call[1] ?? ""]);
      return result;
    },
    // The fixing-time comparison also asks for the objects of the refs.
    refsWithObjectsUnder: (...call: Parameters<typeof actual.refsWithObjectsUnder>) => {
      const result = actual.refsWithObjectsUnder(...call);
      afterGit.run?.(call[0], ["show-ref"]);
      return result;
    },
  };
});
/** `run` の間に、`taskIds` のどれかの `task/<id>` を名指した git の呼び出し。 */
async function gitReadsOf<T>(taskIds: string[], run: () => T | Promise<T>): Promise<{ result: T; reads: string[][] }> {
  gitCalls.length = 0;
  const result = await run();
  return { result, reads: gitCalls.filter((args) => args.some((arg) => taskIds.some((id) => arg.includes(`task/${id}`)))) };
}

const GIVE_UP = "give up the lost refs and restore the baseline";

type Board = { db: Db; clock: FakeClock; ws: WorkspaceConfig; base: string };

async function board(name: string): Promise<Board> {
  return { db: openDb(":memory:"), clock: new FakeClock(), ws: await makeWorkspace(name), base: await tempDir("tidepool-task-checkouts-") };
}

/** Inject a change after a real Git operation returns, once per test. */
function afterGitOperation(matches: (cwd: string, args: string[]) => boolean, run: () => void): void {
  afterGit.run = (cwd, args) => {
    if (!matches(cwd, args)) return;
    afterGit.run = undefined;
    run();
  };
  onTestFinished(() => { afterGit.run = undefined; });
}

/** After the baseline comparison has listed the refs of `path`, before anything reads the copy source. */
function afterBaselineComparison(path: string, run: () => void): void {
  afterGitOperation((cwd, args) => cwd === path && args[0] === "for-each-ref" && args[1]!.includes("symref="), run);
}

/** After the copy source is compared with the baseline and the checkout or workbench under `base` is initialised, before it fetches the source. */
function beforeCopyFetch(base: string, run: () => void): void {
  const root = realpathSync(base);
  afterGitOperation((cwd, args) => cwd.startsWith(`${root}/`) && args[0] === "init", run);
}

/** After the task checkout or workbench is populated, between baseline comparison and fixing. */
function afterTaskCopy(b: Board, run: () => void): void {
  const base = realpathSync(b.base);
  afterGitOperation((cwd, args) => cwd.startsWith(`${base}/`) && args[0] === "read-tree" && args.at(-1) === "HEAD", run);
}

/** When fixing has checked every candidate and started writing ancestors. */
function afterAncestorRefWrite(b: Board, ancestor: Task, run: () => void): void {
  const ref = `refs/heads/task/${ancestor.id}`;
  afterGitOperation((cwd, args) => cwd === b.ws.path && args[0] === "update-ref" && args.includes(ref), run);
}

function work(b: Board, title: string, extra: Partial<RegisterTaskInput> = {}): Task {
  const workspace = extra.parent_id ? undefined : b.ws.name;
  return registerTask(b.db, { type: "work", title, purpose: "why", completion_criteria: "done", workspace, ...extra }, b.clock.now(), ...HUMAN_WEBUI);
}

/** 盤面の pickup の準備(系譜の帰り先から fork、未着手の祖先も固定 —— ADR 0372 決定3)。 */
const pickUp = (b: Board, task: Task) => prepareAtPickup(b.db, b.ws, task, { now: b.clock.now(), workspacesBaseDir: b.base, defaultWorkspaceName: b.ws.name });

/** 盤面の経路で拾い(系譜の帰り先から fork、未着手の祖先も固定 —— ADR 0372 決定3)、`file` があれば commit し、完了して後始末と、それが突く
 *  収束の書く先の pass の merge back まで通す(ADR 0492 決定4)。 */
async function completeThrough(b: Board, task: Task, file?: string, settle = true, deliver = true): Promise<Task> {
  const place = await pickUp(b, task);
  if (file !== undefined) commitWork(place.path, file, `${file}\n`);
  completeAtGate(b.db, getTask(b.db, task.id)!, acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  if (settle) settleReviews(b.db, b.clock.now());
  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now(), true, undefined, undefined, true);
  if (deliver) deliverMergeBacksNow(b.db, b.ws, b.clock.now(), b.base);
  return getTask(b.db, task.id)!;
}

/** 盤面の経路で拾って `file` を commit し、完了するが merge back はまだ届けない(完了の後始末の前)。 */
async function completeUndelivered(b: Board, task: Task, file: string): Promise<Task> {
  const place = await pickUp(b, task);
  commitWork(place.path, file, `${file}\n`);
  completeAtGate(b.db, getTask(b.db, task.id)!, acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  settleReviews(b.db, b.clock.now());
  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now());
  return getTask(b.db, task.id)!;
}

/** 盤面の経路で拾い、`file` を commit して、完了せずに解放する —— 未決着の task が `task/<id>` に成果を持つ。 */
async function commitThrough(b: Board, task: Task, file: string): Promise<Task> {
  const place = await pickUp(b, task);
  commitWork(place.path, file, `${file}\n`);
  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now());
  return getTask(b.db, task.id)!;
}

/** 人間が `task/<id>` を消し、届かなくなった commit を gc で失わせ、workspace の Quarantine に give-up で答える。 */
async function giveUp(b: Board, ...taskIds: string[]) {
  return giveUpAfter(b, () => {}, ...taskIds);
}

/** `giveUp` の、gc の後(失われた object は戻らない)・回答の前に `incident` で別の ref も動かす形。 */
async function giveUpAfter(b: Board, incident: () => void, ...taskIds: string[]) {
  for (const id of taskIds) git(b.ws.path, "update-ref", "-d", `refs/heads/task/${id}`);
  git(b.ws.path, "reflog", "expire", "--expire=now", "--all");
  git(b.ws.path, "gc", "--quiet", "--prune=now");
  incident();
  quarantineWorkspace(b.db, b.ws.name, new Error("a human deleted task branches"), b.clock.now());
  return answerQuarantine(b, GIVE_UP);
}

/** 開いている workspace の Quarantine に `option` で答える(回答の verb と、その検査)。 */
function answerQuarantine(b: Board, option: string) {
  return submitAnswer(
    { db: b.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: b.db, clock: b.clock, workspace: b.ws, workspacesDir: b.base }) },
    quarantineQuestion(b.db, "workspace", b.ws.name)!,
    [option],
    undefined,
    () => b.clock.now(),
    "webui",
  );
}

const lostEvents = (db: Db) => listEventsOfKinds(db, ["task_branch_lost"]).map(({ task_id, payload }) => ({ task_id, payload }));

it("give-up は tip の object が無い `task/<id>` ごとに失われた sha つきの `task_branch_lost` を status を問わず残し、merge back が届いていた子は書き戻されて event を持たない(ADR 0375 決定1、pin H3)", async () => {
  const b = await board("lost-branch-events");
  const parent = work(b, "parent");
  const child = await completeThrough(b, work(b, "child", { parent_id: parent.id, review_flag: true }), "child.txt", false);
  const childTip = git(b.ws.path, "rev-parse", `task/${child.id}`);
  const reviews = () => listChildren(b.db, child.id).map(({ id, type, status }) => ({ id, type, status }));
  const reviewsBefore = reviews();
  expect(reviewsBefore).toEqual([expect.objectContaining({ type: "review", status: "todo" })]);
  const doneRoot = await completeThrough(b, work(b, "done root"), "done.txt", false);
  const doneTip = git(b.ws.path, "rev-parse", `task/${doneRoot.id}`);
  const unsettled = await commitThrough(b, work(b, "unsettled"), "unsettled.txt");
  const unsettledTip = git(b.ws.path, "rev-parse", `task/${unsettled.id}`);

  await giveUp(b, child.id, doneRoot.id, unsettled.id);

  expect(git(b.ws.path, "rev-parse", `task/${child.id}`)).toBe(childTip);
  expect(reviews()).toEqual(reviewsBefore);
  expect(whyNoReturnDestination(b.db, child.id)).toBeUndefined();
  expect(lostEvents(b.db)).toHaveLength(2);
  expect(lostEvents(b.db)).toEqual(expect.arrayContaining([
    { task_id: doneRoot.id, payload: { kind: "task_branch_lost", sha: doneTip } },
    { task_id: unsettled.id, payload: { kind: "task_branch_lost", sha: unsettledTip } },
  ]));
});

/** `seedThroughBoard` で組む盤面 —— 基準の行を先に撮る(行の無い名前の受理は比べず、失われた ref も数えない)。 */
async function seededBoard(name: string): Promise<Board> {
  const b = await board(name);
  await leaveBaseline(b.db, b.ws);
  return b;
}

/** setup のみ: 盤面の口で `task/<id>` を `sha` に書き(基準に入る)、列を埋めて `task_branch_created` を残す。 */
function seedThroughBoard(b: Board, taskId: string, sha: string): void {
  const ref = `refs/heads/task/${taskId}`;
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, sha, () => git(b.ws.path, "update-ref", ref, sha));
  fillEmptyWorkspace(b.db, taskId, b.ws.name);
  recordTaskBranchCreated(b.db, taskId, sha, b.ws.name);
}

/** The stored baseline rows of the named place, as written. */
const baselineRows = (db: Db, name: string) => db.prepare("SELECT ref_snapshot FROM workspace_state WHERE name = ?").pluck().get(name) as string;

const lineageOf = (b: Board, task: Task) => resolveTaskBranchLineage(b.db, b.ws, getTask(b.db, task.id)!, () => b.clock.now());
const accepted = (b: Board) => quarantineQuestion(b.db, "workspace", b.ws.name) === undefined;
const NO_RETURN = { branch: undefined, outlivedForkSource: false, noReturn: true };

it("done の親のブランチが失われ子のブランチが残る: 編集のあった親は死んで子は帰り先なし —— 受理は生の git のエラーで落ちない(ADR 0380 決定1・3、pin H7)", async () => {
  const b = await board("lost-parent-dead");
  const parent = work(b, "parent");
  const child = await completeThrough(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  await completeThrough(b, parent, "parent.txt");

  await giveUp(b, parent.id);

  expect(accepted(b)).toBe(true);
  expect(lineageOf(b, child)).toEqual(NO_RETURN);
});

it("done の親のブランチが失われ子のブランチが残る: 編集の無い親(失われた sha = 作成時の sha)は透明で、子は次の数える祖先へ帰り、レビューも残る(ADR 0380 決定1・3、pin H7・H9)", async () => {
  const b = await seededBoard("lost-parent-transparent");
  const grandparent = work(b, "grandparent");
  const parent = work(b, "parent", { parent_id: grandparent.id });
  const child = work(b, "child", { parent_id: parent.id });
  const main = git(b.ws.path, "rev-parse", "main");
  seedThroughBoard(b, grandparent.id, main);
  seedThroughBoard(b, parent.id, git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "only on the parent's branch"));
  seedThroughBoard(b, child.id, main);
  completeOnTaskBranch(b.db, child, "worker", b.clock.now());
  completeOnTaskBranch(b.db, getTask(b.db, parent.id)!, "worker", b.clock.now());
  const review = humanTask(b, { type: "review", title: "child's review", parent_id: child.id });

  await giveUp(b, parent.id);

  expect(accepted(b)).toBe(true);
  expect(lineageOf(b, child)).toEqual({ branch: `task/${grandparent.id}`, outlivedForkSource: false });
  expect(statusOf(b, review)).toBe("todo");
});

/** 生きている根 R(自分の commit を持つ)→ 死ぬ D → 無事な M → C。C と M は完了して merge back が届き、D は自分の commit を積んで完了したが R へは届いていない。
 *  D のブランチを失わせて give-up で答えた盤面。 */
async function deadTaskUnderLivingRoot(name: string, beforeGiveUp?: (b: Board, child: Task) => void) {
  const b = await board(name);
  const root = await commitThrough(b, work(b, "living root"), "root.txt");
  const dead = work(b, "dead", { parent_id: root.id });
  const healthy = work(b, "healthy", { parent_id: dead.id });
  const child = await completeThrough(b, work(b, "child", { parent_id: healthy.id }), "child.txt");
  await completeThrough(b, healthy, "healthy.txt");
  const place = await pickUp(b, dead);
  commitWork(place.path, "dead.txt", "dead\n");
  completeOnTaskBranch(b.db, getTask(b.db, dead.id)!, "worker", b.clock.now());
  releaseWorkspace(b.db, place, getTask(b.db, dead.id)!, b.clock.now());
  completeOnTaskBranch(b.db, getTask(b.db, root.id)!, "worker", b.clock.now());
  beforeGiveUp?.(b, child);
  await giveUp(b, dead.id);
  return { b, root, dead, healthy: getTask(b.db, healthy.id)!, child };
}

it("死んだ祖先を数える task は、間に無事な祖先を挟んでも帰り先なしで、着地の根でも着地を待つ完了タスクでもなく、着地の状態も記録も持たず、生きている根の積み残しにも数えない(ADR 0380 決定3、spec #3273 group H、pin H9・H14)", async () => {
  const { b, root, healthy, child } = await deadTaskUnderLivingRoot("dead-ancestor-no-return");

  expect(accepted(b)).toBe(true);
  for (const task of [healthy, child]) {
    expect(lineageOf(b, task)).toEqual(NO_RETURN);
    expect(landingState(b.db, getTask(b.db, task.id)!)).toBeNull();
    expect(taskBranchLostInForce(b.db, task.id)).toBeUndefined();
  }
  expect(taskIdsAwaitingLandingInWorkspace(b.db, () => b.ws, b.ws.name)).toEqual([root.id]);
  expect(contentLeftBehindLocally(b.db, b.ws, root.id, `task/${root.id}`, "board")).toEqual([]);
});

it("透明か死んだかは失われた時点の記録で決まる —— 失われた後に生きている根が着地しても、死んだ task は死んだまま(ADR 0380 決定1 Status 追記、ADR 0375 決定6、#3297)", async () => {
  const { b, root, healthy, child } = await deadTaskUnderLivingRoot("dead-ancestor-root-lands-later");

  appendEvent(b.db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: "0".repeat(40) }, at: b.clock.now() });

  for (const task of [healthy, child]) expect(lineageOf(b, task)).toEqual(NO_RETURN);
});

/** 帰り先なしの `child` の下に、give-up の前に別の workspace に固定された未着手の子孫を置く。 */
function elsewhereUnder(b: Board, child: Task): void {
  const elsewhere = work(b, "elsewhere", { parent_id: child.id });
  fillEmptyWorkspace(b.db, elsewhere.id, "elsewhere");
}
const titled = (b: Board, title: string) => b.db.prepare("SELECT id FROM tasks WHERE title = ?").pluck().get(title) as string;

it("別の workspace に固定された子孫は死んだ祖先を数えず、倒されない(ADR 0372 決定4、ADR 0380 決定2、pin H9)", async () => {
  const { b } = await deadTaskUnderLivingRoot("dead-ancestor-other-workspace", elsewhereUnder);
  const elsewhere = getTask(b.db, titled(b, "elsewhere"))!;

  expect(resolveTaskBranchLineage(b.db, { ...b.ws, name: "elsewhere" }, elsewhere, () => b.clock.now())).toEqual({ branch: undefined, outlivedForkSource: false });
  expect(elsewhere.status).toBe("todo");
});

it("登録の床は親の系譜で問い、列が空の子は導出で読む(ADR 0380 決定5、pin H9・H15)", async () => {
  const { b, dead, healthy } = await deadTaskUnderLivingRoot("dead-ancestor-floor", elsewhereUnder);
  const elsewhere = titled(b, "elsewhere");
  const refusal = `no work task grows here: the work of "dead" (${dead.id}) was lost with its task branch`;

  expect(whyNoReturnDestination(b.db, elsewhere)).toBeUndefined();
  expect(humanTask(b, { type: "work", title: "stays elsewhere", parent_id: elsewhere }).status).toBe("todo");
  expect(getTask(b.db, healthy.id)!.workspace).toBe(b.ws.name);
  expect(() => humanTask(b, { type: "work", title: "empty column", parent_id: healthy.id })).toThrow(refusal);
});

it("a no-return lineage refuses the agent placement approval but allows a human placement", async () => {
  const { b, dead } = await deadTaskUnderLivingRoot("dead-ancestor-decompose");
  const at = b.clock.now();
  const rca = registerTask(b.db, {
    type: "review", title: "RCA", purpose: "p", completion_criteria: "c",
    parent_id: dead.id, opened_on_event_ids: [latestEventOfTask(b.db, dead.id, "task_branch_lost")!.id],
  }, at, BOARD_ACTOR_ID, "board");
  const edit = { title: "edit elsewhere", purpose: "p", completion_criteria: "c" };

  expect(() => decomposeTaskViaWorker(b.db, rca, {
    reason: "split", children: [{ ...edit, place_in_workspace: "elsewhere" }],
  }, "deckhand", at)).toThrow(`no question task grows here: the work of "dead" (${dead.id}) was lost with its task branch`);
  expect(listChildren(b.db, rca.id)).toEqual([]);
  expect(listEvents(b.db, rca.id).some(({ kind }) => kind === "decision_logged")).toBe(false);

  expect(placeInAnotherWorkspace(b.db, rca, { reason: "split", root: { ...edit, workspace: "elsewhere" } }, at, "webui"))
    .toMatchObject({ parent_id: null, origin_task_id: rca.id, workspace: "elsewhere" });
});

it("give-up は人間の値で残る done の子の失われたブランチを keep-around へ移して消し、merge back の数え直しは帰り先へ運ばない(ADR 0380 決定3、ADR 0392 決定1)", async () => {
  const b = await board("lost-child-moved");
  const parent = await commitThrough(b, work(b, "parent"), "parent.txt");
  const child = work(b, "child", { parent_id: parent.id });
  const place = await pickUp(b, child);
  commitWork(place.path, "child.txt", "child\n");
  completeAtGate(b.db, getTask(b.db, child.id)!, acceptWorkerTip(b.db, place, child.id, b.clock.now(), "completion_gate").tip, b.clock.now());
  // merge back は届いていない
  releaseWorkspace(b.db, place, getTask(b.db, child.id)!, b.clock.now());
  const parentTip = git(b.ws.path, "rev-parse", `task/${parent.id}`);
  // 人間が ref を、同じ内容を持つ別の commit へ動かした —— 運べば帰り先が動く
  const moved = git(b.ws.path, "commit-tree", `task/${child.id}^{tree}`, "-p", "main", "-m", "a human moved the lost ref here");
  git(b.ws.path, "update-ref", `refs/heads/task/${child.id}`, moved);

  await giveUp(b);

  expect(accepted(b)).toBe(true);
  expect(taskBranchLostInForce(b.db, child.id)).toBeDefined();
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${child.id}`)).toBe("");
  expect(git(b.ws.path, "rev-parse", `refs/keep-around/${moved}`)).toBe(moved);
  expect(git(b.ws.path, "rev-parse", `task/${parent.id}`)).toBe(parentTip);
});

it("死んだ task に残るレビュー(RCA)は保護ブランチを読み、失われた ref が人間の値で残っていても git で読まない(ADR 0380 決定3、pin H16)", async () => {
  const b = await board("dead-task-review");
  const dead = await completeThrough(b, work(b, "dead"), "dead.txt");
  const review = registerTask(b.db, { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: dead.id }, b.clock.now(), BOARD_ACTOR_ID, "board");
  // 人間が失われた ref を別の commit へ動かした —— give-up はその値を keep-around へ移して ref を消す(ADR 0392 決定1)
  git(b.ws.path, "update-ref", `refs/heads/task/${dead.id}`, git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "a human moved the lost ref here"));

  await giveUp(b);

  expect(taskBranchLostInForce(b.db, dead.id)).toBeDefined();
  expect(lineageOf(b, review)).toEqual({ branch: undefined, outlivedForkSource: false });
});

/** 根 R の下に、編集のあった done の D と、その子 C(ブランチが残る)。R の記録 `kind` は D の完了の `after` に刻む。D に人間登録の review 子を
 *  付け、D のブランチを失わせて give-up で答える。C の系譜と、D の review の status を返す。 */
async function lostUnderRootRecord(name: string, record: TaskScopedPayload, after: boolean, holder: "root" | "self" = "root") {
  const b = await seededBoard(name);
  const root = work(b, "root");
  const dead = work(b, "lost", { parent_id: root.id });
  const child = work(b, "child", { parent_id: dead.id });
  const main = git(b.ws.path, "rev-parse", "main");
  seedThroughBoard(b, root.id, main);
  seedThroughBoard(b, dead.id, main);
  const ref = `refs/heads/task/${dead.id}`;
  const edited = git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "edited");
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, edited, () => git(b.ws.path, "update-ref", ref, edited));
  seedThroughBoard(b, child.id, main);
  const landed = () => appendEvent(b.db, { taskId: holder === "root" ? root.id : dead.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: record, at: b.clock.now() });
  completeOnTaskBranch(b.db, child, "worker", b.clock.now());
  if (!after) landed();
  completeOnTaskBranch(b.db, getTask(b.db, dead.id)!, "worker", b.clock.now());
  if (after) landed();
  completeOnTaskBranch(b.db, getTask(b.db, root.id)!, "worker", b.clock.now());
  const review = humanTask(b, { type: "review", title: "review", parent_id: dead.id });
  await giveUp(b, dead.id);
  return { lineage: lineageOf(b, child), review: statusOf(b, review) };
}

const REACHED: TaskScopedPayload[] = [
  { kind: "local_merge_executed", sha: "0".repeat(40) },
  { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: "0".repeat(40) },
];
// ADR 0434 決定1: PR の merge の記録は、merge の後に根へ merge back した内容が届いたことを言わない
const NOT_REACHED: TaskScopedPayload[] = [
  { kind: "nothing_to_land", base: "main", landed_tip: "0".repeat(40) },
  { kind: "pr_close_observed", pr_number: 1 },
  { kind: "pr_merged", pr_number: 1, head: "0".repeat(40) },
  { kind: "pr_merge_observed", pr_number: 1, head: "0".repeat(40) },
];

it.each(REACHED)("数える祖先が完了の後に `$kind` を持てば、編集のあった失われた task は透明 —— 子は保護ブランチへ帰り、レビューは残る(ADR 0380 決定1、pin H12)", async (record) => {
  // ADR 0508 決定4: 記録の sha は名前の場所に無いので、読みはそれを引けなかった着地した tip として返す
  const missingTips = [{ taskId: expect.any(String), tip: "0".repeat(40) }];
  expect(await lostUnderRootRecord(`landed-${record.kind}`, record, true)).toEqual({ lineage: { branch: undefined, outlivedForkSource: false, missingTips }, review: "todo" });
});

it.each(NOT_REACHED)("`$kind` は保護ブランチに届いた記録に数えない —— 編集のあった失われた task は死んで、子は帰り先なし、レビューは倒れる(spec #3273 group H / ADR 0434 決定1)", async (record) => {
  expect(await lostUnderRootRecord(`not-landed-${record.kind}`, record, true)).toEqual({ lineage: NO_RETURN, review: "cancelled" });
});

it("失われた task 自身が完了の後に保護ブランチに届いた記録を持てば透明(ADR 0380 決定1、pin H12)", async () => {
  expect(await lostUnderRootRecord("landed-self", REACHED[0]!, true, "self")).toEqual({ lineage: { branch: undefined, outlivedForkSource: false }, review: "todo" });
});

it("完了の前の着地の記録では透明にならない(ADR 0380 決定1、pin H12)", async () => {
  expect(await lostUnderRootRecord("landed-before-completion", REACHED[1]!, false)).toEqual({ lineage: NO_RETURN, review: "cancelled" });
});

it("`task_branch_created` が作成時の sha を持たないブランチは、失われた sha と比べず編集があった側に数える(ADR 0375 決定2、pin H4)", async () => {
  const b = await seededBoard("created-without-sha");
  const parent = work(b, "parent");
  const child = work(b, "child", { parent_id: parent.id });
  const main = git(b.ws.path, "rev-parse", "main");
  const lost = git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "only on the parent's branch");
  const ref = `refs/heads/task/${parent.id}`;
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, lost, () => git(b.ws.path, "update-ref", ref, lost));
  fillEmptyWorkspace(b.db, parent.id, b.ws.name);
  // この event の実装の前に作られたブランチの記録 —— sha を持たない
  appendEvent(b.db, { taskId: parent.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_created", workspace: b.ws.name } as TaskScopedPayload, at: b.clock.now() });
  seedThroughBoard(b, child.id, main);
  completeOnTaskBranch(b.db, child, "worker", b.clock.now());
  completeOnTaskBranch(b.db, getTask(b.db, parent.id)!, "worker", b.clock.now());

  await giveUp(b, parent.id);

  expect(lineageOf(b, child)).toEqual(NO_RETURN);
});

it("未決着の親のブランチが失われ done の子のブランチが残る: 子の merge back は飛ばされて届かないまま、pickup が親を作り直すと帰り先が戻り、作り直した後に完了した親は死んだに数えない(spec #3273 group H、pin H7・H8)", async () => {
  const b = await board("lost-parent-unsettled");
  const parent = work(b, "parent");
  const child = await completeThrough(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  await commitThrough(b, parent, "parent.txt");

  await giveUp(b, parent.id);

  expect(accepted(b)).toBe(true);
  expect(lineageOf(b, child)).toEqual(NO_RETURN);
  await completeThrough(b, parent, "again.txt");
  expect(whyNoReturnDestination(b.db, parent.id)).toBeUndefined();
  expect(lineageOf(b, child).branch).toBe(`task/${parent.id}`);
  expect(lineageOf(b, work(b, "later child", { parent_id: parent.id }))).toEqual({ branch: `task/${parent.id}`, outlivedForkSource: false });
});

it("pickup の固定は、失われた event が効いている未決着の祖先をタスクブランチを持たないと読んで作り直し、workspace の Edit の凍結は前の `task_branch_created` で効いたまま(ADR 0372 決定3・5、spec #3273 group H)", async () => {
  const b = await board("lost-ancestor-refixed");
  // 親は拾われず、最初の子の pickup の固定だけがブランチを作った —— 凍結を効かせるのは `task_branch_created` だけ
  const parent = work(b, "parent");
  const first = await completeThrough(b, work(b, "first child", { parent_id: parent.id }), "first.txt");
  await giveUp(b, parent.id, first.id);
  expect(taskBranchLostInForce(b.db, parent.id)).toBeDefined();
  expect(() => editTask(b.db, getTask(b.db, parent.id)!, { workspace: "elsewhere" }, b.clock.now(), "webui")).toThrow(/has a task branch keeps its workspace/);

  const child = await commitThrough(b, work(b, "child", { parent_id: parent.id }), "child.txt");

  expect(taskBranchLostInForce(b.db, parent.id)).toBeUndefined();
  expect(lineageOf(b, child).branch).toBe(`task/${parent.id}`);
  expect(git(b.ws.path, "rev-parse", `task/${child.id}^`)).toBe(git(b.ws.path, "rev-parse", `task/${parent.id}`));
});

/** 親 P の下の子 C が完了したが merge back は届いておらず、その後 P が自分の commit を積んだ(`parentDone` なら完了もした)。P のブランチを
 *  失わせて give-up で答えた盤面。 */
async function lostParentOverUndeliveredChild(name: string, parentDone: boolean) {
  const b = await board(name);
  const parent = work(b, "parent");
  const child = await completeUndelivered(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  const childTip = git(b.ws.path, "rev-parse", `task/${child.id}`);
  if (parentDone) await completeThrough(b, parent, "parent.txt");
  else await commitThrough(b, parent, "parent.txt");
  await giveUp(b, parent.id);
  return { b, parent, child, childTip };
}

/** 次の workspace の Quarantine の受理(`repaired by hand`)—— 届いていない merge back をやり直す。 */
function answerRepairedByHand(b: Board) {
  quarantineWorkspace(b.db, b.ws.name, new Error("look again"), b.clock.now());
  return answerQuarantine(b, "repaired by hand");
}

const isAncestor = (b: Board, ancestor: string, of: string) => {
  try {
    git(b.ws.path, "merge-base", "--is-ancestor", ancestor, of);
    return true;
  } catch {
    return false;
  }
};

it("死んだ done の親の下で merge back が届いていなかった子は、受理の数え直しで飛ばされて運ばれず、生の git のエラーにならない(ADR 0380 決定3、pin H7・H9)", async () => {
  const { b, parent, child, childTip } = await lostParentOverUndeliveredChild("dead-parent-undelivered-child", true);

  expect(accepted(b)).toBe(true);
  expect(lineageOf(b, child)).toEqual(NO_RETURN);
  expect(git(b.ws.path, "rev-parse", `task/${child.id}`)).toBe(childTip);
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${parent.id}`)).toBe("");
});

it("未決着の親のブランチが失われ、merge back が届いていなかった子は飛ばされて届かないまま —— pickup が親を作り直した後の受理が運ぶ(spec #3273 group H、pin H7)", async () => {
  const { b, parent, child, childTip } = await lostParentOverUndeliveredChild("unsettled-parent-undelivered-child", false);

  expect(accepted(b)).toBe(true);
  expect(lineageOf(b, child)).toEqual(NO_RETURN);
  expect(git(b.ws.path, "rev-parse", `task/${child.id}`)).toBe(childTip);

  await commitThrough(b, parent, "again.txt");
  expect(isAncestor(b, childTip, `task/${parent.id}`)).toBe(false);
  await answerRepairedByHand(b);

  expect(accepted(b)).toBe(true);
  expect(isAncestor(b, childTip, `task/${parent.id}`)).toBe(true);
});

it("帰り先なしの task は閉じた根に塞がれた子と読まない —— 失われた ref が人間の値で残っていても git で辿らない(ADR 0380 決定3、spec #3273 group H)", async () => {
  const b = await board("no-return-not-closed-root");
  const root = await commitThrough(b, work(b, "root"), "root.txt");
  const dead = work(b, "dead", { parent_id: root.id });
  const child = await completeThrough(b, work(b, "child", { parent_id: dead.id }), "child.txt");
  await completeUndelivered(b, dead, "dead.txt");
  completeOnTaskBranch(b.db, getTask(b.db, root.id)!, "worker", b.clock.now());
  appendEvent(b.db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_close_observed", pr_number: 1 }, at: b.clock.now() });
  // 人間が失われる ref を、同じ内容を持つ別の commit へ動かした —— git で辿れば根の閉じた PR に行き着く
  const ref = `refs/heads/task/${dead.id}`;
  git(b.ws.path, "update-ref", ref, git(b.ws.path, "commit-tree", `${ref}^{tree}`, "-p", `task/${root.id}`, "-m", "a human moved the lost ref here"));

  await giveUp(b);

  expect(taskBranchLostInForce(b.db, dead.id)).toBeDefined();
  expect(blockingRootOf(b.db, () => b.ws)(getTask(b.db, child.id)!)).toBeNull();
});

const doorDeps = (b: Board) => ({ db: b.db, pollNow: () => {}, workspace: b.ws, workspacesDir: b.base });

it("失われた event が効いている H の取り込みと完了は `start_work` を案内して拒み、何も書かない —— `start_work` がブランチを作り直す(spec #3273 group H、pin C21)", async () => {
  const b = await board("lost-human-work");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const at = () => b.clock.now();
  await startWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui");
  commitWork(realpathSync(workbenchPath(b.base, { task: h.id })), "mine.txt", "mine\n");
  expect((await takeInWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")).ok).toBe(true);
  await giveUp(b, h.id);
  const before = listEvents(b.db, h.id).length;

  for (const [verb, result] of [
    ["take in", await takeInWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")],
    ["complete", await completeThroughHumanDoor(doorDeps(b), h.id, HUMAN_WORK_COMPLETION, at, "webui")],
  ] as const) {
    expect(result).toEqual({ ok: false, failure: { kind: "domain_error", error: expect.stringContaining("run start_work") } });
    expect(result.ok || result.failure.error).toContain(verb);
  }
  expect(getTask(b.db, h.id)!.status).toBe("todo");
  expect(listEvents(b.db, h.id)).toHaveLength(before);
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${h.id}`)).toBe("");

  // #3479 / ADR 0411 決定2: 名前の場所の gc が取り込みの包む commit を消しても、作業台は複製でそれを自前に持つ —— 開く手も取り込みも bad object で落ちない
  // (give-up の後に作業台をどう扱うかは #3479)
  const workbench = realpathSync(workbenchPath(b.base, { task: h.id }));
  const wrapped = git(workbench, "rev-parse", `task/${h.id}`);
  expect(() => git(b.ws.path, "cat-file", "-e", wrapped)).toThrow();
  expect(await startWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")).toMatchObject({ ok: true });
  expect(taskBranchLostInForce(b.db, h.id)).toBeUndefined();
  expect(git(b.ws.path, "rev-parse", `task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", "main"));
  expect(git(workbench, "rev-parse", `board/task/${h.id}`)).toBe(git(b.ws.path, "rev-parse", "main"));
  expect(await takeInWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")).toEqual({ ok: true, value: { message: expect.stringContaining(`took ${wrapped} in as `) } });
  expect(git(b.ws.path, "cat-file", "-e", wrapped)).toBe("");
});

/** H の取り込みと完了を順に呼び、拒否を返す —— どちらも名前の場所の ref と H の event を書かない。 */
async function refusedHumanDoors(b: Board, h: Task) {
  const at = () => b.clock.now();
  const before = [git(b.ws.path, "for-each-ref"), listEvents(b.db, h.id).length];
  const results = [
    ["take in", await takeInWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")],
    ["complete", await completeThroughHumanDoor(doorDeps(b), h.id, HUMAN_WORK_COMPLETION, at, "webui")],
  ] as const;
  expect([git(b.ws.path, "for-each-ref"), listEvents(b.db, h.id).length]).toEqual(before);
  return results;
}

/** 人間担当の子 H を書き始め、作業台で commit する。 */
async function startedHuman(b: Board, parent: Task): Promise<Task> {
  const h = work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID });
  await startWorkThroughHumanDoor(doorDeps(b), h.id, () => b.clock.now(), "webui");
  commitWork(realpathSync(workbenchPath(b.base, { task: h.id })), "mine.txt", "mine\n");
  return h;
}

it("帰り先の未決着の親のブランチが失われた H の取り込みと完了は、保護ブランチを帰り先と読まず `start_work` を案内して拒む(ADR 0380 決定3、spec #3273 group H)", async () => {
  const b = await board("lost-human-return");
  const parent = work(b, "parent");
  const h = await startedHuman(b, parent);
  await commitThrough(b, parent, "parent.txt");
  await giveUp(b, parent.id);

  for (const [verb, result] of await refusedHumanDoors(b, h)) {
    expect(result).toEqual({
      ok: false,
      failure: { kind: "domain_error", error: `cannot ${verb}: task/${parent.id}, the branch this task returns into, was lost when the lost refs were given up — run start_work to create it again, then ${verb} again.` },
    });
  }
});

it("帰り先の done の親が死んだ H は give-up が work の修理子として倒し、取り込みと完了は決着した task として拒む —— 固定は決着した祖先を作り直さない(ADR 0372 決定3、ADR 0375 決定4、ADR 0380 決定2)", async () => {
  const b = await board("dead-human-return");
  const parent = await completeThrough(b, work(b, "parent"), "parent.txt");
  const h = await startedHuman(b, parent);
  // H が切られた後に親のブランチが進んだ —— その tip は H から届かず、失われると親は死ぬ
  const ref = `refs/heads/task/${parent.id}`;
  const edited = git(b.ws.path, "commit-tree", `${ref}^{tree}`, "-p", ref, "-m", "after the child forked");
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, edited, () => git(b.ws.path, "update-ref", ref, edited));
  await giveUp(b, parent.id);

  expect(statusOf(b, h)).toBe("cancelled");
  for (const [, result] of await refusedHumanDoors(b, h)) {
    expect(result).toEqual({ ok: false, failure: { kind: "domain_error", error: expect.stringMatching(/^a settled task cannot be /) } });
  }
});

const statusOf = (b: Board, task: Task) => getTask(b.db, task.id)!.status;
const humanTask = (b: Board, input: Omit<RegisterTaskInput, "purpose" | "completion_criteria">) =>
  registerTask(b.db, { purpose: "p", completion_criteria: "c", ...input }, b.clock.now(), ...HUMAN_WEBUI);
const reviewOf = (b: Board, task: Task) => listChildren(b.db, task.id).find((child) => child.type === "review")!;

it("give-up は死んだ task と、死んだ祖先を系譜に数える task に付いた未決着の完了時レビュー・人間登録の review 子・work の修理子を倒し、RCA と記憶・routing の修理子は残して、残る RCA の下の work も倒す —— 以後その下に work と work の修理子は立たない(ADR 0375 決定4、ADR 0380 決定2、pin H2)", async () => {
  const b = await board("dead-task-felling");
  const dead = work(b, "dead");
  const healthy = await completeThrough(b, work(b, "healthy", { parent_id: dead.id, review_flag: true }), "healthy.txt", false);
  await completeThrough(b, dead, "dead.txt", false);
  const completionReviews = [reviewOf(b, dead), reviewOf(b, healthy)];
  const humanReview = humanTask(b, { type: "review", title: "human review", parent_id: dead.id });
  const repair = humanTask(b, { type: "work", title: "work repair", parent_id: healthy.id });
  const repairChild = humanTask(b, { type: "work", title: "the repair's child", parent_id: repair.id });
  const rca = humanTask(b, { type: "review", title: "rca", parent_id: dead.id, opened_on_event_ids: [listEvents(b.db, dead.id)[0]!.id] });
  const underRca = humanTask(b, { type: "work", title: "the RCA's work", parent_id: rca.id });
  const memoryRepair = humanTask(b, { type: "memory_repair", title: "memory repair", parent_id: dead.id });
  const routingRepair = humanTask(b, { type: "routing_repair", title: "routing repair", parent_id: dead.id });

  await giveUp(b, dead.id);

  expect(accepted(b)).toBe(true);
  expect([...completionReviews, humanReview, repair, repairChild, underRca].map((task) => statusOf(b, task))).toEqual(Array(6).fill("cancelled"));
  // 倒すものが入れ子でも(修理子とその子)、cancel の event は task ごとに1件
  expect(listEventsOfKinds(b.db, ["task_cancelled"]).filter(({ task_id }) => task_id === repair.id || task_id === repairChild.id)).toHaveLength(2);
  expect([rca, memoryRepair, routingRepair].map((task) => statusOf(b, task))).toEqual(["todo", "todo", "todo"]);
  for (const parent of [dead, healthy, rca]) {
    expect(() => humanTask(b, { type: "work", title: "another repair", parent_id: parent.id })).toThrow(`no work task grows here: the work of "dead" (${dead.id}) was lost with its task branch`);
  }
});

const landingFor = (b: Board) => createLanding({ defaultAgentName: "deckhand", db: b.db, clock: b.clock, workspace: b.ws, github: null });

const answer = (b: Board, questionId: string, option: string) =>
  submitAnswer({ db: b.db, pollNow: () => {}, landing: unusedLanding, workspace: b.ws, workspacesDir: b.base }, getTask(b.db, questionId)!, [option], undefined, () => b.clock.now(), "webui");
/** 盤面に見える、根を名指す開いた着地の question(local 着地・昇格失敗・merge)。 */
const openLandingQuestions = (b: Board, root: Task) =>
  listBoard(b.db)
    .filter(
      (q) =>
        q.status === "todo" &&
        (q.question_pending_local_merge_task_id === root.id || q.question_pending_pr_promotion_task_id === root.id || q.question_pending_merge_task_id === root.id),
    )
    .map(({ id }) => id);
/** 観測で閉じた question の印(ADR 0265 決定7)—— give-up が閉じた着地の question は「ブランチが失われた」と読まれる(#3490)。 */
const settledMarks = (b: Board, ids: string[]) => ids.map((id) => settledByObservation(b.db, getTask(b.db, id)!));
const closedByLostBranch = (ids: string[]) => ids.map(() => "task_branch_lost_observed");

/** 着地がどこまで進んでいたか —— どの形でも、死んだ根の着地は give-up で終わる。 */
const LANDING_SO_FAR: Array<[string, (b: Board, root: Task) => Promise<void>]> = [
  ["着地の前", async () => {}],
  ["local 着地の question が開いている", async (b) => void (await landingFor(b).converge())],
  [
    "hold 済み",
    async (b, root) => {
      await landingFor(b).converge();
      await answer(b, openLandingQuestions(b, root)[0]!, "hold");
    },
  ],
  ["昇格失敗の question が開いている", async (b, root) => registerPrPromotionFailureQuestion(b.db, root, "gh failed", b.clock.now())],
  [
    "断念済み",
    async (b, root) => {
      registerPrPromotionFailureQuestion(b.db, root, "gh failed", b.clock.now());
      await answer(b, openLandingQuestions(b, root)[0]!, "abandon promotion");
    },
  ],
];

it.each(LANDING_SO_FAR)("PR の無い死んだ根の着地は give-up で終わる(%s)—— 開いた着地の question はブランチが失われたので閉じたと読まれ、着地を待たず、削除の扉を塞がず、後の収束も問い直さず、行は `branch_lost` を出す(ADR 0407 決定1・2、#3490)", async (_, before) => {
  const b = await board("dead-root-landing-ends");
  const root = await completeThrough(b, work(b, "root"), "root.txt");
  await before(b, root);
  const open = openLandingQuestions(b, root);

  await giveUp(b, root.id);

  expect(accepted(b)).toBe(true);
  expect(openLandingQuestions(b, root)).toEqual([]);
  expect(settledMarks(b, open)).toEqual(closedByLostBranch(open));
  expect(landingState(b.db, getTask(b.db, root.id)!)).toBe("branch_lost");
  expect(taskIdsAwaitingLandingInWorkspace(b.db, () => b.ws, b.ws.name)).toEqual([]);
  expect(countUnsettledTasksReferencing(b.db, "workspace", b.ws.name)).toBe(0);
  expect((await landingFor(b).converge()).map(({ taskId }) => taskId)).not.toContain(root.id);
  expect(openLandingQuestions(b, root)).toEqual([]);
});

it("編集の無い根(失われた sha = 作成時の sha)はレビューを残し、着地は終わりの記録なしに終わり、開いた着地の question は閉じ、行は何も出さない(ADR 0407 決定1・4、ADR 0380 決定1、pin H4)", async () => {
  const b = await seededBoard("unedited-root");
  const root = work(b, "root");
  seedThroughBoard(b, root.id, git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "created here, never edited"));
  completeOnTaskBranch(b.db, root, "worker", b.clock.now());
  const review = humanTask(b, { type: "review", title: "human review", parent_id: root.id });
  registerLocalMergeQuestion(b.db, getTask(b.db, root.id)!, "land it?", b.clock.now());
  registerPrPromotionFailureQuestion(b.db, getTask(b.db, root.id)!, "gh failed", b.clock.now());
  const open = openLandingQuestions(b, root);

  await giveUp(b, root.id);

  expect(accepted(b)).toBe(true);
  expect(statusOf(b, review)).toBe("todo");
  expect(listEventsOfKinds(b.db, ["nothing_to_land"])).toEqual([]);
  expect(settledMarks(b, open)).toEqual(closedByLostBranch(open));
  expect(landingState(b.db, getTask(b.db, root.id)!)).toBeNull();
  expect(taskIdsAwaitingLandingInWorkspace(b.db, () => b.ws, b.ws.name)).toEqual([]);
});

/** PR を開いた done の根 —— `merge` が `escalate` なら merge question が立ち、`auto_if_ci_green` なら無人 merge キューに入る。 */
async function prRoot(b: Board, title: string, merge: "escalate" | "auto_if_ci_green", prNumber: number): Promise<Task> {
  const root = await completeThrough(b, work(b, title), `${title}.txt`);
  recordPrOpened(b.db, root, prNumber, git(b.ws.path, "rev-parse", `task/${root.id}`), b.clock.now(), { merge }, false);
  return getTask(b.db, root.id)!;
}

it("give-up は失われた PR の根の merge question・昇格失敗の question・local 着地の question を閉じ、無人 merge キューから外す —— どれもブランチが失われたので閉じたと読まれ、行は `branch_lost` を出し、PR は GitHub に残す(ADR 0407 決定2・3、#3490)", async () => {
  const b = await board("lost-pr-roots");
  const asked = await prRoot(b, "asked", "escalate", 1);
  registerPrPromotionFailureQuestion(b.db, asked, "gh failed", b.clock.now());
  registerLocalMergeQuestion(b.db, asked, "land it?", b.clock.now());
  const queued = await prRoot(b, "queued", "auto_if_ci_green", 2);
  const open = openLandingQuestions(b, asked);
  expect(open).toHaveLength(3);
  expect([asked, queued].map((root) => landingState(b.db, root))).toEqual(["merge_question", "auto_merge_queue"]);

  await giveUp(b, asked.id, queued.id);

  expect(accepted(b)).toBe(true);
  expect(openLandingQuestions(b, asked)).toEqual([]);
  expect(settledMarks(b, open)).toEqual(closedByLostBranch(open));
  expect([asked, queued].map((root) => landingState(b.db, getTask(b.db, root.id)!))).toEqual(["branch_lost", "branch_lost"]);
  expect([asked, queued].map((root) => getTask(b.db, root.id)!.pr_number)).toEqual([1, 2]);
  expect(taskIdsAwaitingLandingInWorkspace(b.db, () => b.ws, b.ws.name)).toEqual([]);
  expect(countUnsettledTasksReferencing(b.db, "workspace", b.ws.name)).toBe(0);
});

it("workspace の削除の扉は、失われた PR の根を着地し直す根に数えず、その下の別の workspace の未決着の子孫で塞がない(ADR 0407 決定1、ADR 0234 決定1)", async () => {
  const b = await board("lost-pr-root-delete-door");
  const root = await prRoot(b, "asked", "escalate", 1);
  const elsewhere = work(b, "elsewhere", { parent_id: root.id });
  fillEmptyWorkspace(b.db, elsewhere.id, "elsewhere");

  await giveUp(b, root.id);

  expect(statusOf(b, elsewhere)).toBe("todo");
  expect(countUnsettledTasksReferencing(b.db, "workspace", b.ws.name)).toBe(0);
});

it("盤面が失われる task に執行の印を持つ間の give-up は、何も書かずに `prInFlightRefusal` の形で拒み、Quarantine は開いたまま —— 印が放れた後の give-up は通る(ADR 0407 決定2、ADR 0399 決定6)", async () => {
  const b = await board("lost-root-marked");
  const root = await prRoot(b, "asked", "escalate", 1);
  const open = openLandingQuestions(b, root);
  const landing = landingFor(b);
  const release = landing.takeInFlightMark(root.id)!;
  const giveUpWith = () =>
    submitAnswer(
      { db: b.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: b.db, clock: b.clock, workspace: b.ws, workspacesDir: b.base, landing }) },
      quarantineQuestion(b.db, "workspace", b.ws.name)!,
      [GIVE_UP],
      undefined,
      () => b.clock.now(),
      "webui",
    );
  git(b.ws.path, "update-ref", "-d", `refs/heads/task/${root.id}`);
  git(b.ws.path, "reflog", "expire", "--expire=now", "--all");
  git(b.ws.path, "gc", "--quiet", "--prune=now");
  quarantineWorkspace(b.db, b.ws.name, new Error("a human deleted task branches"), b.clock.now());

  const refused = giveUpWith();
  await expect(refused).rejects.toThrow(DomainError);
  await expect(refused).rejects.toThrow(prInFlightRefusal(1));

  expect(accepted(b)).toBe(false);
  expect(lostEvents(b.db)).toEqual([]);
  expect(openLandingQuestions(b, root)).toEqual(open);

  release();
  await giveUpWith();

  expect(accepted(b)).toBe(true);
  expect(openLandingQuestions(b, root)).toEqual([]);
});

/** 子のブランチと同じ出来事で、親のブランチに起きたこと —— どれも object は残り、書き戻しが基準の値へ戻す。 */
const PARENT_INCIDENT: Array<[string, (b: Board, parent: Task) => void]> = [
  ["何も起きない", () => {}],
  ["別の commit へ動いた", (b, parent) => git(b.ws.path, "update-ref", `refs/heads/task/${parent.id}`, "main")],
  ["消えたが戻せる", (b, parent) => git(b.ws.path, "update-ref", "-d", `refs/heads/task/${parent.id}`)],
];

it.each(PARENT_INCIDENT)("親のブランチが残り子のブランチだけが失われたら(親のブランチは%s)、親の着地は止めない —— event は子が持ち、merge back が届かないまま失われた子の行は根でなくても `branch_lost` を出す(ADR 0375 決定6、ADR 0407 帰結、pin H5)", async (_, incident) => {
  const b = await board("lost-child-living-parent");
  const parent = work(b, "parent");
  const child = await completeUndelivered(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  // 子の merge back は届かないまま(収束を突かない)
  await completeThrough(b, parent, "parent.txt", true, false);
  const parentTip = git(b.ws.path, "rev-parse", `task/${parent.id}`);
  const parentReview = humanTask(b, { type: "review", title: "parent's review", parent_id: parent.id });

  await giveUpAfter(b, () => incident(b, parent), child.id);

  expect(accepted(b)).toBe(true);
  expect(git(b.ws.path, "rev-parse", `task/${parent.id}`)).toBe(parentTip);
  expect(lostEvents(b.db).map(({ task_id }) => task_id)).toEqual([child.id]);
  expect(landingState(b.db, getTask(b.db, child.id)!)).toBe("branch_lost");
  expect(statusOf(b, parentReview)).toBe("todo");
  settleReviews(b.db, b.clock.now());
  expect((await landingFor(b).converge()).find(({ taskId }) => taskId === parent.id)?.verdict).toEqual({ kind: "landed", form: "local_merge_question" });
});

it("event・倒したもの・閉じた question は書き戻しと一緒に書かれ、後の段(merge back のやり直しの資源の故障)で回答が拒まれても残る(ADR 0375 決定9、ADR 0407 決定2、pin H6)", async () => {
  const b = await board("lost-records-survive-refusal");
  const parent = work(b, "parent");
  const place = await pickUp(b, parent);
  commitWork(place.path, "parent.txt", "the parent's\n");
  releaseWorkspace(b.db, place, getTask(b.db, parent.id)!, b.clock.now());
  const dead = await completeThrough(b, work(b, "dead"), "dead.txt");
  await receivingLanding(b).converge();
  const open = openLandingQuestions(b, dead);
  // 届いていない子の merge back が書く先の ref の lock で落ちる —— 受理のやり直しを拒む資源の故障(conflict は拒まない、ADR 0492 決定4)
  await completeUndelivered(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  const review = humanTask(b, { type: "review", title: "human review", parent_id: dead.id });
  // lock は gc の後に置く(gc の pack-refs が lock に当たらないように)
  const lock = () => writeFileSync(join(b.ws.path, ".git", "refs", "heads", "task", `${parent.id}.lock`), "");

  await expect(giveUpAfter(b, lock, dead.id)).rejects.toThrow(`cannot lock ref 'refs/heads/task/${parent.id}'`);

  expect(accepted(b)).toBe(false);
  expect(lostEvents(b.db).map(({ task_id }) => task_id)).toEqual([dead.id]);
  expect(statusOf(b, review)).toBe("cancelled");
  expect(openLandingQuestions(b, dead)).toEqual([]);
  expect(settledMarks(b, open)).toEqual(closedByLostBranch(open));
});

// ADR 0492 決定6: 書く先のブランチの喪失でも、merge back の作業台の question(生きている受け手)は閉じる
it("書く先のブランチを諦めると、その merge back の作業台の question が閉じる", async () => {
  const b = await board("lost-target-closes-receiver");
  const parent = work(b, "parent");
  const child = await completeUndelivered(b, work(b, "child", { parent_id: parent.id }), "same.txt");
  const place = await pickUp(b, parent);
  commitWork(place.path, "same.txt", "the parent's\n");
  releaseWorkspace(b.db, place, getTask(b.db, parent.id)!, b.clock.now());
  // ADR 0492 決定8: この conflict に立った解き手を人間が cancel した後 —— 受け手は作業台と question
  fellMergeBackResolver(b.db, b.clock, parent.id, child.id, ["same.txt"]);
  await receivingLanding(b).converge();
  const receiver = openReceiver(b.db);
  expect(receiver?.question_merge_back_carried).toBe(`task/${child.id}`);

  await giveUp(b, parent.id);

  expect(getTask(b.db, receiver!.id)!.status).toBe("done");
});

// ADR 0492 決定6: 運ばれる側のブランチの喪失で、merge back の作業台の question(生きている受け手)は閉じる
it("運ばれる側のブランチを諦めると、その merge back の作業台の question が閉じ、受理は受け手のいる書く先を撃ち直さない", async () => {
  const b = await board("lost-carried-closes-receiver");
  const parent = work(b, "parent");
  const child = await completeUndelivered(b, work(b, "child", { parent_id: parent.id }), "same.txt");
  const place = await pickUp(b, parent);
  commitWork(place.path, "same.txt", "the parent's\n");
  releaseWorkspace(b.db, place, getTask(b.db, parent.id)!, b.clock.now());
  // ADR 0492 決定8: この conflict に立った解き手を人間が cancel した後 —— 受け手は作業台と question
  fellMergeBackResolver(b.db, b.clock, parent.id, child.id, ["same.txt"]);
  await receivingLanding(b).converge();
  const receiver = openReceiver(b.db, { carried: `task/${child.id}` });
  expect(receiver?.status).toBe("todo");

  await giveUp(b, child.id);

  expect(accepted(b)).toBe(true);
  expect(getTask(b.db, receiver!.id)!.status).toBe("done");
});

// ADR 0492 決定9: 運ばれる側のブランチの喪失で、その書く先への配達を止めた question も閉じる —— 開いたままだと兄弟の配達と持ち主の pickup(内容の床)を
// 人間が答えるまで止め続ける
it("運ばれる側のブランチを諦めると、その書く先への配達を止めた question が閉じる", async () => {
  const b = await board("lost-carried-closes-delivery-stop");
  const parent = work(b, "parent");
  const child = await completeUndelivered(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  const restore = failRefWrite(b.db, `refs/heads/task/${parent.id}`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await receivingLanding(b).converge();
  restore();
  const stop = presentTask(b.db, parent).delivery_stopped_by;
  expect(stop).not.toBeNull();

  await giveUp(b, child.id);

  expect(accepted(b)).toBe(true);
  expect(getTask(b.db, stop!)!.status).toBe("done");
});

/** PR の無い死んだ根に `openLanding` で着地の question を開かせ(既定は収束が立てる local 着地の question)、その `task/<id>` を失わせ、
 *  書き戻しが消す人間の ref(`refs/heads/stray`)を足して、`breakWriteBack` で書き戻しを落とした give-up で答える。1回目の give-up の拒否と、
 *  `breakWriteBack` を外す関数を返す。 */
async function giveUpWithFailedWriteBack(
  name: string,
  breakWriteBack: (b: Board) => () => void,
  openLanding: (b: Board, root: Task) => Promise<unknown> | void = (b) => landingFor(b).converge(),
) {
  const b = await board(name);
  const root = await completeThrough(b, work(b, "root"), "root.txt");
  await openLanding(b, root);
  const open = openLandingQuestions(b, root);
  let repair = () => {};
  const refusal = giveUpAfter(
    b,
    () => {
      git(b.ws.path, "update-ref", "refs/heads/stray", "main");
      repair = breakWriteBack(b);
    },
    root.id,
  ).then(
    () => undefined,
    (err: unknown) => err,
  );
  return { b, root, open, refusal: await refusal, repair };
}

/** stray の `.lock` で書き戻しの `update-ref -d` を落とす。 */
const lockStray = (b: Board) => {
  const lock = join(b.ws.path, ".git", "refs", "heads", "stray.lock");
  writeFileSync(lock, "");
  return () => rmSync(lock);
};
/** 書いて畳む前に盤面が落ちる —— give-up の transaction の1値への UPDATE を通すので、2値の行を畳むときだけ落とす。 */
const dropBeforeFold = (b: Board) => dropBoardBeforeFold(b.db, { foldOnly: true });

/** 着地の question を3種類とも開く: PR #1 の merge question(`escalate`)・昇格失敗・local 着地。 */
const openEveryLandingQuestion = (b: Board, root: Task) => {
  recordPrOpened(b.db, root, 1, git(b.ws.path, "rev-parse", `task/${root.id}`), b.clock.now(), { merge: "escalate" }, false);
  registerPrPromotionFailureQuestion(b.db, getTask(b.db, root.id)!, "gh failed", b.clock.now());
  registerLocalMergeQuestion(b.db, getTask(b.db, root.id)!, "land it?", b.clock.now());
};

it.each([
  ["stray の `.lock` で書き戻しが落ちる", "write-back-fails-on-lock", lockStray, "stray.lock"],
  ["書いて畳む前に盤面が落ちる", "write-back-fails-board-drops", dropBeforeFold, "the board dropped"],
] as const)("give-up の書き戻しが落ちても(%s)、失われた event と同じ transaction で閉じた着地の question(merge・昇格失敗・local 着地)はブランチが失われたので閉じたと読まれ、収束は問い直さず、Quarantine は開いたまま次の受理が通る(ADR 0407 決定2)", async (_, name, breakWriteBack, message) => {
  const { b, root, open, refusal, repair } = await giveUpWithFailedWriteBack(name, breakWriteBack, openEveryLandingQuestion);
  expect(String(refusal)).toContain(message);
  expect(accepted(b)).toBe(false);
  expect(taskBranchLostInForce(b.db, root.id)).toBeDefined();
  expect(open).toHaveLength(3);
  expect(openLandingQuestions(b, root)).toEqual([]);
  expect(settledMarks(b, open)).toEqual(closedByLostBranch(open));
  expect((await landingFor(b).converge()).map(({ taskId }) => taskId)).not.toContain(root.id);
  expect(countUnsettledTasksReferencing(b.db, "workspace", b.ws.name)).toBe(0);
  repair();

  await answerQuarantine(b, "restore the baseline");

  expect(accepted(b)).toBe(true);
  expect(landingState(b.db, getTask(b.db, root.id)!)).toBe("branch_lost");
});

// 失われたと数えるのは基準の sha の object が無いことで、ref の今の値は読まない —— 記録は git の書き込みの前に落ちても偽にならない。
// 守っているのは、失われた `task/<id>` の基準の行を記録と同じ transaction で消すこと: 人間の値で残った ref は違反のままで、次に通る回答は
// `restore the baseline` だけになる。行に今の値を入れると `repaired by hand` が人間の値を基準に入れ、失われた event と並んで pickup が止まり続ける(#3624)
it.each([
  ["完了した根", "基準の予告の前", true, false],
  ["完了した根", "基準の予告の後", true, true],
  ["未決着の根", "基準の予告の前", false, false],
  ["未決着の根", "基準の予告の後", false, true],
] as const)("人間が動かした `task/<id>` を失った give-up が記録の後・git の前に落ちても(%s・%s)、答え直しの give-up は記録を二重にせず、`repaired by hand` は人間の値を基準に入れず、`restore the baseline` が落ちなかった give-up と同じ終わりへ書く(ADR 0375 決定9、ADR 0392 決定1、#3624)", async (_, __, completed, afterAnnounce) => {
  const b = await board(`lost-moved-dies-before-git-${completed ? "done" : "unsettled"}-${afterAnnounce ? "announced" : "unannounced"}`);
  const root = completed ? await completeThrough(b, work(b, "root"), "root.txt") : await commitThrough(b, work(b, "root"), "root.txt");
  if (completed) openEveryLandingQuestion(b, root);
  const tip = git(b.ws.path, "rev-parse", `task/${root.id}`);
  const human = humanMoves(b, root.id);
  // 書き戻しの最初の書き込み(keep-around)を `.lock` で落とす —— 予告の前に落ちた盤面と同じく、git は何も書かれない
  const keepAround = join(b.ws.path, ".git", "refs", "keep-around");
  mkdirSync(keepAround, { recursive: true });
  const lock = join(keepAround, `${human}.lock`);
  let undrop = () => {};
  await expect(
    giveUpAfter(b, () => {
      writeFileSync(lock, "");
      if (afterAnnounce) undrop = dropBoardBeforeFold(b.db, { foldOnly: true });
    }),
  ).rejects.toThrow(`refs/keep-around/${human}`);
  undrop();
  rmSync(lock);
  const branch = () => git(b.ws.path, "for-each-ref", "--format=%(objectname)", `refs/heads/task/${root.id}`);
  expect(accepted(b)).toBe(false);
  expect(branch()).toBe(human);
  expect(lostEvents(b.db)).toEqual([{ task_id: root.id, payload: { kind: "task_branch_lost", sha: tip } }]);

  await expect(answerQuarantine(b, "repaired by hand")).rejects.toThrow(`refs/heads/task/${root.id}`);
  await expect(answerQuarantine(b, GIVE_UP)).rejects.toThrow(`no ref of workspace ${b.ws.name} is lost`);
  await answerQuarantine(b, "restore the baseline");

  expect(accepted(b)).toBe(true);
  expect(branch()).toBe("");
  expect(git(b.ws.path, "rev-parse", `refs/keep-around/${human}`)).toBe(human);
  expect(lostEvents(b.db)).toHaveLength(1);
  if (completed) {
    expect(landingState(b.db, getTask(b.db, root.id)!)).toBe("branch_lost");
  } else {
    const place = await pickUp(b, getTask(b.db, root.id)!);
    expect(git(place.path, "rev-parse", "HEAD")).toBe(git(b.ws.path, "rev-parse", "main"));
  }
});

it("親が生きている間に失われた死んだ子は、親の local 着地の後も着地の根にならない —— 昇格失敗の question を立てず、着地を待つ完了タスクに数えず、行は `branch_lost` を出す(ADR 0407 決定1、#3492)", async () => {
  const b = await board("dead-child-after-parent-lands");
  const parent = work(b, "parent");
  const child = await completeUndelivered(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  await giveUp(b, child.id);
  expect(accepted(b)).toBe(true);
  await completeThrough(b, parent, "parent.txt");
  await landingFor(b).converge();
  await answer(b, openLandingQuestions(b, getTask(b.db, parent.id)!)[0]!, "merge");

  const verdicts = await landingFor(b).converge();

  expect(verdicts.map(({ taskId }) => taskId)).not.toContain(child.id);
  expect(openLandingQuestions(b, child)).toEqual([]);
  expect(taskIdsAwaitingLandingInWorkspace(b.db, () => b.ws, b.ws.name)).toEqual([]);
  expect(countUnsettledTasksReferencing(b.db, "workspace", b.ws.name)).toBe(0);
  expect(landingState(b.db, getTask(b.db, child.id)!)).toBe("branch_lost");
});

it("review の権限の文の当時版は spawn の時点の失われた event・`task_branch_created` で読む —— 失われる前の spawn は帰り先あり、失われた後は無し、作り直した後はまたあり(ADR 0380 帰結、pin H16)", async () => {
  const b = await board("as-of-spawn");
  const dead = await completeThrough(b, work(b, "dead"), "dead.txt");
  const rca = humanTask(b, { type: "review", title: "rca", parent_id: dead.id, opened_on_event_ids: [listEvents(b.db, dead.id)[0]!.id] });
  const spawn = () => appendEvent(b.db, { taskId: rca.id, actorId: "fugu", origin: "board", payload: WORKER_SPAWNED, at: b.clock.now() });
  const beforeLost = spawn();
  await giveUp(b, dead.id);
  const afterLost = spawn();
  recordTaskBranchCreated(b.db, dead.id, git(b.ws.path, "rev-parse", "main"), b.ws.name);
  const afterRecreated = spawn();

  expect(whyNoReturnDestination(b.db, rca.id, beforeLost)).toBeUndefined();
  expect(whyNoReturnDestination(b.db, rca.id, afterLost)).toMatch(new RegExp(`^the work of "dead" \\(${dead.id}\\) was lost with its task branch`));
  expect(whyNoReturnDestination(b.db, rca.id, afterRecreated)).toBeUndefined();
});

it("spawn の時点で未決着のまま失われていた祖先は、後で作り直して完了しても、その spawn の当時版では死んだと読まない(ADR 0380 帰結、pin H16)", async () => {
  const b = await board("as-of-unsettled-then-done");
  const parent = work(b, "parent");
  const child = await completeThrough(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  await commitThrough(b, parent, "parent.txt");
  const review = humanTask(b, { type: "review", title: "human review", parent_id: child.id });
  await giveUp(b, parent.id);
  const spawn = appendEvent(b.db, { taskId: review.id, actorId: "fugu", origin: "board", payload: WORKER_SPAWNED, at: b.clock.now() });
  await completeThrough(b, parent, "again.txt");

  expect(whyNoReturnDestination(b.db, review.id, spawn)).toBeUndefined();
});

/** 人間が `task/<id>` を `main` の子へ動かす —— 盤面の tip はどこからも届かなくなり、give-up の gc で失われる。人間の commit を返す。 */
function humanMoves(b: Board, taskId: string): string {
  const human = git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "a human moved the task branch here");
  git(b.ws.path, "update-ref", `refs/heads/task/${taskId}`, human);
  return human;
}

const createdShas = (b: Board, task: Task) => listEventsOfKinds(b.db, ["task_branch_created"]).filter(({ task_id }) => task_id === task.id).map(({ payload }) => payload.sha);

it("give-up は失われた未決着の root の `task/<id>` を、人間の値で残っていても今の値を keep-around へ移して消し、次の pickup が fork 元から作り直す —— 人間の commit は task の成果に入らない(ADR 0392 決定1)", async () => {
  const b = await board("lost-root-moved");
  const task = await commitThrough(b, work(b, "root"), "root.txt");
  const human = humanMoves(b, task.id);

  const answered = await giveUp(b);

  expect(accepted(b)).toBe(true);
  expect(answered.notice).toContain(`refs/heads/task/${task.id} was ${human}, kept as refs/keep-around/${human}`);
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${task.id}`)).toBe("");
  expect(git(b.ws.path, "rev-parse", `refs/keep-around/${human}`)).toBe(human);

  // 基準の行も消えている —— 残っていれば pickup の比較が無い ref を違反と読む
  const place = await pickUp(b, getTask(b.db, task.id)!);
  const main = git(b.ws.path, "rev-parse", "main");
  expect(createdShas(b, task).at(-1)).toBe(main);
  expect(git(place.path, "rev-parse", "HEAD")).toBe(main);
  expect(taskBranchLostInForce(b.db, task.id)).toBeUndefined();
});

it("親子とも失われ人間が両方の `task/<id>` を動かした未決着の木で、子の pickup の固定は親を fork 元から作り直し、子をその親から切る(ADR 0392 決定1、ADR 0372 決定3)", async () => {
  const b = await board("lost-parent-and-child-moved");
  const parent = await commitThrough(b, work(b, "parent"), "parent.txt");
  const child = await commitThrough(b, work(b, "child", { parent_id: parent.id }), "child.txt");
  const humans = [humanMoves(b, parent.id), humanMoves(b, child.id)];

  await giveUp(b);
  const place = await pickUp(b, getTask(b.db, child.id)!);

  const parentTip = git(b.ws.path, "rev-parse", `task/${parent.id}`);
  expect(parentTip).toBe(git(b.ws.path, "rev-parse", "main"));
  expect(createdShas(b, parent).at(-1)).toBe(parentTip);
  expect(createdShas(b, child).at(-1)).toBe(parentTip);
  expect(git(place.path, "rev-parse", "HEAD")).toBe(parentTip);
  for (const human of humans) expect(git(b.ws.path, "rev-parse", `refs/keep-around/${human}`)).toBe(human);
});

it("人間が動かした失われた `task/<H>` は give-up が keep-around へ移して消し、`start_work` が fork 元から作り直す(ADR 0392 決定1、ADR 0374 決定3)", async () => {
  const b = await board("lost-human-work-moved");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const at = () => b.clock.now();
  await startWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui");
  commitWork(realpathSync(workbenchPath(b.base, { task: h.id })), "mine.txt", "mine\n");
  expect((await takeInWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")).ok).toBe(true);
  const human = humanMoves(b, h.id);
  await giveUp(b);
  rmSync(workbenchPath(b.base, { task: h.id }), { recursive: true, force: true });

  expect(await startWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")).toMatchObject({ ok: true });

  const main = git(b.ws.path, "rev-parse", "main");
  expect(git(b.ws.path, "rev-parse", `task/${h.id}`)).toBe(main);
  expect(createdShas(b, h).at(-1)).toBe(main);
  expect(git(b.ws.path, "rev-parse", `refs/keep-around/${human}`)).toBe(human);
});

it("名前の場所で人間が失われた `task/<id>` を checkout したままの give-up は、HEAD を基準へ戻してから ref を消す(ADR 0392 決定1、ADR 0373 決定4)", async () => {
  const b = await board("lost-ref-checked-out");
  const task = await commitThrough(b, work(b, "root"), "root.txt");
  humanMoves(b, task.id);
  git(b.ws.path, "checkout", "--quiet", `task/${task.id}`);

  await giveUp(b);

  expect(accepted(b)).toBe(true);
  expect(git(b.ws.path, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${task.id}`)).toBe("");
});


it("開きの後に失われた event が刻まれても、作り直された後の解放が作業を運び終えれば checkout は消える(ADR 0485 決定1)", async () => {
  const b = await board("lost-after-open-recreated");
  const task = work(b, "task");
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  const sha = git(b.ws.path, "rev-parse", `task/${task.id}`);
  appendEvent(b.db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_lost", sha }, at: b.clock.now() });
  // 子の pickup の固定が作り直した —— 失われた event はもう効かない
  recordTaskBranchCreated(b.db, task.id, sha, b.ws.name);

  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now());

  expect(git(b.ws.path, "show", `task/${task.id}:task.txt`)).toBe("task");
  expect(existsSync(place.path)).toBe(false);
});

/** #3533 の S2・S3: 盤面の経路で拾って commit し、門が tip を記録した後(`completed` なら完了も)、解放の前に人間が `task/<id>` を `main` の子へ
 *  動かす —— 解放の比較が Quarantine して解放待ちになり、盤面の tip は checkout にだけ残る(give-up の gc で名前の場所から失われる)。
 *  `earlierVersion` は完了の記録が記録の tip を持たない旧版の完了(ADR 0478 決定6)。 */
async function movedBeforeRelease(b: Board, task: Task, completed: boolean, earlierVersion = false) {
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  const tip = acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip;
  if (completed) {
    if (earlierVersion) completeAsEarlierVersion(b.db, task, b.clock.now());
    else completeAtGate(b.db, task, tip, b.clock.now());
    settleReviews(b.db, b.clock.now());
  }
  const human = humanMoves(b, task.id);
  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now(), completed, undefined, undefined, completed);
  expect(accepted(b)).toBe(false);
  return { place, tip, human };
}

const kindsOf = (b: Board, task: Task) => listEvents(b.db, task.id).map(({ kind }) => kind);
const openQuestionOf = (b: Board, task: Task) => listChildren(b.db, task.id).find((child) => child.type === "question" && child.status === "todo");

/** 解放が `task/<id>` を書かず、作業を取り置くか持って済んだ —— 旧い出口の記録も告知も無い。 */
function expectReleasedOffBranch(b: Board, task: Task, notice: string | undefined) {
  expect(kindsOf(b, task)).toContain("task_checkout_released");
  expect(kindsOf(b, task)).not.toContain("task_checkout_release_failed");
  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${task.id}`)).toBe("");
  expect(notice ?? "").not.toContain("task checkout");
}

it.each([["門が tip を記録した完了", false], ["旧版の完了", true]] as const)("S2(%s): 解放の前に人間が `task/<id>` を動かし盤面の tip が checkout にだけ残る完了済みの task で、give-up の回答は通り、`task/<id>` を書かずに tip を取り置いて checkout を消す(ADR 0485 決定1、ADR 0393 決定2、ADR 0392 決定3)", async (_, earlierVersion) => {
  const b = await board("s2-completed");
  const task = work(b, "root");
  const { place, tip, human } = await movedBeforeRelease(b, task, true, earlierVersion);

  const answered = await giveUp(b);

  expect(accepted(b)).toBe(true);
  expectReleasedOffBranch(b, task, answered.notice);
  expect(git(b.ws.path, "rev-parse", `refs/keep-around/${human}`)).toBe(human);
  const [kept] = keptWorkEvents(b.db, task.id);
  expect(kept!.refs).toEqual([expect.objectContaining({ sha: tip, holds: "HEAD" })]);
  expect(git(b.ws.path, "show", `${kept!.refs[0]!.ref}:task.txt`)).toBe("task");
  expect(existsSync(place.path)).toBe(false);
  // 決着した task に failure question は立たない
  expect(failureQuestionOf(b.db, task.id)).toBeUndefined();
  const [question] = keptQuestions(b.db, task.id);
  expect(question!.purpose).toContain(`refs/heads/task/${task.id} was lost`);
  expect(question!.purpose).toContain(`${kept!.refs[0]!.ref} at ${tip}`);
  expect(question!.purpose).not.toContain(place.path);
});

it("失われたタスクブランチの解放は、HEAD だけでなく、ほかのブランチ・stash・linked worktree・未 commit の変更も取り置く(ADR 0485 決定1)", async () => {
  const b = await board("lost-all-origins");
  const task = work(b, "root");
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  git(place.path, "branch", "side", git(place.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side"));
  writeFileSync(join(place.path, "task.txt"), "stashed\n");
  git(place.path, "stash");
  git(place.path, "worktree", "add", "--quiet", "-b", "linked", join(place.path, "wt"));
  writeFileSync(join(place.path, "wt", "linked.txt"), "linked\n");
  writeFileSync(join(place.path, "wip.txt"), "wip\n");
  const origins = ["HEAD", "side", "stash@{0}"].map((rev) => git(place.path, "rev-parse", rev));
  loseTaskBranch(b.db, b.ws, task.id, b.clock.now());

  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now());

  const [kept] = keptWorkEvents(b.db, task.id);
  expect(kept!.refs.map(({ sha }) => sha)).toEqual(expect.arrayContaining(origins));
  expect(kept!.refs.map(({ holds }) => holds)).toEqual(expect.arrayContaining(["the worktree's uncommitted changes", "the linked worktree wt's uncommitted changes"]));
  expect(existsSync(place.path)).toBe(false);
});

it("失われたタスクブランチの解放は、盤面が checkout に書いた取り置きの ref も、値が名前の場所から失われていれば取り置く(ADR 0485 決定1)", async () => {
  const b = await board("lost-with-kept-ref");
  const task = work(b, "root");
  const first = await pickUp(b, task);
  git(first.path, "branch", "earlier", git(first.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "earlier"));
  releaseWorkspace(b.db, first, getTask(b.db, task.id)!, b.clock.now());
  const earlier = keptWorkEvents(b.db, task.id)[0]!.refs[0]!;
  const place = await pickUp(b, getTask(b.db, task.id)!);
  commitWork(place.path, "task.txt", "task\n");
  git(b.ws.path, "update-ref", "-d", earlier.ref);
  git(b.ws.path, "reflog", "expire", "--expire=now", "--all");
  git(b.ws.path, "gc", "--quiet", "--prune=now");
  loseTaskBranch(b.db, b.ws, task.id, b.clock.now());

  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now());

  expect(keptWorkEvents(b.db, task.id).at(-1)!.refs.map(({ sha }) => sha)).toContain(earlier.sha);
});

it.each([
  ["取り置きの event を刻む前", "task_checkout_beyond_branch_kept", false],
  ["解放済みと刻む前", "task_checkout_released", false],
  ["解放済みと刻む前で、.git も読めなくなった", "task_checkout_released", true],
] as const)("取り置いた解放が%sに止まり、その後にタスクブランチが失われれば、やり直した解放はブランチに着いていた作業も同じ pickup に取り置き、question は1つのままにする(ADR 0506 決定1・7、ADR 0485 決定1)", async (_, stoppedBefore, unreadable) => {
  const b = await board("lost-after-stopped-keep");
  const task = work(b, "root");
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  // HEAD は `task/<id>` に着いていて、1回目の解放は side だけを取り置く
  const tip = acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip;
  git(place.path, "branch", "side", git(place.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD~1", "-m", "side"));
  const side = git(place.path, "rev-parse", "side");
  releaseStoppedBefore(b.db, stoppedBefore, () => releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now()));
  const prefix = `refs/board/kept/${task.id}/`;
  expect(git(b.ws.path, "for-each-ref", "--format=%(objectname)", prefix)).toBe(side);
  loseTaskBranch(b.db, b.ws, task.id, b.clock.now());
  if (unreadable) rmSync(join(place.path, ".git"), { recursive: true });

  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now());

  const kept = keptWorkEvents(b.db, task.id).at(-1)!;
  const inPlace = git(b.ws.path, "for-each-ref", "--format=%(refname) %(objectname)", prefix).split("\n").sort();
  expect(kept.refs.map(({ ref, sha }) => `${ref} ${sha}`).sort()).toEqual(inPlace);
  expect(kept.refs.map(({ sha }) => sha)).toContain(side);
  if (unreadable) expect(git(b.ws.path, "show", `${keptWorktreeRef(task.id, kept.pickup)}:task.txt`)).toBe("task");
  else expect(kept.refs).toContainEqual(expect.objectContaining({ sha: tip, holds: "HEAD" }));
  const questions = keptQuestions(b.db, task.id);
  expect(questions).toHaveLength(1);
  for (const line of inPlace) expect(questions[0]!.purpose).toContain(line.replace(" ", " at "));
  expect(existsSync(place.path)).toBe(false);
});

it("失われたタスクブランチの checkout が読めず、worktree も取り置けなければ、盤面が checkout を持ち、回答は通り、後の回答も消さない(ADR 0485 決定2)", async () => {
  const b = await board("lost-held");
  const task = work(b, "root");
  const { place } = await movedBeforeRelease(b, task, false);
  rmSync(join(place.path, ".git"), { recursive: true, force: true });
  leaveUntreeablePath(place.path);

  const answered = await giveUp(b);
  await answerRepairedByHand(b);

  expect(accepted(b)).toBe(true);
  expectReleasedOffBranch(b, task, answered.notice);
  expect(heldEvents(b.db, task.id)).toEqual([expect.objectContaining({ exit: "branch_lost", cause: "untreeable" })]);
  expect(existsSync(join(place.path, "task.txt"))).toBe(true);
  expect(keptQuestions(b.db, task.id)[0]!.purpose).toContain(`refs/heads/task/${task.id} was lost`);
  const failure = failureQuestionOf(b.db, task.id)!;
  expect(failure.purpose).toContain("The board holds the task checkout; the kept-work question on this task says what it holds.");
  expect(failure.purpose).not.toContain(place.path);
});

it("親子のブランチがともに失われ、子の checkout が読めなければ、取り置きの親にする commit が無いので盤面が checkout を持ち、回答は通る(ADR 0485 決定2、ADR 0480 決定1)", async () => {
  const b = await board("lost-with-parent");
  const parent = await commitThrough(b, work(b, "parent"), "parent.txt");
  const child = work(b, "child", { parent_id: parent.id });
  const { place } = await movedBeforeRelease(b, child, false);
  rmSync(join(place.path, ".git"), { recursive: true, force: true });

  await giveUp(b, parent.id);

  expect(accepted(b)).toBe(true);
  expect(taskBranchLostInForce(b.db, parent.id)).toBeDefined();
  expect(heldEvents(b.db, child.id)).toEqual([expect.objectContaining({ exit: "branch_lost", cause: "no_return" })]);
  expect(keptQuestions(b.db, child.id)[0]!.purpose).toContain("the branch this task returns to was lost or deleted");
  expect(existsSync(join(place.path, "task.txt"))).toBe(true);
});

it("失われたタスクブランチの checkout が disk に無ければ、取り置きの question を立てずに解放を済ませ、failure question は取り置きを待つと言わない(ADR 0393 決定3)", async () => {
  const b = await board("lost-checkout-gone");
  const task = work(b, "root");
  const { place } = await movedBeforeRelease(b, task, false);
  rmSync(place.path, { recursive: true, force: true });

  const answered = await giveUp(b);

  expect(accepted(b)).toBe(true);
  expectReleasedOffBranch(b, task, answered.notice);
  expect(keptQuestions(b.db, task.id)).toEqual([]);
  const failure = failureQuestionOf(b.db, task.id)!;
  expect(failure.purpose).toContain("the board makes it again from the fork source");
  expect(failure.purpose).not.toContain("kept-work question");
});

/** 盤面の経路で拾って commit し、門が tip を記録して完了する —— 後始末はまだ走らず、task は解放を負う。`earlierVersion` は完了の記録が記録の tip を
 *  持たない旧版の完了(ADR 0478 決定6)。 */
async function completedOwingRelease(b: Board, task: Task, earlierVersion: boolean) {
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  const tip = acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip;
  if (earlierVersion) completeAsEarlierVersion(b.db, task, b.clock.now());
  else completeAtGate(b.db, task, tip, b.clock.now());
  settleReviews(b.db, b.clock.now());
  return { place, tip };
}

it("記録の tip を持たない旧版の完了が解放を負う名前の場所で、workspace の Quarantine の回答は通り、ブランチに無い作業を取り置いて checkout を消し、merge back は今どおり親へ運ぶ(ADR 0485 決定1、ADR 0480 決定4、ADR 0478 決定6)", async () => {
  const b = await board("earlier-version-owing");
  const parent = work(b, "parent");
  const task = work(b, "child", { parent_id: parent.id });
  const { place, tip } = await completedOwingRelease(b, task, true);
  commitWork(place.path, "later.txt", "later\n");
  const later = git(place.path, "rev-parse", "HEAD");
  quarantineWorkspace(b.db, b.ws.name, new Error("look again"), b.clock.now());

  const answered = await answerQuarantine(b, "repaired by hand");

  expect(accepted(b)).toBe(true);
  expect(kindsOf(b, task)).toContain("task_checkout_released");
  expect(kindsOf(b, task)).not.toContain("task_checkout_release_failed");
  expect(answered.notice).toBeUndefined();
  expect(git(b.ws.path, "rev-parse", `task/${task.id}`)).toBe(tip);
  expect(keptWorkEvents(b.db, task.id)[0]!.refs).toEqual([expect.objectContaining({ sha: later })]);
  expect(keptQuestions(b.db, task.id)[0]!.purpose).toContain("earlier board version");
  expect(existsSync(place.path)).toBe(false);
  expect(git(b.ws.path, "show", `task/${parent.id}:task.txt`)).toBe("task");
});

it("基準の行を失った名前の場所で門のある完了が解放を負えば、回答は記録の tip を完了の記録から読んで解放を済ませ、通る(ADR 0478 決定6、ADR 0480 帰結)", async () => {
  const b = await board("lost-baseline-owing");
  const task = work(b, "root");
  const { place } = await completedOwingRelease(b, task, false);
  dropWorkspaceState(b.db, b.ws.name);
  quarantineWorkspace(b.db, b.ws.name, new Error("look again"), b.clock.now());

  await answerQuarantine(b, "repaired by hand");

  expect(accepted(b)).toBe(true);
  expect(kindsOf(b, task)).toContain("task_checkout_released");
  expect(kindsOf(b, task)).not.toContain("task_checkout_release_failed");
  expect(existsSync(place.path)).toBe(false);
});

// S1 は checkout の `.git` を消して読めない形で代える —— 2回目の session の alternates の祖先が gc で消える形そのものではない
it.each([["S3: checkout が tip を持つ", false], ["S1: checkout が読めない", true]] as const)("%s未決着の task で人間が動かした `task/<id>` は、give-up が keep-around へ移して消し、やり直した解放は `task/<id>` を書かずに作業を取り置いて checkout を消し、failure question の retry は取り置きの question に答えた後で fork 元から作り直す(ADR 0485 決定1、ADR 0393 決定2、ADR 0392 決定1・3)", async (_, unreadable) => {
  const b = await board("s3-unsettled");
  const task = work(b, "root");
  const { place, tip, human } = await movedBeforeRelease(b, task, false);
  if (unreadable) rmSync(join(place.path, ".git"), { recursive: true, force: true });

  const answered = await giveUp(b);

  expect(accepted(b)).toBe(true);
  expectReleasedOffBranch(b, task, answered.notice);
  expect(git(b.ws.path, "rev-parse", `refs/keep-around/${human}`)).toBe(human);
  const [ref] = keptWorkEvents(b.db, task.id)[0]!.refs;
  if (!unreadable) expect(ref!.sha).toBe(tip);
  expect(git(b.ws.path, "show", `${ref!.ref}:task.txt`)).toBe("task");
  expect(existsSync(place.path)).toBe(false);
  expect(keptQuestions(b.db, task.id)).toHaveLength(1);
  const failure = failureQuestionOf(b.db, task.id)!;
  expect(failure.title).toBe("the task branch was lost: root");
  expect(failure.purpose).toContain("The board kept the work of the task checkout; the kept-work question on this task says what it holds.");
  expect(failure.purpose).toContain("if its task branch was lost, the board makes it again from the fork source. It does not resume until the kept-work question is answered.");
  expect(failure.purpose).not.toContain(place.path);

  await answer(b, keptQuestions(b.db, task.id)[0]!.id, "continue");
  await answer(b, failure.id, "retry");
  const again = await pickUp(b, getTask(b.db, task.id)!);

  const main = git(b.ws.path, "rev-parse", "main");
  expect(createdShas(b, task).at(-1)).toBe(main);
  expect(git(again.path, "rev-parse", "HEAD")).toBe(main);
  expect(git(again.path, "rev-parse", ref!.ref)).toBe(ref!.sha);
});

/** 盤面の経路で拾って commit し、解放するが checkout の削除だけが落ちた task —— 成果は `task/<id>` に着き、checkout は解放済みのまま disk に残る。 */
async function releasedButLeft(b: Board, title: string) {
  const task = work(b, title);
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  releaseWithRemovalBlocked(b, task, place);
  return { task, place };
}

function releaseWithRemovalBlocked(b: Board, task: Task, place: Awaited<ReturnType<typeof pickUp>>) {
  const parent = join(place.path, "..");
  chmodSync(parent, 0o555);
  try {
    expect(() => releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now())).toThrow();
  } finally {
    chmodSync(parent, 0o755);
  }
  expect(listEventsOfKinds(b.db, ["task_checkout_released"]).map(({ task_id }) => task_id)).toContain(task.id);
}

it("解放後に失われたタスクブランチの tip を元の pickup に取り置き、checkout を消す(ADR 0485 決定1)", async () => {
  const b = await board("released-left-give-up");
  const { task, place } = await releasedButLeft(b, "task");
  const pickup = latestEventOfTask(b.db, task.id, "task_picked_up")!.id;
  const tip = git(place.path, "rev-parse", "HEAD");

  const answered = await giveUp(b, task.id);
  await answerRepairedByHand(b);

  expect(accepted(b)).toBe(true);
  expect(keptWorkEvents(b.db, task.id)).toEqual([expect.objectContaining({ pickup, refs: [expect.objectContaining({ sha: tip })] })]);
  expect(keptQuestions(b.db, task.id)).toHaveLength(1);
  expect(existsSync(place.path)).toBe(false);
  expect(answered.notice).toBeUndefined();
});

it.each([false, true])("解放後にブランチが失われて履歴を読めないとき、worktree を取り置き、落ちれば持つ(取り置きの失敗 %s、ADR 0485 決定1・2)", async (fails) => {
  const b = await board("released-left-unreadable");
  const { task, place } = await releasedButLeft(b, "task");
  const pickup = latestEventOfTask(b.db, task.id, "task_picked_up")!.id;
  rmSync(join(place.path, ".git"), { recursive: true });
  if (fails) leaveUntreeablePath(place.path);

  await giveUp(b, task.id);
  await answerRepairedByHand(b);

  expect(accepted(b)).toBe(true);
  expect(keptQuestions(b.db, task.id)).toHaveLength(1);
  if (fails) {
    expect(heldEvents(b.db, task.id)).toEqual([expect.objectContaining({ pickup, exit: "branch_lost" })]);
    expect(existsSync(place.path)).toBe(true);
  } else {
    expect(git(b.ws.path, "show", `${keptWorktreeRef(task.id, pickup)}:task.txt`)).toBe("task");
    expect(existsSync(place.path)).toBe(false);
  }
});

async function refuseLostCleanup(b: Board, task: Task, pickup: number) {
  const lock = join(b.ws.path, ".git", "refs", "board", "kept", task.id, String(pickup), "0.lock");
  mkdirSync(join(lock, ".."), { recursive: true });
  await expect(giveUpAfter(b, () => writeFileSync(lock, ""), task.id)).rejects.toThrow(DomainError);
  return lock;
}

it("解放した checkout の取り置きは、後の pickup の Harness でなく、開いた session の Harness で隠した設定を外す(ADR 0360 決定1)", async () => {
  const b = await board("released-left-harness");
  mkdirSync(join(b.ws.path, ".claude"));
  commitWork(b.ws.path, ".claude/settings.json", "{}\n");
  const task = work(b, "task");
  const spawn = (harness: "claude-code" | "codex") => appendEvent(b.db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: { ...WORKER_SPAWNED, harness }, at: b.clock.now() });
  const place = await pickUp(b, task);
  spawn("claude-code");
  excludeWorkspaceProjectSettings(place, task.id, [".claude/settings.json"], []);
  writeFileSync(join(place.path, "wip.txt"), "wip\n");
  releaseWithRemovalBlocked(b, task, place);
  await pickUp(b, getTask(b.db, task.id)!);
  spawn("codex");
  loseTaskBranch(b.db, b.ws, task.id, b.clock.now());

  removeReleasedTaskCheckoutsOn(b.db, b.ws, b.ws.name, b.clock.now());

  const wip = keptWorkEvents(b.db, task.id)[0]!.refs.find(({ holds }) => holds === "the worktree's uncommitted changes")!;
  expect(git(b.ws.path, "show", `${wip.ref}:.claude/settings.json`)).toBe("{}");
  expect(existsSync(place.path)).toBe(false);
});

it("名前の場所で取り置きが落ちても、次の掃除は元の pickup に取り置き、走っている別の session に触らない", async () => {
  const b = await board("kept-after-refusal");
  const { task, place } = await releasedButLeft(b, "task");
  const pickup = latestEventOfTask(b.db, task.id, "task_picked_up")!.id;
  const lock = await refuseLostCleanup(b, task, pickup);
  expect(existsSync(place.path)).toBe(true);
  expect(keptQuestions(b.db, task.id)).toHaveLength(0);
  rmSync(lock);

  expect(taskBranchLostInForce(b.db, task.id)).toBeDefined();
  const running = pickupTask(b.db, getTask(b.db, task.id)!, "deckhand", b.clock.now())!;
  const active = await pickUp(b, running);
  expect(existsSync(place.path)).toBe(true);
  writeFileSync(join(active.path, "active"), "running");
  removeReleasedTaskCheckoutsOn(b.db, b.ws, b.ws.name, b.clock.now());

  expect(statusOf(b, task)).toBe("in_progress");
  expect(keptWorkEvents(b.db, task.id)).toHaveLength(1);
  expect(keptQuestions(b.db, task.id).map((q) => q.question_kept_pickup)).toEqual([pickup]);
  expect(keptWorkEvents(b.db, task.id)[0]!.refs[0]!.ref).toBe(`refs/board/kept/${task.id}/${pickup}/0`);
  expect(existsSync(place.path)).toBe(false);
  expect(existsSync(join(active.path, "active"))).toBe(true);
});

it("解放後の取り置きが済み削除だけ落ちれば、その question に答えた後にブランチがまた失われても、次の掃除は元の checkout を読み直さず、question を足さずに消す", async () => {
  const b = await board("kept-after-release-retry");
  const { task, place } = await releasedButLeft(b, "task");
  const parent = join(place.path, "..");
  chmodSync(parent, 0o555);
  try {
    await expect(giveUp(b, task.id)).rejects.toThrow(DomainError);
  } finally {
    chmodSync(parent, 0o755);
  }
  expect(keptWorkEvents(b.db, task.id)).toHaveLength(1);
  await answer(b, keptQuestions(b.db, task.id)[0]!.id, "continue");
  rmSync(join(place.path, ".git"), { recursive: true, force: true });
  leaveUntreeablePath(place.path);
  const next = await pickUp(b, getTask(b.db, task.id)!);
  git(next.path, "branch", "side", git(next.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side"));
  // releasing the next checkout also cleans the older one, so its deletion fails again
  releaseWithRemovalBlocked(b, task, next);
  rmSync(next.path, { recursive: true });
  loseTaskBranch(b.db, b.ws, task.id, b.clock.now());

  await answerRepairedByHand(b);

  expect(keptWorkEvents(b.db, task.id)).toHaveLength(2);
  expect(heldEvents(b.db, task.id)).toHaveLength(0);
  expect(keptQuestions(b.db, task.id)).toHaveLength(2);
  expect(existsSync(place.path)).toBe(false);
});

it("ブランチが失われたまま解放して作業を全部取り置き、削除だけ落ちた checkout は、作り直したブランチがまた失われても、読み直さず question を足さずに消す", async () => {
  const b = await board("released-while-lost");
  const task = work(b, "task");
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  loseTaskBranch(b.db, b.ws, task.id, b.clock.now());
  releaseWithRemovalBlocked(b, task, place);
  expect(keptWorkEvents(b.db, task.id)).toHaveLength(1);
  await answer(b, keptQuestions(b.db, task.id)[0]!.id, "continue");
  await pickUp(b, getTask(b.db, task.id)!);
  loseTaskBranch(b.db, b.ws, task.id, b.clock.now());

  removeReleasedTaskCheckoutsOn(b.db, b.ws, b.ws.name, b.clock.now());

  expect(keptWorkEvents(b.db, task.id)).toHaveLength(1);
  expect(keptQuestions(b.db, task.id)).toHaveLength(1);
  expect(existsSync(place.path)).toBe(false);
});

it("失われたブランチの取り置きのやり直しは次の解放後にも残る", async () => {
  const b = await board("old-release-cleanup");
  const { task, place } = await releasedButLeft(b, "task");
  const pickup = latestEventOfTask(b.db, task.id, "task_picked_up")!.id;
  const lock = await refuseLostCleanup(b, task, pickup);
  const next = await pickUp(b, getTask(b.db, task.id)!);
  releaseWorkspace(b.db, next, getTask(b.db, task.id)!, b.clock.now());
  expect(existsSync(place.path)).toBe(true);
  rmSync(lock);
  await answerRepairedByHand(b);

  expect(existsSync(place.path)).toBe(false);
  expect(keptWorkEvents(b.db, task.id).map(({ pickup }) => pickup)).toEqual([pickup]);
});

it("決着後に失われた tip と解放で取り置いた別の起点を同じ question に載せる(ADR 0506 決定7)", async () => {
  const b = await board("lost-after-kept-release");
  const task = work(b, "settled");
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");
  const tip = acceptWorkerTip(b.db, place, task.id, b.clock.now(), "completion_gate").tip;
  completeAtGate(b.db, getTask(b.db, task.id)!, tip, b.clock.now());
  const side = git(place.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD~1", "-m", "side");
  git(place.path, "branch", "side", side);
  releaseWithRemovalBlocked(b, task, place);
  expect(statusOf(b, task)).toBe("done");
  const [first] = keptWorkEvents(b.db, task.id);
  expect(first!.refs.map(({ sha }) => sha)).toEqual([side]);
  await giveUp(b, task.id);
  const events = keptWorkEvents(b.db, task.id);
  const last = events.at(-1)!;
  expect(last.pickup).toBe(first!.pickup);
  expect(last.refs.map(({ sha }) => sha).sort()).toEqual([side, tip].sort());
  const questions = keptQuestions(b.db, task.id);
  expect(questions).toHaveLength(1);
  for (const { ref, sha } of last.refs) expect(questions[0]!.purpose).toContain(`${ref} at ${sha}`);
});

it("解放後に失われたブランチの復元を拒む文は checkout の在り処を言わない(ADR 0485 決定3)", async () => {
  const b = await board("restore-lost-release");
  const { task, place } = await releasedButLeft(b, "root");
  git(b.ws.path, "update-ref", "-d", `refs/heads/task/${task.id}`);
  quarantineWorkspace(b.db, b.ws.name, new Error("a human deleted a task branch"), b.clock.now());
  git(b.ws.path, "reflog", "expire", "--expire=now", "--all");
  git(b.ws.path, "gc", "--quiet", "--prune=now");

  const refusal = answerQuarantine(b, "restore the baseline");

  await expect(refusal).rejects.toThrow(`cannot restore refs/heads/task/${task.id} to `);
  await expect(refusal).rejects.not.toThrow(place.path);
});

it.each(["first creation", "recreation"])("pickup records the branch left by interrupted %s (ADR 0428 decision 1)", async (operation) => {
  const b = await board("interrupted-task-branch");
  const task = work(b, "root");
  if (operation === "recreation") {
    await commitThrough(b, task, "root.txt");
    await giveUp(b, task.id);
    expect(taskBranchLostInForce(b.db, task.id)).toBeDefined();
  }
  const ref = `refs/heads/task/${task.id}`;
  const main = git(b.ws.path, "rev-parse", "main");
  const created = createdShas(b, task);
  const allowInsert = failEventInsert(b.db, "task_branch_created");

  await expect(pickUp(b, getTask(b.db, task.id)!)).rejects.toThrow("task_branch_created write failed");
  allowInsert();

  expect(createdShas(b, task)).toEqual(created);
  expect(git(b.ws.path, "rev-parse", ref)).toBe(main);
  expect(existsSync(join(b.base, task.id, String(latestEventOfTask(b.db, task.id, "task_picked_up")!.id)))).toBe(false);

  const place = await pickUp(b, getTask(b.db, task.id)!);

  expect(git(place.path, "rev-parse", "HEAD")).toBe(main);
  expect(git(b.ws.path, "rev-parse", ref)).toBe(main);
  expect(createdShas(b, task)).toEqual([...created, main]);
  expect(taskBranchLostInForce(b.db, task.id)).toBeUndefined();
});

it.each([
  { state: "accepts the new ref value", operation: "creation", written: true },
  { state: "creates the absent ref", operation: "creation", written: false },
  { state: "creates the absent ref", operation: "recreation", written: false },
])("pickup $state while $operation is still announced in the baseline (ADR 0428 decision 1)", async ({ operation, written }) => {
  const b = await seededBoard("announced-task-branch");
  const task = work(b, "root");
  if (operation === "recreation") {
    await commitThrough(b, task, "root.txt");
    await giveUp(b, task.id);
    expect(taskBranchLostInForce(b.db, task.id)).toBeDefined();
  }
  const created = createdShas(b, task);
  const ref = `refs/heads/task/${task.id}`;
  const main = git(b.ws.path, "rev-parse", "main");
  afterTaskCopy(b, () => {
    const allowFold = dropBoardBeforeFold(b.db, { foldOnly: true });
    expect(() => boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)(ref, main, () => { if (written) git(b.ws.path, "update-ref", ref, main); })).toThrow("the board dropped");
    allowFold();
    expect(baselineRows(b.db, b.ws.name).split("\n")).toContain(`|${main} ${ref}`);
  });

  const place = await pickUp(b, getTask(b.db, task.id)!);

  expect(createdShas(b, task)).toEqual([...created, main]);
  expect(git(b.ws.path, "rev-parse", ref)).toBe(main);
  expect(git(place.path, "rev-parse", "HEAD")).toBe(main);
});

it.each([
  { kind: "direct", symbolic: false },
  { kind: "symbolic", symbolic: true },
])("pickup records the checked commit when a $kind task ref moves during fixing (ADR 0428 decision 1)", async ({ symbolic }) => {
  const b = await board("moved-after-task-branch-check");
  const parent = work(b, "parent", { workspace: undefined });
  const task = work(b, "child", { parent_id: parent.id });
  const ref = `refs/heads/task/${task.id}`;
  const target = symbolic ? "refs/heads/recovered" : ref;
  const main = git(b.ws.path, "rev-parse", "main");
  const moved = git(b.ws.path, "commit-tree", "main^{tree}", "-p", main, "-m", "outside work");
  // First capture records the ref but there is no task_branch_created yet.
  git(b.ws.path, "update-ref", target, main);
  if (symbolic) git(b.ws.path, "symbolic-ref", ref, target);
  afterAncestorRefWrite(b, parent, () => git(b.ws.path, "update-ref", target, moved, main));

  const place = await pickUp(b, task);

  expect(git(b.ws.path, "rev-parse", ref)).toBe(moved);
  expect(git(place.path, "rev-parse", "HEAD")).toBe(main);
  expect(createdShas(b, task)).toEqual([main]);
  if (symbolic) expect(git(b.ws.path, "symbolic-ref", ref)).toBe(target);
});

it("pickup never writes through a dangling symref placed after the fixing check (ADR 0428 decision 1)", async () => {
  const b = await board("symref-after-task-branch-check");
  const parent = work(b, "parent", { workspace: undefined });
  const task = work(b, "child", { parent_id: parent.id });
  const ref = `refs/heads/task/${task.id}`;
  const target = "refs/heads/unrelated";
  afterAncestorRefWrite(b, parent, () => git(b.ws.path, "symbolic-ref", ref, target));

  // ADR 0526 決定3・4: the board reads the ref before it writes, so git's own check, which differs by version, is never reached
  await expect(pickUp(b, task)).rejects.toThrow(`git could not read ${ref} in ${b.ws.path}`);

  expect(git(b.ws.path, "for-each-ref", target)).toBe("");
  expect(git(b.ws.path, "symbolic-ref", ref)).toBe(target);
  expect(createdShas(b, task)).toEqual([]);
});

it("give-up の回答が失われたブランチの作業を取り置いた後に、後の task のやり直しで拒まれても、次に通る回答は2度取り置かずに checkout を消す(ADR 0485 決定1)", async () => {
  const b = await board("kept-then-refused");
  // 解放のやり直しは task の id 順 —— 完了した task が先に取り置かれ、名前の場所の事情(残った ref の lock)で解放を負う後の task が拒む
  const [done, owing] = [work(b, "done"), work(b, "owing")].sort((p, q) => (p.id < q.id ? -1 : 1)) as [Task, Task];
  const owingPlace = await pickUp(b, owing);
  commitWork(owingPlace.path, "owing.txt", "owing\n");
  const lock = join(b.ws.path, ".git", "refs", "heads", "task", `${owing.id}.lock`);
  writeFileSync(lock, "");
  releaseWorkspace(b.db, owingPlace, getTask(b.db, owing.id)!, b.clock.now());
  rmSync(lock);
  const { place } = await movedBeforeRelease(b, done, true);

  await expect(giveUpAfter(b, () => writeFileSync(lock, ""))).rejects.toThrow(DomainError);

  expect(keptWorkEvents(b.db, done.id)).toHaveLength(1);
  expect(existsSync(place.path)).toBe(true);
  rmSync(lock);

  await answerRepairedByHand(b);

  expect(accepted(b)).toBe(true);
  expect(existsSync(place.path)).toBe(false);
  expect(keptWorkEvents(b.db, done.id)).toHaveLength(1);
  expect(keptQuestions(b.db, done.id)).toHaveLength(1);
});

/** scheduler の盤面(1回の poll で拾い、走らなかった pickup は盤面の spawn の失敗の記録と後始末に落ちる)。 */
function schedulerOn(b: Board) {
  const worker = new ScriptedWorker(b.clock);
  const slot = new Slot();
  // `afterTaskCopy` が見る場所に task の checkout を作る
  const containers = fakeContainers(undefined, new FakeWorkerArea(b.base));
  const resolve = () => b.ws;
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: () => new Promise((done) => setImmediate(() => done([]))),
    db: b.db,
    clock: b.clock,
    slot,
    worker,
    containers,
    onSpawnFailed: spawnFailureHandler({ db: b.db, clock: b.clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler({ db: b.db, clock: b.clock, slot, resolve, pollNow: () => scheduler.pollNow() }, containers, { defaultWorkspaceName: b.ws.name }),
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(b.db),
    workspacesDir: b.base,
    workspace: b.ws,
    resolveWorkspace: resolve,
  });
  onTestFinished(() => scheduler.stop());
  return worker;
}

it.each(["before comparison", "before fixing"])("scheduler quarantines a workspace when a human recreates a lost branch %s (ADR 0428 decision 2)", async (when) => {
  const b = await board("human-recreated-lost-branch");
  const task = await commitThrough(b, work(b, "root"), "root.txt");
  await giveUp(b, task.id);
  const created = createdShas(b, task);
  let value: string | undefined;
  const move = () => { value = humanMoves(b, task.id); };
  if (when === "before fixing") afterTaskCopy(b, move);
  else move();
  const worker = schedulerOn(b);

  await b.clock.advance(HOURLY);
  await vi.waitFor(() => expect(quarantineQuestion(b.db, "workspace", b.ws.name)).toBeDefined());
  await vi.waitFor(() => expect(statusOf(b, task)).toBe("todo"));

  const reason = quarantineQuestion(b.db, "workspace", b.ws.name)!.purpose;
  const stage = when === "before fixing" ? "before the task branch was fixed" : "while the checkout rested since the last session";
  expect(reason).toContain(`refs changed ${stage}`);
  expect(reason).toContain(`now: ${value} refs/heads/task/${task.id}`);
  expect(createdShas(b, task)).toEqual(created);
  expect(taskBranchLostInForce(b.db, task.id)).toBeDefined();
  expect(openQuestionOf(b, task)).toBeUndefined();
  expect(kindsOf(b, task)).not.toContain("spawn_failed");
  expect(worker.started).toEqual([]);
});

it("start_work copies an interrupted ancestor recreation even after the protected branch advances (ADR 0414 decision 2 / ADR 0428 decision 1)", async () => {
  const b = await board("interrupted-ancestor-start-work");
  const parent = await commitThrough(b, work(b, "parent"), "parent.txt");
  await giveUp(b, parent.id);
  const recreated = git(b.ws.path, "rev-parse", "main");
  const created = createdShas(b, parent);
  const allowInsert = failEventInsert(b.db, "task_branch_created");
  await expect(pickUp(b, getTask(b.db, parent.id)!)).rejects.toThrow("task_branch_created write failed");
  allowInsert();
  const advanced = git(b.ws.path, "commit-tree", "main^{tree}", "-p", recreated, "-m", "main advanced after the interruption");
  boardRefWriter(b.db, b.ws, SETUP_REF_WRITE)("refs/heads/main", advanced, () => git(b.ws.path, "update-ref", "refs/heads/main", advanced, recreated));
  const h = work(b, "write it myself", { parent_id: parent.id, assignee: HUMAN_ACTOR_ID });

  expect(await startWorkThroughHumanDoor(doorDeps(b), h.id, () => b.clock.now(), "webui")).toMatchObject({ ok: true });

  expect(createdShas(b, parent)).toEqual([...created, recreated]);
  expect(taskBranchLostInForce(b.db, parent.id)).toBeUndefined();
  expect(createdShas(b, h)).toEqual([recreated]);
  expect(git(realpathSync(workbenchPath(b.base, { task: h.id })), "rev-parse", "HEAD")).toBe(recreated);
});

it("start_work records its own branch after interrupted recreation (ADR 0428 decision 1)", async () => {
  const b = await board("interrupted-own-start-work");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const at = () => b.clock.now();
  const start = () => startWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui");
  const workbench = workbenchPath(b.base, { task: h.id });
  expect(await start()).toMatchObject({ ok: true });
  commitWork(realpathSync(workbench), "mine.txt", "mine\n");
  expect((await takeInWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")).ok).toBe(true);
  await giveUp(b, h.id);
  rmSync(workbench, { recursive: true, force: true });
  const created = createdShas(b, h);
  const main = git(b.ws.path, "rev-parse", "main");
  const allowInsert = failEventInsert(b.db, "task_branch_created");

  expect(await start()).toMatchObject({ ok: false });
  allowInsert();
  expect(existsSync(workbench)).toBe(false);
  expect(git(b.ws.path, "rev-parse", `task/${h.id}`)).toBe(main);
  expect(createdShas(b, h)).toEqual(created);
  expect(taskBranchLostInForce(b.db, h.id)).toBeDefined();

  expect(await start()).toMatchObject({ ok: true });
  expect(git(realpathSync(workbench), "rev-parse", "HEAD")).toBe(main);
  expect(createdShas(b, h)).toEqual([...created, main]);
  expect(taskBranchLostInForce(b.db, h.id)).toBeUndefined();
});

it("start_work quarantines a late ancestor ref and leaves the lineage unfixed (ADR 0414 decision 9 / ADR 0428 decision 2)", async () => {
  const b = await seededBoard("late-ref-start-work");
  const g = work(b, "G", { workspace: undefined });
  const p = work(b, "P", { parent_id: g.id });
  const h = work(b, "write it myself", { parent_id: p.id, assignee: HUMAN_ACTOR_ID });
  afterTaskCopy(b, () => humanMoves(b, p.id));

  const result = await startWorkThroughHumanDoor(doorDeps(b), h.id, () => b.clock.now(), "webui");

  const quarantine = quarantineQuestion(b.db, "workspace", b.ws.name)!;
  expect(result).toMatchObject({ ok: false, failure: { error: expect.stringContaining(`workspace ${b.ws.name} is quarantined — answer question ${quarantine.id} first`) } });
  expect(quarantine.purpose).toContain("before the task branch was fixed");
  expect(quarantine.purpose).toContain(`refs/heads/task/${p.id}`);
  for (const member of [g, p, h]) {
    expect(getTask(b.db, member.id)!.workspace).toBeNull();
    expect(createdShas(b, member)).toEqual([]);
    expect(openQuestionOf(b, member)).toBeUndefined();
  }
  for (const member of [g, h]) expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${member.id}`)).toBe("");
  expect(existsSync(workbenchPath(b.base, { task: h.id }))).toBe(false);
});

it.each([
  { offender: "parent", moves: ["parent"] },
  { offender: "child", moves: ["child"] },
  { offender: "parent", moves: ["lower", "parent"] },
] as const)("pickup refuses late changes $moves at $offender before writing any lineage (ADR 0414 decision 9 / ADR 0428 decision 2)", async ({ offender, moves }) => {
  const b = await seededBoard("late-refs-pickup");
  const root = work(b, "root", { workspace: undefined });
  const parent = work(b, "parent", { parent_id: root.id });
  const lower = work(b, "lower", { parent_id: parent.id });
  const child = work(b, "child", { parent_id: lower.id });
  const members = { root, parent, lower, child };
  // The task itself already has a branch in force on repeat pickup.
  const main = git(b.ws.path, "rev-parse", "main");
  seedThroughBoard(b, child.id, main);
  stampTaskRecord(b.db, child.id, b.ws);
  const ref = (member: Task) => `refs/heads/task/${member.id}`;
  const moved = new Map<string, string>();
  afterTaskCopy(b, () => {
    for (const name of moves) moved.set(name, humanMoves(b, members[name].id));
  });

  const pickup = pickUp(b, getTask(b.db, child.id)!);
  await expect(pickup).rejects.toBeInstanceOf(RefsMovedError);
  await expect(pickup).rejects.toThrow(`before the task branch was fixed — was: ${offender === "child" ? main : "absent"} ${ref(members[offender])}, now: ${moved.get(offender)} ${ref(members[offender])}`);

  for (const member of [root, parent, lower]) {
    expect(getTask(b.db, member.id)!.workspace).toBeNull();
    expect(createdShas(b, member)).toEqual([]);
  }
  for (const [name, member] of Object.entries(members)) {
    expect(git(b.ws.path, "for-each-ref", "--format=%(objectname)", ref(member))).toBe(moved.get(name) ?? (name === "child" ? main : ""));
  }
  expect(createdShas(b, child)).toEqual([main]);
  expect(existsSync(join(b.base, child.id, String(latestEventOfTask(b.db, child.id, "task_picked_up")!.id)))).toBe(false);
});

it.each([{ change: "appears", present: false }, { change: "moves", present: true }])("pickup refuses a task branch that $change between the git calls of the fixing-time read, and adopts no sha (ADR 0414 decision 9 / ADR 0428 decision 2)", async ({ present }) => {
  const b = await board("changed-within-fixing-read");
  const task = work(b, "root");
  const ref = `refs/heads/task/${task.id}`;
  const main = git(b.ws.path, "rev-parse", "main");
  // The first capture records the ref, but there is no task_branch_created yet.
  if (present) git(b.ws.path, "update-ref", ref, main);
  await leaveBaseline(b.db, b.ws);
  let moved: string | undefined;
  afterTaskCopy(b, () => afterGitOperation((cwd, args) => cwd === b.ws.path && ["for-each-ref", "show-ref"].includes(args[0]!), () => { moved = humanMoves(b, task.id); }));

  const pickup = pickUp(b, task);
  await expect(pickup).rejects.toBeInstanceOf(RefsMovedError);
  await expect(pickup).rejects.toThrow(`before the task branch was fixed — was: ${present ? main : "absent"} ${ref}, now: ${moved} ${ref}`);

  expect(createdShas(b, task)).toEqual([]);
});

it.each([
  { kind: "broken loose", dangling: false },
  { kind: "dangling symbolic", dangling: true },
])("pickup detects a $kind ref before fixing any ancestor (ADR 0427 decision 1 / ADR 0414 decision 9)", async ({ dangling }) => {
  const b = await seededBoard("unreadable-at-fixing");
  const parent = work(b, "parent", { workspace: undefined });
  const task = work(b, "child", { parent_id: parent.id });
  const ref = `refs/heads/task/${task.id}`;
  const target = "refs/heads/missing";
  afterTaskCopy(b, () => {
    if (dangling) {
      git(b.ws.path, "symbolic-ref", ref, target);
    } else {
      mkdirSync(join(b.ws.path, ".git", "refs", "heads", "task"), { recursive: true });
      writeFileSync(join(b.ws.path, ".git", ref), "garbage\n");
    }
  });

  await expect(pickUp(b, task)).rejects.toThrow(ref);

  expect(getTask(b.db, parent.id)!.workspace).toBeNull();
  expect(createdShas(b, parent)).toEqual([]);
  expect(existsSync(join(b.ws.path, ".git", "refs", "heads", "task", parent.id))).toBe(false);
  expect(git(b.ws.path, "for-each-ref", target)).toBe("");
  expect(createdShas(b, task)).toEqual([]);
});

it("pickup names the moved ancestor above a dangling lower ref (ADR 0414 decision 9)", async () => {
  const b = await seededBoard("moved-above-dangling");
  const parent = work(b, "parent", { workspace: undefined });
  const task = work(b, "child", { parent_id: parent.id });
  let moved: string | undefined;
  afterTaskCopy(b, () => {
    moved = humanMoves(b, parent.id);
    git(b.ws.path, "symbolic-ref", `refs/heads/task/${task.id}`, "refs/heads/missing");
  });

  const refusal: unknown = await pickUp(b, task).catch((err: unknown) => err);

  expect(refusal).toBeInstanceOf(RefsMovedError);
  expect((refusal as Error).message).toContain(`was: absent refs/heads/task/${parent.id}, now: ${moved} refs/heads/task/${parent.id}`);
});

/** A human deletes `task/<id>` outside the board. */
const humanDeletes = (path: string, taskId: string) => { git(path, "update-ref", "-d", `refs/heads/task/${taskId}`); };

/** `task` is picked up while the branch of `gone` is deleted. */
type Vanishing = { b: Board; gone: Task; task: Task };

/** A review whose repair is done, so its next pickup inspects the repair. */
async function inspecting(name: string): Promise<Vanishing> {
  const b = await board(name);
  const task = work(b, "audit", { type: "review" });
  releaseWorkspace(b.db, await pickUp(b, task), getTask(b.db, task.id)!, b.clock.now());
  const [repair] = decomposeTaskViaWorker(b.db, getTask(b.db, task.id)!, { reason: "repair the findings", children: [{ title: "repair", purpose: "why", completion_criteria: "done" }] }, "deckhand", b.clock.now());
  return { b, gone: await completeThrough(b, repair!, "repair.txt"), task };
}

const VANISHING = {
  "its own branch": async () => {
    const b = await board("vanished-own");
    const task = await commitThrough(b, work(b, "root"), "root.txt");
    return { b, gone: task, task };
  },
  "the branch of its unsettled parent": async () => {
    const b = await board("vanished-parent");
    const gone = await commitThrough(b, work(b, "parent"), "parent.txt");
    return { b, gone, task: work(b, "child", { parent_id: gone.id }) };
  },
  "the branch of its unsettled parent on a repeat pickup": async () => {
    const b = await board("vanished-parent-repeat");
    const gone = await commitThrough(b, work(b, "parent"), "parent.txt");
    return { b, gone, task: await commitThrough(b, work(b, "child", { parent_id: gone.id }), "child.txt") };
  },
  "the branch of its done parent that has not landed": async () => {
    const b = await board("vanished-done-parent");
    const parent = work(b, "parent");
    const task = work(b, "child", { parent_id: parent.id });
    return { b, gone: await completeThrough(b, parent, "parent.txt"), task };
  },
  "the branch its review reads": async () => {
    const b = await board("vanished-reviewed");
    const gone = await completeThrough(b, work(b, "parent"), "parent.txt", false);
    return { b, gone, task: listChildren(b.db, gone.id).find(({ type }) => type === "review")! };
  },
  "the branch of the repair it inspects": () => inspecting("vanished-repair"),
  "the branch of the landed repair it inspects": async () => {
    const vanishing = await inspecting("vanished-landed-repair");
    const { b, gone } = vanishing;
    appendEvent(b.db, { taskId: gone.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: git(b.ws.path, "rev-parse", "main") }, at: b.clock.now() });
    return vanishing;
  },
} satisfies Record<string, () => Promise<Vanishing>>;

const BEFORE_COPY = "before the copy was made";
const BEFORE_FIXING = "before the task branch was fixed";

it.each([
  { whose: "its own branch", moment: "comparison", stage: BEFORE_COPY },
  { whose: "its own branch", moment: "check of the copy source", stage: BEFORE_FIXING },
  { whose: "its own branch", moment: "copy", stage: BEFORE_FIXING },
  { whose: "the branch of its unsettled parent", moment: "comparison", stage: BEFORE_COPY },
  { whose: "the branch of its unsettled parent on a repeat pickup", moment: "copy", stage: BEFORE_FIXING },
  { whose: "the branch of its done parent that has not landed", moment: "comparison", stage: BEFORE_COPY },
  { whose: "the branch its review reads", moment: "comparison", stage: BEFORE_COPY },
  { whose: "the branch of the repair it inspects", moment: "comparison", stage: BEFORE_COPY },
  { whose: "the branch of the landed repair it inspects", moment: "comparison", stage: BEFORE_COPY },
] as const)("pickup stops when $whose disappears after the $moment, writes nothing, and the baseline can restore it (ADR 0414 decision 9 / ADR 0064 decision 2)", async ({ whose, moment, stage }) => {
  const { b, gone, task } = await VANISHING[whose]();
  const ref = `refs/heads/task/${gone.id}`;
  const value = git(b.ws.path, "rev-parse", ref);
  const created = listEventsOfKinds(b.db, ["task_branch_created"]);
  const otherRefs = git(b.ws.path, "for-each-ref").split("\n").filter((line) => !line.endsWith(ref));
  const baseline = baselineRows(b.db, b.ws.name);
  const vanish = () => humanDeletes(b.ws.path, gone.id);
  if (moment === "comparison") afterBaselineComparison(b.ws.path, vanish);
  else if (moment === "copy") afterTaskCopy(b, vanish);
  else beforeCopyFetch(b.base, vanish);

  const refusal: unknown = await pickUp(b, getTask(b.db, task.id)!).catch((err: unknown) => err);

  expect(refusal).toBeInstanceOf(RefsMovedError);
  expect((refusal as Error).message).toContain(`refs changed ${stage} — was: ${value} ${ref}, now: absent ${ref}`);
  expect(listEventsOfKinds(b.db, ["task_branch_created"])).toEqual(created);
  expect(git(b.ws.path, "for-each-ref").split("\n")).toEqual(otherRefs);
  expect(baselineRows(b.db, b.ws.name)).toBe(baseline);
  expect(existsSync(join(b.base, task.id, String(latestEventOfTask(b.db, task.id, "task_picked_up")!.id)))).toBe(false);

  quarantineWorkspace(b.db, b.ws.name, refusal, b.clock.now());
  await answerQuarantine(b, "restore the baseline");

  expect(git(b.ws.path, "rev-parse", ref)).toBe(value);
  const place = await pickUp(b, getTask(b.db, task.id)!);
  expect(git(place.path, "merge-base", value, "HEAD")).toBe(value);
});

it("pickup passes over the missing branch of an ancestor whose landing finished (ADR 0421 decision 5)", async () => {
  const b = await board("vanished-landed-parent");
  const parent = work(b, "parent");
  const child = work(b, "child", { parent_id: parent.id });
  await completeThrough(b, parent);
  const main = git(b.ws.path, "rev-parse", "main");
  appendEvent(b.db, { taskId: parent.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: main }, at: b.clock.now() });
  afterBaselineComparison(b.ws.path, () => humanDeletes(b.ws.path, parent.id));

  const place = await pickUp(b, child);

  expect(git(b.ws.path, "for-each-ref", `refs/heads/task/${parent.id}`)).toBe("");
  expect(git(place.path, "rev-parse", "HEAD")).toBe(main);
  expect(createdShas(b, child)).toEqual([main]);
});

it.each([
  { moment: "comparison", stage: BEFORE_COPY },
  { moment: "check of the copy source", stage: BEFORE_FIXING },
])("pickup in an interview room stops when the root's own branch disappears after the $moment and leaves no checkout (ADR 0414 decision 7 / ADR 0064 decision 2)", async ({ moment, stage }) => {
  const { db, ws, root, room, base } = await restedInterviewRoom("vanished-room-branch", false);
  onTestFinished(() => void db.close());
  const ref = `refs/heads/task/${root.id}`;
  const value = git(room.path, "rev-parse", ref);
  const created = listEventsOfKinds(db, ["task_branch_created"]);
  const baseline = baselineRows(db, room.name);
  const places = readdirSync(base).sort();
  const vanish = () => humanDeletes(room.path, root.id);
  if (moment === "comparison") afterBaselineComparison(room.path, vanish);
  else beforeCopyFetch(base, vanish);

  const refusal: unknown = await pickUpInterviewRoot(db, root, ws).catch((err: unknown) => err);

  expect(refusal).toBeInstanceOf(RefsMovedError);
  expect((refusal as Error).message).toBe(`workspace ${root.id}: refs changed ${stage} — was: ${value} ${ref}, now: absent ${ref}`);
  expect(git(room.path, "for-each-ref", ref)).toBe("");
  expect(baselineRows(db, room.name)).toBe(baseline);
  expect(places).toContain(root.id);
  expect(readdirSync(base).sort()).toEqual(places);
  expect(listEventsOfKinds(db, ["task_branch_created"])).toEqual(created);
});

it.each([
  { moment: "comparison", workbenchOnDisk: false, stage: BEFORE_COPY },
  { moment: "comparison", workbenchOnDisk: true, stage: BEFORE_COPY },
  { moment: "check of the copy source", workbenchOnDisk: false, stage: BEFORE_FIXING },
  { moment: "copy", workbenchOnDisk: false, stage: BEFORE_FIXING },
])("start_work quarantines when its own branch disappears after the $moment and leaves the workbench as it was (on disk: $workbenchOnDisk) (ADR 0414 decision 2 / ADR 0064 decision 2)", async ({ moment, workbenchOnDisk, stage }) => {
  const b = await board("vanished-start-work");
  const h = work(b, "write it myself", { assignee: HUMAN_ACTOR_ID });
  const at = () => b.clock.now();
  const start = () => startWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui");
  const workbench = workbenchPath(b.base, { task: h.id });
  expect(await start()).toMatchObject({ ok: true });
  commitWork(realpathSync(workbench), "mine.txt", "mine\n");
  expect((await takeInWorkThroughHumanDoor(doorDeps(b), h.id, at, "webui")).ok).toBe(true);
  if (!workbenchOnDisk) rmSync(workbench, { recursive: true, force: true });
  const workbenchRefs = () => (existsSync(workbench) ? git(realpathSync(workbench), "for-each-ref") : undefined);
  const before = workbenchRefs();
  const ref = `refs/heads/task/${h.id}`;
  const value = git(b.ws.path, "rev-parse", ref);
  const created = createdShas(b, h);
  const baseline = baselineRows(b.db, b.ws.name);
  const vanish = () => humanDeletes(b.ws.path, h.id);
  if (moment === "comparison") afterBaselineComparison(b.ws.path, vanish);
  else if (moment === "copy") afterTaskCopy(b, vanish);
  else beforeCopyFetch(b.base, vanish);

  expect(await start()).toMatchObject({ ok: false, failure: { error: expect.stringContaining(`workspace ${b.ws.name} is quarantined`) } });

  expect(quarantineQuestion(b.db, "workspace", b.ws.name)!.purpose).toContain(`refs changed ${stage} — was: ${value} ${ref}, now: absent ${ref}`);
  expect(workbenchRefs()).toBe(before);
  expect(git(b.ws.path, "for-each-ref", ref)).toBe("");
  expect(baselineRows(b.db, b.ws.name)).toBe(baseline);
  expect(createdShas(b, h)).toEqual(created);
});

// #3878: 固定の書くループは下の祖先の fork 元を読む(`createTaskBranch`)が、そこで帰り先なしにはならない —— 作り直す2人の間に死んだ祖先は
// 未決着のまま挟まらない。task 自身のブランチが在れば固定の前の系譜の読みは飛ぶので、止めているのはその読みでなく give-up の倒し
it("作り直す祖先 G と B の間に死んだ D が挟まる木は、give-up が D の下の未決着の B と C を倒す —— C が自分のブランチを持っていても(ADR 0380 決定2、#3878)", async () => {
  const b = await board("dead-between-fixed-ancestors");
  const g = work(b, "G");
  const d = work(b, "D", { parent_id: g.id });
  // B は人間が登録した子 —— D の完了を待たせない
  const lower = work(b, "B", { parent_id: d.id });
  // C が先に切り(G・D・B もここで固定される)、その後に G と B が commit を積む —— `task/<C>` はそれらを含まず、give-up で失われない
  const c = await commitThrough(b, work(b, "C", { parent_id: lower.id }), "c.txt");
  await commitThrough(b, getTask(b.db, g.id)!, "g.txt");
  await commitThrough(b, getTask(b.db, lower.id)!, "b.txt");
  await completeUndelivered(b, getTask(b.db, d.id)!, "d.txt");
  expect([statusOf(b, d), statusOf(b, lower)]).toEqual(["done", "todo"]);

  await giveUp(b, g.id, d.id, lower.id);

  expect(taskBranchLostInForce(b.db, c.id)).toBeUndefined();
  expect([g, d, lower].map(({ id }) => taskBranchLostInForce(b.db, id) !== undefined)).toEqual([true, true, true]);
  expect([statusOf(b, g), statusOf(b, lower), statusOf(b, c)]).toEqual(["todo", "cancelled", "cancelled"]);
});

it("失われた event の無い解放済みの checkout は消える(ADR 0369 決定7)", async () => {
  const b = await board("released-removed");
  const task = work(b, "task");
  const place = await pickUp(b, task);
  commitWork(place.path, "task.txt", "task\n");

  releaseWorkspace(b.db, place, getTask(b.db, task.id)!, b.clock.now());

  expect(existsSync(place.path)).toBe(false);
});

// ADR 0407 決定1: 効いている失われた event を持つ task は着地が終わったと読む —— 種類によらず収束の候補に入らず、失われたブランチを git で読まない。
// 形は #3582 の読み手の表の行。remote-backed の盤面で、失わせるのは盤面の口(基準も一緒に動く)で、event は give-up が書く形を手で刻む。

type RemoteBoard = { db: Db; clock: FakeClock; workspace: WorkspaceConfig; github: FakeGitHubClient; landing: Landing };

/** `others`: 同じ盤面のほかの workspace(先に `makeLandingWorkspace` で作る)—— 収束はその名前の task をそこへ解決する。 */
async function remoteBoard(name: string, others: WorkspaceConfig[] = []): Promise<RemoteBoard> {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const resolveWorkspace = others.length > 0 ? (named: string | null) => others.find((other) => other.name === named) ?? workspace : undefined;
  return { db, clock, workspace, github, landing: createLanding({ defaultAgentName: "tako", db, clock, workspace, resolveWorkspace, github }) };
}

/** setup のみ: 盤面の口で `task/<id>` を消し、give-up と同じ `task_branch_lost` を消した tip で刻む。 */
function loseThroughBoard(c: RemoteBoard, task: Task): void {
  const ref = `refs/heads/task/${task.id}`;
  const sha = git(c.workspace.path, "rev-parse", ref);
  boardRefWriter(c.db, c.workspace, SETUP_REF_WRITE)(ref, "", () => git(c.workspace.path, "update-ref", "-d", ref));
  appendEvent(c.db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "task_branch_lost", sha }, at: c.clock.now() });
}

/** 収束が PR #1 を開き、その後に盤面の経路で根に commit を載せた(まだ push していない)根。 */
async function prRootWithUnpushedCommit(c: RemoteBoard): Promise<Task> {
  const root = await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), "feature.txt", "ready\n");
  await c.landing.converge();
  expect(getTask(c.db, root.id)!.pr_number).toBe(1);
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, root, "late.txt", "not pushed yet\n");
  return root;
}

type LoseOnRemote = (c: RemoteBoard) => Promise<void>;

const loseUnedited: LoseOnRemote = async (c) => {
  const task = landingWork(c.db, c.clock);
  const place = await prepareAtPickup(c.db, c.workspace, task);
  releaseWorkspace(c.db, place, finish(c.db, c.clock, task, acceptWorkerTip(c.db, place, task.id, c.clock.now(), "completion_gate").tip), c.clock.now(), true, undefined, undefined, true);
  loseThroughBoard(c, task);
};
const loseDead: LoseOnRemote = async (c) =>
  loseThroughBoard(c, await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), "dead.txt", "lost\n"));
const loseTransparentByAncestor: LoseOnRemote = async (c) => {
  const parent = landingWork(c.db, c.clock);
  const child = await completeThroughTaskCheckout(c.db, c.clock, c.workspace, attachUnsettledChild(c.db, c.clock, parent.id), "child.txt", "child\n");
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, getTask(c.db, parent.id)!, "parent.txt", "parent\n");
  // 親が内容で着地を終えた記録を置く(ADR 0265 決定3、#3582 の実測)
  appendEvent(c.db, { taskId: parent.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_finished", pr_number: 1, basis: "content", landed_tip: "0".repeat(40) }, at: c.clock.now() });
  loseThroughBoard(c, child);
  loseThroughBoard(c, getTask(c.db, parent.id)!);
};

/** [形の名前, 盤面の名前, 失わせ方] —— #3582 の読み手の表の行。 */
const LOST_SHAPES: Array<[string, string, LoseOnRemote]> = [
  ["編集の無い", "unedited", loseUnedited],
  ["死んだ", "dead", loseDead],
  ["祖先の記録で透明", "transparent-by-ancestor", loseTransparentByAncestor],
  ["PR open で push 前の commit あり", "pr-open-unpushed", async (c) => loseThroughBoard(c, await prRootWithUnpushedCommit(c))],
  [
    "PR merged",
    "pr-merged",
    async (c) => {
      loseThroughBoard(c, await prRootWithUnpushedCommit(c));
      c.github.scriptMergedOutside(1);
    },
  ],
  [
    "PR closed",
    "pr-closed",
    async (c) => {
      loseThroughBoard(c, await prRootWithUnpushedCommit(c));
      c.github.scriptClosedOutside(1);
    },
  ],
];

it.each(LOST_SHAPES)("失われた event が効いている done の work(%s)は収束の候補に入らず、昇格失敗の question も `unknown revision` も出ない(ADR 0407 決定1)", async (_, slug, lose) => {
  const c = await remoteBoard(`lost-not-a-candidate-${slug}`);
  await lose(c);
  const lost = listEventsOfKinds(c.db, ["task_branch_lost"]).map(({ task_id }) => task_id!);

  const { result: verdicts, reads } = await gitReadsOf(lost, async () => [...(await c.landing.converge()), ...(await c.landing.converge())]);

  expect(reads).toEqual([]);
  expect(verdicts.filter(({ taskId }) => lost.includes(taskId))).toEqual([]);
  expect(lost.flatMap((id) => promotionFailures(c.db, id))).toEqual([]);
  expect(JSON.stringify([verdicts, listBoard(c.db)])).not.toContain("unknown revision");
});

it.each([
  ["編集の無い", "unedited", loseUnedited, null],
  ["死んだ", "dead", loseDead, "branch_lost"],
  ["祖先の記録で透明", "transparent-by-ancestor", loseTransparentByAncestor, null],
] as const)("行の着地の状態: 失われた event が効いている done の work は、死んだときだけ `branch_lost` を出す(%s)(ADR 0407 帰結、ADR 0265 Status 追記)", async (_, slug, lose, expected) => {
  const c = await remoteBoard(`lost-landing-state-${slug}`);
  await lose(c);
  const lost = listEventsOfKinds(c.db, ["task_branch_lost"]).map(({ task_id }) => getTask(c.db, task_id!)!);
  // 祖先の記録で透明な形の親は自分の `landing_finished` を先に出す
  const own = lost.filter((task) => listEventsOfKinds(c.db, ["landing_finished"]).every(({ task_id }) => task_id !== task.id));

  expect(own.map((task) => landingState(c.db, task))).toEqual(own.map(() => expected));
});

it("死んだ PR の根の下の完了した子は帰り先なしで、着地の根にも着地を待つ完了タスクにもならず、昇格失敗の question も立たない(ADR 0407 決定1・3、ADR 0380 決定3)", async () => {
  const b = await board("dead-pr-root-no-return-child");
  const root = work(b, "root");
  const child = await completeThrough(b, work(b, "child", { parent_id: root.id }), "child.txt");
  // 子の merge back の後に根が自分の commit を積む —— 子のブランチからは根の tip が届かず、根は give-up で失われて死ぬ
  const done = await completeThrough(b, root, "root.txt");
  recordPrOpened(b.db, done, 1, git(b.ws.path, "rev-parse", `task/${root.id}`), b.clock.now(), { merge: "escalate" }, false);
  await giveUp(b, root.id);
  expect(accepted(b)).toBe(true);

  const { result: verdicts, reads } = await gitReadsOf([root.id], () => landingFor(b).converge());

  expect(lineageOf(b, child)).toEqual(NO_RETURN);
  expect(reads).toEqual([]);
  expect(verdicts.map(({ taskId }) => taskId)).not.toContain(child.id);
  expect(openLandingQuestions(b, child)).toEqual([]);
  expect(taskIdsAwaitingLandingInWorkspace(b.db, () => b.ws, b.ws.name)).toEqual([]);
  expect(landingState(b.db, getTask(b.db, child.id)!)).toBeNull();
});

it("PR の閉じた根が失われても、その下の子を塞ぐ根の読み(`blockingRootOf`)は失われたブランチを git で読まない —— 系譜が失われた根へ帰らない(ADR 0407 決定1、ADR 0380 決定3、ADR 0265 決定6)", async () => {
  const b = await board("closed-lost-root-blocks");
  const root = await prRoot(b, "closed", "escalate", 1);
  appendEvent(b.db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_close_observed", pr_number: 1 }, at: b.clock.now() });
  const child = work(b, "child", { parent_id: root.id });
  await giveUp(b, root.id);

  const { result, reads } = await gitReadsOf([root.id], () => blockingRootOf(b.db, () => b.ws)(getTask(b.db, child.id)!));

  expect(reads).toEqual([]);
  expect(result).toBeNull();
});

it("失われた PR の根の下の子孫は、開いた PR の根に外されずに系譜の読みへ渡る —— 透明な根を飛ばして保護ブランチへ帰る子は自分で根になって着地する(ADR 0407 決定1・3、ADR 0380 決定3)", async () => {
  const b = await seededBoard("lost-pr-root-descendant");
  const root = work(b, "root");
  seedThroughBoard(b, root.id, git(b.ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "created here, never edited"));
  completeOnTaskBranch(b.db, root, "worker", b.clock.now());
  recordPrOpened(b.db, getTask(b.db, root.id)!, 1, git(b.ws.path, "rev-parse", `task/${root.id}`), b.clock.now(), { merge: "escalate" }, false);
  const child = await completeUndelivered(b, work(b, "child", { parent_id: root.id }), "child.txt");
  await giveUp(b, root.id);
  expect(accepted(b)).toBe(true);

  const verdicts = await landingFor(b).converge();

  expect(verdicts.find(({ taskId }) => taskId === child.id)?.verdict).toEqual({ kind: "landed", form: "local_merge_question" });
});

/** 人間が `task/<id>` を消し、届かなくなった commit を gc で失わせる。`alsoOnFork` なら push 済みの出元 repo のブランチとその写しも消す —— 取り戻せない。 */
function loseByHand(c: RemoteBoard, task: Task, alsoOnFork = false): void {
  const ref = `refs/heads/task/${task.id}`;
  if (alsoOnFork) git(c.workspace.path, "update-ref", "-d", headRepoRecord(c.workspace, `task/${task.id}`));
  for (const repo of alsoOnFork ? [c.workspace.path, c.workspace.head_repo!] : [c.workspace.path]) {
    git(repo, "update-ref", "-d", ref);
    git(repo, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "--quiet", "--prune=now");
  }
}

/** workspace の Quarantine を立て、盤面の印を読む受理(`c.landing` を渡す)で give-up と答える。 */
function giveUpOnRemote(c: RemoteBoard) {
  if (!quarantineQuestion(c.db, "workspace", c.workspace.name)) quarantineWorkspace(c.db, c.workspace.name, new Error("a human deleted task branches"), c.clock.now());
  return submitAnswer(
    { db: c.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: c.db, clock: c.clock, workspace: c.workspace, landing: c.landing }) },
    quarantineQuestion(c.db, "workspace", c.workspace.name)!,
    [GIVE_UP],
    undefined,
    () => c.clock.now(),
    "webui",
  );
}

/** 収束が次に GitHub の `call`(PR の作成か PR の状態の読み)を呼ぶ要求の最中(呼んで返す前)に `during` を1度走らせ、その結果(通れば
 *  undefined、拒まれればその error)を返す口。 */
function duringNext(c: RemoteBoard, call: "createPullRequest" | "getPullRequestState", during: () => Promise<unknown>): () => unknown {
  const github = c.github as unknown as Record<typeof call, (...args: unknown[]) => Promise<unknown>>;
  const original = github[call].bind(c.github);
  let outcome: unknown = "not run";
  let pending: (() => Promise<unknown>) | undefined = during;
  github[call] = async (...args) => {
    const act = pending;
    pending = undefined;
    if (act) outcome = await act().then(() => undefined, (err: unknown) => err);
    return original(...args);
  };
  return () => outcome;
}

it("収束の回の途中で give-up が通った根は、同じ回で撃たれない —— 根ごとに着地の終わりの述語を読み直す(ADR 0407 決定1)", async () => {
  // ADR 0407 決定2 追記(#3732): 着地中の workspace の give-up は拒まれる —— 回の途中で通るのは別の workspace の give-up なので、失う根はそこに置く
  const { workspace: other } = await makeLandingWorkspace("given-up-mid-pass-other");
  const c = await remoteBoard("given-up-mid-pass", [other]);
  const elsewhere = { ...c, workspace: other };
  const first = await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), "first.txt", "first\n");
  const lost = await completeThroughTaskCheckout(c.db, c.clock, other, landingWork(c.db, c.clock, other.name), "lost.txt", "lost\n");
  const outcome = duringNext(c, "createPullRequest", () => {
    loseByHand(elsewhere, lost);
    return giveUpOnRemote(elsewhere);
  });

  const { result: verdicts, reads } = await gitReadsOf([lost.id], () => c.landing.converge());

  expect(outcome()).toBeUndefined();
  expect(taskBranchLostInForce(c.db, lost.id)).toBeDefined();
  expect(verdicts.find(({ taskId }) => taskId === first.id)?.verdict).toMatchObject({ kind: "landed", form: "pull_request_opened" });
  expect(verdicts.map(({ taskId }) => taskId)).not.toContain(lost.id);
  expect(reads).toEqual([]);
  expect(promotionFailures(c.db, lost.id)).toEqual([]);
  expect(JSON.stringify([verdicts, listBoard(c.db)])).not.toContain("unknown revision");
});

it("収束が根の PR を作っている間(push から記録まで)は処理中の印を持ち、その根を失わせる give-up は何も書かずに拒まれる —— 作り終えた後の give-up は通る(ADR 0407 決定2、ADR 0236)", async () => {
  const c = await remoteBoard("give-up-during-pr-creation");
  const root = await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), "root.txt", "root\n");
  const outcome = duringNext(c, "createPullRequest", () => {
    loseByHand(c, root, true);
    return giveUpOnRemote(c);
  });

  await c.landing.converge();

  expect(outcome()).toBeInstanceOf(DomainError);
  expect(String(outcome())).toContain(`the board is looking for or opening the PR of task ${root.id} right now — answer again in a moment`);
  expect(lostEvents(c.db)).toEqual([]);
  expect(quarantineQuestion(c.db, "workspace", c.workspace.name)).toBeDefined();

  await giveUpOnRemote(c);

  expect(quarantineQuestion(c.db, "workspace", c.workspace.name)).toBeUndefined();
  expect(taskBranchLostInForce(c.db, root.id)).toBeDefined();
});

const landingRefusal = (c: RemoteBoard, root: Task) => landingInWorkspaceRefusal(root.id, c.workspace.name);

it.each([
  ["open", false],
  ["merged", true],
] as const)("収束が記録済みの PR(%s)の根を着地させている間は、印の無い await の中でも、その workspace の give-up は何も書かずに拒まれる —— 着地が終われば通る(ADR 0407 決定2 追記、#3732)", async (state, merged) => {
  const c = await remoteBoard(`give-up-while-landing-${state}`);
  const root = await prRootWithUnpushedCommit(c);
  if (merged) c.github.scriptMergedOutside(1);
  const outcome = duringNext(c, "getPullRequestState", () => {
    loseByHand(c, root, true);
    return giveUpOnRemote(c);
  });

  await c.landing.converge();

  expect(outcome()).toBeInstanceOf(DomainError);
  expect(String(outcome())).toContain(landingRefusal(c, root));
  expect(lostEvents(c.db)).toEqual([]);
  expect(quarantineQuestion(c.db, "workspace", c.workspace.name)).toBeDefined();
  expect(promotionFailures(c.db, root.id)).toEqual([]);

  await giveUpOnRemote(c);

  expect(quarantineQuestion(c.db, "workspace", c.workspace.name)).toBeUndefined();
  expect(taskBranchLostInForce(c.db, root.id)).toBeDefined();
});

it("着地中の根の子孫だけを失わせる give-up も、その workspace の着地中は拒まれる(ADR 0407 決定2 追記、#3732)", async () => {
  const c = await remoteBoard("give-up-descendant-while-landing");
  const root = await prRootWithUnpushedCommit(c);
  // 未決着の子は根の着地を塞ぐ(`landingBlock`)ので、着地がその読みを越えた後の await の中で付けて失わせる
  let child!: Task;
  const outcome = duringNext(c, "getPullRequestState", async () => {
    child = attachUnsettledChild(c.db, c.clock, root.id);
    await commitThroughTaskCheckout(c.db, c.clock, c.workspace, child, "child.txt", "never merged back\n");
    loseByHand(c, child);
    return giveUpOnRemote(c);
  });

  await c.landing.converge();

  expect(String(outcome())).toContain(landingRefusal(c, root));
  expect(lostEvents(c.db)).toEqual([]);

  await giveUpOnRemote(c);

  expect(taskBranchLostInForce(c.db, child.id)).toBeDefined();
});

it("着地が止まって抜けても(ref の比較が workspace を Quarantine に入れる)、着地中は残らず、続く give-up は通る(ADR 0407 決定2 追記、#3732)", async () => {
  const c = await remoteBoard("give-up-after-stopped-landing");
  const root = await prRootWithUnpushedCommit(c);
  loseByHand(c, root, true);

  const verdicts = await c.landing.converge();

  expect(verdicts.find(({ taskId }) => taskId === root.id)?.verdict).toMatchObject({ kind: "quarantined" });

  await giveUpOnRemote(c);

  expect(quarantineQuestion(c.db, "workspace", c.workspace.name)).toBeUndefined();
  expect(taskBranchLostInForce(c.db, root.id)).toBeDefined();
});

it("着地が想定外の例外で抜けても、着地中は残らず、続く give-up は通る(ADR 0407 決定2 追記、#3732)", async () => {
  const c = await remoteBoard("give-up-after-thrown-landing");
  const root = await prRootWithUnpushedCommit(c);
  vi.spyOn(console, "error").mockImplementation(() => {});
  // PR の状態の読みが落ち、その失敗の question の登録も1回だけ落ちる —— 着地は根ごとの catch へ例外で抜ける
  c.github.getPullRequestState = async () => {
    failPrepareOnce(c.db, "INSERT INTO tasks", "the board hit a bug");
    throw new Error("GitHub is unreachable");
  };

  const verdicts = await c.landing.converge();

  expect(verdicts.find(({ taskId }) => taskId === root.id)?.verdict).toMatchObject({ kind: "failed", reason: "landing_failed" });

  loseByHand(c, root, true);
  await giveUpOnRemote(c);

  expect(quarantineQuestion(c.db, "workspace", c.workspace.name)).toBeUndefined();
  expect(taskBranchLostInForce(c.db, root.id)).toBeDefined();
});

it("別の workspace の根を着地させている間の give-up は通る(ADR 0407 決定2 追記、#3732)", async () => {
  const { workspace: other } = await makeLandingWorkspace("give-up-elsewhere-while-landing-other");
  const c = await remoteBoard("give-up-elsewhere-while-landing", [other]);
  const elsewhere = { ...c, workspace: other };
  await prRootWithUnpushedCommit(c);
  const unfinished = landingWork(c.db, c.clock, other.name);
  await commitThroughTaskCheckout(c.db, c.clock, other, unfinished, "unfinished.txt", "not landed\n");
  const outcome = duringNext(c, "getPullRequestState", () => {
    loseByHand(elsewhere, unfinished);
    return giveUpOnRemote(elsewhere);
  });

  await c.landing.converge();

  expect(outcome()).toBeUndefined();
  expect(quarantineQuestion(c.db, "workspace", other.name)).toBeUndefined();
  expect(taskBranchLostInForce(c.db, unfinished.id)).toBeDefined();
});

// ADR 0492 決定6(#4669): 根の追いつきの作業台は question が開いている間だけ `task/<root>` の生きている受け手で、その question は書く先のブランチの
// 喪失で閉じる —— give-up の後は受け手として数えない
it("追いつきの作業台の question が開いた根の `task/<root>` を諦めると、その question は閉じ、`task/<root>` の生きている受け手に数えない", async () => {
  const c = await catchUpConflictRoot("lost-root-closes-catch-up-workbench", { fallen: true });
  await convergeOn(c.landing, c.repair.id);
  const [failure] = promotionFailures(c.db, c.repair.id);
  const protectedRef = "refs/remotes/origin/main";
  expect(liveCatchUpWorkbench(c.db, c.repair.id, protectedRef)).toBe(failure!.id);

  loseByHand(c, c.repair);
  await giveUpOnRemote(c);

  expect(quarantineQuestion(c.db, "workspace", c.workspace.name)).toBeUndefined();
  expect(getTask(c.db, failure!.id)!.status).toBe("done");
  expect(liveCatchUpWorkbench(c.db, c.repair.id, protectedRef)).toBeUndefined();
});
