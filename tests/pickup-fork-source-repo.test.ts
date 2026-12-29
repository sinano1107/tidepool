import { expect, it, onTestFinished, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { taskRecordOf } from "../src/declarations.js";
import { listEvents } from "../src/events.js";
import { startWorkThroughHumanDoor } from "../src/human-verbs.js";
import { landingState } from "../src/landing.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import { questionKindOf } from "../src/question-kind.js";
import { startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { finishTask, getTask, hasTaskBranch, listChildren, logDecision, registerTask, type Task } from "../src/tasks.js";
import { commitTriage, raiseObjection, startTriage } from "../src/triage.js";
import { queueReturnHandler, spawnFailureHandler } from "../src/watchdog.js";
import { declaredRepoDisagreement, openInterviewRoom, refreshProtectedBranch, releaseWorkspace } from "../src/workspace.js";
import { fakeContainers, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeRemoteBackedWorkspace, pickUpInterviewRoot, shimGit } from "./harness.js";
import { giveHeadRepo, mergeOnGitHub, openBoard, reefWithPrRootAndChild, registeredReef, reRegister } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// ADR 0419 決定5(#3924): ブランチを初めて切る task は、分かれる元の task の宣言の repo の記録を今の宣言と比べる。domain 層の釘(ADR 0107)。
// 食い違いは削除の扉と登録の扉だけで組み、status は書き換えない。

type NewRepo = "without the content" | "with the content" | "unrelated history";

/** `reef` の根の着地を終え(`landed` は GitHub の merge を収束が読み、`deleted` は削除の扉が終える)、同じ checkout を別の repo で登録し直す。 */
async function movedUnderEndedRoot(ending: "landed" | "deleted", newRepo: NewRepo) {
  const c = await reefWithPrRootAndChild();
  const old = c.workspace;
  if (ending === "landed") {
    await mergeOnGitHub(old, c.root.id);
    c.github.scriptMergedOutside(1);
    await refreshProtectedBranch(c.db, old, undefined, () => c.clock.now(), null);
    await c.landing.converge();
  }
  let repo: string;
  if (newRepo === "without the content") repo = (await makeRemoteBackedWorkspace("fork-source-moved")).workspace.repo!;
  else {
    repo = await tempDir("tidepool-fork-source-moved-");
    if (newRepo === "with the content") {
      git(repo, "clone", "--quiet", "--bare", old.repo!, ".");
      if (ending === "deleted") await mergeOnGitHub({ ...old, repo }, c.root.id);
    } else {
      git(repo, "init", "--quiet", "--bare", "-b", "main");
      const tree = git(repo, "hash-object", "-t", "tree", "-w", "/dev/null");
      git(repo, "update-ref", "refs/heads/main", git(repo, "commit-tree", tree, "-m", "another project"));
    }
  }
  await reRegister(c.db, c.reef, { name: "reef", path: old.path, repo }, () => {
    git(old.path, "remote", "set-url", "origin", repo);
    git(old.path, "remote", "remove", "head-repo");
    if (newRepo === "unrelated history") {
      git(old.path, "fetch", "--quiet", "origin");
      git(old.path, "reset", "--quiet", "--hard", "origin/main");
    }
  }, c.landing);
  expect(landingState(c.db, getTask(c.db, c.root.id)!)).toBe(ending === "landed" ? "landed" : "workspace_deleted");
  return { ...c, old, repo };
}

type Board = Pick<Awaited<ReturnType<typeof reefWithPrRootAndChild>>, "db" | "clock" | "reef" | "root">;
type Moved = Awaited<ReturnType<typeof movedUnderEndedRoot>>;

const childOf = ({ db, clock, root }: Board, type: "work" | "review" | "memory_repair", assignee?: string) =>
  registerTask(db, { type, title: type, purpose: "p", completion_criteria: "c", parent_id: root.id, assignee }, clock.now(), ...HUMAN_WEBUI);

/** 根の判断の行への異議から立つ RCA。 */
function rcaOf({ db, clock, root }: Board): Task {
  const entry = logDecision(db, root, "ship this implementation", "worker", clock.now(), "worker");
  startTriage(db, clock.now());
  raiseObjection(db, entry, "redo it", clock.now());
  commitTriage(db, clock.now());
  return listChildren(db, root.id).find(({ title }) => title.startsWith("rca"))!;
}

async function poll({ db, clock, reef }: Board) {
  const calls = await shimGit();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const containers = fakeContainers();
  const slot = new Slot();
  const worker = new ScriptedWorker(clock);
  const teardown = { db, clock, slot, resolve: reef.resolve, pollNow: () => scheduler.pollNow() };
  const scheduler = startScheduler({
    db, clock, slot, worker, containers, workspace: reef.resolve("reef"),
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    onSpawnFailed: spawnFailureHandler(teardown, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler(teardown, containers, { defaultWorkspaceName: "reef" }),
    onInstructionStop: () => {},
    resolveWorkspace: reef.resolve,
    workspacesDir: reef.admin.workspacesBaseDir,
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
  });
  onTestFinished(() => scheduler.stop());
  await scheduler.rerunPoll();
  return { worker, calls };
}

const openQuestions = (db: Db, task: Task) => listChildren(db, task.id).filter(({ type, status }) => type === "question" && status === "todo");
const recordOf = (db: Db, task: Task) => taskRecordOf(db, task.id, task.workspace);

function expectForkSourceStop(c: Moved, task: Task, { worker, calls }: Awaited<ReturnType<typeof poll>>) {
  expect(openQuarantineQuestion(c.db, "workspace", "reef")).toBeUndefined();
  const questions = openQuestions(c.db, task);
  expect(questions).toHaveLength(1);
  const [question] = questions;
  expect(question!.title).toMatch(/^the workspace's repo changed under this task: /);
  expect(question!.purpose).toContain(`task/${c.root.id} cannot be carried: the board recorded repo ${c.old.repo} for it, but workspace reef now declares repo ${c.repo}`);
  expect(questionKindOf(question!)).toMatchObject({ kind: "failure", cancel_option: "abandon" });
  expect(question!.question_items?.[0]?.options).toEqual(["abandon"]);
  expect(getTask(c.db, task.id)!.status).toBe("todo");
  expect(listEvents(c.db, task.id).filter(({ kind }) => kind === "spawn_failed")).toEqual([]);
  expect(worker.started).toEqual([]);
  expect(hasTaskBranch(c.db, task.id)).toBe(false);
  expect(recordOf(c.db, task)).toMatchObject({ declared_repo: null, purelyLocal: false });
  // 比較は保護ブランチの fetch の後にある(#3920 の 2026-11-28 の決定)—— 新しい repo へ運ばれるものは無い
  expect(calls().filter(({ args }) => args.includes("push"))).toEqual([]);
}

it.each([
  ["着地済みの根の下の review", "landed", "without the content", (c: Board) => childOf(c, "review")],
  ["着地済みの根の下の記憶の修理子", "landed", "without the content", (c: Board) => childOf(c, "memory_repair")],
  ["削除で着地が終わった根の下の RCA", "deleted", "without the content", rcaOf],
  ["履歴を共有しない repo へ移した、着地済みの根の下の review", "landed", "unrelated history", (c: Board) => childOf(c, "review")],
] as const)("別の repo で登録し直した名前で、%s の初回の pickup は、その task だけが新しい repo を記録せずに止まり、出口は cancel だけである (ADR 0419 決定5)", async (_name, ending, newRepo, add) => {
  const c = await movedUnderEndedRoot(ending, newRepo);
  const task = add(c);

  expectForkSourceStop(c, task, await poll(c));
  expect(git(c.old.path, "for-each-ref", `refs/heads/task/${task.id}`)).toBe("");
});

it("登録し直した checkout に在る `task/<id>` を採る初回の pickup も、分かれる元の記録で止まる (ADR 0419 決定5 / ADR 0428)", async () => {
  const c = await movedUnderEndedRoot("landed", "without the content");
  const task = childOf(c, "review");
  git(c.old.path, "branch", `task/${task.id}`, `task/${c.root.id}`);

  expectForkSourceStop(c, task, await poll(c));
});

it.each([
  ["着地済みの根の下の review", "landed", (c: Board) => childOf(c, "review")],
  ["削除で着地が終わった根の下の RCA", "deleted", rcaOf],
] as const)("新しい repo の保護ブランチが分かれる元の内容を持てば、%s は走り、新しい repo を記録する (ADR 0419 決定5)", async (_name, ending, add) => {
  const c = await movedUnderEndedRoot(ending, "with the content");
  const task = add(c);

  const { worker } = await poll(c);

  expect(worker.started.map(({ id }) => id)).toEqual([task.id]);
  expect(openQuestions(c.db, task)).toEqual([]);
  expect(recordOf(c.db, task).declared_repo).toBe(c.repo);
});

// ADR 0500 決定2: work の系譜は着地を終えた祖先を飛ばすので、work は旧い repo の内容から分かれず、止まるものが無い
it.each([
  ["work の pickup", undefined],
  ["人間担当の work の start_work", HUMAN_ACTOR_ID],
] as const)("別の repo で登録し直した名前で、着地済みの根の下の %s は、新しい repo の保護ブランチから分かれて始まる (ADR 0500 決定2)", async (_name, assignee) => {
  const c = await movedUnderEndedRoot("landed", "without the content");
  const task = childOf(c, "work", assignee);

  if (assignee === undefined) {
    const { worker } = await poll(c);
    expect(worker.started.map(({ id }) => id)).toEqual([task.id]);
  } else {
    const deps = { db: c.db, pollNow: () => {}, workspace: c.reef.resolve("reef"), resolveWorkspace: c.reef.resolve, workspacesDir: c.reef.admin.workspacesBaseDir };
    expect(await startWorkThroughHumanDoor(deps, task.id, () => c.clock.now(), "webui")).toMatchObject({ ok: true });
  }

  expect(git(c.old.path, "rev-parse", `task/${task.id}`)).toBe(git(c.repo, "rev-parse", "main"));
});

it("別の repo で登録し直した名前で、旧い repo を記録した面接の根の下の RCA は比べられずに走る (ADR 0419 決定5)", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("interview-old");
  const { workspace: other } = await makeRemoteBackedWorkspace("interview-moved");
  const reef = await registeredReef(old, clock);
  const root = registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", workspace: "reef", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }] }, clock.now(), ...HUMAN_WEBUI);
  openInterviewRoom(db, root, reef.admin.workspacesBaseDir, clock.now());
  const { place } = await pickUpInterviewRoot(db, root, reef.resolve("reef"));
  finishTask(db, root, { completion_report: "done", tree_context: null }, "worker", clock.now(), "worker");
  releaseWorkspace(db, place, getTask(db, root.id)!, clock.now());
  await reRegister(db, reef, { name: "reef", path: old.path, repo: other.repo }, () => git(old.path, "remote", "set-url", "origin", other.repo!));
  expect(recordOf(db, root).declared_repo).toBe(old.repo);
  const c = { db, clock, reef, root };
  const task = rcaOf(c);

  const { worker } = await poll(c);

  expect(worker.started.map(({ id }) => id)).toEqual([task.id]);
});

it("出元 repo の記録だけが食い違う根から分かれる review は走る (ADR 0419 決定5)", async () => {
  const c = await reefWithPrRootAndChild();
  const fork = await tempDir("tidepool-other-fork-");
  git(fork, "clone", "--quiet", "--bare", c.workspace.repo!, ".");
  git(c.workspace.path, "remote", "set-url", "head-repo", fork);
  giveHeadRepo(c.db, c.reef, fork);
  expect(declaredRepoDisagreement(c.db, c.root.id, c.reef.resolve("reef"))).toContain("it was pushed to head repo");
  const task = childOf(c, "review");

  const { worker } = await poll(c);

  expect(worker.started.map(({ id }) => id)).toEqual([task.id]);
});
