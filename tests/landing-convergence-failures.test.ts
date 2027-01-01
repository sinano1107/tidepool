import { expect, it, vi } from "vitest";
import type { Db } from "../src/db.js";
import { listEvents } from "../src/events.js";
import { GhVersionError } from "../src/gh-cli-version.js";
import { CheckoutHostError, CheckoutUnreadableError, GitToolError } from "../src/git.js";
import type { GitHubAuth } from "../src/github-auth.js";
import { createLanding } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { openQuarantineValues, registerQuarantine } from "../src/quarantine.js";
import { UnknownAgentError } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { getTask } from "../src/tasks.js";
import { DeclaredRepoMismatchError, NamedPlaceSideError, RefsMovedError, releaseWorkspace, taskRunPlaceForBoard, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, quarantineQuestion, shimGit, whenPrepared } from "./harness.js";
import {
  agentQuarantines,
  answerLocalMerge,
  answerMergeQuestion,
  answerPromotion,
  convergeOn,
  doneRoot,
  escalatedRoot,
  failPrepareOnce,
  finish,
  forkHead,
  landLocally,
  mergeBackResolverUnderRoot,
  mergeQuestions,
  openLocalMergeQuestions,
  openPrMergeQuestion,
  openPromotionQuestions,
  openPushedPr,
  profile,
  promotionFailures,
  pushedRoot,
  pushOutsideBoard,
  readOnNextTick,
  settleRepairNotMergedBack,
  tearDownRepair,
  UNVERIFIED_REFS,
} from "./landing-fixture.js";
import { boardWithParent, completedChild } from "./workbench-fixture.js";

// Where the convergence sends the failures it catches, and what its reads answer when they fail, for the families no other test covers (ADR 0522).
// This pins today's behaviour: the issues named in the table (src/failure-table.ts) decide the cells marked "copied".

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NAMED_PLACE = new NamedPlaceSideError("the named place diverged");
const GIT_TOOL = new GitToolError("git failed");
const HOST = new CheckoutHostError("the host is out of space");
const MOVED = new RefsMovedError("a ref moved");
const UNREADABLE = new CheckoutUnreadableError("the workbench cannot be read");
const DRIFT = new UnknownWorkspaceError("reef");
const REGISTRY_STOP = new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
const REMEMBERED = new WorkspaceRepoMismatchError("remembered another repo");
const DECLARED = new DeclaredRepoMismatchError("recorded another repo");
const REMOTE_MISMATCH = new RemoteRepositoryMismatchError("origin points elsewhere");
const GH_VERSION = new GhVersionError("gh version mismatch");
const UNKNOWN_AGENT = new UnknownAgentError("tako");
const BUG = new TypeError("a board bug");

const named = (...errors: Error[]) => errors.map((error) => [error.constructor.name, error] as const);
const failing = (failure: Error) => () => { throw failure; };

/** The stderr of a git that fails, by the family its failure gets. */
const GIT_FAILURES = [
  ["git の道具の失敗", "fatal: the object store cannot be read"],
  ["host の失敗", "fatal: write error: No space left on device"],
] as const;

/** The same for a git that reaches the network. */
const NETWORK_GIT_FAILURES = [
  ["remote の側の失敗", "fatal: the remote end hung up unexpectedly"],
  ["host の失敗", "fatal: write error: No space left on device"],
] as const;

/** What a check of the declaration and the token behind it can throw, with a git that fails and a board bug. */
const FETCH_FAILURES = named(DRIFT, REGISTRY_STOP, REMEMBERED, DECLARED, REMOTE_MISMATCH, GIT_TOOL, HOST, BUG);

const UNREADABLE_PATHS = "The board could not compare this PR head with the protected branch to check which paths require a human merge.";
const NOWHERE = "0123456789abcdef0123456789abcdef01234567";

const silenced = () => vi.spyOn(console, "error").mockImplementation(() => {});
const workspaceStops = (db: Db) => openQuarantineValues(db, "workspace");

/** The board's identity, whose token lookup throws `failure` from `arm` on. */
function failingToken(failure: Error, armed = true) {
  const state = { armed };
  const githubAuth = {
    ensureToken: async () => {
      if (state.armed) throw failure;
    },
    env: () => process.env,
  } as unknown as GitHubAuth;
  return { githubAuth, arm: () => { state.armed = true; } };
}

