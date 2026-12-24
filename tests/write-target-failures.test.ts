import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Db } from "../src/db.js";
import { CheckoutHostError, CopyOverLimitError, GitToolError } from "../src/git.js";
import { createLanding } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { registerQuarantine } from "../src/quarantine.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { getTask, listBoard } from "../src/tasks.js";
import {
  DeclaredRepoMismatchError,
  deliverMergeBacks,
  judgedPairRetirement,
  NamedPlaceSideError,
  outsideCommitsStop,
  RefsMovedError,
  redoMergeBacks,
  releaseWorkspace,
  taskRunPlaceForBoard,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
  withRememberedRepoCheck,
} from "../src/workspace.js";
import { completeOnTaskBranch, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace, quarantineQuestion, shimGit, whenPrepared } from "./harness.js";
import { attachUnsettledChild, commitThroughTaskCheckout, doneRoot, landingWork, settleRepairNotMergedBack } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";
import { boardWithParent, completedChild } from "./workbench-fixture.js";

// Where the convergence's write-target pass (ADR 0492 決定4) sends each kind of failure, for the cells of the failure table (ADR 0522) no other
// test covers. This pins today's behaviour: the issues named in the table (src/failure-table.ts) decide the ones marked "copied" or "lagging".

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NAMED_PLACE = new NamedPlaceSideError("the named place diverged");
const GIT_TOOL = new GitToolError("git failed");
const HOST = new CheckoutHostError("the host is out of space");
const OVER_LIMIT = new CopyOverLimitError(1);
const MOVED = new RefsMovedError("a ref moved");
const DRIFT = new UnknownWorkspaceError("reef");
const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
const REMEMBERED = new WorkspaceRepoMismatchError("remembered another repo");
const DECLARED = new DeclaredRepoMismatchError("recorded another repo");
const REMOTE_MISMATCH = new RemoteRepositoryMismatchError("origin points elsewhere");
const BUG = new TypeError("a board bug");
const BUNDLED_RESOURCE = new AggregateError([BUG, new AggregateError([GIT_TOOL], "the rollback")], "a bundle with a resource failure inside");
const BUNDLED_BUGS = new AggregateError([BUG, REGISTRY_STOP], "a bundle without a resource failure");

const named = (...errors: Error[]) => errors.map((error) => [error instanceof AggregateError ? error.message : error.constructor.name, error] as const);

/** A done root, and its repair whose content has not reached `task/<root>` yet; `conflicting` makes the two conflict. */
async function undelivered(name: string, { conflicting = false } = {}) {
  const scene = await doneRoot(name);
  const { workspace, db, clock, root } = scene;
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  if (conflicting) await commitThroughTaskCheckout(db, clock, workspace, root, "repair.txt", "from the root\n");
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);
  const base = await tempDir("tidepool-workbenches-");
  return { ...scene, repair, base, target: `task/${root.id}` };
}

const failing = (failure: Error) => () => { throw failure; };

const deliveryStops = (db: Db) => listBoard(db).filter((task) => task.status === "todo" && task.question_merge_back_failure_target !== null);

const holds = (workspace: WorkspaceConfig, branch: string, id: string) => git(workspace.path, "branch", "--list", branch, "--contains", `task/${id}`) !== "";

/** Prepared by each read of what has not been delivered. */
const UNDELIVERED_READ = "AND (? IS NULL OR id IN (SELECT id FROM subtree))";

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

/** A scene whose merge back conflicts, and one delivery there whose conflict receiver cannot be raised because of `failure`. */
async function receiverFails(name: string) {
  const scene = await undelivered(name, { conflicting: true });
  const { db, workspace, base, clock } = scene;
  const deliver = (failure: Error, compareRefs = () => true) =>
    deliverMergeBacks(db, workspace, workspace.name, base, () => clock.now(), compareRefs, { assigneeDeps: { agentRegistered: failing(failure) } });
  return { ...scene, deliver };
}

