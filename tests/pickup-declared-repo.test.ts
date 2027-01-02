import { cpSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { GhCliClient, type GitHubClient, type IssueReadRef } from "../src/github.js";
import { type GitHubAuth, workspaceNetworkDestination } from "../src/github-auth.js";
import { submitAnswer } from "../src/human-verbs.js";
import { createRemoteFailures } from "../src/lasting-failures.js";
import { checkoutPickupPredicates } from "../src/pickup-predicates.js";
import { openQuarantineQuestion } from "../src/quarantine.js";
import { questionKindOf } from "../src/question-kind.js";
import { startScheduler } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { getTask, issueRepoOf, listChildren, pickupTask, poseProbe, registerFailureQuestion, registerTask, type Task } from "../src/tasks.js";
import { queueReturnHandler, spawnFailureHandler } from "../src/watchdog.js";
import { commitRoomCopy, DeclaredRepoMismatchError, declaredRepoDisagreement, enteredAt, fireBeforeOpenPredicates, firePickupPredicates, holdsBaseline, openInterviewRoom, PickupGateError, pickupEntrance, pickupGate, quarantineWorkspace, releaseWorkspace, type WorkspaceConfig, WorkspaceRepoMismatchError, withRememberedRepoCheck } from "../src/workspace.js";
import { awaitWindow, FakeClock, FakeGitHubClient, fakeContainers, noRetrospectiveCalls, ScriptedWorker, unusedLanding } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, leaveBaseline, MATCHING_GH, makeRemoteBackedWorkspace, pickUpInterviewRoot, prepareAtPickup, quarantineQuestion, restedInterviewRoom, shimGit } from "./harness.js";
import { commitThroughTaskCheckout, fetchHeldAtToken, landingWork, openBoard, type RegisteredReef, reDeclareOutsideDoor, registeredReef, reRegister, withTasksSetAside } from "./landing-fixture.js";
import { setWorkspaceEntry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

function schedulerOn(db: Db, clock: FakeClock, workspace: WorkspaceConfig, resolve: (name: string | null) => WorkspaceConfig, base: string, { onCandidates, ...github }: { githubAuth?: GitHubAuth; github?: GitHubClient; onCandidates?: (task: Pick<Task, "id">) => void } = {}) {
  const worker = new ScriptedWorker(clock);
  const slot = new Slot();
  const containers = fakeContainers();
  const teardown = { db, clock, slot, resolve, pollNow: () => scheduler.pollNow() };
  const remoteFailures = createRemoteFailures({ db, clock, github: github.github, rechecks: () => [] });
  const scheduler = startScheduler({
    db, clock, slot, worker, containers, workspace, ...github, remoteFailures,
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    onSpawnFailed: spawnFailureHandler(teardown, containers),
    onRecordContainerFailed: () => {},
    onPickupStopped: queueReturnHandler(teardown, containers, { defaultWorkspaceName: workspace.name }),
    onInstructionStop: () => {},
    resolveWorkspace: resolve,
    workspacesDir: base,
    taskExecutionCandidates: (task) => {
      onCandidates?.(task);
      return implicitTaskExecutionCandidates(db)(task);
    },
  });
  onTestFinished(() => scheduler.stop());
  return { scheduler, worker, slot, remoteFailures };
}

const openQuestions = (db: Db, task: Task) => listChildren(db, task.id).filter(({ type, status }) => type === "question" && status === "todo");
const networkTo = (calls: () => Array<{ args: string[] }>, repo: string) => calls().filter(({ args }) => (args.includes("ls-remote") || args.includes("fetch")) && args.includes(repo));

// ADR 0419 決定1・5: every path stops with the same one question, whose only exit is cancel, and leaves the task as it was.
function expectRepoFailure(db: Db, task: Task, recorded: string, declared: string, worker: ScriptedWorker) {
  const questions = openQuestions(db, task);
  expect(questions).toHaveLength(1);
  const [question] = questions;
  expect(question!.title).toMatch(/^the workspace's repo changed under this task: /);
  expect(question!.purpose).toContain(`recorded repo ${recorded}`);
  expect(question!.purpose).toContain(`now declares repo ${declared}`);
  expect(question!.purpose).not.toContain("worker never started");
  expect(questionKindOf(question!)).toMatchObject({ kind: "failure", cancel_option: "abandon" });
  expect(question!.question_items?.[0]?.options).toEqual(["abandon"]);
  expect(getTask(db, task.id)!.status).toBe("todo");
  // the record still names the recorded repo against the new declaration: not rewritten
  expect(declaredRepoDisagreement(db, task.id, { name: "reef", path: "/", repo: declared })).toContain(`recorded repo ${recorded}`);
  expect(listEvents(db, task.id).filter(({ kind }) => kind === "spawn_failed")).toEqual([]);
  // ADR 0399 決定5: the stopped task leaves the new registration no first baseline
  expect(holdsBaseline(db, "reef")).toBe(false);
  expect(worker.started).toEqual([]);
  expect(openQuarantineQuestion(db, "workspace", "reef")).toBeUndefined();
  return question!;
}

// ADR 0378 決定9: deletion refuses unsettled references, so the fixture makes the task eligible again after registration.
async function reRegisterBeforeRequeue(db: Db, reef: RegisteredReef, workspace: WorkspaceConfig, tasks: Task[], between?: () => void) {
  await withTasksSetAside(db, tasks, () => reRegister(db, reef, workspace, between));
}

it("別の repo で登録し直した名前へ再 pickup すると、その task だけが網に出ずに止まり、出口は cancel だけである (ADR 0399 決定3・5 / ADR 0419 決定1・5)", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("pickup-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("pickup-moved");
  const reef = await registeredReef(old, clock);
  const task = landingWork(db, clock, "reef");
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  await reRegisterBeforeRequeue(db, reef, moved, [task]);
  const calls = await shimGit();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir);

  await scheduler.rerunPoll();

  const question = expectRepoFailure(db, task, old.repo!, moved.repo!, worker);
  expect(networkTo(calls, moved.repo!)).toEqual([]);
  const answers = { db, landing: unusedLanding, pollNow: scheduler.pollNow };
  await expect(submitAnswer(answers, question, ["retry"], undefined, () => clock.now(), "webui")).rejects.toThrow();

  await submitAnswer(answers, question, ["abandon"], undefined, () => clock.now(), "webui");
  await scheduler.rerunPoll();

  expect(getTask(db, task.id)!.status).toBe("cancelled");
  expect(worker.started).toEqual([]);
});

it("token を待つ間に扉で別の repo へ登録し直しても、その repo に出ず task の失敗の question で止まる (ADR 0399 決定3・5)", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("pickup-await-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("pickup-await-moved");
  const reef = await registeredReef(old, clock);
  const task = landingWork(db, clock, "reef");
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  const calls = await shimGit();
  const { window, githubAuth } = fetchHeldAtToken();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { githubAuth });

  const picking = scheduler.rerunPoll();
  await window.entered;
  try {
    await reRegisterBeforeRequeue(db, reef, { ...old, repo: moved.repo }, [{ ...task, status: "in_progress" }], () => {
      git(old.path, "remote", "set-url", "origin", moved.repo!);
    });
  } finally {
    window.open();
  }
  await picking;

  expectRepoFailure(db, task, old.repo!, moved.repo!, worker);
  expect(networkTo(calls, moved.repo!)).toEqual([]);
});