// The root's boundary (ADR 0403 決定2). The repo mismatch is in landing-pr-repo.test.ts, the registry's stop in landing-3.test.ts, and gh's version in
// gh-version-quarantine.test.ts.
it.each(named(NAMED_PLACE, GIT_TOOL, HOST, MOVED, UNREADABLE, DRIFT, REMOTE_MISMATCH, BUG))("根の着地が %s で落ちれば、workspace を止めずに昇格失敗 question を1枚立てる", async (_, failure) => {
  const c = await pushedRoot("root-landing-failed");
  c.github.scriptFindFailure(failure);

  expect(await convergeOn(c.landing, c.work.id)).toEqual({ kind: "failed", reason: "promotion_failed", error: failure.message });

  expect(promotionFailures(c.db, c.work.id)).toEqual([
    expect.objectContaining({ purpose: `Landing completed task "ship" failed: ${failure.message}`, question_landing_tip: c.pushed, question_pr_promotion_repo_mismatch: null }),
  ]);
  expect(workspaceStops(c.db)).toEqual([]);
});

// ADR 0545 決定2
it.each(UNVERIFIED_REFS)("根の ref の確認が%sに落ちれば、workspace を止めずに、その根の昇格失敗 question を1枚立てる", async (_, arrange, reason) => {
  const { db, landing, github, root } = await doneRoot("root-refs-unverified");
  await arrange(db);

  expect(await convergeOn(landing, root.id)).toMatchObject({ kind: "failed", reason: "promotion_failed", error: expect.stringContaining(reason) });
  await landing.converge();

  expect(promotionFailures(db, root.id)).toEqual([expect.objectContaining({ status: "todo", purpose: expect.stringContaining("could not verify refs for workspace") })]);
  expect(workspaceStops(db)).toEqual([]);
  expect(github.pushes).toEqual([]);
});

// ADR 0545 決定5. The root is unfinished, so no landing of a root would ask in place of the write-target pass.
it.each(UNVERIFIED_REFS)("書く先の pass の前の ref の確認が%sに落ちれば、実行途中の分解ツリーでも workspace の Quarantine になる", async (_, arrange, reason) => {
  const b = await boardWithParent();
  const child = await completedChild(b, { file: "child.txt", release: (place, task) => releaseWorkspace(b.db, place, task, b.clock.now(), true, undefined, undefined, true) });
  await arrange(b.db);

  await createLanding({ defaultAgentName: "tako", db: b.db, clock: b.clock, workspace: b.ws, github: new FakeGitHubClient() }).converge();

  expect(getTask(b.db, b.parent.id)!.status).toBe("todo");
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)?.purpose).toContain(reason);
  expect(promotionFailures(b.db, child.id)).toEqual([]);
});

it.each(UNVERIFIED_REFS)("完了した親を持つ子の lineage を読む前の ref の確認が%sに落ちれば、その子に昇格失敗 question を立てず、workspace の Quarantine になる", async (_, arrange, reason) => {
  const b = await boardWithParent();
  // the child's content reached the parent, so the write-target pass has nothing to write and compares nothing
  const child = await completedChild(b, { file: "child.txt" });
  finish(b.db, b.clock, b.parent);
  await arrange(b.db);

  await createLanding({ defaultAgentName: "tako", db: b.db, clock: b.clock, workspace: b.ws, github: new FakeGitHubClient() }).converge();

  expect(promotionFailures(b.db, child.id)).toEqual([]);
  expect(quarantineQuestion(b.db, "workspace", b.ws.name)?.purpose).toContain(reason);
});

// ADR 0433 決定1 / ADR 0545 決定2
it.each(UNVERIFIED_REFS)("着地の「merge」の回答の ref の確認が%sに落ちれば、拒否文だけを返し、workspace を止めず、question は開いたまま残る", async (_, arrange, reason) => {
  const pr = await openPushedPr("answer-refs-unverified", "escalate");
  finish(pr.db, pr.clock, pr.work);
  await arrange(pr.db);

  await expect(answerMergeQuestion(pr)).rejects.toThrow(reason);

  expect(workspaceStops(pr.db)).toEqual([]);
  expect(openPrMergeQuestion(pr.db)).toBeDefined();
  expect(promotionFailures(pr.db, pr.work.id)).toEqual([]);
  expect(pr.github.merged).toEqual([]);
});

