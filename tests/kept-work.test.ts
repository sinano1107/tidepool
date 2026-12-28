import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Operation } from "../src/beyond-branch.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, keptNestedWorktreeRef, latestEventOfTask, listEvents } from "../src/events.js";
import { gitWithInput } from "../src/git.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { createLanding } from "../src/landing.js";
import { questionKindOf } from "../src/question-kind.js";
import { Slot } from "../src/slot.js";
import { isSettled } from "../src/task-status.js";
import {
  cancelTaskDirectly,
  completeTask,
  continueDecomposition,
  declarePremiseBreach,
  escalateTask,
  finishTask,
  getTask,
  listChildren,
  moveTask,
  pickupTask,
  presentTask,
  redecompose,
  registerFailureQuestion,
  registerTask,
  reportBrokenProbe,
  type Task,
} from "../src/tasks.js";
import { markTeardown, runTeardown, type TeardownDeps, teardownStep } from "../src/teardown.js";
import { recordHumanStop } from "../src/watchdog.js";
import { acceptWorkerTip, commitRoomCopy, discardHeldCheckout, openInterviewRoom, quarantineWorkspace, type RunPlace, recordTaskCheckoutTip, releaseWorkspace, type WorkspaceConfig, workspaceNeedsHuman } from "../src/workspace.js";
import { FakeClock, FakeGitHubClient, unusedLanding } from "./fakes.js";
import {
  answerQuestionViaWebui,
  commitWork,
  decomposeTaskViaWorker,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  makeRemoteBackedWorkspace,
  makeWorkspace,
  pickedInterviewRoot,
  pickUpInterviewRoot,
  placeUngatedTip,
  poseAccepted,
  prepareAtPickup,
  quarantineQuestion,
  sessionId,
  WORK_COMPLETION,
  WORKER_SPAWNED,
} from "./harness.js";
import { failureQuestionOf, heldEvents, keptEvents, keptQuestions, worktreeSetAsides } from "./kept-work-fixture.js";
import { commitThroughTaskCheckout, completeThroughTaskCheckout, convergeOn, landingWork, openBoard } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0481 決定4・5: 門の無い解放は運べないブランチ外の作業を名前の場所の refs/board/kept/<task>/<pickup>/ に取り置き、
// 取り置きの question で人間に回す。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const ESCALATION = { context: "need a decision", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] };

/** 走る task の形: work の根、分解の子、子が前提の破れを宣言した親。 */
type Shape = "root" | "decomposition child" | "breached parent";

/** worker が task の checkout で `work.txt` を1つ commit して走っている session。 */
async function runningSession(shape: Shape = "root", workspace?: WorkspaceConfig) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const clock = new FakeClock();
  const ws = workspace ?? (await makeWorkspace("kept-work"));
  let registered = registerTask(db, { type: "work", title: "keeps", purpose: "why", completion_criteria: "done" }, clock.now(), ...HUMAN_WEBUI);
  if (shape !== "root") {
    const [child] = decomposeTaskViaWorker(db, registered, { reason: "split", children: [CHILD] }, "tako", clock.now());
    if (shape === "decomposition child") registered = child!;
    else declarePremiseBreach(db, child!, "the split is wrong", "tako", clock.now(), "worker");
  }
  const task = pickupTask(db, getTask(db, registered.id)!, "deckhand", clock.now())!;
  const place = await prepareAtPickup(db, ws, task, { now: clock.now() });
  appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: clock.now() });
  commitWork(place.path, "work.txt", "work\n");
  return around(db, clock, ws, task, place, ws);
}

/** 拾った Interview の root の session —— `ws` は面接室。`posed` なら出題して答案を全部 done にしてある。 */
async function interviewSession(posed: boolean) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  const clock = new FakeClock();
  const { workspace, root, room, place } = await pickedInterviewRoot(db, "kept-work-interview", clock.now());
  appendEvent(db, { taskId: root.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: clock.now() });
  if (posed) {
    for (const examinee of poseAccepted(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", clock.now(), "worker", commitRoomCopy(db, place, root.id, clock.now()))) {
      completeTask(db, examinee, WORK_COMPLETION, "tako", clock.now(), "worker");
    }
  }
  return around(db, clock, room, getTask(db, root.id)!, place, workspace);
}

/** session の後始末と、名前の場所 `ws` の取り置きを読む手。`real` は後始末が名前を解く場所。 */
function around(db: Db, clock: FakeClock, ws: WorkspaceConfig, task: Task, place: RunPlace, real: WorkspaceConfig) {
  const slot = new Slot();
  const deps: TeardownDeps = { db, clock, slot, resolve: () => real, pollNow: () => {} };
  const pickup = latestEventOfTask(db, task.id, "task_picked_up")!.id;
  const branch = `task/${task.id}`;
  const prefix = `refs/board/kept/${task.id}/${pickup}/`;
  const keptShas = () => git(ws.path, "for-each-ref", "--format=%(objectname)", prefix).split("\n").filter(Boolean);
  return {
    db, clock, ws, place, task, pickup, branch, prefix, real,
    namedTip: () => git(ws.path, "rev-parse", branch),
    /** 名前の場所の取り置きの ref(`名前 値`)。 */
    kept: () => git(ws.path, "for-each-ref", "--format=%(refname) %(objectname)", prefix).split("\n").filter(Boolean),
    /** 後始末(tree rule → 遷移 → slot 解放)。 */
    teardown: async () => {
      markTeardown(db, task.id, clock.now());
      slot.occupy(task.id, sessionId(db, task.id));
      slot.enterTeardown();
      await runTeardown(deps, task.id, teardownStep(db, task.id));
    },
    /** 取り置きの ref のどれかから辿れる object か。 */
    reachedFromKept: (sha: string) => git(ws.path, "rev-list", "--objects", "--no-object-names", ...keptShas()).split("\n").includes(sha),
    keptEvents: () => keptEvents(db, task.id),
    keptQuestions: () => keptQuestions(db, task.id),
  };
}

const CHILD = { title: "child", purpose: "part", completion_criteria: "done" };