/** What `run` throws, or undefined. */
function thrownBy(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
}

// ADR 0492 決定1. The failure comes before anything is written, so the cases share a scene.
it("merge back の資源の故障は、配達を止める question を立てず、比べ直さずに同じ失敗のまま呼び手に届く", async () => {
  const { db, deliver } = await receiverFails("carry-resource-failure");

  for (const [name, failure] of named(NAMED_PLACE, GIT_TOOL, HOST, OVER_LIMIT, MOVED, DRIFT, BUNDLED_RESOURCE)) {
    const compareRefs = vi.fn(() => true);

    expect(thrownBy(() => deliver(failure, compareRefs)), name).toBe(failure);

    expect(compareRefs, name).toHaveBeenCalledTimes(1);
    expect(deliveryStops(db), name).toEqual([]);
  }
});

// ADR 0492 決定9
it.each(named(REGISTRY_STOP, REMEMBERED, DECLARED, REMOTE_MISMATCH, BUG, BUNDLED_BUGS))("merge back の %s は投げず、その書く先への配達を止める question になる", async (_, failure) => {
  const { db, workspace, target, deliver } = await receiverFails("carry-board-bug");
  vi.spyOn(console, "error").mockImplementation(() => {});

  deliver(failure);

  expect(deliveryStops(db)).toEqual([expect.objectContaining({ question_merge_back_failure_target: target, purpose: expect.stringContaining(failure.message) })]);
  expect(quarantineQuestion(db, "workspace", workspace.name)).toBeUndefined();
});

it.each<[string, (path: string, target: string) => unknown, string]>([
  ["書く先の ref を書けない", (path, target) => writeFileSync(join(path, ".git", "refs", "heads", `${target}.lock`), ""), "cannot lock ref"],
  ["merge の commit の前に disk が満ちた", () => shimGit({ fails: ["commit-tree", "error: unable to write file: No space left on device"] }), "the host is out of space"],
])("収束の merge back が、%sせいで落ちれば、workspace の Quarantine になり、配達を止める question は立たない", async (_, breakPlace, reason) => {
  const { db, clock, workspace, landing, root, repair, target } = await undelivered("carry-real-failure");
  await commitThroughTaskCheckout(db, clock, workspace, root, "root-only.txt", "so the merge needs a commit\n");
  await breakPlace(workspace.path, target);

  await landing.converge();

  expect(quarantineQuestion(db, "workspace", workspace.name)?.purpose).toContain(reason);
  expect(deliveryStops(db)).toEqual([]);
  expect(holds(workspace, target, repair.id)).toBe(false);
});

it.each(named(MOVED, BUNDLED_RESOURCE))("merge back の %s は、収束では workspace の Quarantine になる", async (_, failure) => {
  const { db, workspace, clock, github } = await undelivered("pass-carry-failure", { conflicting: true });

  await createLanding({ defaultAgentName: "tako", db, clock, github, workspace, assigneeDeps: { agentRegistered: failing(failure) } }).converge();

  expect(quarantineQuestion(db, "workspace", workspace.name)?.purpose).toContain(failure.message);
  expect(deliveryStops(db)).toEqual([]);
});

it("運ばれる側の ref が比較の後に動けば、配達を止める question でなく動いた ref の失敗が呼び手に届く", async () => {
  const { db, workspace, clock, base, repair } = await undelivered("carry-moved-ref");
  const move = () => {
    git(workspace.path, "update-ref", `refs/heads/task/${repair.id}`, git(workspace.path, "commit-tree", `task/${repair.id}^{tree}`, "-p", `task/${repair.id}`, "-m", "outside"));
    return true;
  };

  expect(() => deliverMergeBacks(db, workspace, workspace.name, base, () => clock.now(), move)).toThrow(RefsMovedError);
  expect(deliveryStops(db)).toEqual([]);
});