// ADR 0217 決定3 stops an agent that cannot be resolved (landing-4.test.ts)
it("profile の読みの型の無い失敗は、agent を止めず、PR を開かずに根の失敗になる", async () => {
  const c = await pushedRoot("authority-board-bug", { resolveAuthority: failing(BUG) });

  expect(await convergeOn(c.landing, c.work.id)).toEqual({ kind: "failed", reason: "promotion_failed", error: BUG.message });

  expect(agentQuarantines(c.db)).toEqual([]);
  expect(c.github.requests).toEqual([]);
  expect(promotionFailures(c.db, c.work.id)).toHaveLength(1);
});

// ADR 0403 決定3
it("根ごとの catch が question を立てられなくても、回は落ちずに理由を log に出し、verdict を返す", async () => {
  const c = await pushedRoot("per-root-question-unasked");
  const logged = silenced();
  c.db.exec("CREATE TEMP TRIGGER fail_question BEFORE INSERT ON tasks WHEN NEW.type = 'question' BEGIN SELECT RAISE(ABORT, 'question insert failed'); END");
  failPrepareOnce(c.db, "json_extract(payload, '$.head') AS head", "the board hit a bug");

  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "failed", reason: "landing_failed" });

  expect(logged).toHaveBeenCalledWith(`[landing] could not ask about the failed landing of root ${c.work.id}:`, expect.objectContaining({ message: "question insert failed" }));
});

it("書く先の pass が盤面のバグで落ちても、理由を log に出し、同じ回で根を着地させる", async () => {
  const c = await pushedRoot("write-target-pass-threw");
  const logged = silenced();
  failPrepareOnce(c.db, "question_merge_back_failure_target IS NOT NULL", "the receivers could not be read");

  expect(await convergeOn(c.landing, c.work.id)).toEqual({ kind: "landed", form: "pull_request_opened", prNumber: 1 });

  expect(logged.mock.calls).toEqual([["[landing] the write-target pass failed; the next trigger runs it again:", expect.objectContaining({ message: "the receivers could not be read" })]]);
});

it("根の候補を読めなければ、理由を log に出して何も撃たずに回を終え、次の回が撃つ", async () => {
  const c = await pushedRoot("candidates-unread");
  const logged = silenced();
  failPrepareOnce(c.db, "SELECT t.id FROM tasks t WHERE", "the candidates could not be read");

  expect(await c.landing.converge()).toEqual([]);

  expect(logged.mock.calls).toEqual([[expect.stringContaining("reading the landing roots failed"), expect.objectContaining({ message: "the candidates could not be read" })]]);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "landed" });
});

/** A root whose PR is open, with a repair completed after it: the convergence pushes the repair, then comments it on the PR. */
async function laterWork(name: string) {
  const scene = await escalatedRoot(name);
  const { workspace, db, clock, root } = scene;
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  tearDownRepair(db, clock, workspace, repair);
  const failures = () => listEvents(db, root.id).flatMap(({ payload }) => (payload.kind === "pr_comment_failed" ? [payload] : []));
  return { ...scene, repair, failures };
}

// A failure of no family, and the posting once GitHub accepts the comment again, are in landing-pr-comments.test.ts, through the server
it("PR へのコメントが落ちても、型に依らず理由を根に刻むだけで、着地の verdict も question も変えない", async () => {
  const { db, landing, github, root, repair, failures } = await laterWork("later-work-comment-failed");
  const asked = mergeQuestions(db);

  for (const [name, failure] of named(DRIFT, REGISTRY_STOP, REMEMBERED, DECLARED, REMOTE_MISMATCH, GH_VERSION)) {
    github.scriptCommentFailure(failure);

    expect(await convergeOn(landing, root.id), name).toMatchObject({ prNumber: 1 });

    expect(failures().at(-1), name).toEqual({ kind: "pr_comment_failed", pr_number: 1, task_ids: [repair.id], reason: failure.message });
  }
  expect(failures()).toHaveLength(6);
  expect(promotionFailures(db, root.id)).toEqual([]);
  expect(mergeQuestions(db)).toEqual(asked);
  expect(workspaceStops(db)).toEqual([]);
});