/** 起点の1つ: タスクブランチに無い別のブランチの commit。 */
function leaveSideBranch(s: Session): string {
  git(s.place.path, "switch", "-c", "side");
  commitWork(s.place.path, "side.txt", "side\n");
  const side = head(s);
  git(s.place.path, "switch", s.branch);
  return side;
}

type Session = Awaited<ReturnType<typeof runningSession>>;

/** 名前の場所のタスクブランチを worker の今の tip にする(完了の門の記録の手)。 */
const record = (s: Session) => acceptWorkerTip(s.db, s.place, s.task.id, s.clock.now(), "completion_gate");

/** 取り置きの行(#3259 の表): checkout に作業を置き、取り置きの ref から辿れるべき object と、WIP に載るべき file を返す。 */
const KEEP_ROWS: Record<string, (s: Session) => { reach: string[]; wip?: { file: string; body: string; parent: string | null }; operation?: Operation }> = {
  "HEAD diverged with a merge": (s) => {
    record(s);
    git(s.place.path, "switch", "--detach", "HEAD~1");
    commitWork(s.place.path, "a.txt", "a\n");
    const a = head(s);
    git(s.place.path, "switch", "-c", "b", "HEAD~1");
    commitWork(s.place.path, "b.txt", "b\n");
    const b = head(s);
    git(s.place.path, "switch", "--detach", a);
    git(s.place.path, "merge", "--no-ff", "-m", "combine", "b");
    git(s.place.path, "branch", "-D", "b");
    return { reach: [head(s), a, b] };
  },
  "HEAD behind the tip with worktree changes": (s) => {
    const behind = head(s);
    commitWork(s.place.path, "ahead.txt", "ahead\n");
    record(s);
    git(s.place.path, "switch", "--detach", behind);
    writeFileSync(join(s.place.path, "dirty.txt"), "dirty\n");
    return { reach: [], wip: { file: "dirty.txt", body: "dirty", parent: behind } };
  },
  "orphan HEAD": (s) => {
    git(s.place.path, "switch", "--orphan", "fresh");
    writeFileSync(join(s.place.path, "orphan.txt"), "orphan\n");
    return { reach: [], wip: { file: "orphan.txt", body: "orphan", parent: null } };
  },
  "another branch": (s) => ({ reach: [leaveSideBranch(s), head(s)] }),
  "an annotated tag, notes, a remote-tracking ref and refs/board/foo": (s) => {
    git(s.place.path, "tag", "-a", "v1", "-m", "tagged");
    git(s.place.path, "notes", "add", "-m", "noted", "HEAD");
    const loose = git(s.place.path, "commit-tree", `${head(s)}^{tree}`, "-p", head(s), "-m", "loose");
    git(s.place.path, "update-ref", "refs/remotes/origin/x", loose);
    git(s.place.path, "update-ref", "refs/board/foo", git(s.place.path, "commit-tree", `${head(s)}^{tree}`, "-m", "board foo"));
    return { reach: [git(s.place.path, "rev-parse", "refs/tags/v1"), git(s.place.path, "rev-parse", "refs/notes/commits"), loose, git(s.place.path, "rev-parse", "refs/board/foo")] };
  },
  "work only in stash entries": (s) => {
    writeFileSync(join(s.place.path, "one.txt"), "one\n");
    git(s.place.path, "stash", "push", "-u", "-m", "one");
    writeFileSync(join(s.place.path, "two.txt"), "two\n");
    git(s.place.path, "stash", "push", "-u", "-m", "two");
    return { reach: [git(s.place.path, "rev-parse", "stash@{0}"), git(s.place.path, "rev-parse", "stash@{1}")] };
  },
  "a merge in progress": (s) => {
    const other = conflictingBranch(s);
    const mine = head(s);
    expect(() => git(s.place.path, "merge", "other")).toThrow();
    git(s.place.path, "branch", "-D", "other");
    return { reach: [other, mine], operation: "merge" };
  },
  "a cherry-pick in progress": (s) => {
    const other = conflictingBranch(s);
    expect(() => git(s.place.path, "cherry-pick", "other")).toThrow();
    git(s.place.path, "branch", "-D", "other");
    return { reach: [other, head(s)], operation: "cherry-pick" };
  },
  "a revert in progress": (s) => {
    commitWork(s.place.path, "work.txt", "two\n");
    expect(() => git(s.place.path, "revert", "--no-edit", "HEAD~1")).toThrow();
    return { reach: [head(s)], operation: "revert" };
  },
  "a rebase in progress": (s) => {
    const other = conflictingBranch(s);
    const mine = head(s);
    expect(() => git(s.place.path, "rebase", "other")).toThrow();
    return { reach: [other, mine], operation: "rebase" };
  },
  "an am in progress": (s) => {
    const other = conflictingBranch(s);
    const patch = join(s.place.path, "..", `${s.task.id}.patch`);
    writeFileSync(patch, git(s.place.path, "format-patch", "-1", "--stdout", other) + "\n");
    expect(() => git(s.place.path, "am", patch)).toThrow();
    git(s.place.path, "branch", "-D", "other");
    return { reach: [head(s)], operation: "am" };
  },
  "a linked worktree inside the checkout with a relative gitdir": (s) => {
    git(s.place.path, "worktree", "add", "-b", "inside", join(s.place.path, "wt"));
    // git 2.48 以降の `worktree.useRelativePaths` が書く形 —— 指し先は .git/worktrees/<name>/ から解く
    writeFileSync(join(s.place.path, ".git", "worktrees", "wt", "gitdir"), "../../../wt/.git\n");
    writeFileSync(join(s.place.path, "wt", "linked.txt"), "linked\n");
    return { reach: [head(s)], wip: { file: "linked.txt", body: "linked", parent: head(s) } };
  },
  "a linked worktree inside the checkout": (s) => {
    git(s.place.path, "worktree", "add", "-b", "inside", join(s.place.path, "wt"));
    writeFileSync(join(s.place.path, "wt", "linked.txt"), "linked\n");
    return { reach: [head(s)], wip: { file: "linked.txt", body: "linked", parent: head(s) } };
  },
};

const head = (s: Session) => git(s.place.path, "rev-parse", "HEAD");