// The human door that accepts a repair shares the loop (ADR 0492 決定4)
it.each(named(GIT_TOOL, BUG, BUNDLED_RESOURCE, BUNDLED_BUGS))("Quarantine の受理の撃ち直しは、merge back の %s を型に依らず同じ失敗のまま投げ、配達を止める question を立てない", async (_, failure) => {
  const b = await boardWithParent();
  await completedChild(b, { file: "child.txt", release: (place, task) => releaseWorkspace(b.db, place, task, b.clock.now(), true, undefined, undefined, true) });
  let armed = false;
  const now = () => {
    if (armed) throw failure;
    return b.clock.now();
  };

  await expect(redoMergeBacks(b.db, b.ws, b.ws.name, undefined, now, () => { armed = true; })).rejects.toBe(failure);

  expect(deliveryStops(b.db)).toEqual([]);
});

const READ_FAILURES = named(GIT_TOOL, HOST, DRIFT, REGISTRY_STOP, REMEMBERED, DECLARED, REMOTE_MISMATCH, BUG);

// ADR 0370 決定1. Nothing is written, so the cases share a scene.
it("比べる前の候補の読みが落ちれば1回だけ比べ、比べられなければ失敗を投げずに終え、比べられれば同じ失敗のまま投げる", async () => {
  const { db, workspace, clock, base, target, repair } = await undelivered("candidate-read-failure");

  for (const [name, failure] of READ_FAILURES) {
    const unread = failingOnceArmed(db, workspace, failure);
    const deliver = (comparable: boolean) => {
      const compareRefs = vi.fn(() => comparable);
      whenPrepared(db, UNDELIVERED_READ, unread.arm);
      const thrown = thrownBy(() => deliverMergeBacks(db, unread.workspace, workspace.name, base, () => clock.now(), compareRefs));
      expect(compareRefs, name).toHaveBeenCalledTimes(1);
      return thrown;
    };

    expect(deliver(false), name).toBeUndefined();
    expect(deliver(true), name).toBe(failure);
    expect(holds(workspace, target, repair.id), name).toBe(false);
  }
});

it.each(READ_FAILURES)("収束の書く先の pass が %s で候補を読めなければ、workspace の Quarantine になる", async (_, failure) => {
  const { db, workspace, clock, github, target, repair } = await undelivered("pass-read-failure");
  const unread = failingOnceArmed(db, workspace, failure);
  whenPrepared(db, UNDELIVERED_READ, unread.arm);

  await createLanding({ defaultAgentName: "tako", db, clock, github, resolveWorkspace: () => unread.workspace }).converge();

  expect(quarantineQuestion(db, "workspace", workspace.name)?.purpose).toContain(failure.message);
  expect(holds(workspace, target, repair.id)).toBe(false);
});

it.each(READ_FAILURES)("根の push の前の書く先の pass が %s で候補を読めなければ、workspace の Quarantine になり、根は push されずにその Quarantine で止まる", async (_, failure) => {
  const { db, workspace, clock, github, root } = await undelivered("tree-read-failure");
  const unread = failingOnceArmed(db, workspace, failure);
  // the pass at the head of the convergence reads the same before the root pass lists its candidates
  whenPrepared(db, "t.pr_number AS prNumber", () => whenPrepared(db, UNDELIVERED_READ, unread.arm));

  const verdicts = await createLanding({ defaultAgentName: "tako", db, clock, github, resolveWorkspace: () => unread.workspace }).converge();

  expect(verdicts).toEqual([{ taskId: root.id, verdict: { kind: "quarantined", error: expect.stringContaining(workspace.name) } }]);
  expect(quarantineQuestion(db, "workspace", workspace.name)?.purpose).toContain(failure.message);
  expect(github.pushes).toEqual([]);
});