class DestinationCheckingGitHub extends FakeGitHubClient {
  override async getIssueWithState(ref: IssueReadRef) {
    workspaceNetworkDestination(ref.workspace);
    return super.getIssueWithState(ref);
  }
}

it.each(["own", "parent"] as const)("再 pickup の repo の食い違いは %s issue を読む前にその task の失敗になる (ADR 0399 決定3・5)", async (source) => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("issue-pickup-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("issue-pickup-moved");
  const reef = await registeredReef(old, clock);
  const issueTask = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: issueRepoOf(old), ...(source === "parent" && { assignee: HUMAN_ACTOR_ID }) }, clock.now(), ...HUMAN_WEBUI);
  const task = source === "own" ? issueTask : registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: issueTask.id }, clock.now(), ...HUMAN_WEBUI);
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  await reRegisterBeforeRequeue(db, reef, moved, source === "own" ? [task] : [issueTask, task]);
  const github = new DestinationCheckingGitHub();
  github.scriptIssue(49, { title: "wrong issue", body: "different work", comments: [], state: "closed" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker, remoteFailures } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });

  await scheduler.rerunPoll();

  expect(github.issueFetches).toEqual([]);
  expectRepoFailure(db, task, old.repo!, moved.repo!, worker);
  expect(remoteFailures.issueReadWaits()).toEqual([]);
});