it.each(Object.keys(KEEP_ROWS))("escalate の解放は %s を取り置き、task/<id> を動かさず、起点の object を全部取り置きの ref から辿れるようにし、checkout を消して取り置きの question を1つ立てる", async (row) => {
  const s = await runningSession();
  const { reach, wip, operation } = KEEP_ROWS[row]!(s);
  const before = s.namedTip();
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  expect(s.namedTip()).toBe(before);
  for (const sha of reach) expect(s.reachedFromKept(sha)).toBe(true);
  if (wip) {
    const kept = s.kept().map((line) => line.split(" ")[1]!).find((sha) => git(s.ws.path, "ls-tree", "--name-only", sha, "--", wip.file) === wip.file)!;
    expect(git(s.ws.path, "show", `${kept}:${wip.file}`)).toBe(wip.body);
    expect(git(s.ws.path, "show", "-s", "--format=%P", kept)).toBe(wip.parent ?? "");
  }
  expect(existsSync(s.place.path)).toBe(false);
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(s.keptEvents()).toEqual([expect.objectContaining({ pickup: s.pickup, refs: expect.any(Array), outside_worktrees: [] })]);
  if (operation) expect(s.keptEvents()).toEqual([expect.objectContaining({ items: expect.arrayContaining([{ kind: "operation", operation }]) })]);
  expect(s.keptQuestions()).toHaveLength(1);
  expect(getTask(s.db, s.task.id)!.status).toBe("todo");
});

/** `work.txt` を別々に書き換えた branch `other` とタスクブランチ —— 取り込みは conflict する。`other` の commit を返す。 */
function conflictingBranch(s: Session): string {
  git(s.place.path, "switch", "-c", "other");
  commitWork(s.place.path, "work.txt", "other\n");
  const other = head(s);
  git(s.place.path, "switch", s.branch);
  commitWork(s.place.path, "work.txt", "mine\n");
  return other;
}

it("checkout の中の linked worktree も本体と同じく盤面が隠した設定を運ばない —— 隠れた設定の無い clean な linked worktree では何も取り置かない(ADR 0360 決定1)", async () => {
  const ws = await makeWorkspace("kept-work-hidden-settings");
  mkdirSync(join(ws.path, ".claude"));
  commitWork(ws.path, ".claude/settings.json", "{}\n");
  const s = await runningSession("root", ws);
  record(s);
  git(s.place.path, "worktree", "add", "-b", "inside", join(s.place.path, "wt"));
  rmSync(join(s.place.path, "wt", ".claude", "settings.json"));
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  expect(s.kept()).toEqual([]);
  expect(s.keptQuestions()).toEqual([]);
  expect(existsSync(s.place.path)).toBe(false);
});

/** 門の無い解放の経路(ADR 0481 決定5): 走る task の形と、後始末の前に経路が残す状態。 */
const ROUTES: Record<string, { shape?: Shape | "interview" | "posed interview"; act: (s: Session) => unknown }> = {
  escalate: { act: (s) => escalateTask(s.db, current(s), ESCALATION, "deckhand", s.clock.now(), "worker") },
  watchdog: { act: (s) => registerFailureQuestion(s.db, current(s), "worker killed", "the watchdog killed the session", s.clock.now()) },
  "human stop": { act: (s) => recordHumanStop(s.db, s.task.id, "enough", s.clock.now(), "webui") },
  "human stop with an approved cancel": {
    act: (s) => cancelTaskDirectly(s.db, current(s), "enough", s.clock.now(), {}, "webui", undefined, { taskId: s.task.id, stop: (cancel) => recordHumanStop(s.db, s.task.id, "enough", s.clock.now(), "webui", cancel) }),
  },
  "cap interrupt": { act: () => undefined },
  "premise breach": { shape: "decomposition child", act: (s) => declarePremiseBreach(s.db, current(s), "the split is wrong", "deckhand", s.clock.now(), "worker") },
  decompose: { act: (s) => decomposeTaskViaWorker(s.db, current(s), { reason: "split", children: [CHILD] }, "deckhand", s.clock.now()) },
  redecompose: { shape: "breached parent", act: (s) => redecompose(s.db, current(s), { reason: "split again", children: [CHILD] }, "deckhand", s.clock.now(), undefined, undefined, "worker", {}) },
  continue_decomposition: { shape: "breached parent", act: (s) => continueDecomposition(s.db, current(s), "the split holds", "deckhand", s.clock.now(), "worker") },
  report_broken_probe: { shape: "posed interview", act: (s) => reportBrokenProbe(s.db, current(s), { reason: "the probe leaks", recommendation: "retry" }, "deckhand", s.clock.now(), "worker") },
  "gateless completion": { shape: "interview", act: (s) => finishTask(s.db, current(s), { completion_report: WORK_COMPLETION.completion_report, tree_context: null }, "deckhand", s.clock.now(), "worker") },
};

const current = (s: Session) => getTask(s.db, s.task.id)!;

/** 経路の session を作り、別のブランチに作業を残して経路を撃つ。 */
async function routed(route: string): Promise<Session> {
  const { shape, act } = ROUTES[route]!;
  const s = shape === "interview" || shape === "posed interview" ? await interviewSession(shape === "posed interview") : await runningSession(shape);
  leaveSideBranch(s);
  act(s);
  return s;
}

it.each(Object.keys(ROUTES))("%s の解放で取り置けば、取り置きの question が1つだけ立って task と委ねた子を止め、status も既存の question も変えず、event を残す", async (route) => {
  const s = await routed(route);
  const status = current(s).status;
  const others = () => listChildren(s.db, s.task.id).filter((child) => child.type === "question" && questionKindOf(child).kind !== "kept_work");
  const before = others();

  await s.teardown();

  expect(s.keptQuestions()).toHaveLength(1);
  expect(s.keptEvents()).toHaveLength(1);
  expect(existsSync(s.place.path)).toBe(false);
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  // 上限到達による中断は failure question を立てない(ADR 0104)—— 後始末の遷移が位置を変えずに todo へ戻す
  expect(others()).toEqual(before);
  expect(current(s).status).toBe(route === "cap interrupt" ? "todo" : status);
  if (!isSettled(current(s).status)) expect(presentTask(s.db, s.task).status).toBe("blocked");
  const delegated = listChildren(s.db, s.task.id).filter((child) => child.type !== "question" && !isSettled(child.status));
  for (const child of delegated) expect(presentTask(s.db, child).status).toBe("held");
  if (["decompose", "redecompose", "continue_decomposition"].includes(route)) expect(delegated).not.toEqual([]);
});