it("落ちたコメントの理由を刻めなくても、理由を log に出し、着地の verdict は変えない", async () => {
  const { db, landing, github, root, failures } = await laterWork("later-work-failure-unrecorded");
  const logged = silenced();
  github.scriptCommentFailure(BUG);
  db.exec("CREATE TEMP TRIGGER fail_record BEFORE INSERT ON events WHEN NEW.kind = 'pr_comment_failed' BEGIN SELECT RAISE(ABORT, 'event insert failed'); END");

  expect(await convergeOn(landing, root.id)).toMatchObject({ kind: "landed", prNumber: 1 });

  expect(failures()).toEqual([]);
  expect(logged.mock.calls).toEqual([[`[landing] could not record the failed PR comment of root ${root.id}:`, expect.objectContaining({ message: "event insert failed" })]]);
});

/** A root whose promotion a human abandoned without a tip on the question: the convergence asks again, with the tip it reads then. */
async function abandoned(name: string) {
  const c = await pushedRoot(name, { openFailure: true });
  await answerPromotion(c.db, c.clock, c.landing, c.workspace, openPromotionQuestions(c.db, c.work.id)[0]!, "abandon promotion");
  const reasked = () => openPromotionQuestions(c.db, c.work.id).map(({ title, question_landing_tip }) => ({ title, tip: question_landing_tip }));
  return { ...c, reasked };
}

const REASKED_WITHOUT_TIP = [{ title: "PR promotion re-asked: ship", tip: null }];

// ADR 0403 決定1. A failure of no family and a `.git` that is no repository are in landing-4.test.ts.
it.each(named(DRIFT, REGISTRY_STOP))("%s で workspace を解決できず問いに写す tip を読めなくても、理由を log に出し、tip 無しで問い直す", async (_, failure) => {
  const c = await abandoned("question-tip-unresolved");
  const logged = silenced();
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, github: c.github, resolveWorkspace: failing(failure) });

  expect(await convergeOn(landing, c.work.id)).toMatchObject({ kind: "failed", reason: "promotion_failed" });

  expect(c.reasked()).toEqual(REASKED_WITHOUT_TIP);
  expect(logged).toHaveBeenCalledWith(`[landing] could not read the tip of ${c.target}:`, failure);
});

it.each(GIT_FAILURES)("%sで問いに写す tip を読めなくても、理由を log に出し、tip 無しで問い直す", async (_, stderr) => {
  const c = await abandoned("question-tip-git-failed");
  const logged = silenced();
  await shimGit({ fails: [`rev-parse --verify --quiet refs/heads/${c.target}`, stderr] });

  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "failed", reason: "promotion_failed" });

  expect(c.reasked()).toEqual(REASKED_WITHOUT_TIP);
  expect(logged).toHaveBeenCalledWith(`[landing] could not read the tip of ${c.target}:`, expect.objectContaining({ message: expect.stringContaining(stderr) }));
});

// ADR 0289 決定3. landing-3.test.ts has the same question naming what arrived.
it.each(FETCH_FAILURES)("hold の後に届いた内容を %s で比べられなくても、届いたものを名指さずに local merge question を立て直す", async (_, failure) => {
  const local = await landLocally("arrived-content-unread");
  const { db, clock, workspace, landing, work } = local;
  await answerLocalMerge(local, "hold");
  tearDownRepair(db, clock, workspace, await settleRepairNotMergedBack(db, clock, workspace, work.id));
  whenPrepared(db, "(id = @root OR (type = 'work' AND status = 'done'))", failing(failure));

  expect(await convergeOn(landing, work.id)).toEqual({ kind: "landed", form: "local_merge_question" });

  const [reasked] = openLocalMergeQuestions(db, work.id);
  expect(reasked!.purpose).toContain("was held");
  expect(reasked!.purpose).not.toContain("has reached it since");
});

/** The verdict and records of a root whose PR the convergence opened and then read back. */
async function openedPr(c: Awaited<ReturnType<typeof pushedRoot>>, landing = c.landing) {
  const verdict = await convergeOn(landing, c.work.id);
  expect(c.github.requests).toHaveLength(1);
  return { verdict, pr: getTask(c.db, c.work.id)!.pr_number, questions: mergeQuestions(c.db).map(({ purpose }) => purpose) };
}