it.each(named(DRIFT, REGISTRY_STOP, BUG))("書く先の pass は、%s で解決できない workspace を飛ばして、次の workspace の書く先へ運ぶ", async (_, failure) => {
  const { workspace, db, clock, github, root } = await doneRoot("pass-unresolved");
  const elsewhere = attachUnsettledChild(db, clock, landingWork(db, clock, "gone").id);
  completeOnTaskBranch(db, elsewhere, "worker", clock.now());
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);
  // the registry's stop keeps the root pass, which would deliver too, from running
  registerQuarantine(db, "registryUnreadable", null, "the registry cannot be read", clock.now());
  const resolved: (string | null)[] = [];
  const resolveWorkspace = (name: string | null) => {
    resolved.push(name);
    if (name === "gone") throw failure;
    return workspace;
  };

  await createLanding({ defaultAgentName: "tako", db, clock, github, workspace, resolveWorkspace }).converge();

  expect(resolved[0]).toBe("gone");
  expect(holds(workspace, `task/${root.id}`, repair.id)).toBe(true);
  expect(quarantineQuestion(db, "workspace", "gone")).toBeUndefined();
});

// ADR 0504 決定4. It only reads, so the cases share a scene.
it("組の生死を判じられなければ、退かせる理由を答えない", async () => {
  const { db, workspace, clock, target, repair } = await undelivered("pair-unjudged");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  for (const [name, failure] of READ_FAILURES) {
    const unread = failingOnceArmed(db, workspace, failure);
    unread.arm();

    expect(judgedPairRetirement(db, unread.workspace, { target, carried: `refs/heads/task/${repair.id}` }, () => clock.now()), name).toBeUndefined();
    expect(logged, name).toHaveBeenLastCalledWith(expect.stringContaining("could not judge whether"), failure);
  }
});

const NOT_OPENED = /holds commits the board did not push \([0-9a-f]{40}\)\. The board could not open the workbench \([\s\S]*\); answer again and it opens it again\.$/;

/** `task/t1`, whose head repo holds a commit the board did not push: the refusal opens a workbench. */
async function outsideCommit(name: string) {
  const workspace = { ...(await makeWorkspace(name)), head_repo: "https://github.com/example/repo.git" };
  const base = await tempDir("tidepool-workbenches-");
  git(workspace.path, "branch", "task/t1");
  const head = git(workspace.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "outside");
  return { workspace, refusal: (place: WorkspaceConfig = workspace) => outsideCommitsStop(place, base, "t1", head)!.message };
}

// The doors that open a workbench inside a refusal say why it did not open (ADR 0371 決定7). Named-place failures are in intake-workbench.test.ts,
// a workbench that cannot be read in workbench.test.ts, and the time limit in workbench-timeout.test.ts.
it.each([
  ["git の道具の失敗", "rev-parse --verify refs/heads/task/t1", "fatal: the object store cannot be read"],
  ["host の失敗", "+refs/heads/*:refs/tidepool-incoming/*", "error: unable to write file: No space left on device"],
])("拒否の中で作業台を開く手が%sで落ちれば、拒否文がその理由と答え直しを言う", async (_, argument, stderr) => {
  const { refusal } = await outsideCommit("workbench-not-opened");
  expect(refusal()).toContain("in the workbench at ");
  await shimGit({ fails: [argument, stderr] });

  const refused = refusal();

  expect(refused).toMatch(NOT_OPENED);
  expect(refused).toContain(stderr);
});

it.each(named(DRIFT, REGISTRY_STOP, REMEMBERED, DECLARED, REMOTE_MISMATCH, BUG))("拒否の中で作業台を開く手が %s で落ちても、投げずに拒否文がその理由と答え直しを言う", async (_, failure) => {
  const { workspace, refusal } = await outsideCommit("workbench-not-opened-typed");

  const refused = refusal({ ...workspace, checkRememberedRepo: failing(failure) });

  expect(refused).toMatch(NOT_OPENED);
  expect(refused).toContain(failure.message);
});