it("未決着の task の取り置きの question は continue だけを受け、答えても task のキューの位置は変わらない(ADR 0333)", async () => {
  const s = await routed("cap interrupt");
  await s.teardown();
  const [question] = s.keptQuestions();
  const { sort_key } = current(s);
  expect(presentTask(s.db, question!).question_items).toEqual([expect.objectContaining({ options: ["continue"] })]);

  expect(() => answerQuestionViaWebui(s.db, question!, ["acknowledge"], s.clock.now())).toThrow(`task ${s.task.id} is todo, so this question takes only "continue"`);
  answerQuestionViaWebui(s.db, getTask(s.db, question!.id)!, ["continue"], s.clock.now());

  expect(current(s).sort_key).toBe(sort_key);
  expect(presentTask(s.db, s.task).status).toBe("todo");
});

async function continueKeptWork(s: Session) {
  await s.teardown();
  answerQuestionViaWebui(s.db, s.keptQuestions().find(({ status }) => status === "todo")!, ["continue"], s.clock.now());
  const task = pickupTask(s.db, current(s), "deckhand", s.clock.now())!;
  const place = await prepareAtPickup(s.db, s.ws, task, { now: s.clock.now() });
  return around(s.db, s.clock, s.ws, task, place, s.ws);
}

it("continue の後の checkout は取り置きの ref を持ち、名前と値の両方が同じ間だけ起点から外す(ADR 0481 決定6)", async () => {
  const s = await runningSession();
  record(s);
  const side = leaveSideBranch(s);
  git(s.place.path, "switch", "-c", "third");
  commitWork(s.place.path, "third.txt", "third\n");
  const third = head(s);
  git(s.place.path, "switch", s.branch);
  const resumed = await continueKeptWork(s);
  const ref = `${s.prefix}0`;
  const inspect = () => recordTaskCheckoutTip(s.db, resumed.place, s.task.id, s.clock.now(), (_tip, _paths, items) => items);

  expect(git(resumed.place.path, "rev-parse", "--verify", ref)).toBe(side);
  expect(latestEventOfTask(s.db, s.task.id, "task_checkout_opened")!.payload.board_refs).toContainEqual({ ref, value: side });
  expect(inspect()).toEqual([]);

  const newRef = `${s.prefix}new`;
  git(resumed.place.path, "update-ref", newRef, side);
  const alias = "refs/heads/alias";
  git(resumed.place.path, "symbolic-ref", alias, newRef);
  expect(inspect()).toEqual([{ kind: "ref", ref: newRef, sha: side }]);
  git(resumed.place.path, "symbolic-ref", "-d", alias);
  git(resumed.place.path, "update-ref", "-d", newRef);

  const retargeted = git(resumed.place.path, "commit-tree", "HEAD^{tree}", "-p", side, "-m", "new work");
  git(resumed.place.path, "update-ref", ref, retargeted);
  expect(inspect()).toEqual([{ kind: "ref", ref, sha: retargeted }]);

  const other = `${s.prefix}1`;
  expect(git(resumed.place.path, "rev-parse", "--verify", other)).toBe(third);
  git(resumed.place.path, "symbolic-ref", ref, other);
  expect(inspect()).toEqual([{ kind: "ref", ref, sha: third }]);
});

it("取り置きの ref を持つ面接室の checkout で拾い直した root は出題できる(ADR 0481 決定6)", async () => {
  const s = await interviewSession(false);
  const side = leaveSideBranch(s);
  await s.teardown();
  answerQuestionViaWebui(s.db, s.keptQuestions()[0]!, ["continue"], s.clock.now());
  const task = pickupTask(s.db, current(s), "deckhand", s.clock.now())!;
  const { place } = await pickUpInterviewRoot(s.db, task, s.real, { now: s.clock.now() });
  expect(git(place.path, "rev-parse", "--verify", `${s.prefix}0`)).toBe(side);

  expect(() => commitRoomCopy(s.db, place, s.task.id, s.clock.now())).not.toThrow();
});

it("複数の pickup の取り置きは fetch の広告で隠れていても同じ task のものが揃い、tag は追わない(ADR 0481 決定6・10)", async () => {
  const ws = await makeWorkspace("accumulated-kept-work");
  git(ws.path, "config", "uploadpack.hideRefs", "refs/board/kept/");
  git(ws.path, "tag", "-a", "named-tag", "-m", "only in named workspace");
  git(ws.path, "update-ref", "refs/board/kept/another-task/1/0", "HEAD");
  const first = await runningSession("root", ws);
  record(first);
  const firstTip = leaveSideBranch(first);
  const second = await continueKeptWork(first);
  appendEvent(second.db, { taskId: second.task.id, actorId: "deckhand", origin: "board", payload: WORKER_SPAWNED, at: second.clock.now() });
  git(second.place.path, "switch", "-c", "second-side");
  commitWork(second.place.path, "second.txt", "new work\n");
  const secondTip = head(second);
  git(second.place.path, "switch", second.branch);

  const third = await continueKeptWork(second);

  expect(git(third.place.path, "for-each-ref", "--format=%(refname) %(objectname)", "refs/board/kept/").split("\n")).toEqual(
    [`${first.prefix}0 ${firstTip}`, `${second.prefix}0 ${secondTip}`].sort(),
  );
  expect(git(third.place.path, "tag", "--list")).toBe("");
});

it("取り置きの question は親を塞ぐ子のうち唯一、親の abandon を生き延び、acknowledge だけを受けて残る(ADR 0481 決定5)", async () => {
  const s = await routed("watchdog");
  await s.teardown();
  const failure = failureQuestionOf(s.db, s.task.id)!;

  answerQuestionViaWebui(s.db, failure, ["abandon"], s.clock.now());

  expect(current(s).status).toBe("cancelled");
  const [question] = s.keptQuestions();
  expect(question!.status).toBe("todo");
  expect(presentTask(s.db, question!).question_items).toEqual([expect.objectContaining({ options: ["acknowledge"] })]);
});