const ASKED_WITHOUT_PATHS = { verdict: { kind: "landed", form: "pull_request_opened", prNumber: 1 }, pr: 1, questions: [expect.stringContaining(UNREADABLE_PATHS)] };
const STOPPED_UNRECORDED = (failure: Error) => ({ verdict: { kind: "failed", reason: "promotion_failed", error: failure.message }, pr: null, questions: [] });

// ADR 0402 決定3. Of the failures that pass, the registry's stop is in landing-3.test.ts, gh's version in gh-version-quarantine.test.ts, and the repo
// mismatches are below.
it.each(named(DRIFT, REMOTE_MISMATCH, BUG))("開いた PR を %s で読み返せなくても、path を比べられなかったと言う merge question を立てて PR を記録する", async (_, failure) => {
  const c = await pushedRoot("opened-pr-unread", { merge: "escalate" });
  c.github.scriptStateReadFailure(1, failure);

  expect(await openedPr(c)).toEqual(ASKED_WITHOUT_PATHS);
});

// ADR 0444 決定4 / ADR 0399 決定5
it.each(named(REMEMBERED, DECLARED))("開いた PR の読み返しが %s で止まれば、merge question を立てず PR も記録しない", async (_, failure) => {
  const c = await pushedRoot("opened-pr-stopped", { merge: "escalate" });
  c.github.scriptStateReadFailure(1, failure);

  expect(await openedPr(c)).toEqual(STOPPED_UNRECORDED(failure));
});

/** A root whose opened PR reads back with a head or a protected base this checkout does not hold: the board fetches it to compare the paths. The token
 *  lookup throws `failure` from that read on. */
async function openedPrToFetch(absent: "head" | "base", failure?: Error) {
  const c = await pushedRoot("opened-pr-fetch", { merge: "escalate" });
  const token = failingToken(failure!, false);
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, githubAuth: failure && token.githubAuth, resolveAuthority: () => profile("escalate") });
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    token.arm();
    return absent === "head" ? { ...state, head: NOWHERE } : { ...state, base: { ...state.base!, sha: NOWHERE } };
  });
  return { c, landing };
}

const ABSENT = ["head", "base"] as const;

it.each(ABSENT.flatMap((absent) => named(DRIFT, REMOTE_MISMATCH, BUG).map(([name, failure]) => [absent, name, failure] as const)))("開いた PR の %s を %s で取れなくても、path を比べられなかったと言う merge question を立てて PR を記録する", async (absent, _, failure) => {
  const { c, landing } = await openedPrToFetch(absent, failure);

  expect(await openedPr(c, landing)).toEqual(ASKED_WITHOUT_PATHS);
});

it.each(ABSENT.flatMap((absent) => NETWORK_GIT_FAILURES.map(([name, stderr]) => [absent, name, stderr] as const)))("開いた PR の %s の fetch が%sで落ちても、path を比べられなかったと言う merge question を立てて PR を記録する", async (absent, _, stderr) => {
  const { c, landing } = await openedPrToFetch(absent);
  await shimGit({ fails: ["fetch", stderr] });

  expect(await openedPr(c, landing)).toEqual(ASKED_WITHOUT_PATHS);
});

// ADR 0444 決定4 / ADR 0378 決定8 / ADR 0399 決定5
it.each(ABSENT.flatMap((absent) => named(REGISTRY_STOP, REMEMBERED, DECLARED).map(([name, failure]) => [absent, name, failure] as const)))("開いた PR の %s を取る手が %s で止まれば、取れないに数えず、merge question を立てず PR も記録しない", async (absent, _, failure) => {
  const { c, landing } = await openedPrToFetch(absent, failure);

  expect(await openedPr(c, landing)).toEqual(STOPPED_UNRECORDED(failure));
});

// ADR 0376 決定2. The remote that cannot be reached is in landing-2.test.ts.
it.each([
  ...named(DRIFT, REGISTRY_STOP, REMOTE_MISMATCH, GIT_TOOL, HOST, BUG).map(([name, failure]) => ["出元 repo のブランチ", name, failure] as const),
  ...named(REGISTRY_STOP, BUG).map(([name, failure]) => ["PR の head", name, failure] as const),
])("push の前に%sを %s で読めなければ、push せず、読めなかったと言う昇格失敗 question を立てる", async (reads, _, failure) => {
  const recorded = reads === "PR の head";
  const c = await pushedRoot("head-before-push-unread", recorded ? { pr: "recorded" } : {});
  if (recorded) c.github.scriptHead(1, NOWHERE);
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, githubAuth: failingToken(failure).githubAuth });
  const error = `could not read head repo ${c.workspace.head_repo}'s ${c.target} (${failure.message}), so the board did not push.`;

  expect(await convergeOn(landing, c.work.id)).toEqual({ kind: "failed", reason: "promotion_failed", error });

  expect(promotionFailures(c.db, c.work.id)).toEqual([expect.objectContaining({ purpose: `Landing completed task "ship" failed: ${error}`, question_pr_promotion_repo_mismatch: null })]);
  c.expectNothingCarried();
});