it("issue の token を待つ間に別の repo へ登録し直すと、gh を撃たず task の失敗になる (ADR 0399 決定3・5)", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("issue-token-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("issue-token-moved");
  const repo = "https://github.com/acme/reef.git";
  await shimGit({ route: [repo, old.repo!] });
  git(old.path, "remote", "set-url", "origin", repo);
  const reef = await registeredReef({ ...old, repo }, clock);
  const task = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: "acme/reef" }, clock.now(), ...HUMAN_WEBUI);
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  const bin = await tempDir("tidepool-pickup-gh-");
  const log = join(bin, "calls");
  writeFileSync(log, "");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`, { mode: 0o755 });
  const { window, githubAuth } = fetchHeldAtToken();
  githubAuth.env = () => ({ ...process.env, PATH: `${bin}:${process.env.PATH}` });
  const github = new GhCliClient(githubAuth, MATCHING_GH);
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });

  const picking = scheduler.rerunPoll();
  await window.entered;
  try {
    await reRegisterBeforeRequeue(db, reef, moved, [task]);
  } finally {
    window.open();
  }
  await picking;

  expect(readFileSync(log, "utf8")).toBe("");
  expectRepoFailure(db, task, "acme/reef", moved.repo!, worker);
});

it("登録し直した後に旧い repo の closed が届いても、issue の消滅でなく repo の食い違いで止まる (ADR 0399 決定3・5)", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("issue-reply-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("issue-reply-moved");
  const reef = await registeredReef(old, clock);
  const task = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: issueRepoOf(old) }, clock.now(), ...HUMAN_WEBUI);
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  const github = new DestinationCheckingGitHub();
  const window = awaitWindow();
  github.scriptIssueGate(window.hold());
  github.scriptIssue(49, { title: "old issue", body: "old work", comments: [], state: "closed" });
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });

  const picking = scheduler.rerunPoll();
  try {
    await vi.waitFor(() => expect(github.issueFetches).toEqual([{ path: old.path, number: 49 }]));
    await reRegisterBeforeRequeue(db, reef, moved, [task]);
  } finally {
    window.open();
  }
  await picking;

  expectRepoFailure(db, task, old.repo!, moved.repo!, worker);
});

// 入口の食い違いは停止を引き直して次の head を選び、入口の後の食い違いは、選んだときの停止のまま選ぶ(#4465)
it.each([
  ["入口で", "entrance", false],
  ["入口の後の await で", "issue read", true],
] as const)("%s repo の食い違いを読んだ poll で、その前に立った別の workspace の停止が次の head を外すか", async (_, when, nextStarts) => {
  const { db, clock } = await openBoard();
  const name = `next-head-${when.replace(" ", "-")}`;
  const { workspace: old } = await makeRemoteBackedWorkspace(`${name}-old`);
  const { workspace: moved } = await makeRemoteBackedWorkspace(`${name}-moved`);
  const { workspace: lagoon } = await makeRemoteBackedWorkspace(`${name}-lagoon`);
  const reef = await registeredReef(old, clock);
  setWorkspaceEntry(reef.registryDir, "lagoon", "path", lagoon.path);
  setWorkspaceEntry(reef.registryDir, "lagoon", "repo", lagoon.repo!);
  const task = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: issueRepoOf(old) }, clock.now(), ...HUMAN_WEBUI);
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  const next = landingWork(db, clock, "lagoon");
  const stopLagoon = () => quarantineWorkspace(db, "lagoon", "stopped during the poll", clock.now());
  const github = new DestinationCheckingGitHub();
  const window = awaitWindow();
  github.scriptIssue(49, { title: "the issue", body: "the work", comments: [] });
  if (when === "issue read") github.scriptIssueGate(window.hold());
  else await reRegisterBeforeRequeue(db, reef, moved, [task]);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, {
    github,
    onCandidates: ({ id }) => {
      if (when === "entrance" && id === task.id) stopLagoon();
    },
  });

  const picking = scheduler.rerunPoll();
  if (when === "issue read") {
    try {
      await vi.waitFor(() => expect(github.issueFetches).toHaveLength(1));
      await reRegisterBeforeRequeue(db, reef, moved, [task]);
      stopLagoon();
    } finally {
      window.open();
    }
  }
  await picking;

  expect(openQuestions(db, task).map(({ title }) => title)).toEqual([expect.stringMatching(/^the workspace's repo changed under this task: /)]);
  expect(worker.started.map(({ id }) => id)).toEqual(nextStarts ? [next.id] : []);
});

type Checkouts = { old: WorkspaceConfig; moved: WorkspaceConfig; publishOld: Publish; publishMoved: Publish };
type Publish = Awaited<ReturnType<typeof makeRemoteBackedWorkspace>>["publish"];

/** 同じ checkout を origin を向け直して別の repo で登録し直す。`between` は登録の前に checkout を崩す。 */

async function movedInPlace(name: string, { issue = false, between = (_checkouts: Checkouts) => {} } = {}) {
  const { db, clock } = await openBoard();
  const { workspace: old, publish: publishOld } = await makeRemoteBackedWorkspace(`${name}-old`);
  const { workspace: moved, publish: publishMoved } = await makeRemoteBackedWorkspace(`${name}-moved`);
  const reef = await registeredReef(old, clock);
  const task = issue ? registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: issueRepoOf(old) }, clock.now(), ...HUMAN_WEBUI) : landingWork(db, clock, "reef");
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  await reRegisterBeforeRequeue(db, reef, { ...old, repo: moved.repo }, [task], () => {
    between({ old, moved, publishOld, publishMoved });
    git(old.path, "remote", "set-url", "origin", moved.repo!);
  });
  return { db, clock, old, moved, reef, task };
}


it.each(["preparation", "issue"] as const)("残った head-repo remote があれば、%s の経路でも workspace の Quarantine が先に立ち、食い違いの question は出ない (ADR 0419 決定1、#3922)", async (path) => {
  const { db, clock, moved, reef, task } = await movedInPlace(`leftover-${path}`, {
    issue: path === "issue",
    between: ({ old, moved }) => git(old.path, "remote", "add", "head-repo", moved.repo!),
  });
  const github = new DestinationCheckingGitHub();
  const calls = await shimGit();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });

  await scheduler.rerunPoll();

  expect(quarantineQuestion(db, "workspace", "reef")?.purpose).toContain("head-repo");
  expect(openQuestions(db, task)).toEqual([]);
  expect(getTask(db, task.id)!.status).toBe("todo");
  expect(github.issueFetches).toEqual([]);
  expect(networkTo(calls, moved.repo!)).toEqual([]);
  expect(worker.started).toEqual([]);
});

it("issue を読む await の間に path だけを手で書き換えても、準備は今の場所で入口の比較を使い、workspace の Quarantine を立てずに走る (ADR 0419 決定3、#3922)", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("path-edit");
  const reef = await registeredReef(old, clock);
  const task = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: issueRepoOf(old) }, clock.now(), ...HUMAN_WEBUI);
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  const copy = `${old.path}-copy`;
  const github = new DestinationCheckingGitHub();
  const window = awaitWindow();
  github.scriptIssueGate(window.hold());
  github.scriptIssue(49, { title: "the issue", body: "the work", comments: [] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });

  const picking = scheduler.rerunPoll();
  try {
    await vi.waitFor(() => expect(github.issueFetches).toEqual([{ path: old.path, number: 49 }]));
    cpSync(old.path, copy, { recursive: true });
    setWorkspaceEntry(reef.registryDir, "reef", "path", copy);
  } finally {
    window.open();
  }
  await picking;

  expect(openQuarantineQuestion(db, "workspace", "reef")).toBeUndefined();
  expect(openQuestions(db, task)).toEqual([]);
  await vi.waitFor(() => expect(worker.started.map(({ id }) => id)).toEqual([task.id]));
});

it("`.git` がディレクトリでない名前の場所も、食い違いより先に workspace の Quarantine が立つ (ADR 0419 決定1、#3922)", async () => {
  const { db, clock, old, reef, task } = await movedInPlace("gitfile");
  const gitDir = `${old.path}-gitdir`;
  renameSync(join(old.path, ".git"), gitDir);
  writeFileSync(join(old.path, ".git"), `gitdir: ${gitDir}\n`);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir);

  await scheduler.rerunPoll();

  expect(quarantineQuestion(db, "workspace", "reef")?.purpose).toContain("`.git` is a directory");
  expect(openQuestions(db, task)).toEqual([]);
  expect(worker.started).toEqual([]);
});

it("分岐した main は網に出ないと測れないので、食い違いの question が先に立ち、新しい repo へ ls-remote・fetch しない (ADR 0419 決定1、#3922 の決定)", async () => {
  const { db, clock, old, moved, reef, task } = await movedInPlace("diverged", {
    between: ({ old, publishOld, publishMoved }) => {
      publishOld("a.txt", "only in the old repo\n", "old only");
      publishMoved("b.txt", "only in the moved repo\n", "moved only");
      git(old.path, "fetch", "--quiet", "origin", "main");
      git(old.path, "merge", "--quiet", "--ff-only", "origin/main");
    },
  });
  const calls = await shimGit();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir);

  await scheduler.rerunPoll();

  expectRepoFailure(db, task, old.repo!, moved.repo!, worker);
  expect(networkTo(calls, moved.repo!)).toEqual([]);
});

/** 分解元の issue(#49)の返事を返す前に止める —— 自分の issue の読みは止めない。 */
class OriginHeldGitHub extends DestinationCheckingGitHub {
  constructor(private readonly holdOrigin?: () => Promise<void>) {
    super();
  }
  override async getIssueWithState(ref: IssueReadRef) {
    const issue = await super.getIssueWithState(ref);
    if (ref.number === 49) await this.holdOrigin?.();
    return issue;
  }
}

// ADR 0384 決定2・4: an issue-backed registration whose parent's tree does not match becomes a root with that parent as its origin, and
// the pickup reads the origin's issue in the origin's workspace
it.each(["entrance", "origin read"] as const)("分解元の issue が別の workspace にある根の再 pickup は、%s で食い違いを読んでも同じ question で止まる (ADR 0419 決定1・2、#3922)", async (when) => {
  const { db, clock } = await openBoard();
  const name = `cross-${when.replace(" ", "-")}`;
  const { workspace: old } = await makeRemoteBackedWorkspace(`${name}-old`);
  const { workspace: moved } = await makeRemoteBackedWorkspace(`${name}-moved`);
  const { workspace: lagoon } = await makeRemoteBackedWorkspace(`${name}-lagoon`);
  const reef = await registeredReef(old, clock);
  setWorkspaceEntry(reef.registryDir, "lagoon", "path", lagoon.path);
  setWorkspaceEntry(reef.registryDir, "lagoon", "repo", lagoon.repo!);
  const origin = registerTask(db, { type: "work", workspace: "lagoon", github_issue_number: 49, assignee: HUMAN_ACTOR_ID, issue_repo: issueRepoOf(lagoon) }, clock.now(), ...HUMAN_WEBUI);
  const task = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 50, parent_id: origin.id, decompose_reason: "the reef side of the work", issue_repo: issueRepoOf(old) }, clock.now(), ...HUMAN_WEBUI);
  expect(task).toMatchObject({ parent_id: null, origin_task_id: origin.id, workspace: "reef" });
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  const window = awaitWindow();
  const github = new OriginHeldGitHub(when === "origin read" ? window.hold : undefined);
  github.scriptIssue(49, { title: "origin issue", body: "the origin's work", comments: [] });
  github.scriptIssue(50, { title: "own issue", body: "the reef work", comments: [] });
  if (when === "entrance") await reRegisterBeforeRequeue(db, reef, moved, [origin, task]);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });
  const pickups = () => listEvents(db, task.id).filter(({ kind }) => kind === "task_picked_up").length;
  const pickedBefore = pickups();

  const picking = scheduler.rerunPoll();
  if (when === "origin read") {
    try {
      await window.entered;
      await reRegisterBeforeRequeue(db, reef, moved, [origin, task]);
    } finally {
      window.open();
    }
  }
  await picking;

  expect(github.issueFetches).toEqual(when === "entrance" ? [] : [{ path: old.path, number: 50 }, { path: lagoon.path, number: 49 }]);
  // the origin's issue read stops it before pickupTask, not the preparation's floor
  expect(pickups()).toBe(pickedBefore);
  expectRepoFailure(db, task, old.repo!, moved.repo!, worker);
});

// ADR 0378 決定6・8: `repo:` の手編集は workspace の止まり —— issue の記録との比較(ADR 0430 決定2)より先に、名前の門が Quarantine で止める
it.each(["own", "parent"] as const)("`repo:` を手で書き換えた workspace では、%s issue の読みが記録と比べる前に workspace の Quarantine を1つ立て、task の question は立てない", async (source) => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace(`hand-edit-${source}`);
  const { workspace: elsewhere } = await makeRemoteBackedWorkspace(`hand-edit-${source}-elsewhere`);
  const reef = await registeredReef(old, clock);
  await leaveBaseline(db, reef.resolve("reef"));
  const issueTask = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: issueRepoOf(old), ...(source === "parent" && { assignee: HUMAN_ACTOR_ID }) }, clock.now(), ...HUMAN_WEBUI);
  const task = source === "own" ? issueTask : registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: issueTask.id }, clock.now(), ...HUMAN_WEBUI);
  setWorkspaceEntry(reef.registryDir, "reef", "repo", elsewhere.repo!);
  // production の resolver の形(src/server-options.ts): 引いた entry は覚えた repo と比べる口を持つ
  const resolve = (name: string | null) => withRememberedRepoCheck(db, reef.resolve(name), () => clock.now(), reef.resolve);
  const github = new FakeGitHubClient();
  github.scriptIssue(49, { title: "the issue", body: "the work", comments: [] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { scheduler, worker } = schedulerOn(db, clock, resolve("reef"), resolve, reef.admin.workspacesBaseDir, { github });

  await scheduler.rerunPoll();

  expect(quarantineQuestion(db, "workspace", "reef")).toBeDefined();
  expect([...openQuestions(db, issueTask), ...openQuestions(db, task)]).toEqual([]);
  expect(github.issueFetches).toEqual([]);
  expect(worker.started).toEqual([]);
});

// ADR 0430 決定2: 自分の issue を読まない pickup は ADR 0016 の failure question の形で止まる。記録があれば両方の repo を名指して retry を
// 勧め、記録が無ければ retry では読めるようにならない(記録は登録でしか書かれない)ので abandon と登録し直しを勧める
it.each([
  { record: "acme/old", recommendation: "retry", says: ["it was read from acme/old", "now declares"] },
  { record: undefined, recommendation: "abandon", says: ["no record of the repo", "register the issue again as a new task"] },
])("自分の issue の記録が今の宣言と食い違う(記録 $record)pickup は issue を読まず failure question を1つ立て、$recommendation を勧める", async ({ record, recommendation, says }) => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace(`unread-own-${recommendation}`);
  const reef = await registeredReef(old, clock);
  const task = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: record }, clock.now(), ...HUMAN_WEBUI);
  const github = new FakeGitHubClient();
  github.scriptIssue(49, { title: "the new repo's unrelated issue", body: "b", comments: [] });
  const { scheduler, worker, remoteFailures } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });

  await scheduler.rerunPoll();

  expect(worker.started).toEqual([]);
  expect(github.issueFetches).toEqual([]);
  const [question, ...others] = openQuestions(db, task);
  expect(others).toEqual([]);
  expect(questionKindOf(question!)).toMatchObject({ kind: "failure", cancel_option: "abandon" });
  expect(question!.question_items?.[0]).toMatchObject({ options: ["retry", "abandon"], recommendation });
  for (const text of says) expect(question!.purpose).toContain(text);
  if (record) expect(question!.purpose).toContain(issueRepoOf(old)!);
  expect(remoteFailures.issueReadWaits()).toEqual([]);
});

// ADR 0430 決定2・3 / #3885 の実測(#3922): 分解元の issue の workspace だけを別の repo へ宣言し直しても、再 pickup は新しい repo の
// 同じ番号を読まず、分解元の issue を「読めない」で渡して走る
it("分解元の issue の workspace だけを別の repo へ宣言し直すと、根の再 pickup は分解元の issue を読まずに unreadable で渡して走る", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("cross-lagoon-moved-old");
  const { workspace: lagoon } = await makeRemoteBackedWorkspace("cross-lagoon-moved-lagoon");
  const { workspace: elsewhere } = await makeRemoteBackedWorkspace("cross-lagoon-moved-elsewhere");
  const reef = await registeredReef(old, clock);
  setWorkspaceEntry(reef.registryDir, "lagoon", "path", lagoon.path);
  setWorkspaceEntry(reef.registryDir, "lagoon", "repo", lagoon.repo!);
  const origin = registerTask(db, { type: "work", workspace: "lagoon", github_issue_number: 49, assignee: HUMAN_ACTOR_ID, issue_repo: issueRepoOf(lagoon) }, clock.now(), ...HUMAN_WEBUI);
  const task = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 50, parent_id: origin.id, decompose_reason: "the reef side of the work", issue_repo: issueRepoOf(old) }, clock.now(), ...HUMAN_WEBUI);
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  setWorkspaceEntry(reef.registryDir, "lagoon", "repo", elsewhere.repo!);
  const github = new FakeGitHubClient();
  github.scriptIssue(49, { title: "the new repo's unrelated issue", body: "not the origin's work", comments: [] });
  github.scriptIssue(50, { title: "own issue", body: "the reef work", comments: [] });
  const { scheduler, worker, slot } = schedulerOn(db, clock, reef.resolve("reef"), reef.resolve, reef.admin.workspacesBaseDir, { github });

  await scheduler.rerunPoll();

  expect(worker.started.map(({ id }) => id)).toEqual([task.id]);
  expect(github.issueFetches).toEqual([{ path: old.path, number: 50 }]);
  expect(slot.parentBriefing?.issue).toEqual({ number: 49, state: "unreadable", repo: issueRepoOf(lagoon) });
  for (const field of ["title", "purpose", "completion_criteria"]) expect(slot.parentBriefing).not.toHaveProperty(field);
  expect([...openQuestions(db, origin), ...openQuestions(db, task)]).toEqual([]);
});

it.each(["broken", "intact"] as const)("root 配下の監査 review は比べられ、読む面接室が %s なら、壊れた面接室の止まりが食い違いより先に立つ (ADR 0419 決定1、#3922)", async (roomIs) => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("audit-room-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("audit-room-moved");
  const reef = await registeredReef(old, clock);
  const real = reef.resolve("reef");
  const base = await tempDir("audit-room-rooms-");
  const root = registerTask(db, {
    type: "interview", title: "interview", hypothesis: "h", tier: "standard", workspace: "reef",
    interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }],
  }, clock.now(), ...HUMAN_WEBUI);
  const rootReads = await pickupGate(db, real, root, base, () => clock.now());
  openInterviewRoom(db, root, base, clock.now());
  const { room, place: rootPlace } = await pickUpInterviewRoot(db, root, real, { reads: rootReads });
  const audit = poseProbe(db, root, { title: "probe", probe: "solve it", completion_criteria: "solved", rubric: "correct" }, "auditor", clock.now(), "worker", commitRoomCopy(db, rootPlace, root.id, clock.now()));
  releaseWorkspace(db, rootPlace, root, clock.now());
  const auditPlace = await prepareAtPickup(db, real, audit, { reads: await pickupGate(db, real, audit, base, () => clock.now()), workspacesBaseDir: base });
  releaseWorkspace(db, auditPlace, getTask(db, audit.id)!, clock.now());
  await reDeclareOutsideDoor(db, reef, moved);
  if (roomIs === "broken") rmSync(room.path, { recursive: true, force: true });

  const entering = pickupEntrance(db, getTask(db, audit.id)!, reef.resolve, base, () => clock.now());

  if (roomIs === "broken") {
    await expect(entering).rejects.toBeInstanceOf(PickupGateError);
    await expect(entering).rejects.toMatchObject({ place: { name: root.id } });
    expect(openQuestions(db, audit)).toEqual([]);
  } else {
    await expect(entering).resolves.toEqual({ outcome: "disagrees", disagreement: expect.stringContaining(`now declares repo ${moved.repo}`) });
    expect(openQuestions(db, audit)).toEqual([]);
  }
});

it("面接室の受験者は宣言の repo の記録を持たなくても、失敗の question の retry で再開する (ADR 0399 決定3)", async () => {
  const { db, ws, root, room, base, examinee } = await restedInterviewRoom("examinee-retry", true);
  onTestFinished(() => { db.close(); });
  const clock = new FakeClock();
  const task = pickupTask(db, examinee!, "fake-worker", clock.now())!;
  const place = await prepareAtPickup(db, room, task, { workspacesBaseDir: base, real: ws });
  releaseWorkspace(db, place, task, clock.now());
  registerFailureQuestion(db, task, "The first session failed", "Retry in the same room.", clock.now());
  const [question] = openQuestions(db, task);
  const { scheduler, worker } = schedulerOn(db, clock, ws, () => ws, base);

  await submitAnswer({ db, landing: unusedLanding, pollNow: scheduler.pollNow }, question!, ["retry"], undefined, () => clock.now(), "webui");

  await vi.waitFor(() => expect(worker.started.map(({ id }) => id)).toEqual([task.id]));
  expect(openQuarantineQuestion(db, "workspace", root.id)).toBeUndefined();
});

// ADR 0399 決定5 / ADR 0329 決定10: 根の記録と宣言の食い違いは場所の失敗でないので包まない。覚えた repo の食い違いは落ちた場所を名指して包む
it("開く前の項が登録し直しで根の比較に落ちると素の DeclaredRepoMismatchError が出て、覚えた repo の食い違いは落ちた場所の PickupGateError に包まれる", async () => {
  const { db, clock } = await openBoard();
  const declared = new DeclaredRepoMismatchError("task/t-1 cannot be carried: the board recorded repo acme/old for it, but workspace reef now declares repo acme/new.");
  const place = withRememberedRepoCheck(db, { name: "reef", path: "/old/reef", checkDeclaredRepo: () => { throw declared; } }, () => clock.now(), () => ({ name: "reef", path: "/new/reef" }));
  const thrown = (check: () => void) => {
    try {
      fireBeforeOpenPredicates(place, [{ phase: "before-open", describe: "the remembered repo", check }]);
    } catch (err) {
      return err;
    }
    throw new Error("no predicate failed");
  };

  expect(thrown(() => { place.checkRememberedRepo(place); })).toBe(declared);

  const remembered = new WorkspaceRepoMismatchError("workspace reef was registered for repo acme/old.");
  const failure = thrown(() => { throw remembered; });
  expect(failure).toBeInstanceOf(PickupGateError);
  expect((failure as PickupGateError).cause).toBe(remembered);
  expect((failure as PickupGateError).place.name).toBe("reef");
});

it("開いた後の項の fetch が token を待つ間に、同じ名前を別の path・別の repo で登録し直すと、PickupGateError でなく素の DeclaredRepoMismatchError が出る (ADR 0399 決定3・5)", async () => {
  const { db, clock } = await openBoard();
  const { workspace: old } = await makeRemoteBackedWorkspace("after-open-old");
  const { workspace: moved } = await makeRemoteBackedWorkspace("after-open-moved");
  const reef = await registeredReef(old, clock);
  const task = landingWork(db, clock, "reef");
  await commitThroughTaskCheckout(db, clock, reef.resolve("reef"), task, "work.txt", "from the first pickup\n");
  const entrance = await pickupEntrance(db, getTask(db, task.id)!, reef.resolve, reef.admin.workspacesBaseDir, () => clock.now());
  if (entrance.outcome !== "compared") throw new Error(`the pickup entrance did not compare: ${entrance.outcome}`);
  const place = enteredAt(entrance.entered, reef.resolve("reef"));
  const { window, githubAuth } = fetchHeldAtToken();

  const firing = firePickupPredicates(db, place, checkoutPickupPredicates(place), "after-open", { githubAuth, now: () => clock.now() }).then(
    () => undefined,
    (err: unknown) => err,
  );
  await window.entered;
  try {
    await reRegisterBeforeRequeue(db, reef, moved, [task]);
  } finally {
    window.open();
  }
  const failure = await firing;

  expect(failure).toBeInstanceOf(DeclaredRepoMismatchError);
  expect(failure).not.toBeInstanceOf(PickupGateError);
  expect((failure as Error).message).toContain(`now declares repo ${moved.repo}`);
});