it("面接室を作り直すと、古い取り置きの event が残っても新しい pickup は通る(ADR 0481 決定6)", async () => {
  const s = await interviewSession(false);
  placeUngatedTip(s.db, s.place, s.task.id);
  leaveSideBranch(s);
  await s.teardown();
  answerQuestionViaWebui(s.db, s.keptQuestions()[0]!, ["continue"], s.clock.now());
  expect(s.kept()).not.toEqual([]);
  expect(s.keptEvents()).toHaveLength(1);

  rmSync(s.ws.path, { recursive: true, force: true });
  quarantineWorkspace(s.db, s.ws.name, new Error("the interview room is gone"), s.clock.now());
  const question = quarantineQuestion(s.db, "workspace", s.ws.name)!;
  const workspacesDir = join(s.ws.path, "..");
  const quarantine = quarantineChecks({ quarantineResolvers: {}, db: s.db, clock: s.clock, workspacesDir });
  await submitAnswer({ db: s.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantine }, question, ["run with an empty room"], undefined, () => s.clock.now(), "webui");
  openInterviewRoom(s.db, current(s), workspacesDir, s.clock.now());
  const task = pickupTask(s.db, current(s), "deckhand", s.clock.now())!;

  const { place } = await pickUpInterviewRoot(s.db, task, s.real, { now: s.clock.now() });

  expect(git(place.path, "for-each-ref", "refs/board/kept/")).toBe("");
  expect(s.keptEvents()).toHaveLength(1);
});

it.each(["gateless completion", "human stop with an approved cancel"])("決着済みの task(%s)の取り置きの question は acknowledge だけを受け、status は変わらない", async (route) => {
  const s = await routed(route);
  const settled = current(s).status;
  await s.teardown();
  const [question] = s.keptQuestions();
  expect(presentTask(s.db, question!).question_items).toEqual([expect.objectContaining({ options: ["acknowledge"] })]);

  expect(() => answerQuestionViaWebui(s.db, question!, ["continue"], s.clock.now())).toThrow(`task ${s.task.id} is ${settled}, so this question takes only "acknowledge"`);
  answerQuestionViaWebui(s.db, getTask(s.db, question!.id)!, ["acknowledge"], s.clock.now());

  expect(current(s).status).toBe(settled);
});

it.each(["task_checkout_beyond_branch_kept", "task_checkout_released"])("%s を書く前に落ちた解放のやり直しは、読み直さずに足りない event と question だけを補い、二重に取り置かない(ADR 0481 決定4)", async (stoppedAt) => {
  const s = await runningSession();
  leaveSideBranch(s);
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");
  s.db.exec(`CREATE TEMP TRIGGER stop_release BEFORE INSERT ON events WHEN NEW.kind = '${stoppedAt}' BEGIN SELECT RAISE(ABORT, 'stop the release'); END`);
  releaseWorkspace(s.db, s.place, current(s), s.clock.now());
  const kept = s.kept();
  expect(kept).not.toEqual([]);
  expect(existsSync(s.place.path)).toBe(true);
  s.db.exec("DROP TRIGGER stop_release");
  // 取り置き直せば厳しい検査に落ちる worktree —— やり直しは worktree を読まないので task の失敗にならない
  writeFileSync(join(s.place.path, ".gitmodules"), '[submodule "evil"]\n\tpath = evil\n\turl = --upload-pack=touch /tmp/pwned\n');

  releaseWorkspace(s.db, s.place, current(s), s.clock.now());

  expect(s.kept()).toEqual(kept);
  const refs = kept.map((line) => line.split(" ")).map(([ref, sha]) => expect.objectContaining({ ref, sha }));
  expect(s.keptEvents()).toEqual([expect.objectContaining({ pickup: s.pickup, refs })]);
  expect(s.keptQuestions()).toHaveLength(1);
  expect(listEvents(s.db, s.task.id).some(({ kind }) => kind === "task_checkout_release_failed")).toBe(false);
  expect(existsSync(s.place.path)).toBe(false);
});

it("取り置きの ref はリモートへ push されず、他の task の commit の検査にも数えられない", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("kept-work-remote");
  const s = await runningSession("root", workspace);
  const side = leaveSideBranch(s);
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");
  await s.teardown();
  const [keptRef] = s.kept().find((line) => line.endsWith(side))!.split(" ");

  expect(workspaceNeedsHuman(s.db, workspace.name)).toBe(false);
  expect(existsSync(s.place.path)).toBe(false);
  expect(git(workspace.path, "ls-remote", "origin")).not.toContain("refs/board/");
  // 別の task の worker が取り置きの commit を自分のブランチに取り込んでも、他の task の commit として拒まれない
  const other = pickupTask(s.db, registerTask(s.db, { type: "work", title: "other", purpose: "why", completion_criteria: "done" }, s.clock.now(), ...HUMAN_WEBUI), "deckhand", s.clock.now())!;
  const place = await prepareAtPickup(s.db, workspace, other, { now: s.clock.now() });
  git(place.path, "fetch", "--quiet", workspace.path, keptRef!);
  git(place.path, "merge", "--quiet", "--no-ff", "-m", "take the kept commit", side);
  expect(recordTaskCheckoutTip(s.db, place, other.id, s.clock.now())).toBe(git(place.path, "rev-parse", "HEAD"));
});

it("当たっても取り置く作業が何も無ければ(checkout の中の clean な linked worktree が tip の上にある)、何も書かず question も立てずに解放する(ADR 0481 決定4)", async () => {
  const s = await runningSession();
  record(s);
  git(s.place.path, "worktree", "add", "-b", "inside", join(s.place.path, "wt"));
  const before = s.namedTip();
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  expect(s.namedTip()).toBe(before);
  expect(s.kept()).toEqual([]);
  expect(s.keptEvents()).toEqual([]);
  expect(s.keptQuestions()).toEqual([]);
  expect(existsSync(s.place.path)).toBe(false);
});