// ADR 0419 決定2 / ADR 0378 決定8: repo の食い違いは読めない head に畳まず、種類を保って根の出口へ届く
it.each((["出元 repo のブランチ", "PR の head"] as const).flatMap((reads) => named(DECLARED, REMEMBERED).map(([name, failure]) => [reads, name, failure] as const)))("push の前に%sを読む手が %s で止まれば、push せず、読めなかったと言わずにその食い違いで根を止める", async (reads, _, failure) => {
  const recorded = reads === "PR の head";
  const c = await pushedRoot("head-before-push-mismatch", recorded ? { pr: "recorded" } : {});
  if (recorded) c.github.scriptHead(1, NOWHERE);
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, githubAuth: failingToken(failure).githubAuth });

  expect(await convergeOn(landing, c.work.id)).toEqual({ kind: "failed", reason: "promotion_failed", error: failure.message });

  expect(promotionFailures(c.db, c.work.id)).toEqual([expect.objectContaining({ question_pr_promotion_repo_mismatch: failure === DECLARED ? 1 : null })]);
  c.expectNothingCarried();
});

it.each(NETWORK_GIT_FAILURES)("push の前に PR の head の fetch が%sで落ちれば、push せず、読めなかったと言う昇格失敗 question を立てる", async (_, stderr) => {
  const c = await pushedRoot("head-before-push-fetch-failed", { pr: "recorded" });
  c.github.scriptHead(1, NOWHERE);
  await shimGit({ fails: ["fetch", stderr] });

  const verdict = await convergeOn(c.landing, c.work.id);

  expect(verdict).toMatchObject({ kind: "failed", reason: "promotion_failed", error: expect.stringMatching(/^could not read head repo .*, so the board did not push\.$/s) });
  expect((verdict as { error: string }).error).toContain(stderr);
  c.expectNothingCarried();
});

/** A root with a PR whose push is rejected, and whose head repo cannot be read after that: the token lookup throws `failure`. */
async function failedPushUnread(failure: Error) {
  const c = await pushedRoot("failed-push-unread", { pr: "recorded" });
  const token = failingToken(failure, false);
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, githubAuth: token.githubAuth });
  c.github.scriptPushFailure(new Error("push rejected"));
  const prepare = c.github.preparePush.bind(c.github);
  vi.spyOn(c.github, "preparePush").mockImplementation(async (input) => {
    const push = await prepare(input);
    token.arm();
    return push;
  });
  return { c, verdict: await convergeOn(landing, c.work.id) };
}

// ADR 0243 決定2. landing-outside-head.test.ts has the head that can be read.
it.each(FETCH_FAILURES.filter(([, failure]) => failure !== DECLARED))("落ちた push の後に出元 repo の head を %s で読めなければ、push を記録せず、push の失敗のほうを昇格の失敗にする", async (_, failure) => {
  const { c, verdict } = await failedPushUnread(failure);

  expect(verdict).toEqual({ kind: "failed", reason: "promotion_failed", error: "push rejected" });
  expect(listEvents(c.db, c.work.id).filter(({ kind }) => kind === "pr_branch_pushed")).toEqual([]);
});

// ADR 0419 決定2
it("落ちた push の後に出元 repo の head を読む手が根の記録の食い違いで止まれば、push を記録せず、push の失敗でなくその食い違いで根を止める", async () => {
  const { c, verdict } = await failedPushUnread(DECLARED);

  expect(verdict).toEqual({ kind: "failed", reason: "promotion_failed", error: DECLARED.message });
  expect(promotionFailures(c.db, c.work.id)).toEqual([expect.objectContaining({ question_pr_promotion_repo_mismatch: 1 })]);
  expect(listEvents(c.db, c.work.id).filter(({ kind }) => kind === "pr_branch_pushed")).toEqual([]);
});

