import { expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { CheckoutHostError, GitToolError } from "../src/git.js";
import type { GitHubAuth } from "../src/github-auth.js";
import { blockingRootOf, checkPrMergeContent, createLanding, lastPushedHead, taskIdsAwaitingLanding } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { DeclaredRepoMismatchError, stampTaskRecord, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError, withRememberedRepoCheck } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import { blockingRootTree, completedWork, GIT_FIXTURE_TEST_TIMEOUT, git, leaveBaseline, makeLandingWorkspace, shimGit, whenPrepared } from "./harness.js";
import { attachUnsettledChild, convergeOn, finish, forkHead, landingWork, openBoard, openPushedPr, promotionFailures, pushOutsideBoard } from "./landing-fixture.js";

// What the landing's reads answer when they fail, for the families no other test covers (ADR 0522 決定6). This pins today's behaviour:
// the issues named in the declarations (src/failure-table.ts) decide the ones marked "copied".

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const DRIFT = new UnknownWorkspaceError("reef");
const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
const REMEMBERED = new WorkspaceRepoMismatchError("remembered another repo");
const DECLARED = new DeclaredRepoMismatchError("recorded another repo");
const REMOTE_MISMATCH = new RemoteRepositoryMismatchError("origin points elsewhere");
const GIT_TOOL = new GitToolError("git failed");
const HOST = new CheckoutHostError("the host is out of space");
const BUG = new TypeError("a board bug");

const named = (...errors: Error[]) => errors.map((error) => [error.constructor.name, error] as const);

/** `workspace` whose destination check throws `failure` once, the first time it runs after `arm`. */
function failingOnceArmed(db: Db, workspace: WorkspaceConfig, failure: Error): { workspace: WorkspaceConfig; arm: () => void } {
  const checked = withRememberedRepoCheck(db, workspace, () => new Date(0));
  let armed = false;
  return {
    arm: () => { armed = true; },
    workspace: {
      ...workspace,
      checkRememberedRepo: (place) => {
        if (!armed) return checked.checkRememberedRepo(place);
        armed = false;
        throw failure;
      },
    },
  };
}

/** A child under a root that blocks it: the root's PR was closed outside the board, or a human ended its landing. */
async function strandedChild(name: string, ended: boolean) {
  const { db, workspace, root, repairs } = await blockingRootTree(name, { closed: !ended });
  onTestFinished(() => void db.close());
  if (ended) {
    db.prepare("UPDATE tasks SET pr_number = 1 WHERE id = ?").run(root.id);
    appendEvent(db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_ended_pr_left", question_ids: [] }, at: new Date() });
  }
  const child = repairs.find(({ type }) => type === "work")!;
  const block = { task_id: root.id, pr_number: 1, kind: ended ? "landing_ended" : "pr_closed" };
  expect(blockingRootOf(db, () => workspace)(child)).toEqual(block);
  return { db, workspace, child, block };
}

// ADR 0413 決定5 / ADR 0399 決定6
it.each(named(DRIFT, REGISTRY_STOP, BUG))("%s で workspace を解決できなければ、閉じた PR の根の子は塞がれていないと読み、着地を終えた根の子は塞がれたまま", async (_, failure) => {
  const resolve = () => { throw failure; };
  const closed = await strandedChild("blocking-root-unresolved-closed", false);
  const ended = await strandedChild("blocking-root-unresolved-ended", true);

  expect(blockingRootOf(closed.db, resolve)(closed.child)).toBeNull();
  expect(blockingRootOf(ended.db, resolve)(ended.child)).toEqual(ended.block);
});

it.each([
  ["git の道具の失敗", "fatal: the object store cannot be read"],
  ["host の失敗", "fatal: write error: No space left on device"],
])("%sで lineage を読めなければ、閉じた PR の根の子は塞がれていないと読み、着地を終えた根の子は塞がれたまま", async (_, stderr) => {
  const closed = await strandedChild("blocking-root-git-closed", false);
  const ended = await strandedChild("blocking-root-git-ended", true);
  await shimGit({ fails: ["rev-list", stderr] });

  expect(blockingRootOf(closed.db, () => closed.workspace)(closed.child)).toBeNull();
  expect(blockingRootOf(ended.db, () => ended.workspace)(ended.child)).toEqual(ended.block);
});

// The drift is in landing-4.test.ts; a failure of no family is in landing-3.test.ts.
it("registry の止まりで workspace を解決できない候補も、着地を待つ根として数える", async () => {
  const { db, clock } = await openBoard();
  const root = completedWork(db, clock.now(), "tako");

  expect(taskIdsAwaitingLanding(db, () => { throw REGISTRY_STOP; }, "tako")).toEqual([root.id]);
});

// ADR 0241 決定3. The git tool failure is in landing-1.test.ts.
it.each(named(DRIFT, REGISTRY_STOP, REMEMBERED, REMOTE_MISMATCH, HOST, BUG))("%s で lineage を読めない候補は根として返り、門が閉じていれば待つ", async (_, failure) => {
  const { workspace } = await makeLandingWorkspace("lineage-read-failure");
  const { db, clock } = await openBoard();
  const failing = failingOnceArmed(db, workspace, failure);
  const landing = createLanding({ defaultAgentName: "tako", db, clock, github: new FakeGitHubClient(), resolveWorkspace: () => failing.workspace });
  const root = landingWork(db, clock);
  git(workspace.path, "branch", `task/${root.id}`);
  stampTaskRecord(db, root.id, workspace);
  finish(db, clock, root);
  attachUnsettledChild(db, clock, root.id);
  await leaveBaseline(db, workspace);
  whenPrepared(db, "t.pr_number AS prNumber", failing.arm);

  expect(await convergeOn(landing, root.id)).toEqual({ kind: "deferred", reason: "attached_children", count: 1 });
});

// ADR 0241 決定3
it("lineage を読めない候補は、門が開いていれば昇格失敗 question を1枚立てる", async () => {
  const { workspace } = await makeLandingWorkspace("lineage-read-failure-open-gate");
  const { db, clock } = await openBoard();
  const failing = failingOnceArmed(db, workspace, HOST);
  const landing = createLanding({ defaultAgentName: "tako", db, clock, github: new FakeGitHubClient(), resolveWorkspace: () => failing.workspace });
  const root = landingWork(db, clock);
  git(workspace.path, "branch", `task/${root.id}`);
  stampTaskRecord(db, root.id, workspace);
  finish(db, clock, root);
  await leaveBaseline(db, workspace);
  whenPrepared(db, "t.pr_number AS prNumber", failing.arm);

  expect(await convergeOn(landing, root.id)).toEqual({ kind: "failed", reason: "promotion_failed", error: HOST.message });

  expect(promotionFailures(db, root.id)).toHaveLength(1);
});

// ADR 0242 決定3
it.each(named(DRIFT, REGISTRY_STOP, REMEMBERED, DECLARED, REMOTE_MISMATCH, GIT_TOOL, HOST, BUG))("%s で積み残しを比べられなければ、収束は積み残しがあると読み、up_to_date と答えない", async (_, failure) => {
  const pr = await openPushedPr("left-behind-read-failure", "escalate");
  const { db, clock, github, workspace, work } = pr;
  finish(db, clock, work);
  const failing = failingOnceArmed(db, workspace, failure);
  const landing = createLanding({ defaultAgentName: "tako", db, clock, github, resolveWorkspace: () => failing.workspace });
  expect(await convergeOn(landing, work.id)).toEqual({ kind: "up_to_date", prNumber: 1 });
  whenPrepared(db, "(id = @root OR (type = 'work' AND status = 'done'))", failing.arm);

  expect(await convergeOn(landing, work.id)).toEqual({ kind: "landed", form: "open_pull_request_updated", prNumber: 1 });
});

/** A PR head the board did not push, that this checkout does not hold: the merge gate has to fetch it. `failAt` is the half of the fetch that
 *  throws: the token, before the await, or the fetch itself, after it. */
async function foreignHead(name: string, failure: Error, failAt: "token" | "fetch", { localBranch = false } = {}) {
  const { workspace } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const root = landingWork(db, clock);
  if (localBranch) git(workspace.path, "branch", `task/${root.id}`);
  const failing = failingOnceArmed(db, workspace, failure);
  const auth = {
    ensureToken: async () => {
      if (failAt === "token") throw failure;
      failing.arm();
    },
  } as unknown as GitHubAuth;
  const lastPushed = git(workspace.path, "rev-parse", "HEAD");
  const read = () =>
    checkPrMergeContent(db, failing.workspace, root.id, { number: 1, head: "0123456789abcdef0123456789abcdef01234567", lastPushed }, { auth, compareRefs: () => {}, now: () => clock.now() });
  return { read, lastPushed };
}

const HALVES = ["token", "fetch"] as const;
const inHalves = (...errors: Error[]) => named(...errors).flatMap(([name, error]) => HALVES.map((half) => [name, half, error] as const));

// ADR 0387 決定1. The remote's refusal is in landing-outside-head.test.ts.
it.each(inHalves(DRIFT, DECLARED, REMOTE_MISMATCH, GIT_TOOL, HOST, BUG))("積み残しを比べない PR の head を %s(%s)で取れなければ、祖先関係を確かめられない head と読む", async (_, half, failure) => {
  const { read, lastPushed } = await foreignHead("head-fetch-failure", failure, half);

  expect(await read()).toEqual({ left: [], head: { kind: "not_pushed", lastPushed } });
});

// ADR 0444 決定4 / ADR 0378 決定8
it.each(inHalves(REGISTRY_STOP, REMEMBERED))("%s(%s)は取れない head に数えず、同じ失敗のまま呼び手に届く", async (_, half, failure) => {
  const { read } = await foreignHead("head-fetch-stop", failure, half);

  await expect(read()).rejects.toBe(failure);
});

// ADR 0242 決定3
it.each(inHalves(DRIFT, BUG))("積み残しを比べる PR の head を %s(%s)で取れなければ、同じ失敗のまま呼び手に届く", async (_, half, failure) => {
  const { read } = await foreignHead("head-fetch-content", failure, half, { localBranch: true });

  await expect(read()).rejects.toBe(failure);
});

// ADR 0387 決定1
it.each([
  ["git の道具の失敗", "fatal: the object store cannot be read"],
  ["host の失敗", "fatal: write error: No space left on device"],
])("書き換えられた head の祖先関係を%sで確かめられなければ、書き換えと言わない", async (_, stderr) => {
  const { workspace, db, clock, work } = await openPushedPr("ancestry-read-failure", "escalate");
  const lastPushed = forkHead(workspace, work.id);
  const head = await pushOutsideBoard(workspace, work.id, `${lastPushed}~1`);
  const read = () =>
    checkPrMergeContent(db, workspace, work.id, { number: 1, head, lastPushed: lastPushedHead(db, work.id) }, { auth: undefined, compareRefs: () => {}, now: () => clock.now() });
  expect((await read()).head.kind).toBe("rewritten");
  await shimGit({ fails: ["--is-ancestor", stderr] });

  expect((await read()).head).toEqual({ kind: "not_pushed", lastPushed });
});