it.each(["the escalation first", "the kept-work question first"])("開いた取り置きの question は他の question の答えが task を先頭へ戻すのを止めず、取り置きの答えは位置を動かさない(%s)", async (order) => {
  const s = await routed("escalate");
  await s.teardown();
  const escalation = listChildren(s.db, s.task.id).find((child) => child.type === "question" && questionKindOf(child).kind === "escalation")!;
  const [kept] = s.keptQuestions();
  const ahead = registerTask(s.db, { type: "work", title: "ahead", purpose: "why", completion_criteria: "done" }, s.clock.now(), ...HUMAN_WEBUI);
  moveTask(s.db, ahead, null, s.clock.now(), ...HUMAN_WEBUI);
  const { sort_key } = current(s);
  const answers: [Task, string][] = [[escalation, "a"], [kept!, "continue"]];
  if (order === "the kept-work question first") answers.reverse();

  const sortKeys = answers.map(([question, answer]) => {
    answerQuestionViaWebui(s.db, getTask(s.db, question.id)!, [answer], s.clock.now());
    return current(s).sort_key;
  });

  // escalation の答えが先頭へ戻し、取り置きの答えは動かさない
  const moved = Math.min(...sortKeys);
  expect(moved).toBeLessThan(sort_key);
  expect(sortKeys).toEqual(order === "the escalation first" ? [moved, moved] : [sort_key, moved]);
  expect(listEvents(s.db, s.task.id).filter((e) => e.kind === "task_moved")).toHaveLength(1);
  expect(presentTask(s.db, s.task).status).toBe("todo");
});

it("取り置いた子を後で完了させても、merge back(系譜が解く親のブランチ)にも、親の着地の PR と push にも取り置きの commit は入らない", async () => {
  const { workspace } = await makeLandingWorkspace("kept-work-landing");
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github });
  const parent = landingWork(db, clock);
  // 親のブランチを先に作る —— 子の系譜が解く帰り先
  await commitThroughTaskCheckout(db, clock, workspace, parent, "parent.txt", "parent\n");
  const [child] = decomposeTaskViaWorker(db, parent, { reason: "split", children: [CHILD] }, "tako", clock.now());
  const picked = pickupTask(db, child!, "deckhand", clock.now())!;
  const place = await prepareAtPickup(db, workspace, picked, { now: clock.now() });
  git(place.path, "switch", "-c", "side");
  commitWork(place.path, "side.txt", "side\n");
  const side = git(place.path, "rev-parse", "HEAD");
  git(place.path, "switch", `task/${child!.id}`);
  const escalation = escalateTask(db, picked, ESCALATION, "deckhand", clock.now(), "worker");
  releaseWorkspace(db, place, getTask(db, child!.id)!, clock.now());
  const kept = listChildren(db, child!.id).find((question) => question.question_kept_pickup !== null)!;
  expect(git(workspace.path, "for-each-ref", "--format=%(objectname)", "refs/board/kept/").split("\n")).toContain(side);
  answerQuestionViaWebui(db, escalation, ["a"], clock.now());
  answerQuestionViaWebui(db, getTask(db, kept.id)!, ["continue"], clock.now());

  await completeThroughTaskCheckout(db, clock, workspace, getTask(db, child!.id)!, "child.txt", "child\n");
  // ADR 0481 決定6・7: checkout に運んだ取り置きの ref は、書いた値のままなら完了後の観測に当たらない
  expect(listEvents(db, child!.id).filter(({ kind }) => kind === "task_checkout_written_after_completion")).toEqual([]);
  await completeThroughTaskCheckout(db, clock, workspace, getTask(db, parent.id)!, "integrated.txt", "integrated\n");
  await expect(convergeOn(landing, parent.id)).resolves.toEqual({ kind: "landed", form: "pull_request_opened", prNumber: 1 });

  const parentBranch = `task/${parent.id}`;
  expect(git(workspace.path, "show", `${parentBranch}:child.txt`)).toBe("child");
  expect(() => git(workspace.path, "merge-base", "--is-ancestor", side, parentBranch)).toThrow();
  expect(github.requests).toMatchObject([{ branch: parentBranch }]);
  expect(git(workspace.head_repo!, "for-each-ref", "--format=%(refname)")).not.toContain("refs/board/");
  expect(git(workspace.path, "ls-remote", "origin")).not.toContain("refs/board/");
});

it("実体が checkout の外にある linked worktree は読まず、存在と指し先だけを記録する", async () => {
  const s = await runningSession();
  const outside = join(await tempDir("tidepool-outside-worktree-"), "wt");
  git(s.place.path, "worktree", "add", "-b", "outside", outside);
  writeFileSync(join(outside, "secret.txt"), "outside the checkout\n");
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  const [event] = s.keptEvents();
  expect(event!.outside_worktrees).toEqual([{ name: "wt", gitdir: expect.stringMatching(/\/wt\/\.git$/) }]);
  for (const sha of s.kept().map((line) => line.split(" ")[1]!)) expect(git(s.ws.path, "ls-tree", "-r", "--name-only", sha)).not.toContain("secret.txt");
  expect(s.keptQuestions()).toHaveLength(1);
  expect(existsSync(s.place.path)).toBe(false);
});

// ADR 0494 決定1・3: 指し先の読めない linked worktree の dir は checkout 自身の linked worktree と確かめられないので、記録が持てない入れ子の
// repo に数える —— linked worktree としては読まず(HEAD も WIP も取らない)、中の file は入れ子の worktree の項目にだけ入り、question は
// 読まなかったとは言わない
it("空の gitdir の linked worktree は読まずに、指し先の無いものとして記録する", async () => {
  const s = await runningSession();
  git(s.place.path, "worktree", "add", "-b", "inside", join(s.place.path, "wt"));
  writeFileSync(join(s.place.path, ".git", "worktrees", "wt", "gitdir"), "");
  writeFileSync(join(s.place.path, "wt", "linked.txt"), "linked\n");
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  expect(s.keptEvents()).toEqual([expect.objectContaining({ outside_worktrees: [{ name: "wt", gitdir: null }] })]);
  for (const sha of s.kept().map((line) => line.split(" ")[1]!)) expect(git(s.ws.path, "ls-tree", "-r", "--name-only", sha).split("\n")).not.toContain("linked.txt");
  const nestedRef = keptNestedWorktreeRef(s.task.id, s.pickup);
  expect(git(s.ws.path, "ls-tree", "-r", "--name-only", nestedRef).split("\n")).toContain("wt/linked.txt");
  expect(s.keptEvents()).toEqual([expect.objectContaining({ nested_repos: ["wt"] })]);
  const [question] = s.keptQuestions();
  expect(question!.purpose).not.toContain("The board did not read these linked worktrees");
});