it.each(named(GIT_TOOL, HOST))("push が %s で落ちれば、記録の読み返しの失敗に数えず、push を記録せずに push の失敗を昇格の失敗にする", async (_, failure) => {
  const c = await pushedRoot("failed-push-typed", { pr: "recorded" });
  const token = failingToken(HOST, false);
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, githubAuth: token.githubAuth });
  c.github.scriptPushFailure(failure);
  const prepare = c.github.preparePush.bind(c.github);
  vi.spyOn(c.github, "preparePush").mockImplementation(async (input) => {
    const push = await prepare(input);
    token.arm();
    return push;
  });

  expect(await convergeOn(landing, c.work.id)).toEqual({ kind: "failed", reason: "promotion_failed", error: failure.message });

  expect(listEvents(c.db, c.work.id).filter(({ kind }) => kind === "pr_branch_pushed")).toEqual([]);
});

/** An auto-merge PR with CI green, and what the paths of its head answer. */
async function reviewedPr(name: string, { resolveWorkspace, resolveAuthority = () => profile("escalate") }: { resolveWorkspace?: (workspace: WorkspaceConfig) => WorkspaceConfig; resolveAuthority?: () => ReturnType<typeof profile> } = {}) {
  const pr = await openPushedPr(name, "auto_if_ci_green");
  const { db, clock, workspace, github } = pr;
  const work = finish(db, clock, pr.work);
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority, ...(resolveWorkspace && { resolveWorkspace: () => resolveWorkspace(workspace) }) });
  const review = () => landing.reviewMergePaths(workspace, work, { head: forkHead(workspace, work.id), base: { branch: "main", sha: git(workspace.path, "rev-parse", "main") } });
  return { ...pr, landing, review };
}

// ADR 0395 決定4
it("人間が merge する path に触れない PR は、path の理由を持たない", async () => {
  const { review } = await reviewedPr("paths-read");

  expect(review()).toBeUndefined();
});

it.each(GIT_FAILURES)("PR の path の差分を%sで読めなければ、path を比べられなかったと答える", async (_, stderr) => {
  const { review } = await reviewedPr("paths-git-failed");
  await shimGit({ fails: ["merge-base", stderr] });

  expect(review()).toEqual({ kind: "unreadable" });
});

it("PR の path の照合が型の無い失敗で落ちても、path を比べられなかったと答える", async () => {
  const { review } = await reviewedPr("paths-board-bug", { resolveWorkspace: (workspace) => Object.defineProperty({ ...workspace }, "human_merge_paths", { get: failing(BUG) }) });

  expect(review()).toEqual({ kind: "unreadable" });
});

it.each(named(DRIFT, REGISTRY_STOP, BUG))("今の宣言を %s で引けなければ、question に添える path の答えは「比べられなかった」になる", async (_, failure) => {
  const { review } = await reviewedPr("paths-unresolved", { resolveWorkspace: failing(failure) });

  expect(review()).toEqual({ kind: "unreadable" });
});

it.each(named(UNKNOWN_AGENT, REGISTRY_STOP, BUG))("merge の dial を %s で引けなければ、question に path の答えを添えず、agent を止めない", async (_, failure) => {
  const { db, review } = await reviewedPr("dial-unread-review", { resolveAuthority: failing(failure) });

  expect(review()).toBeUndefined();
  expect(agentQuarantines(db)).toEqual([]);
});

it.each(named(UNKNOWN_AGENT, REGISTRY_STOP, BUG))("merge の dial を %s で引けない根の PR は、external と読まず、tick は読まずに飛ばし、agent を止めない", async (_, failure) => {
  const { db, clock, workspace, github, work } = await openPushedPr("dial-unread-scan", "external");
  finish(db, clock, work);
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: failing(failure) });
  const logged = silenced();

  await landing.tick("outside_merge");

  expect(github.stateChecks).toEqual([]);
  expect(agentQuarantines(db)).toEqual([]);
  expect(logged).not.toHaveBeenCalled();
});

/** A queued PR whose declaration cannot be looked up where the tick compares its paths, right after it read the profile for the merge. */
async function pathsUnresolvedAtMerge(failure: Error) {
  let reads = 0;
  let armed = false;
  const pr = await reviewedPr("paths-unresolved-at-merge", {
    resolveAuthority: () => {
      if (++reads === 2) armed = true;
      return profile("auto_if_ci_green");
    },
    resolveWorkspace: (workspace) => {
      if (!armed) return workspace;
      armed = false;
      throw failure;
    },
  });
  const logged = silenced();
  await pr.landing.tick("auto_merge");
  expect(pr.github.merged).toEqual([]);
  return { ...pr, logged };
}

it.each(named(DRIFT, BUG))("無人 merge の直前に今の宣言を %s で引けなければ、merge せず、path を比べられなかったと言う merge question に渡す", async (_, failure) => {
  const { db } = await pathsUnresolvedAtMerge(failure);

  expect(mergeQuestions(db).map(({ purpose }) => purpose)).toEqual([expect.stringContaining(UNREADABLE_PATHS)]);
});

// ADR 0444 決定4 / ADR 0549 決定3: 止まりは自分の question を既に持つので、log に出さない
it("無人 merge の直前に registry の止まりが立てば、読めない path に数えず、PR は question 無しで、log にも出さずにキューに残る", async () => {
  const { db, landing, github, logged } = await pathsUnresolvedAtMerge(REGISTRY_STOP);

  expect(mergeQuestions(db)).toEqual([]);
  expect(logged).not.toHaveBeenCalled();
  expect(await readOnNextTick(landing, github)).toEqual([1]);
});

// ADR 0394 決定3. landing-outside-head.test.ts has the refusal that lists them.
it.each(GIT_FAILURES)("盤面の知らない commit を%sで列挙できなくても、`merge` は拒まれ、拒否文は見るコマンドと立て直した question を言う", async (_, stderr) => {
  const pr = await openPushedPr("outside-commits-unlisted", "escalate");
  const lastPushed = forkHead(pr.workspace, pr.work.id);
  const head = await pushOutsideBoard(pr.workspace, pr.work.id);
  await shimGit({ fails: ["--format=%H %s", stderr] });

  const refusal = await answerMergeQuestion(pr).then(() => undefined, (error: Error) => error.message);

  expect(refusal).toContain(`it could not list them here — see them with \`git log ${lastPushed}..${head}\` in your own clone.`);
  expect(refusal).toMatch(/question \S+ now asks about this head; answer `merge` there to merge it\.$/);
});

// ADR 0504 決定4. The registry's open stop keeps the root pass from running, so what is left is the write-target pass.
it.each(named(DRIFT, REGISTRY_STOP, BUG))("%s で解決できない workspace の受け手は、退かせずに残し、書く先の pass は log も出さずに終わる", async (_, failure) => {
  const { db, clock, github, resolver } = await mergeBackResolverUnderRoot("receiver-place-unresolved", { pr: false });
  registerQuarantine(db, "registryUnreadable", null, "the registry cannot be read", clock.now());
  const logged = silenced();

  await createLanding({ defaultAgentName: "tako", db, clock, github, resolveWorkspace: failing(failure) }).converge();

  expect(getTask(db, resolver.id)!.status).toBe("todo");
  expect(logged).not.toHaveBeenCalled();
});

it.each(named(REMEMBERED, BUG))("書く先の pass の前の ref の比較が %s で落ちれば、workspace を自分では止めず、理由を log に出して書かずに終わる", async (_, failure) => {
  const { workspace, db, clock, github, root } = await doneRoot("write-target-refs-uncompared");
  const repair = await settleRepairNotMergedBack(db, clock, workspace, root.id);
  releaseWorkspace(db, taskRunPlaceForBoard(db, repair, () => workspace), getTask(db, repair.id)!, clock.now(), true, undefined, undefined, true);
  registerQuarantine(db, "registryUnreadable", null, "the registry cannot be read", clock.now());
  const before = git(workspace.path, "rev-parse", `task/${root.id}`);
  const logged = silenced();

  await createLanding({ defaultAgentName: "tako", db, clock, github, resolveWorkspace: () => ({ ...workspace, checkRememberedRepo: failing(failure) }) }).converge();

  expect(logged.mock.calls).toEqual([[`[landing] could not compare the refs of workspace ${workspace.name} before the write-target pass:`, failure]]);
  expect(git(workspace.path, "rev-parse", `task/${root.id}`)).toBe(before);
  expect(workspaceStops(db)).toEqual([]);
});