it.each(["a directory", "a symlink"])("gitdir が %s の linked worktree は worktree だけを取り置く(ADR 0485 決定1)", async (form) => {
  const s = await runningSession();
  git(s.place.path, "worktree", "add", "-b", "inside", join(s.place.path, "wt"));
  const gitdir = join(s.place.path, ".git", "worktrees", "wt", "gitdir");
  rmSync(gitdir);
  if (form === "a directory") mkdirSync(gitdir);
  else symlinkSync(join(s.place.path, "wt", ".git"), gitdir);
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  expect(existsSync(s.place.path)).toBe(false);
  expect(worktreeSetAsides(s.db, s.task.id)).toHaveLength(1);
  expect(s.keptQuestions()[0]!.purpose).toContain("gitdir is not a regular file");
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
});

it.each([
  ["on the first release", undefined],
  ["when retrying after recording the kept work", "task_checkout_released"],
  ["when retrying after writing only kept refs", "task_checkout_beyond_branch_kept"],
])("reports the linked worktree ignore scope %s", async (_route, stoppedAt) => {
  const s = await runningSession();
  const linked = join(s.place.path, "wt");
  git(s.place.path, "worktree", "add", "-b", "inside", linked);
  mkdirSync(join(linked, ".venv"));
  writeFileSync(join(linked, ".venv", ".gitignore"), "*\n");
  git(linked, "add", "-f", ".venv/.gitignore");
  git(linked, "commit", "-qm", "commit a declaration in the linked checkout");
  mkdirSync(join(linked, "cache"));
  writeFileSync(join(linked, "cache", ".gitignore"), "notes.txt\n");
  for (const dir of [".venv", "cache"]) {
    mkdirSync(join(s.place.path, dir));
    writeFileSync(join(s.place.path, dir, ".gitignore"), "*\n");
  }
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  if (stoppedAt) {
    s.db.exec(`CREATE TEMP TRIGGER stop_release BEFORE INSERT ON events WHEN NEW.kind = '${stoppedAt}' BEGIN SELECT RAISE(ABORT, 'stop the release'); END`);
    releaseWorkspace(s.db, s.place, current(s), s.clock.now());
    const refs = s.kept();
    expect(refs).not.toEqual([]);
    s.db.exec("DROP TRIGGER stop_release");
    releaseWorkspace(s.db, s.place, current(s), s.clock.now());
    expect(s.kept()).toEqual(refs);
  } else {
    await s.teardown();
  }

  expect(latestEventOfTask(s.db, s.task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual({ paths: [".venv/.gitignore", "cache/.gitignore"] });
});

it("blob を指す ref は在ることだけで取り置かれる", async () => {
  const workspace = await makeWorkspace("kept-blob-with-recorded-ignore");
  mkdirSync(join(workspace.path, ".venv"));
  writeFileSync(join(workspace.path, ".venv", ".gitignore"), "*\n");
  git(workspace.path, "add", "-f", ".venv/.gitignore");
  git(workspace.path, "commit", "-qm", "record the venv declaration");
  const s = await runningSession("root", workspace);
  record(s);
  const blob = gitWithInput("only a blob\n", s.place.path, "hash-object", "-w", "--stdin");
  git(s.place.path, "update-ref", "refs/blobby", blob);
  git(s.place.path, "tag", "-a", "blob-tag", blob, "-m", "annotated blob");
  const tag = git(s.place.path, "rev-parse", "blob-tag");
  mkdirSync(join(s.place.path, "hidden"));
  writeFileSync(join(s.place.path, "hidden", ".gitignore"), "*\n");
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  expect(s.kept().map((line) => line.split(" ")[1])).toContain(blob);
  expect(git(s.ws.path, "cat-file", "-t", blob)).toBe("blob");
  expect(s.kept().map((line) => line.split(" ")[1])).toContain(tag);
  expect(latestEventOfTask(s.db, s.task.id, "task_checkout_released")?.payload.hidden_gitignores).toEqual({ paths: ["hidden/.gitignore"] });
  expect(existsSync(s.place.path)).toBe(false);
});

it("不正な .gitmodules を未 commit で置いた解放は、名前の場所に入る前に落ちて盤面が checkout を持ち、名前の場所は Quarantine にならない", async () => {
  const s = await runningSession();
  record(s);
  git(s.place.path, "switch", "--detach", "HEAD~1");
  writeFileSync(join(s.place.path, ".gitmodules"), '[submodule "evil"]\n\tpath = evil\n\turl = --upload-pack=touch /tmp/pwned\n');
  const before = s.namedTip();
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  await s.teardown();

  expect(s.namedTip()).toBe(before);
  expect(s.kept()).toEqual([]);
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(existsSync(s.place.path)).toBe(true);
  expect(heldEvents(s.db, s.task.id)).toEqual([expect.objectContaining({ cause: "strict_check" })]);
  expect(s.keptQuestions()[0]!.purpose).toContain("gitmodules");
});

// ADR 0481 決定4 の Status 追記(#4497): 運ぶ枝の WIP も、名前の場所へ入れる前に取り置きと同じ厳しい検査に掛ける
const BAD_GITMODULES = '[submodule "evil"]\n\tpath = evil\n\turl = --upload-pack=touch /tmp/pwned\n';

/** watchdog の経路で解放した後の、解放の失敗の event。 */
const releaseFailures = (s: Session) => listEvents(s.db, s.task.id).filter(({ kind }) => kind === "task_checkout_release_failed").map(({ payload }) => payload);

it("運ぶ枝(HEAD が tip の上)で不正な .gitmodules を未 commit で置いた解放は、名前の場所に入れる前に落ちて盤面が checkout を持ち、task/<id> を進めず不正な blob を入れず、次の pickup は名前の場所の故障にならない", async () => {
  const s = await runningSession();
  writeFileSync(join(s.place.path, ".gitmodules"), BAD_GITMODULES);
  const blob = gitWithInput(BAD_GITMODULES, s.place.path, "hash-object", "--stdin");
  const before = s.namedTip();
  registerFailureQuestion(s.db, current(s), "worker killed", "the watchdog killed the session", s.clock.now());

  await s.teardown();

  expect(s.namedTip()).toBe(before);
  expect(() => git(s.ws.path, "cat-file", "-e", blob)).toThrow();
  expect(existsSync(s.place.path)).toBe(true);
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(heldEvents(s.db, s.task.id)).toEqual([expect.objectContaining({ cause: "strict_check" })]);
  expect(s.kept()).toEqual([]);

  answerQuestionViaWebui(s.db, failureQuestionOf(s.db, s.task.id)!, ["retry"], s.clock.now());
  const remove = discardHeldCheckout(s.db, s.keptQuestions()[0]!, s.clock.now(), "webui");
  remove();
  answerQuestionViaWebui(s.db, s.keptQuestions()[0]!, ["continue"], s.clock.now());
  const again = pickupTask(s.db, current(s), "deckhand", s.clock.now())!;
  await prepareAtPickup(s.db, s.ws, again, { now: s.clock.now() });
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
});

it("運ぶ枝で親の commit にある blob を .gitmodules へ rename して未 commit で置いた解放も、厳しい検査に落ちて盤面が checkout を持つ", async () => {
  const s = await runningSession();
  commitWork(s.place.path, "notes.txt", BAD_GITMODULES);
  renameSync(join(s.place.path, "notes.txt"), join(s.place.path, ".gitmodules"));
  const before = s.namedTip();
  registerFailureQuestion(s.db, current(s), "worker killed", "the watchdog killed the session", s.clock.now());

  await s.teardown();

  expect(s.namedTip()).toBe(before);
  expect(existsSync(s.place.path)).toBe(true);
  expect(workspaceNeedsHuman(s.db, s.ws.name)).toBe(false);
  expect(heldEvents(s.db, s.task.id)).toEqual([expect.objectContaining({ cause: "strict_check" })]);
  expect(s.keptQuestions()[0]!.purpose).not.toContain("did not receive expected object");
});

it("運ぶ枝で親の commit にある blob を rename した正しい WIP は今どおり運ばれる", async () => {
  const s = await runningSession();
  const blob = git(s.place.path, "rev-parse", "HEAD:work.txt");
  renameSync(join(s.place.path, "work.txt"), join(s.place.path, "moved.txt"));
  registerFailureQuestion(s.db, current(s), "worker killed", "the watchdog killed the session", s.clock.now());

  await s.teardown();

  expect(releaseFailures(s)).toEqual([]);
  expect(git(s.ws.path, "rev-parse", `${s.branch}:moved.txt`)).toBe(blob);
  expect(existsSync(s.place.path)).toBe(false);
});

// ADR 0485 帰結: 取り置きが名指す filter・hook・fsmonitor は、それを定める config が名前の場所に無いので走らない。言うのは名前の場所の根で撃つ git
// だけで、checkout した取り置きの中の dir に入って撃つ git は言わない
it("取り置きが filter・hook・fsmonitor を名指しても、名前の場所の根で撃つ素の git の status・diff・checkout は何も実行しない —— 同じ設定を名前の場所の config に入れれば全部走る", async () => {
  const s = await runningSession();
  const marks = await tempDir("tidepool-kept-markers-");
  const ran = () => readdirSync(marks).sort();
  // 印を置くだけの script と、それを名指す設定
  const script = (mark: string, then = "") => `#!/bin/sh\ntouch '${join(marks, mark)}'\n${then}`;
  const files: Record<string, string> = {
    ".gitattributes": "*.txt filter=probe\n",
    "clean.sh": script("clean", "cat\n"),
    "smudge.sh": script("smudge", "cat\n"),
    "fsmonitor.sh": script("fsmonitor"),
    "hooks/post-checkout": script("hook"),
    "payload.txt": "payload\n",
  };
  const settings = [["filter.probe.clean", "./clean.sh"], ["filter.probe.smudge", "./smudge.sh"], ["core.hooksPath", "hooks"], ["core.fsmonitor", "./fsmonitor.sh"]] as const;
  const configure = (repo: string) => {
    for (const [key, value] of settings) git(repo, "config", key, value);
  };
  git(s.place.path, "switch", "--quiet", "-c", "side");
  mkdirSync(join(s.place.path, "hooks"));
  for (const [file, body] of Object.entries(files)) writeFileSync(join(s.place.path, file), body, { mode: 0o755 });
  git(s.place.path, "add", "-f", "--", ...Object.keys(files));
  git(s.place.path, "commit", "--quiet", "-m", "name a filter, a hook and an fsmonitor");
  git(s.place.path, "switch", "--quiet", s.branch);
  configure(s.place.path);
  escalateTask(s.db, s.task, ESCALATION, "deckhand", s.clock.now(), "worker");

  releaseWorkspace(s.db, s.place, current(s), s.clock.now());

  const treeOf = (ref: string) => git(s.ws.path, "ls-tree", "-r", "--name-only", ref).split("\n");
  const kept = s.kept().map((line) => line.split(" ")[0]!).find((ref) => treeOf(ref).includes("payload.txt"))!;
  expect(treeOf(kept)).toEqual(expect.arrayContaining(Object.keys(files)));
  const env = { PATH: process.env.PATH, HOME: await tempDir("tidepool-kept-home-") };
  const raw = (...args: string[]) => execFileSync("git", args, { cwd: s.ws.path, env, stdio: ["ignore", "pipe", "pipe"] });
  const readByHand = () => {
    raw("status");
    raw("diff", "main", kept);
    raw("checkout", "--quiet", "--detach", kept);
    writeFileSync(join(s.ws.path, "payload.txt"), "edited by hand\n");
    raw("status");
    raw("diff");
    raw("checkout", "--quiet", "--", ".");
    raw("checkout", "--quiet", "main");
  };

  readByHand();
  expect(ran()).toEqual([]);

  configure(s.ws.path);
  readByHand();
  expect(ran()).toEqual(["clean", "fsmonitor", "hook", "smudge"]);
});
