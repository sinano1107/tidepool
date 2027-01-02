import { realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import type { AssigneeDeps } from "../src/assignee.js";
import { AGENT_EMAIL_DOMAIN } from "../src/commit-references.js";
import { appendEvent, listEvents, listEventsOfKinds } from "../src/events.js";
import { GhVersionError } from "../src/gh-cli-version.js";
import { GhProcessError, type PrCheck } from "../src/github.js";
import { RemoteSideError } from "../src/github-auth.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { blockingRootOf, createLanding, landingAnnotation, landingState, lastPushedHead, registerPrPromotionFailureQuestion, resolverPickupAwaits, rootPrOutcome, settledByObservation } from "../src/landing.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { mergedPr } from "../src/precedent.js";
import { openQuarantineQuestion, openQuarantineQuestions, registerResourceStop } from "../src/quarantine.js";
import type { PrMergeReason } from "../src/question-kind.js";
import type { AuthorityProfile, MergeDial } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { cancelTaskDirectly, completeTask, getTask, listBoard, listChildren, nextCatchUpReceiver, nextSlotTask, pickupTask, recordPrOpened, registerMergeQuestion, registerResolver, resolverMarkOf, type Task } from "../src/tasks.js";
import type { StopSession } from "../src/watchdog.js";
import { workbenchPath } from "../src/workbench.js";
import { DeclaredRepoMismatchError, quarantineWorkspace, refreshProtectedBranch, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError } from "../src/workspace.js";
import { awaitWindow, FakeGitHubClient, heldInPrepareMerge } from "./fakes.js";
import { checkoutTaskBranch, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, headRepoRecord, makeLandingWorkspace, rememberFixtureHeadRepos, settleReviews, shimGit, WORK_COMPLETION } from "./harness.js";
import {
  answerAcrossScan,
  answerHoldOnPr,
  answerMergeQuestion,
  answerPromotion,
  answerWorkspaceQuarantine,
  askedMergeQuestions,
  attachUnsettledChild,
  boardEvents,
  CONFLICT,
  commitThroughTaskCheckout,
  completeResolver,
  completeThroughTaskCheckout,
  convergeOn,
  failPrepareOnce,
  finish,
  forkHead,
  handOffResolver,
  landingWork,
  mergeOnGitHub,
  mergeQuestions,
  openBoard,
  openPrMergeQuestion,
  outsideClone,
  profile,
  promotionFailures,
  pushOutsideBoard,
  readOnNextTick,
  recheckFor,
  recordPushedHeadRepo,
  resolversOf,
  settleRepairNotMergedBack,
  tearDownRepair,
  textA4c,
  unresolvable,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0482 決定9: GitHub が保護ブランチとの conflict と言う開いている PR は、tick が `mergeable` を読んで追いつきを撃つ

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 盤面が push して PR #1 を開いた done の根。その後 GitHub の保護ブランチが外で進む(`moved`)—— `conflict` なら根と同じ file を変える。
 *  盤面の保護ブランチの写しは fetch しない(追いつきの前に盤面が読み直す)。`converged` は収束の回を数える(回の始めの `pickupIdle`)。 */
async function prOnMovedProtected(
  name: string,
  merge: MergeDial,
  {
    conflict = true,
    moved = true,
    assigneeDeps,
    stopSession,
    authority = () => profile(merge),
    resolveWorkspace,
  }: { conflict?: boolean; moved?: boolean; assigneeDeps?: AssigneeDeps; stopSession?: StopSession; authority?: () => AuthorityProfile; resolveWorkspace?: (workspace: WorkspaceConfig) => WorkspaceConfig } = {},
) {
  const { workspace, publish } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const workbenchBase = await tempDir("tidepool-task-checkouts-");
  let converged = 0;
  const pickupIdle = async () => void converged++;
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, workspacesDir: workbenchBase, assigneeDeps, pickupIdle, stopSession, resolveAuthority: authority, ...(resolveWorkspace && { resolveWorkspace: () => resolveWorkspace(workspace) }) });
  const work = landingWork(db, clock);
  const target = `task/${work.id}`;
  checkoutTaskBranch(db, workspace, work.id);
  commitWork(workspace.path, "feature.txt", "task version\n");
  git(workspace.path, "push", "head-repo", target);
  git(workspace.path, "checkout", "main");
  finish(db, clock, work);
  const pushed = git(workspace.path, "rev-parse", target);
  // 盤面の push が書く記録(ADR 0422 決定2)
  git(workspace.path, "update-ref", headRepoRecord(workspace, target), pushed);
  github.scriptPullRequestOnBranch(target, 1, undefined, "main");
  recordPushedHeadRepo(db, work.id, workspace);
  recordPrOpened(db, getTask(db, work.id)!, 1, pushed, clock.now(), { merge }, undefined);
  if (moved) publish(conflict ? "feature.txt" : "other.txt", "protected version\n", "move main on GitHub");
  const resolvers = () => resolversOf(db, work.id);
  const pushes = () => listEvents(db, work.id).filter(({ kind }) => kind === "pr_branch_pushed");
  const workbench = () => realpathSync(workbenchPath(workbenchBase, { task: work.id }, "origin/main"));
  return { workspace, publish, db, clock, github, landing, work: getTask(db, work.id)!, target, pushed, resolvers, pushes, workbenchBase, workbench, converged: () => converged };
}

/** GitHub が PR #1 を保護ブランチと conflict していると言い、head の CI はまだ緑でない —— `escalate` の PR でも、盤面が `merge` の回答を待たずに解く形。 */
function conflictBeforeGreen({ github }: Conflicting) {
  github.scriptCiStatus("pending");
  github.scriptMergeable(1, "CONFLICTING");
}

/** `pull_request` の run の checkout がログに残す、試した merge ref の行。 */
const checkoutLog = (head: string, base: string) => `HEAD is now at abc Merge ${head} into ${base}`;

async function testedOnTip(c: Conflicting) {
  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), c.work.id);
  const tip = git(c.workspace.path, "rev-parse", "origin/main");
  c.github.scriptChecks([{ name: "test", verdict: "SUCCESS", runId: "1", jobId: "11" }]);
  c.github.scriptJobLogs({ "11": checkoutLog(c.pushed, tip) });
}

it("無人 merge は直接 commit で保護ブランチが進み、ログが読めなければ一度追いつき、次の緑で着地する", async () => {
  const c = await prOnMovedProtected("stale-green", "auto_if_ci_green", { conflict: false });
  c.github.scriptChecks([{ name: "test", verdict: "SUCCESS", runId: "1", jobId: "12" }]);
  c.github.scriptJobLogs({ "12": new Error("expired") });

  await c.landing.tick("auto_merge");
  expect(c.github.merged).toEqual([]);
  const head = forkHead(c.workspace, c.work.id);
  expect(head).not.toBe(c.pushed);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale").map(({ payload }) => payload)).toMatchObject([{
    pr_number: 1, head: c.pushed, base: null, tip: git(c.workspace.path, "rev-parse", "origin/main"), trigger: "auto_merge",
  }]);

  c.github.scriptHead(1, c.pushed);
  c.github.scriptCiStatus("failure");
  await c.landing.tick("auto_merge");
  expect(c.github.merged).toEqual([]);
  expect(askedMergeQuestions(c.db)).toEqual([]);
  expect(listChildren(c.db, c.work.id).filter(({ type }) => type === "work")).toEqual([]);
  expect(turnRecords(c, c.work)).toEqual([1, 0]);
  c.github.scriptHead(1, head);
  c.github.scriptCiStatus("success");
  await c.landing.tick("auto_merge");
  expect(c.github.mergedHeads).toEqual([head]);
  expect(c.github.jobLogReads).toEqual(["12"]);
});

it("PR の読みが返す base が古くても、保護ブランチの先端が進んでいれば merge せずに走らせ直す", async () => {
  const c = await prOnMovedProtected("stale-base-lags", "auto_if_ci_green", { conflict: false });
  const old = git(c.workspace.path, "rev-parse", "origin/main");
  c.github.scriptPullRequestBaseSha(1, old);
  c.github.scriptChecks([{ name: "test", verdict: "SUCCESS", runId: "1", jobId: "11" }]);
  c.github.scriptJobLogs({ "11": checkoutLog(c.pushed, old) });

  await c.landing.tick("auto_merge");

  expect(c.github.merged).toEqual([]);
  expect(c.pushes()).toHaveLength(1);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")[0]?.payload).toMatchObject({ base: old, tip: git(c.workspace.repo!, "rev-parse", "main") });
});

it.each<[string, (c: Conflicting) => unknown]>([
  ["保護ブランチの先端", (c) => c.github.scriptCommitChecksFailure(new Error("HTTP 502: Bad Gateway"))],
  ["手元に無い先端の commit", () => shimGit({ fails: ["fetch", "fatal: unable to access the remote"] })],
])("%sが読めない回は古いと読まず、merge も追いつきもせずに次の tick を待つ", async (_read, fail) => {
  const c = await prOnMovedProtected("stale-tip-unread", "auto_if_ci_green", { conflict: false });
  c.github.scriptPullRequestBaseSha(1, git(c.workspace.path, "rev-parse", "origin/main"));
  await fail(c);

  await c.landing.tick("auto_merge");

  expect(c.github.merged).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")).toEqual([]);
  expect(c.converged()).toBe(0);
});

it("無人 merge は checkout のない run を除き、1本でも古い組を試していれば追いつく", async () => {
  const c = await prOnMovedProtected("stale-run", "auto_if_ci_green", { conflict: false });
  const old = git(c.workspace.path, "rev-parse", "origin/main");
  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), c.work.id);
  const tip = git(c.workspace.path, "rev-parse", "origin/main");
  c.github.scriptChecks(["1", "2", "3"].map((runId) => ({ name: "test", verdict: "SUCCESS", runId, jobId: runId })));
  c.github.scriptJobLogs({
    "1": checkoutLog(c.pushed, tip),
    "3": checkoutLog(c.pushed, old),
  });

  await c.landing.tick("auto_merge");
  expect(c.github.merged).toEqual([]);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")[0]?.payload).toMatchObject({ base: old, tip });
});

it("人間の merge 回答で初めて古い組を走らせ直し、同じ question へ緑の後に答え直せる", async () => {
  const c = await prOnMovedProtected("stale-answer", "escalate", { conflict: false });
  const asked = mergeQuestions(c.db);
  await c.landing.tick("outside_merge");
  expect(c.pushes()).toHaveLength(0);

  const answer = () => answerMergeQuestion(c);
  await expect(answer()).rejects.toThrow(/protected branch.*advanced.*retesting.*green/);
  expect(mergeQuestions(c.db)).toEqual(asked);
  const head = forkHead(c.workspace, c.work.id);
  expect(head).not.toBe(c.pushed);
  await answer();
  expect(c.github.mergedHeads).toEqual([head]);
});

/** 開いた merge question への `merge` の拒否文。 */
const mergeRefusal = (c: Conflicting) => answerMergeQuestion(c).then(() => undefined, (error: Error) => error.message);

/** 根の昇格の失敗の question を今の tip で立てて返す。 */
function failPromotion(c: Conflicting, root: Task) {
  registerPrPromotionFailureQuestion(c.db, root, "push failed", c.clock.now(), undefined, git(c.workspace.path, "rev-parse", `task/${root.id}`));
  return promotionFailures(c.db, root.id)[0]!;
}

const abandonPromotion = (c: Conflicting, root: Task) => answerPromotion(c.db, c.clock, c.landing, c.workspace, failPromotion(c, root), "abandon promotion");

it("人間の merge 回答の追いつきが conflict すれば、拒否は走らせ直しでなく解き手を待つと言い、question は開いたまま残る", async () => {
  const c = await prOnMovedProtected("stale-answer-conflict", "escalate");
  const asked = mergeQuestions(c.db);

  const refusal = await mergeRefusal(c);

  expect(refusal).toContain("The protected branch main advanced");
  expect(refusal).toContain("conflict resolver(s) on the branches this lands are unsettled");
  expect(refusal).not.toContain("retesting");
  expect(c.resolvers()).toHaveLength(1);
  expect(mergeQuestions(c.db)).toEqual(asked);
});

it("人間の merge 回答の追いつきの push が落ちれば、拒否は落ちた理由と、立った昇格の失敗の question を名指す", async () => {
  const c = await prOnMovedProtected("stale-answer-push-fails", "escalate", { conflict: false });
  c.github.preparePush = async () => { throw new Error("the token was refused"); };

  const refusal = await mergeRefusal(c);

  const [failure] = promotionFailures(c.db, c.work.id);
  expect(refusal).toContain("the token was refused");
  expect(refusal).toContain(failure!.id);
  expect(refusal).not.toContain("retesting");

  // 開いたままの question が止めている間の答え直しも、それを名指す
  const again = await mergeRefusal(c);
  expect(again).toContain(failure!.id);
  expect(again).not.toContain("retesting");
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")).toHaveLength(1);
});

// ADR 0553 決定4: 人間の操作は、盤面の撃ち直しの待ちに関係なくその場で通信する
it("人間の merge 回答の追いつきに remote が答えなければ、拒否は理由だけを言って question を立てず、答え直しは確かめ直しを待たずに撃つ", async () => {
  const c = await prOnMovedProtected("stale-answer-remote-down", "escalate", { conflict: false });
  c.github.scriptFindFailure(new RemoteSideError("the broker is down"));
  const searches = vi.spyOn(c.github, "findPullRequestByHead");
  const refused = "The board did not retest the PR: the broker is down";

  expect(await mergeRefusal(c)).toContain(refused);
  await c.landing.converge();
  expect(searches).toHaveBeenCalledTimes(1);
  expect(await mergeRefusal(c)).toContain(refused);

  expect(searches).toHaveBeenCalledTimes(2);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
});

it("workspace の Quarantine が開いている間の人間の merge 回答は、古い組の走らせ直しを止めた Quarantine を名指す", async () => {
  const c = await prOnMovedProtected("stale-answer-quarantined", "escalate", { conflict: false });
  // 別の根の pickup が ref の基準を撮る —— 基準の無い workspace は、着地の前の ref の比較が先に止める
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), "two.txt", "ready\n");
  quarantineWorkspace(c.db, c.workspace.name, new Error("repair the checkout"), c.clock.now());

  const refusal = await mergeRefusal(c);

  expect(refusal).toContain(`The board did not retest the PR: workspace "${c.workspace.name}" is quarantined`);
  expect(refusal).not.toContain("is retesting");
  expect(c.pushes()).toEqual([]);
});

it("昇格を断念した根の PR への人間の merge 回答が古い組に当たれば、盤面は push しないと言い、外で保護ブランチを merge する手を案内する", async () => {
  const c = await prOnMovedProtected("stale-answer-abandoned", "escalate", { conflict: false });
  await abandonPromotion(c, c.work);

  const refusal = await mergeRefusal(c);

  expect(refusal).toContain("promotion of this task was abandoned");
  expect(refusal).toContain("merge main into");
  expect(refusal).not.toContain("retesting");
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")).toEqual([]);
});

it("人間の commit を持つ head が古い組なら、merge 回答は追いつきも決定の記録もせず、外で保護ブランチを merge する手を言って拒み、その後の head は merge できる", async () => {
  const c = await prOnMovedProtected("stale-answer-outside", "escalate", { conflict: false });
  const { clone } = await outsideClone(c.workspace);
  git(clone, "checkout", c.target);
  commitWork(clone, "outside.txt", "pushed on GitHub\n");
  git(clone, "push", "origin", c.target);
  const outside = forkHead(c.workspace, c.work.id);
  // 最初の `merge` は外の commit を列挙して拒まれ、question が立て直される(ADR 0394 決定3)
  await expect(answerMergeQuestion(c)).rejects.toThrow("holds commits not in the board's push record");

  const refusal = await mergeRefusal(c);

  expect(refusal).toContain("The protected branch main advanced");
  expect(refusal).toContain("merge main into");
  expect(refusal).toContain("do not rebase or force-push");
  expect(refusal).not.toContain("retesting");
  expect(forkHead(c.workspace, c.work.id)).toBe(outside);
  expect(c.converged()).toBe(0);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")).toEqual([]);

  git(clone, "fetch", c.workspace.repo!, "main");
  git(clone, "merge", "--no-edit", "FETCH_HEAD");
  git(clone, "push", "origin", c.target);
  await expect(answerMergeQuestion(c)).rejects.toThrow("holds commits not in the board's push record");
  await answerMergeQuestion(c);
  expect(c.github.mergedHeads).toEqual([forkHead(c.workspace, c.work.id)]);
});

it.each<[string, (c: Conflicting) => unknown]>([
  ["保護ブランチの先端", (c) => c.github.scriptCommitChecksFailure(new Error("HTTP 502: Bad Gateway"))],
  ["祖先関係", () => shimGit({ fails: ["--is-ancestor", "fatal: the object store cannot be read"] })],
])("人間の merge 回答は、%sが読めなければ読めなかったと言って拒み、merge の失敗とも conflict とも言わない", async (_read, fail) => {
  const c = await prOnMovedProtected("stale-answer-unread", "escalate", { conflict: false });
  await fail(c);

  const refusal = await mergeRefusal(c);

  expect(refusal).toContain("could not read whether PR #1's CI tested the current tip of main");
  expect(refusal).not.toMatch(/merging PR|conflict/);
  expect(c.converged()).toBe(0);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")).toEqual([]);
});

/** 回答の CI つきの読みが返った直後に、GitHub の側を動かす。 */
function afterAnswerCiRead(c: Conflicting, change: () => void) {
  const read = c.github.readPullRequest.bind(c.github);
  vi.spyOn(c.github, "readPullRequest").mockImplementationOnce(async (ref) => {
    const pr = await read(ref);
    change();
    return pr;
  });
}

// ADR 0229 決定2・4: 組の鮮度を読む間に決着した PR は、走らせ直しも拒否もせずに決着させる —— 外の merge はそれ自身が保護ブランチを進める
it.each(
  ([
    ["外で merge され", "pr_merge_observed", (c: Conflicting) => c.github.scriptMergedOutside(1)],
    ["外で閉じられ", "pr_close_observed", (c: Conflicting) => c.github.scriptClosedOutside(1)],
  ] as const).flatMap(([what, kind, settle]) => [
    [what, "保護ブランチの先端が進んでいれば", kind, settle, () => {}] as const,
    [what, "保護ブランチの先端が読めなければ", kind, settle, (c: Conflicting) => c.github.scriptCommitChecksFailure(new Error("HTTP 502: Bad Gateway"))] as const,
  ]),
)("人間の merge 回答が CI を読んだ後に PR が%s、%s、走らせ直さず question を回答なしで閉じ、%s を根に1件だけ刻む", async (_what, _tip, kind, settle, fail) => {
  const c = await prOnMovedProtected("stale-answer-settled", "escalate", { conflict: false, moved: false });
  const question = openPrMergeQuestion(c.db)!;
  afterAnswerCiRead(c, () => {
    settle(c);
    c.publish("other.txt", "protected version\n", "move main on GitHub");
    fail(c);
  });

  await expect(answerMergeQuestion(c)).resolves.toMatchObject({ status: "done", settled_by_observation: kind });

  expect(listEventsOfKinds(c.db, ["pr_merged", "pr_merge_observed", "pr_close_observed"]).map(({ task_id, payload }) => [task_id, payload.kind])).toEqual([[c.work.id, kind]]);
  expect(boardEvents(c.db, question.id, "question_answered")).toEqual([]);
  expect(c.pushes()).toEqual([]);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale")).toEqual([]);
});

it("人間の merge 回答が古い組に当たった後の PR の読み直しが失敗しても、拒んで走らせ直し、question は開いたまま残る", async () => {
  const c = await prOnMovedProtected("stale-answer-reread-fails", "escalate", { conflict: false });
  const asked = mergeQuestions(c.db);
  afterAnswerCiRead(c, () => {
    vi.spyOn(c.github, "getPullRequestState").mockRejectedValueOnce(new Error("gh: network unreachable"));
  });

  expect(await mergeRefusal(c)).toMatch(/protected branch.*advanced.*retesting.*green/);

  expect(mergeQuestions(c.db)).toEqual(asked);
  expect(c.pushes()).toHaveLength(1);
});

it("同じ workspace の古い3本は再起動をまたいで1本ずつ走らせ直し、cancel で次に譲る", async () => {
  const c = await prOnMovedProtected("stale-queue", "auto_if_ci_green", { moved: false });
  const roots = [c.work];
  for (const file of ["second.txt", "third.txt"]) {
    const root = landingWork(c.db, c.clock);
    roots.push(await completeThroughTaskCheckout(c.db, c.clock, c.workspace, root, file, "ready\n"));
  }
  await c.landing.converge();
  c.publish("direct.txt", "advanced\n", "direct commit");
  const pushed = () => roots.filter((root) => boardEvents(c.db, root.id, "pr_branch_pushed").length > 0);
  await c.landing.tick("auto_merge");
  expect(pushed()).toHaveLength(1);

  const restarted = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, resolveAuthority: () => profile("auto_if_ci_green") });
  const first = pushed()[0]!.pr_number;
  const read = c.github.readPullRequest.bind(c.github);
  c.github.readPullRequest = async (ref) => {
    c.github.scriptCiStatus(ref.number === first ? "pending" : "success");
    return read(ref);
  };
  await restarted.tick("auto_merge");
  expect(pushed()).toHaveLength(1);
  c.github.readPullRequest = async (ref) => {
    c.github.scriptChecks([{ name: "test", verdict: ref.number === first ? "CANCELLED" : "SUCCESS" }]);
    return read(ref);
  };
  await restarted.tick("auto_merge");
  expect(pushed()).toHaveLength(2);
});

it("checkout を読めた run が先端でも、別の run のログが失効していれば追いつく", async () => {
  const c = await prOnMovedProtected("expired-run", "auto_if_ci_green", { conflict: false });
  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), c.work.id);
  const tip = git(c.workspace.path, "rev-parse", "origin/main");
  c.github.scriptChecks(["1", "2"].map((runId) => ({ name: "test", verdict: "SUCCESS", runId, jobId: runId })));
  c.github.scriptJobLogs({ "1": checkoutLog(c.pushed, tip), "2": new Error("expired") });
  await c.landing.tick("auto_merge");
  expect(c.pushes()).toHaveLength(1);
});

it("先の PR が同じ tick で着地すると、次の PR はその merge を取り込んだ head の CI をやり直す", async () => {
  const c = await prOnMovedProtected("same-tick-pair", "auto_if_ci_green", { moved: false });
  const second = landingWork(c.db, c.clock);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, second, "other.txt", "ready\n");
  await c.landing.converge();
  mergesAdvanceMain({ ...c, roots: [c.work, second] });

  await c.landing.tick("auto_merge");
  expect(c.github.mergedHeads).toEqual([c.pushed]);
  const retested = forkHead(c.workspace, second.id);
  expect(git(c.workspace.path, "show", `${retested}:feature.txt`)).toBe("task version");

  c.github.scriptChecks([{ name: "test", verdict: "FAILURE", runId: "23" }]);
  await c.landing.tick("auto_merge");
  expect(c.github.failedJobReruns).toEqual(["23"]);
});

it("着地の門が閉じて譲った順番を、門が開き直しても CI 待ちの PR は取り戻さない", async () => {
  const c = await prOnMovedProtected("stale-turn-gate", "auto_if_ci_green", { moved: false });
  for (const file of ["two.txt", "three.txt"]) {
    await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), file, "ready\n");
  }
  await c.landing.converge();
  c.publish("direct.txt", "advanced\n", "commit on main");
  await c.landing.tick("auto_merge");
  const child = attachUnsettledChild(c.db, c.clock, c.work.id);
  await c.landing.tick("auto_merge");
  expect(c.github.pushes).toHaveLength(2);
  cancelTaskDirectly(c.db, child, null, c.clock.now(), {}, "webui");
  const read = c.github.readPullRequest.bind(c.github);
  c.github.readPullRequest = async (ref) => {
    c.github.scriptCiStatus(ref.number === 1 ? "pending" : "success");
    return read(ref);
  };

  await c.landing.tick("auto_merge");
  expect(c.github.merged.map(({ number }) => number)).toEqual([2]);
  expect(c.github.pushes).toHaveLength(3);
});

/** 根 `c.work`(PR #1)に続けて `others` の根が PR を開き、その後に保護ブランチが進んで、キューの緑の PR が全部古い組になった盤面。 */
async function staleQueue(name: string, others: Array<{ file: string; workspace?: string; assignee?: string }>) {
  const c = await prOnMovedProtected(name, "auto_if_ci_green", { moved: false });
  const roots = [c.work];
  for (const { file, workspace, assignee } of others) {
    const root = landingWork(c.db, c.clock, workspace, assignee);
    roots.push(await completeThroughTaskCheckout(c.db, c.clock, c.workspace, root, file, "ready\n"));
  }
  await c.landing.converge();
  c.publish("direct.txt", "advanced\n", "commit on main");
  return { ...c, roots, retested: () => c.github.pushes.map(({ branch }) => roots.findIndex(({ id }) => branch === `task/${id}`) + 1) };
}

/** PR ごとに違う check を読ませる。 */
function checksPerPr({ github }: Conflicting, script: (number: number) => PrCheck[]) {
  github.readPullRequest = async (ref) => {
    github.scriptChecks(script(ref.number));
    return FakeGitHubClient.prototype.readPullRequest.call(github, ref);
  };
}
const GREEN: PrCheck = { name: "test", verdict: "SUCCESS" };
const RUNNING: PrCheck = { name: "test", verdict: null };
const firstStillRunning = (c: Conflicting) => checksPerPr(c, (number) => [number === 1 ? RUNNING : GREEN]);
const turnRecords = (c: Conflicting, root: Task) => ["ci_pair_stale", "ci_pair_wait_ended"].map((kind) => boardEvents(c.db, root.id, kind).length);

/** 盤面の今の保護ブランチから作った根の PR をキューに足す —— 組は新しい。PR の番号は `c.roots` の並び。 */
async function queueFresh(c: Awaited<ReturnType<typeof staleQueue>>, file = "fresh.txt", options: { ungated?: boolean } = {}) {
  const root = await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), file, "ready\n", options);
  c.roots.push(root);
  await c.landing.converge();
  return root;
}
const mergedNumbers = ({ github }: Conflicting) => github.merged.map(({ number }) => number);

/** PR #1 が順番を持って CI を待ち、組の新しい緑の PR が最後にキューへ入った盤面。 */
async function turnAndFresh(name: string, others: Parameters<typeof staleQueue>[1] = []) {
  const c = await staleQueue(name, others);
  await c.landing.tick("auto_merge");
  await queueFresh(c);
  firstStillRunning(c);
  return c;
}

it("PR が走らせ直しの順番を持つ間、同じ workspace の新しい緑の PR は question も立てずに待つ", async () => {
  const c = await turnAndFresh("fresh-during-turn", [{ file: "two.txt" }]);

  await c.landing.tick("auto_merge");

  expect(mergedNumbers(c)).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(c.retested()).toEqual([1]);
  expect(turnRecords(c, c.work)).toEqual([1, 0]);
});

/** merge した PR の内容で GitHub の保護ブランチを進める。 */
function mergesAdvanceMain(c: Pick<Awaited<ReturnType<typeof staleQueue>>, "github" | "workspace" | "roots">) {
  const prepare = c.github.prepareMerge.bind(c.github);
  c.github.prepareMerge = async (ref) => {
    const merge = await prepare(ref);
    return async (head) => {
      await merge(head);
      await mergeOnGitHub(c.workspace, c.roots[ref.number - 1]!.id);
    };
  };
}
/** 同じ DB の上に立ち上げ直した盤面。 */
const restarted = (c: Conflicting, options: Partial<Parameters<typeof createLanding>[0]> = {}) =>
  createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, resolveAuthority: () => profile("auto_if_ci_green"), ...options });

it("順番を持つ PR が緑になって merge が済むまで、重なった tick は別の PR を merge せず、merge の後に待っていた PR を走らせ直す", async () => {
  const c = await turnAndFresh("green-overlap");
  mergesAdvanceMain(c);
  checksPerPr(c, () => [GREEN]);
  const window = heldInPrepareMerge(c.github);
  const merging = c.landing.tick("auto_merge");
  await window.entered;

  await c.landing.tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([]);

  window.open();
  await merging;
  expect(mergedNumbers(c)).toEqual([1]);
  expect(c.retested()).toEqual([1, 2]);
});

it("緑の PR の merge が一時的に失敗しても順番は残り、別の PR は先に merge されない", async () => {
  const c = await turnAndFresh("green-merge-fails");
  checksPerPr(c, () => [GREEN]);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { prepareMerge, readPullRequest } = c.github;
  c.github.prepareMerge = async (ref) => {
    if (ref.number !== 1) return prepareMerge.call(c.github, ref);
    c.github.readPullRequest = async () => {
      c.github.readPullRequest = readPullRequest;
      return { ci: "pending", state: "unreadable", reason: new Error("HTTP 502: Bad Gateway") };
    };
    throw new GhProcessError("HTTP 502: Bad Gateway");
  };

  await c.landing.tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([]);
  expect(turnRecords(c, c.work)).toEqual([1, 0]);

  c.github.prepareMerge = prepareMerge;
  await restarted(c).tick("auto_merge");
  expect(mergedNumbers(c)[0]).toBe(1);
});

it("緑になった時に保護ブランチが進んでいれば、順番を持ったまま走らせ直し、再起動しても別の PR を待たせる", async () => {
  const c = await staleQueue("green-stale-again", [{ file: "two.txt" }]);
  await c.landing.tick("auto_merge");
  c.publish("direct.txt", "advanced again\n", "another commit on main");

  await c.landing.tick("auto_merge");
  expect(c.retested()).toEqual([1, 1]);
  expect(turnRecords(c, c.work)).toEqual([2, 0]);

  await queueFresh(c);
  firstStillRunning(c);
  await restarted(c).tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([]);
  expect(c.retested()).toEqual([1, 1]);

  checksPerPr(c, () => [GREEN]);
  await restarted(c).tick("auto_merge");
  expect(mergedNumbers(c)[0]).toBe(1);
});

it.each<[string, string, (c: Conflicting) => unknown]>([
  ["CI が赤で終われば", "red", (c) => checksPerPr(c, (number) => [number === 1 ? { name: "test", verdict: "FAILURE" } : GREEN])],
  ["CI が STALE を残して終われば", "stale", (c) => checksPerPr(c, (number) => (number === 1 ? [GREEN, { name: "lint", verdict: "STALE" }] : [GREEN]))],
  ["GitHub が conflict と言えば", "conflicting", (c) => c.github.scriptMergeable(1, "CONFLICTING")],
  ["着地の門が閉じれば", "gate", (c) => attachUnsettledChild(c.db, c.clock, c.work.id)],
  ["昇格の失敗の question が開けば", "promotion", (c) => failPromotion(c, c.work)],
  ["昇格を諦めれば", "abandoned", (c) => abandonPromotion(c, c.work)],
  ["緑になっても内容を積み残していれば", "left-behind", async (c) => {
    tearDownRepair(c.db, c.clock, c.workspace, await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.work.id));
    settleReviews(c.db, c.clock.now());
    checksPerPr(c, () => [GREEN]);
  }],
])("順番を持つ PR の%s、待っていた新しい PR は走らせ直さずに merge される", async (_end, name, end) => {
  const c = await turnAndFresh(`fresh-after-${name}`);
  await c.landing.tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([]);

  await end(c);
  await restarted(c).tick("auto_merge");

  expect(mergedNumbers(c)).toEqual([2]);
  expect(c.retested()).toEqual([1]);
});

it("空いた順番を古い PR が取るのは、待っていた新しい PR が同じ tick で merge された後", async () => {
  const c = await turnAndFresh("fresh-before-next-turn", [{ file: "two.txt" }]);
  mergesAdvanceMain(c);
  checksPerPr(c, (number) => [number === 1 ? { name: "test", verdict: "FAILURE" } : GREEN]);

  await c.landing.tick("auto_merge");

  expect(mergedNumbers(c)).toEqual([3]);
  expect(c.retested()).toEqual([1, 2]);
  expect(git(c.workspace.path, "show", `${forkHead(c.workspace, c.roots[1]!.id)}:fresh.txt`)).toBe("ready");
});

it("空いた順番を取る古い PR を読み直す間に、重なった tick が次の古い PR に順番を渡せば、順番は1つのまま", async () => {
  const c = await staleQueue("overlapping-turns", [{ file: "two.txt" }]);
  const window = awaitWindow();
  const read = c.github.readPullRequest.bind(c.github);
  let reads = 0;
  c.github.readPullRequest = async (ref) => {
    if (ref.number === 1 && ++reads === 2) await window.hold();
    return read(ref);
  };
  const first = c.landing.tick("auto_merge");
  await window.entered;
  await c.landing.tick("auto_merge");
  expect(c.retested()).toEqual([2]);

  window.open();
  await first;

  expect(c.retested()).toEqual([2]);
  expect(turnRecords(c, c.work)).toEqual([0, 0]);
});

it("追いつきが失敗し続けて push されない順番も2時間で空き、待っていた新しい PR は merge される", async () => {
  const c = await staleQueue("unpushed-turn-expires", []);
  await queueFresh(c);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const landing = restarted(c, { pickupIdle: () => Promise.reject(new Error("the pass fails")) });
  checksPerPr(c, (number) => [number === 1 ? GREEN : RUNNING]);
  await landing.tick("auto_merge");
  checksPerPr(c, () => [GREEN]);
  await landing.tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([]);

  await c.clock.advance(120 * 60_000);
  await landing.tick("auto_merge");

  expect(mergedNumbers(c)).toEqual([2]);
  expect(c.retested()).toEqual([]);
});

it("古い組の取り込みが conflict すれば、待っていた新しい PR は次の tick で走らせ直さずに merge される", async () => {
  const c = await prOnMovedProtected("fresh-after-conflict", "auto_if_ci_green");
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock), "fresh.txt", "ready\n");
  await c.landing.converge();
  checksPerPr(c, (number) => [number === 1 ? GREEN : RUNNING]);

  await c.landing.tick("auto_merge");
  expect(c.resolvers()).toHaveLength(1);
  checksPerPr(c, () => [GREEN]);

  await c.landing.tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([2]);
  expect(c.github.pushes).toEqual([]);
});

it("CI が終わらない PR の順番は追いつきの push から2時間で空き、待っていた新しい PR は merge される", async () => {
  const c = await staleQueue("turn-expires", []);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await restarted(c, { pickupIdle: () => Promise.reject(new Error("the board stopped")) }).tick("auto_merge");
  await c.clock.advance(90 * 60_000);
  await c.landing.tick("auto_merge");
  expect(c.retested()).toEqual([1]);
  await queueFresh(c);
  firstStillRunning(c);

  await c.clock.advance(119 * 60_000);
  await restarted(c).tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([]);

  await c.clock.advance(60_000);
  await restarted(c).tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([2]);
  expect(c.retested()).toEqual([1]);
});

it.each<[string, (c: Conflicting) => unknown]>([
  ["workspace", (c) => quarantineWorkspace(c.db, c.workspace.name, new Error("repair the checkout"), c.clock.now())],
  ["registry", (c) => registerResourceStop(c.db, "registryUnreadable", null, "invalid registry", c.clock.now())],
])("%s の Quarantine が追いつきの push を止めている間、順番を持つ PR は新しい PR の merge を待たせない", async (name, quarantine) => {
  const c = await staleQueue(`quarantined-${name}`, []);
  await queueFresh(c);
  quarantine(c);
  checksPerPr(c, (number) => [number === 1 ? GREEN : RUNNING]);
  await c.landing.tick("auto_merge");
  expect(turnRecords(c, c.work)).toEqual([1, 0]);
  checksPerPr(c, () => [GREEN]);

  await c.landing.tick("auto_merge");

  expect(c.retested()).toEqual([]);
  expect(mergedNumbers(c)).toEqual([2]);
});

it("緑の PR の merge が保護ブランチの前進で断られれば、順番を持ったまま追いつき、別の PR を待たせる", async () => {
  const c = await staleQueue("green-base-moves", []);
  await c.landing.tick("auto_merge");
  c.github.scriptMergeFailure(1, new GhProcessError("Base branch was modified. Review and try the merge again."));
  const window = heldInPrepareMerge(c.github);
  const merging = c.landing.tick("auto_merge");
  await window.entered;
  c.publish("direct.txt", "advanced again\n", "another commit on main");
  window.open();
  await merging;
  expect(c.retested()).toEqual([1, 1]);

  await queueFresh(c);
  firstStillRunning(c);
  await c.landing.tick("auto_merge");
  expect(mergedNumbers(c)).toEqual([]);
});

it.each<[string, string, (github: FakeGitHubClient) => ReturnType<typeof awaitWindow>]>([
  ["merge の準備", "merge", heldInPrepareMerge],
  ["保護ブランチの先端", "tip", (github) => {
    const window = awaitWindow();
    const read = github.readCommitChecks.bind(github);
    github.readCommitChecks = (ref, revisions) => window.hold().then(() => read(ref, revisions));
    return window;
  }],
])("新しい PR は、%sを待つ間に別の PR が順番を取れば、merge も question もせずに待つ", async (_await, name, holdAt) => {
  const c = await staleQueue(`turn-taken-${name}`, []);
  // agent の commit に、hook の包んでいない参照を残す —— 待たずに進めば question になる。完了の門が拒む tip(ADR 0462 決定3)なので、門を通さずに置く(ADR 0539 決定1)
  const agentCommit = name === "tip" ? { GIT_AUTHOR_EMAIL: `deckhand@${AGENT_EMAIL_DOMAIN}`, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" } : {};
  for (const [key, value] of Object.entries(agentCommit)) vi.stubEnv(key, value);
  await queueFresh(c, "#12.txt", { ungated: name === "tip" });
  for (const key of Object.keys(agentCommit)) vi.stubEnv(key, undefined);
  firstStillRunning(c);
  const window = holdAt(c.github);
  const fresh = c.landing.tick("auto_merge");
  await window.entered;
  checksPerPr(c, () => [GREEN]);
  await c.landing.tick("auto_merge");
  expect(c.retested()).toEqual([1]);

  window.open();
  await fresh;

  expect(mergedNumbers(c)).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
});

it("走らせ直しの決定を刻んだ後、push の前に盤面が落ちても、再起動した盤面が決定を刻み直さずに追いつきを push する", async () => {
  const c = await staleQueue("restart-before-push", [{ file: "two.txt" }]);
  const pickupIdle = () => Promise.reject(new Error("the board stopped"));
  const options = { defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, resolveAuthority: () => profile("auto_if_ci_green") };
  vi.spyOn(console, "error").mockImplementation(() => {});
  await createLanding({ ...options, pickupIdle }).tick("auto_merge");
  expect(c.retested()).toEqual([]);

  await createLanding(options).tick("auto_merge");

  expect(c.retested()).toEqual([1]);
  expect(turnRecords(c, c.work)).toEqual([1, 0]);
});

it.each<[string, (c: Awaited<ReturnType<typeof staleQueue>>) => unknown]>([
  ["CI が STALE を残して終われば", (c) => checksPerPr(c, (number) => (number === 1 ? [GREEN, { name: "lint", verdict: "STALE" }] : [GREEN]))],
  ["昇格の失敗の question が開けば", (c) => failPromotion(c, c.work)],
])("順番を持つ PR は、%s次の古い PR に譲る", async (_end, end) => {
  const c = await staleQueue("turn-passes", [{ file: "two.txt" }]);
  await c.landing.tick("auto_merge");
  firstStillRunning(c);
  await end(c);

  await c.landing.tick("auto_merge");

  expect(c.retested()).toEqual([1, 2]);
});

it("順番を持つ PR の根が repo の食い違いで止まれば、次の tick で次の古い PR に譲る", async () => {
  const c = await staleQueue("turn-repo-mismatch", [{ file: "two.txt" }]);
  await c.landing.tick("auto_merge");
  firstStillRunning(c);
  c.db.prepare("UPDATE tasks SET head_repo = 'example/moved' WHERE id = ?").run(c.work.id);

  await c.landing.tick("auto_merge");
  expect(promotionFailures(c.db, c.work.id)).toHaveLength(1);
  await c.landing.tick("auto_merge");

  expect(c.retested()).toEqual([1, 2]);
});

it("順番を持つ PR の agent の定義が解決しなくなれば、同じ workspace の別の agent の古い PR に譲る", async () => {
  const c = await staleQueue("turn-agent-unresolved", [{ file: "two.txt", assignee: "kani" }]);
  await c.landing.tick("auto_merge");
  firstStillRunning(c);
  const landing = createLanding({
    defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github,
    resolveAuthority: (assignee) => (assignee === "kani" ? profile("auto_if_ci_green") : unresolvable()),
  });

  await landing.tick("auto_merge");

  expect(c.retested()).toEqual([1, 2]);
});

it("昇格を断念した根の PR は、盤面が push しないので走らせ直しの順番を取らない", async () => {
  const c = await staleQueue("turn-abandoned", [{ file: "two.txt" }]);
  await abandonPromotion(c, c.work);

  await c.landing.tick("auto_merge");

  expect(c.retested()).toEqual([2]);
  expect(turnRecords(c, c.work)).toEqual([0, 0]);
});

it("workspace を書かない根と既定の workspace を名指す根は、1つの順番を分け合う", async () => {
  const c = await staleQueue("turn-default-workspace", [{ file: "two.txt", workspace: "turn-default-workspace" }]);
  // pickup が列を埋める(ADR 0233 決定2)前に走った根の行
  c.db.prepare("UPDATE tasks SET workspace = NULL WHERE id = ?").run(c.work.id);

  await c.landing.tick("auto_merge");
  firstStillRunning(c);
  await c.landing.tick("auto_merge");

  expect(c.retested()).toEqual([1]);
});

it("追いつきを push できない間、同じ head と先端の決定は1度だけ刻み、push できるようになれば走らせ直す", async () => {
  const c = await staleQueue("stale-quarantined", [{ file: "two.txt" }]);
  quarantineWorkspace(c.db, c.workspace.name, new Error("repair the checkout"), c.clock.now());
  await c.landing.tick("auto_merge");
  await c.landing.tick("auto_merge");
  expect(turnRecords(c, c.work)).toEqual([1, 0]);
  expect(c.retested()).toEqual([]);

  await answerWorkspaceQuarantine(c, getTask(c.db, openQuarantineQuestion(c.db, "workspace", c.workspace.name)!.id)!);
  await c.landing.tick("auto_merge");

  expect(turnRecords(c, c.work)).toEqual([1, 0]);
  expect(c.retested()).toEqual([1]);
});

it("古い3本が順に緑になって merge されれば、キューに入った順に走らせ直される", async () => {
  const c = await staleQueue("queue-order", [{ file: "two.txt" }, { file: "three.txt" }]);
  mergesAdvanceMain(c);

  for (let tick = 0; tick < 4; tick++) await c.landing.tick("auto_merge");

  expect(c.retested()).toEqual([1, 2, 3]);
  expect(mergedNumbers(c)).toEqual([1, 2, 3]);
});

it("別の workspace の新しい PR は、順番を待たずに merge される", async () => {
  const c = await staleQueue("turn-here", []);
  const { workspace: elsewhere } = await makeLandingWorkspace("turn-elsewhere");
  rememberFixtureHeadRepos(c.db);
  const landing = restarted(c, { workspace: undefined, resolveWorkspace: (name) => (name === elsewhere.name ? elsewhere : c.workspace) });
  await landing.tick("auto_merge");
  await completeThroughTaskCheckout(c.db, c.clock, elsewhere, landingWork(c.db, c.clock, elsewhere.name), "fresh.txt", "ready\n");
  await landing.converge();
  firstStillRunning(c);

  await landing.tick("auto_merge");

  expect(mergedNumbers(c)).toEqual([2]);
  expect(turnRecords(c, c.work)).toEqual([1, 0]);
});

it("別の PR が順番を持っていても、人間の merge 回答は通る", async () => {
  const c = await staleQueue("turn-and-answer", []);
  const landing = restarted(c, { resolveAuthority: (assignee) => profile(assignee === "kani" ? "escalate" : "auto_if_ci_green") });
  await landing.tick("auto_merge");
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, landingWork(c.db, c.clock, undefined, "kani"), "answered.txt", "ready\n");
  await landing.converge();
  firstStillRunning(c);
  await landing.tick("auto_merge");
  expect(turnRecords(c, c.work)).toEqual([1, 0]);

  const question = listBoard(c.db).find((q) => q.question_pending_merge_pr === 2)!;
  await submitAnswer({ db: c.db, pollNow: () => {}, landing, workspace: c.workspace, github: c.github }, getTask(c.db, question.id)!, ["merge"], undefined, () => c.clock.now(), "webui");

  expect(mergedNumbers(c)).toEqual([2]);
});

it("保護ブランチが赤いと、順番を持つ PR は赤になって修理を待ち、赤を直す PR が、先にキューにいた古い緑の PR より前に merge される", async () => {
  const c = await staleQueue("red-main", [{ file: "two.txt" }]);
  const red = git(c.workspace.repo!, "rev-parse", "main");
  await c.landing.tick("auto_merge");
  await queueFresh(c, "fix.txt");
  c.github.scriptProtectedBranchCommits([{ sha: red, checks: [{ name: "test", verdict: "FAILURE" }] }]);
  c.github.scriptJobLogs({ "11": checkoutLog(forkHead(c.workspace, c.work.id), red) });
  checksPerPr(c, (number) => [number === 1 ? { name: "test", verdict: "FAILURE", runId: "1", jobId: "11" } : GREEN]);

  await c.landing.tick("auto_merge");

  expect(boardEvents(c.db, c.work.id, "ci_protected_branch_checked").map(({ payload }) => payload)).toMatchObject([{ base: red, result: "failure" }]);
  expect(mergedNumbers(c)).toEqual([3]);
  expect(c.retested()).toEqual([1, 2]);
});

it("ログは head と先端が変わらない間は1度だけ読み、別の PR が順番を持つ間は変わっても読まない", async () => {
  const c = await staleQueue("waiting-logs", [{ file: "two.txt" }]);
  c.github.scriptJobLogs({ "22": new Error("expired") });
  const readsLogs = (first: PrCheck) => checksPerPr(c, (number) => [number === 1 ? first : { ...GREEN, runId: "2", jobId: "22" }]);
  quarantineWorkspace(c.db, c.workspace.name, new Error("repair the checkout"), c.clock.now());
  readsLogs({ ...GREEN, runId: "1", jobId: "11" });
  await c.landing.tick("auto_merge");
  await c.landing.tick("auto_merge");
  expect(c.github.jobLogReads).toEqual(["11", "22"]);

  c.publish("direct.txt", "advanced again\n", "another commit on main");
  await c.landing.tick("auto_merge");
  expect(c.github.jobLogReads).toEqual(["11", "22", "11", "22"]);

  await answerWorkspaceQuarantine(c, getTask(c.db, openQuarantineQuestion(c.db, "workspace", c.workspace.name)!.id)!);
  await c.landing.tick("auto_merge");
  readsLogs(RUNNING);
  c.publish("direct.txt", "advanced once more\n", "a third commit on main");
  await c.landing.tick("auto_merge");
  expect(c.retested()).toEqual([1]);
  expect(c.github.jobLogReads).toEqual(["11", "22", "11", "22"]);
});

it("古い組の追いつきが conflict すれば同じ path の次の PR が緑になって着地するまで解き手は待つ", async () => {
  const c = await prOnMovedProtected("stale-conflict-turn", "auto_if_ci_green", { moved: false });
  const other = landingWork(c.db, c.clock);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, other, "feature.txt", "protected version\n");
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, getTask(c.db, other.id)!, "additional.txt", "change\n");
  await c.landing.converge();
  c.publish("feature.txt", "protected version\n", "advance main");

  await c.landing.tick("auto_merge");
  const [resolver] = c.resolvers();
  expect(resolver).toBeDefined();
  expect([...resolverPickupAwaits(c.db, c.workspace, resolver!)]).toMatchObject([{ task_id: other.id }]);
  await c.landing.tick("auto_merge");
  expect(c.github.pushes).toHaveLength(1);
  await c.landing.tick("auto_merge");
  expect(c.github.merged.map(({ number }) => number)).toEqual([2]);
  expect([...resolverPickupAwaits(c.db, c.workspace, resolver!)]).toEqual([]);
});

type Conflicting = Awaited<ReturnType<typeof prOnMovedProtected>>;

it("無人 merge のキューの PR を GitHub が CONFLICTING と言えば、追いつきが conflict して解き手が立ち、merge も hold の question もしない", async () => {
  const c = await prOnMovedProtected("conflicting-queue-resolver", "auto_if_ci_green");
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("auto_merge");

  const [resolver] = c.resolvers();
  expect(resolverMarkOf(c.db, resolver!.id)).toEqual({ target: c.target, counterpart: "refs/remotes/origin/main" });
  expect(resolver!.purpose).toContain("feature.txt");
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(c.github.merged).toEqual([]);
  expect(forkHead(c.workspace, c.work.id)).toBe(c.pushed);
});

// ADR 0482 決定2・9: 追いつきが clean なら盤面が push する —— PR の head は盤面が最後に push した値で、次の tick はその head を merge する
it("CONFLICTING の PR の追いつきが clean なら、盤面が保護ブランチを merge して push し、PR の head は盤面が最後に push した値になり、次の tick がそれを merge する", async () => {
  const c = await prOnMovedProtected("conflicting-queue-clean", "auto_if_ci_green", { conflict: false });
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("auto_merge");

  const head = forkHead(c.workspace, c.work.id);
  expect(head).not.toBe(c.pushed);
  expect(git(c.workspace.path, "rev-parse", `${head}^1`)).toBe(c.pushed);
  expect(lastPushedHead(c.db, c.work.id)).toBe(head);
  expect(c.resolvers()).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(c.github.merged).toEqual([]);

  c.github.scriptMergeable(1, "MERGEABLE");
  await c.landing.tick("auto_merge");
  expect(c.github.mergedHeads).toEqual([head]);
});

it.each([
  ["git の道具の失敗", "fatal: the object store cannot be read"],
  ["host の失敗", "fatal: write error: No space left on device"],
])("保護ブランチの祖先関係を%sで読めなければ次の tick まで merge も追いつきも待つ", async (_family, stderr) => {
  const c = await prOnMovedProtected("conflicting-ancestry-unread", "auto_if_ci_green");
  c.github.scriptMergeable(1, "CONFLICTING");
  await shimGit({ fails: ["--is-ancestor", stderr] });

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toEqual([]);
  expect(c.converged()).toBe(0);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(c.github.merged).toEqual([]);
});

it("追いつきを撃つ収束が落ちても、tick は落ちずに理由を log に出し、次の tick が読み直して撃つ", async () => {
  const c = await prOnMovedProtected("conflicting-catch-up-threw", "auto_if_ci_green");
  c.github.scriptMergeable(1, "CONFLICTING");
  const failure = new Error("the running poll could not be awaited");
  const pickupIdle = vi.fn<() => Promise<void>>().mockRejectedValueOnce(failure).mockResolvedValue();
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, resolveAuthority: () => profile("auto_if_ci_green"), pickupIdle });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await landing.tick("auto_merge");

  expect(logged.mock.calls).toEqual([[expect.stringContaining("the catch-up the tick asked for"), failure]]);
  expect(c.resolvers()).toEqual([]);

  await landing.tick("auto_merge");
  expect(c.resolvers()).toHaveLength(1);
});

it("MERGEABLE の PR は checkout のない run があっても試した組が新しければ merge する", async () => {
  const c = await prOnMovedProtected("conflicting-queue-mergeable", "auto_if_ci_green");

  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), c.work.id);
  const tip = git(c.workspace.path, "rev-parse", "origin/main");
  c.github.scriptChecks([{ name: "build", verdict: "SUCCESS", runId: "1", jobId: "11" }, { name: "lint", verdict: "SUCCESS", runId: "2", jobId: "22" }]);
  c.github.scriptJobLogs({ "11": checkoutLog(c.pushed, tip) });
  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toEqual([]);
  expect(c.github.pushes).toEqual([]);
  expect(c.github.mergedHeads).toEqual([c.pushed]);
});

// `escalate` の PR は開いている merge question の読みで conflict を知る。conflict 中は GitHub が CI を始めないので、緑でない PR は人間が答える前に解く
it("merge question の開いている escalate の PR は、UNKNOWN の回は解き手を立てない", async () => {
  const c = await prOnMovedProtected("unknown-escalate", "escalate");
  c.github.scriptCiStatus("pending");
  c.github.scriptMergeable(1, "UNKNOWN");

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toEqual([]);
});

it.each(["unreported", "pending", "failure"] as const)("CI が %s の、merge question の開いている escalate の PR は、CONFLICTING と読めば解き手が立ち、question を足さない", async (ci) => {
  const c = await prOnMovedProtected("conflicting-escalate", "escalate");
  const asked = mergeQuestions(c.db);
  c.github.scriptCiStatus(ci);
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toHaveLength(1);
  expect(mergeQuestions(c.db)).toEqual(asked);
  expect(c.github.merged).toEqual([]);
  expect(conflictNote(c)).toBeUndefined();
});

/** PR #1 の merge question の、`merge` の回答を待つ conflict の注釈。 */
const conflictNote = (c: Conflicting, question = openPrMergeQuestion(c.db)!.id) => landingAnnotation(c.db, getTask(c.db, question)!)?.conflict_awaits_merge;

/** CI が緑の `escalate` の PR を遅い走査が CONFLICTING と読み、解かずに置いた所。 */
async function leftConflicting(name: string) {
  const c = await prOnMovedProtected(name, "escalate");
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  return c;
}

// ADR 0482 の Status 追記(決定3・9、#5007): 緑の PR の conflict は人間の `merge` の回答を契機に解く
it("CI が緑の escalate の PR は CONFLICTING と読んでも解かずに置き、置いたことを head ごとに1回だけ記録し、merge question の注釈が言う", async () => {
  const c = await leftConflicting("left-green");
  const asked = mergeQuestions(c.db);

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toEqual([]);
  expect(c.pushes()).toEqual([]);
  expect(c.converged()).toBe(0);
  expect(mergeQuestions(c.db)).toEqual(asked);
  expect(boardEvents(c.db, c.work.id, "pr_conflict_left").map(({ payload }) => payload)).toEqual([{ kind: "pr_conflict_left", pr_number: 1, head: c.pushed }]);
  expect(conflictNote(c)).toBe(true);
});

it("解かずに置いた PR への merge 回答は拒まれて解き手が1本立ち、解決の push の後に緑になった head への merge で着地する", async () => {
  const c = await leftConflicting("left-answered");

  expect(await mergeRefusal(c)).toContain("conflict resolver(s) on the branches this lands are unsettled");
  expect(conflictNote(c)).toBeUndefined();
  await c.landing.tick("outside_merge");
  expect(c.resolvers()).toHaveLength(1);

  await completeResolver(c.db, c.clock, c.workspace, c.resolvers()[0]!, (checkout) => writeFileSync(join(checkout, "feature.txt"), "protected version\ntask version\n"));
  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "landed", form: "open_pull_request_updated" });
  c.github.scriptMergeable(1, "MERGEABLE");
  await answerMergeQuestion(c);

  expect(c.github.mergedHeads).toEqual([forkHead(c.workspace, c.work.id)]);
  expect(c.resolvers()).toHaveLength(1);
});

it("merge 回答の後、追いつきの前に workspace の Quarantine が開いても、解除後に作り直した盤面の走査が、答え直し無しに解き手を立てる", async () => {
  const c = await leftConflicting("left-answered-stopped");
  const read = c.github.getPullRequestState.bind(c.github);
  // 1回目は回答が PR の決着を読み、2回目は収束が追いつきの前に読む
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(read).mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    quarantineWorkspace(c.db, c.workspace.name, new Error("repair the checkout"), c.clock.now());
    return state;
  });
  await mergeRefusal(c);
  expect(c.resolvers()).toEqual([]);

  await answerWorkspaceQuarantine(c, getTask(c.db, openQuarantineQuestion(c.db, "workspace", c.workspace.name)!.id)!);
  expect(c.resolvers()).toEqual([]);
  await restarted(c).tick("outside_merge");

  expect(c.resolvers()).toHaveLength(1);
});

it.each<[string, (c: Conflicting) => unknown]>([
  ["MERGEABLE と読めば", (c) => c.github.scriptMergeable(1, "MERGEABLE")],
  ["head が外で動けば", (c) => pushOutsideBoard(c.workspace, c.work.id)],
])("解かずに置いた conflict の注釈は、UNKNOWN の読みでは残り、%s消える", async (_end, change) => {
  const c = await leftConflicting("left-ends");
  c.github.scriptMergeable(1, "UNKNOWN");
  await c.landing.tick("outside_merge");
  expect(conflictNote(c)).toBe(true);

  await change(c);
  await c.landing.tick("outside_merge");

  expect(conflictNote(c)).toBeUndefined();
  expect(c.resolvers()).toEqual([]);
});

it("解かずに置いた conflict の注釈は、MERGEABLE に戻った同じ head がまた conflict すれば、また出る", async () => {
  const c = await leftConflicting("left-again");
  for (const mergeable of ["MERGEABLE", "CONFLICTING"] as const) {
    c.github.scriptMergeable(1, mergeable);
    await c.landing.tick("outside_merge");
  }

  expect(conflictNote(c)).toBe(true);
});

it("解かずに置いた conflict の注釈は、hold で question が閉じれば消える", async () => {
  const c = await leftConflicting("left-held");

  const { id } = await answerHoldOnPr(c);

  expect(conflictNote(c, id)).toBeUndefined();
});

it("解かずに置いた PR の CI が緑でなくなれば、次の走査が解き手を立て、注釈は消える", async () => {
  const c = await leftConflicting("left-turns-red");
  c.github.scriptCiStatus("failure");

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toHaveLength(1);
  expect(conflictNote(c)).toBeUndefined();
});

it("緑になる前に解き手が立った conflict は、CI が緑になっても置いたと言わず、倒れた解き手の後の走査が作業台を開く", async () => {
  const c = await prOnMovedProtected("green-after-resolver", "escalate");
  c.github.scriptCiStatus("pending");
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  c.github.scriptCiStatus("success");
  await c.landing.tick("outside_merge");
  expect(conflictNote(c)).toBeUndefined();

  cancelTaskDirectly(c.db, c.resolvers()[0]!, null, c.clock.now(), {}, "webui");
  await c.landing.tick("outside_merge");

  expect(promotionFailures(c.db, c.work.id)).toHaveLength(1);
  expect(c.resolvers()).toHaveLength(1);
});

it("昇格の失敗の question が開いて盤面が追いつけない間は、走査が同じ conflict をまた読んでも、merge の回答で解くとは言わず、置いた conflict が終わったとも記録しない", async () => {
  const c = await leftConflicting("left-promotion-failure");

  failPromotion(c, c.work);
  expect(conflictNote(c)).toBeUndefined();
  await c.landing.tick("outside_merge");

  expect(boardEvents(c.db, c.work.id, "pr_conflict_left_ended")).toEqual([]);
  expect(conflictNote(c)).toBeUndefined();
  expect(c.resolvers()).toEqual([]);
  expect(c.pushes()).toEqual([]);
});

it("解かずに置いた conflict の注釈は、着地の門が閉じて merge の回答が拒まれる間は消え、門が開けば走査を待たずにまた出る", async () => {
  const c = await leftConflicting("left-gated");

  const child = attachUnsettledChild(c.db, c.clock, c.work.id);
  expect(conflictNote(c)).toBeUndefined();

  cancelTaskDirectly(c.db, child, null, c.clock.now(), {}, "webui");
  expect(conflictNote(c)).toBe(true);
});

it("解かずに置いた conflict の注釈は、積み残しがあって merge の回答が拒まれる間は出ない", async () => {
  const c = await leftConflicting("left-lacking-content");
  const shown = () => landingAnnotation(c.db, openPrMergeQuestion(c.db)!, () => c.workspace);
  expect(shown()).toEqual({ blocked_by: null, conflict_awaits_merge: true });

  git(c.workspace.path, "checkout", c.target);
  commitWork(c.workspace.path, "repair.txt", "fixed\n");

  expect(shown()).toEqual({ blocked_by: null, content_left_behind: true });
});

it("未報告の question の PR は、報告された check が緑なら CONFLICTING でも置かれず、キューに戻って解き手が立つ", async () => {
  const c = await askedUnreported("left-not-requeued");
  c.publish("feature.txt", "protected version\n", "move main on GitHub");
  c.github.scriptCiStatus("success");
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("outside_merge");

  expect(boardEvents(c.db, c.work.id, "pr_conflict_left")).toEqual([]);
  expect(c.resolvers()).toHaveLength(1);
});

// ADR 0482 決定9: `external` の PR の head に何を載せるかは盤面の仕事
it("external の PR を CONFLICTING と読めば、追いつきが clean なら盤面がその PR の head へ push する", async () => {
  const c = await prOnMovedProtected("conflicting-external-clean", "external", { conflict: false });
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("outside_merge");

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "rev-parse", `${head}^1`)).toBe(c.pushed);
  expect(lastPushedHead(c.db, c.work.id)).toBe(head);
  expect(mergeQuestions(c.db)).toEqual([]);
});

it("external の PR を CONFLICTING と読み、追いつきが conflict すれば解き手が立つ", async () => {
  const c = await prOnMovedProtected("conflicting-external-resolver", "external");
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toHaveLength(1);
  expect(mergeQuestions(c.db)).toEqual([]);
});

const OUTCOMES = ["pr_merged", "pr_merge_observed", "pr_close_observed"];

it("conflict と読んだ external の PR が収束の読みまでに外で merge されたら、収束は決着を記録して着地を終える", async () => {
  const c = await prOnMovedProtected("conflicting-external-merged-between", "external", { conflict: false });
  c.github.scriptMergeable(1, "CONFLICTING");
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState")
    .mockImplementationOnce(async (ref) => {
      const state = await read(ref);
      await mergeOnGitHub(c.workspace, c.work.id);
      c.github.scriptMergedOutside(1);
      return state;
    })
    .mockImplementationOnce(async (ref) => {
      const state = await read(ref);
      registerResolver(c.db, c.work, { mark: { target: c.target, counterpart: "refs/remotes/origin/main" }, conflicted: ["feature.txt"], prNumber: 1 }, c.clock.now());
      return state;
    });

  await c.landing.tick("outside_merge");

  expect(rootPrOutcome(c.db, c.work.id)).toEqual({ state: "MERGED", observed: true, prNumber: 1, head: c.pushed });
  expect(boardEvents(c.db, c.work.id, "landing_finished").map(({ payload }) => payload)).toEqual([
    { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: c.pushed },
  ]);
  expect(c.resolvers().map(({ status }) => status)).toEqual(["cancelled"]);
  expect(c.github.stateChecks.map(({ number }) => number)).toEqual([1, 1]);
  expect(forkHead(c.workspace, c.work.id)).toBe(c.pushed);
});

// ADR 0482 決定9: merge の失敗も追いつきを試す。変わるものが無いときの hold の question は landing-2.test.ts が持つ
it("merge に失敗した PR は、GitHub の保護ブランチが head に無く追いつきが clean なら、question を立てずに盤面が push する", async () => {
  const c = await prOnMovedProtected("merge-fails-clean-catch-up", "auto_if_ci_green", { conflict: false });
  await testedOnTip(c);
  c.github.scriptMergeFailure(1, new GhProcessError("Head branch is out of date"));

  await c.landing.tick("auto_merge");

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "rev-parse", `${head}^1`)).toBe(c.pushed);
  expect(lastPushedHead(c.db, c.work.id)).toBe(head);
  expect(mergeQuestions(c.db)).toEqual([]);
});

it("merge に失敗した PR は、追いつきが conflict すれば解き手が立ち、hold の question を立てない", async () => {
  const c = await prOnMovedProtected("merge-fails-conflicting-catch-up", "auto_if_ci_green");
  await testedOnTip(c);
  c.github.scriptMergeFailure(1, new GhProcessError(CONFLICT));

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toHaveLength(1);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(forkHead(c.workspace, c.work.id)).toBe(c.pushed);
});

it("ある PR が conflict しても、同じ tick で後ろの PR は merge される", async () => {
  const c = await prOnMovedProtected("conflicting-does-not-delay", "auto_if_ci_green");
  c.github.scriptMergeable(1, "CONFLICTING");
  const second = landingWork(c.db, c.clock);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, second, "clean.txt", "ready\n");
  await c.landing.converge();

  await c.landing.tick("auto_merge");

  expect(c.github.merged.map(({ number }) => number)).toEqual([2]);
  expect(c.resolvers()).toHaveLength(1);
});

it("CONFLICTING の読みが続いても、追いつきが何も変えなければ盤面は push し直さない", async () => {
  const c = await prOnMovedProtected("conflicting-nothing-changes", "escalate", { conflict: false });
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const pushed = listEvents(c.db, c.work.id).filter(({ kind }) => kind === "pr_branch_pushed");
  expect(pushed).toHaveLength(1);

  await c.landing.tick("outside_merge");

  expect(listEvents(c.db, c.work.id).filter(({ kind }) => kind === "pr_branch_pushed")).toEqual(pushed);
  expect(c.github.pushes).toHaveLength(1);
});

// 古い CONFLICTING の読みでキューの PR を黙って止めない —— 運ぶものが無ければ今の道(merge、失敗すれば hold の question)
it("キューの PR を CONFLICTING と読んでも、GitHub の保護ブランチが head に入っていれば追いつきへ渡さず、今どおり merge する", async () => {
  const c = await prOnMovedProtected("conflicting-stale-queue", "auto_if_ci_green", { conflict: false });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("auto_merge");
  const head = forkHead(c.workspace, c.work.id);

  await c.landing.tick("auto_merge");

  expect(c.github.pushes).toHaveLength(1);
  expect(c.github.mergedHeads).toEqual([head]);
});

// ADR 0482 決定10: 解き手の解決は merge back で task/<root> に帰って収束が push し、`escalate` は新しい head の CI の後に答え直す(今と同じ)
it("escalate の PR の解き手が解いて完了すると、収束が解決を PR へ push し、開いたままの merge question への merge は新しい head の CI が緑になってからその head を merge する", async () => {
  const c = await prOnMovedProtected("conflicting-escalate-resolved", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  await completeResolver(c.db, c.clock, c.workspace, resolver!, (checkout) => writeFileSync(join(checkout, "feature.txt"), "protected version\ntask version\n"));

  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "landed", form: "open_pull_request_updated" });

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "show", `${head}:feature.txt`)).toBe("protected version\ntask version");
  expect(lastPushedHead(c.db, c.work.id)).toBe(head);
  expect(mergeQuestions(c.db)).toHaveLength(1);
  const answer = () => answerMergeQuestion({ db: c.db, clock: c.clock, github: c.github, workspace: c.workspace, landing: c.landing });
  c.github.scriptCiStatus("pending");
  await expect(answer()).rejects.toThrow("CI is not green yet");
  c.github.scriptCiStatus("success");
  await answer();
  expect(c.github.mergedHeads).toEqual([head]);
});

// ADR 0507 決定1(#4762): 根の側だけを残した解決も履歴で task/<root> へ運ばれる —— 区切りの追いつき(ADR 0482 決定5)が clean になり、push する
it("PR の解き手が根の側だけを残して完了すると、解決が task/<root> に運ばれて push され、2本目の解き手は立たない", async () => {
  const c = await prOnMovedProtected("conflicting-resolver-keeps-root-side", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  await completeResolver(c.db, c.clock, c.workspace, resolver!, (checkout) => writeFileSync(join(checkout, "feature.txt"), "task version\n"));
  settleReviews(c.db, c.clock.now());

  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "landed", form: "open_pull_request_updated" });

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "merge-base", "--is-ancestor", "refs/remotes/origin/main", head)).toBe("");
  expect(git(c.workspace.path, "show", `${head}:feature.txt`)).toBe("task version");
  expect(lastPushedHead(c.db, c.work.id)).toBe(head);
  expect(c.resolvers()).toHaveLength(1);
});

// ADR 0507 決定2 / ADR 0376 決定7: PR の head は盤面の外で書かれうるので、外の push が何を落としたかは内容で読む —— 両側を残した解き手の解決と
// 子を同じ内容のまま保護ブランチの上へ squash した head は、何も落としていない
it("両側を残した解き手の解決と子を同じ内容のまま外で squash した PR の head に対して、外の push は解き手も子も落としたと言わない", async () => {
  const c = await prOnMovedProtected("conflicting-resolution-squashed-outside", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  await completeResolver(c.db, c.clock, c.workspace, resolver!, (checkout) => writeFileSync(join(checkout, "feature.txt"), "protected version\ntask version\n"));
  const repair = await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.work.id);
  tearDownRepair(c.db, c.clock, c.workspace, repair);
  settleReviews(c.db, c.clock.now());
  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ form: "open_pull_request_updated" });
  const outside = await outsideClone(c.workspace);
  git(outside.clone, "checkout", "-q", c.target);
  git(outside.clone, "reset", "--soft", git(c.workspace.path, "rev-parse", "refs/remotes/origin/main"));
  git(outside.clone, "commit", "--quiet", "-m", "Squashed outside the board");
  outside.push(c.target);
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, getTask(c.db, c.work.id)!, "later.txt", "after the squash\n");

  expect(await convergeOn(c.landing, c.work.id)).toEqual({ kind: "landed", form: "merge_question", prNumber: 1 });

  expect(mergeQuestions(c.db).map(({ purpose }) => purpose)).toEqual([textA4c(`${c.target} (not pushed by the board yet)`)]);
});

// 作業台に倒れた conflict の retry は、作業台を取り込んで push する(ADR 0376 決定8)—— 取り込む根には印が無く、積み残しも無い
it("解き手を立てられず作業台に倒れた CONFLICTING の PR は、人間が作業台で merge して retry すると、その merge を取り込んで PR へ push する", async () => {
  const c = await prOnMovedProtected("conflicting-workbench-retry", "auto_if_ci_green", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("auto_merge");
  const [failure] = promotionFailures(c.db, c.work.id);
  expect(c.resolvers()).toEqual([]);
  expect(() => git(c.workbench(), "merge", "board/origin/main")).toThrow();
  writeFileSync(join(c.workbench(), "feature.txt"), "protected version\ntask version\n");
  git(c.workbench(), "add", "feature.txt");
  git(c.workbench(), "commit", "--no-edit");
  const merged = git(c.workbench(), "rev-parse", "HEAD");

  await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure!, "retry");

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "merge-base", "--is-ancestor", merged, head)).toBe("");
  expect(git(c.workspace.path, "show", `${head}:feature.txt`)).toBe("protected version\ntask version");
  expect(lastPushedHead(c.db, c.work.id)).toBe(head);
});

it("PR を読み直す間に registry が止まれば conflict の作業台を開かず、止まりが解けた後の tick が開く", async () => {
  const c = await prOnMovedProtected("workbench-registry-stop", "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(read).mockImplementationOnce(async ref => {
    const state = await read(ref);
    registerResourceStop(c.db, "registryUnreadable", null, "invalid registry", c.clock.now());
    return state;
  });

  await c.landing.tick("outside_merge");

  const stop = openQuarantineQuestion(c.db, "registryUnreadable", null);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(boardEvents(c.db, c.work.id, "conflict_fell_to_workbench")).toEqual([]);
  expect(() => c.workbench()).toThrow();
  await submitAnswer(
    { db: c.db, pollNow: () => {}, landing: c.landing, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: c.db, clock: c.clock, registryAvailability: async () => ({ available: true }) }) },
    getTask(c.db, stop!.id)!,
    ["repaired by hand"],
    undefined,
    () => c.clock.now(),
    "webui",
  );
  await c.landing.tick("outside_merge");
  expect(promotionFailures(c.db, c.work.id)).toHaveLength(1);
  expect(boardEvents(c.db, c.work.id, "conflict_fell_to_workbench")).toHaveLength(1);
  expect(c.workbench()).toBeTruthy();
});

it("workspace の Quarantine の間は conflict の作業台を開かず、解除後の tick が開く", async () => {
  const c = await prOnMovedProtected("workbench-quarantine", "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(read).mockImplementationOnce(async ref => {
    const state = await read(ref);
    quarantineWorkspace(c.db, c.workspace.name, new Error("repair the checkout"), c.clock.now());
    return state;
  });

  await c.landing.tick("outside_merge");

  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(boardEvents(c.db, c.work.id, "conflict_fell_to_workbench")).toEqual([]);
  expect(() => c.workbench()).toThrow();
  await answerWorkspaceQuarantine(c, getTask(c.db, openQuarantineQuestion(c.db, "workspace", c.workspace.name)!.id)!);
  await c.landing.tick("outside_merge");
  expect(promotionFailures(c.db, c.work.id)).toHaveLength(1);
  expect(c.workbench()).toBeTruthy();
});

// ADR 0429 決定1: 門が閉じていれば question は立たない —— 作業台だけを残さない
it("PR を読み直す間に門が閉じれば conflict の作業台を開かず、門が開いた後の tick が開く", async () => {
  const c = await prOnMovedProtected("workbench-gate", "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  const read = c.github.getPullRequestState.bind(c.github);
  let child: Task | undefined;
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(read).mockImplementationOnce(async ref => {
    const state = await read(ref);
    child = attachUnsettledChild(c.db, c.clock, c.work.id);
    return state;
  });

  await c.landing.tick("outside_merge");

  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(boardEvents(c.db, c.work.id, "conflict_fell_to_workbench")).toEqual([]);
  expect(() => c.workbench()).toThrow();
  finish(c.db, c.clock, child!);
  await c.landing.tick("outside_merge");
  expect(promotionFailures(c.db, c.work.id)).toHaveLength(1);
  expect(c.workbench()).toBeTruthy();
});

it("取り込みの無い retry で追いつきが clean なら待っていた子を同じ回に push する", async () => {
  const c = await prOnMovedProtected("workbench-clean-retry", "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const [question] = promotionFailures(c.db, c.work.id);
  const child = await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.work.id);
  tearDownRepair(c.db, c.clock, c.workspace, child);
  settleReviews(c.db, c.clock.now());
  const publisher = await tempDir("workbench-revert-");
  git(publisher, "clone", c.workspace.repo!, ".");
  git(publisher, "revert", "--no-edit", "HEAD");
  git(publisher, "push", "origin", "main");
  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), c.work.id);
  c.github.scriptMergeable(1, "MERGEABLE");

  await answerPromotion(c.db, c.clock, c.landing, c.workspace, question!, "retry");

  expect(getTask(c.db, question!.id)?.status).toBe("done");
  expect(git(c.workspace.path, "show", `${forkHead(c.workspace, c.work.id)}:repair.txt`)).toBe("fixed");
});

it("追いつきの作業台は同じ head の MERGEABLE を重ねても開き、外で head が進めば push 失敗だけが残る", async () => {
  const c = await prOnMovedProtected("workbench-owner", "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const [workbench] = promotionFailures(c.db, c.work.id);
  c.github.scriptMergeable(1, "MERGEABLE");
  await c.landing.tick("outside_merge");
  await c.landing.tick("outside_merge");
  expect(getTask(c.db, workbench!.id)?.status).toBe("todo");
  registerPrPromotionFailureQuestion(c.db, c.work, "push failed", c.clock.now());
  await pushOutsideBoard(c.workspace, c.work.id);
  await c.landing.tick("outside_merge");
  expect(getTask(c.db, workbench!.id)?.status).toBe("done");
  expect(promotionFailures(c.db, c.work.id).filter(q => q.status === "todo")).toHaveLength(1);
});

// ADR 0503 決定2・3: 根の解き手が託した question も `task/<root>` の作業台の question —— 外の観測が閉じるのはそれだけで、関係のない昇格の失敗は残る
it("根の解き手が託した question は、head が外で動いて MERGEABLE と読めば観測で閉じ、push 失敗の question は残る", async () => {
  const c = await prOnMovedProtected("handoff-settled-outside", "external");
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const handoff = await handOffResolver(c, c.resolvers()[0]!);
  registerPrPromotionFailureQuestion(c.db, c.work, "push failed", c.clock.now());
  await pushOutsideBoard(c.workspace, c.work.id);
  c.github.scriptMergeable(1, "MERGEABLE");

  await c.landing.tick("outside_merge");

  expect(settledByObservation(c.db, getTask(c.db, handoff.id)!)).toBe("conflict_settled_outside_observed");
  expect(promotionFailures(c.db, c.work.id).map(({ status }) => status)).toEqual(["todo"]);
});

// ADR 0503 決定3 / ADR 0376 決定7: 作業台が開いた後に head が書き換えられれば、その上に書くかはまだ誰も答えていない —— retry は追いつきだけを済ませて
// question を閉じ、書く先の専有を解いて、merge question の `merge` に渡す
it.each([
  ["作業台の解決を取り込み", "resolved", async (c: Conflicting) => {
    expect(() => git(c.workbench(), "merge", "board/origin/main")).toThrow();
    commitWork(c.workbench(), "feature.txt", "protected version\ntask version\n");
  }],
  ["取り込みの無いまま clean に追いつき", "clean", async (c: Conflicting) => {
    const publisher = await tempDir("workbench-revert-");
    git(publisher, "clone", c.workspace.repo!, ".");
    git(publisher, "revert", "--no-edit", "HEAD");
    git(publisher, "push", "origin", "main");
  }],
] as const)("追いつきの作業台が開いた後に PR の head が書き換えられれば、retry は%s、外の head には書かず merge question を名指して受理され、`merge` が push する", async (_, slug, settle) => {
  const c = await prOnMovedProtected(`workbench-then-rewrite-${slug}`, "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const [workbench] = promotionFailures(c.db, c.work.id);
  const outside = await pushOutsideBoard(c.workspace, c.work.id, git(c.workspace.path, "rev-parse", `${c.pushed}~1`));
  await settle(c);

  const answered = await answerPromotion(c.db, c.clock, c.landing, c.workspace, workbench!, "retry");

  const asked = openPrMergeQuestion(c.db);
  expect(answered.notice).toContain(`answer question ${asked!.id} (\`merge\`)`);
  expect(forkHead(c.workspace, c.work.id)).toBe(outside);
  expect(git(c.workspace.path, "merge-base", "--is-ancestor", "refs/remotes/origin/main", c.target)).toBe("");
  const merge = () => answerMergeQuestion({ ...c, workspacesDir: c.workbenchBase });
  await expect(merge()).rejects.toThrow("opened the workbench");
  git(realpathSync(workbenchPath(c.workbenchBase, { task: c.work.id }, `origin/${c.target}`)), "merge", "--quiet", "--no-edit", `board/origin/${c.target}`);
  await merge();
  expect(git(c.workspace.path, "merge-base", "--is-ancestor", outside, forkHead(c.workspace, c.work.id))).toBe("");
});

// ADR 0503 決定3: 断念も「drop this work」も作業台を取り込まない —— workspace を解けなくても答えられる
it.each([
  ["workspace が registry に無くても", "abandon promotion", "landing_declined", new UnknownWorkspaceError("workspace is not registered")],
  ["registry を読めなくても", "drop this work", "landing_declined", new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" })],
] as const)("%s、追いつきの作業台の question への `%s` は受理される", async (_, answer, recorded, error) => {
  const c = await prOnMovedProtected(`workbench-unresolved-${recorded}`, "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const [question] = promotionFailures(c.db, c.work.id);
  const resolveWorkspace = () => {
    throw error;
  };

  await submitAnswer({ db: c.db, pollNow: () => {}, landing: c.landing, resolveWorkspace }, getTask(c.db, question!.id)!, [answer], undefined, () => c.clock.now(), "webui");

  expect(getTask(c.db, question!.id)?.status).toBe("done");
  expect(boardEvents(c.db, c.work.id, recorded)).toHaveLength(1);
});

it("PR の追いつきの作業台を断念した後の conflict は新しい解き手が受ける", async () => {
  const c = await prOnMovedProtected("resolver-after-abandon", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  cancelTaskDirectly(c.db, c.resolvers()[0]!, null, c.clock.now(), {}, "webui");
  await c.landing.tick("outside_merge");
  const [question] = promotionFailures(c.db, c.work.id);
  await answerPromotion(c.db, c.clock, c.landing, c.workspace, question!, "abandon promotion");

  const repair = await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.work.id);
  tearDownRepair(c.db, c.clock, c.workspace, repair);
  settleReviews(c.db, c.clock.now());
  await c.landing.converge();
  const [reasked] = promotionFailures(c.db, c.work.id);
  await answerPromotion(c.db, c.clock, c.landing, c.workspace, reasked!, "retry");
  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toHaveLength(2);
});

// ADR 0503 決定5: 書く先が保護ブランチを含むまで同じ区切り —— 解き手の解決の push の前にも追いつきを撃ち、conflict し直せば同じ区切りの2本目
it("解き手の作業中に保護ブランチが conflict し直すと、解決の push の前の追いつきが同じ区切りの2本目の解き手を立て、3本目が要れば作業台に倒れる", async () => {
  const c = await prOnMovedProtected("conflicting-second-in-period", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [first] = c.resolvers();
  await completeResolver(c.db, c.clock, c.workspace, first!, (checkout) => {
    writeFileSync(join(checkout, "feature.txt"), "protected version\ntask version\n");
    // 解き手の作業中に、保護ブランチが同じ行をまた変える
    c.publish("feature.txt", "protected again\n", "move main on GitHub again");
  });

  await c.landing.converge();

  expect(c.resolvers()).toHaveLength(2);
  expect(c.pushes()).toEqual([]);
  expect(forkHead(c.workspace, c.work.id)).toBe(c.pushed);

  // 2本目が何も運ばずに完了した —— 次の追いつきはまた conflict し、3本目は作業台へ倒れる
  completeTask(c.db, c.resolvers()[1]!, WORK_COMPLETION, "worker", c.clock.now(), "worker");
  await c.landing.converge();

  expect(c.resolvers()).toHaveLength(2);
  expect(promotionFailures(c.db, c.work.id)).toHaveLength(1);
  expect(c.pushes()).toEqual([]);
});

it("merge の失敗の間に保護ブランチが進んだ PR は、失敗の後の読みで追いつきへ渡され、hold の question を立てずに盤面が push する", async () => {
  const c = await prOnMovedProtected("merge-fails-base-moved", "auto_if_ci_green", { moved: false });
  vi.spyOn(c.github, "prepareMerge").mockImplementationOnce(async () => async () => {
    c.publish("other.txt", "protected version\n", "move main while merging");
    throw new GhProcessError("Base branch was modified. Review and try the merge again.");
  });

  await c.landing.tick("auto_merge");

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "rev-parse", `${head}^1`)).toBe(c.pushed);
  expect(mergeQuestions(c.db)).toEqual([]);
});

it("追いつきだけの収束で PR の状態と探索がともに前の head を返しても、次の保護ブランチの先端を運ぶ", async () => {
  const c = await prOnMovedProtected("catch-up-delayed-head", "auto_if_ci_green", { conflict: false });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("auto_merge");
  const pushed = forkHead(c.workspace, c.work.id);
  c.publish("next.txt", "next\n", "move main again");
  const state = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    c.github.scriptHead(1, c.pushed);
    return state(ref);
  });

  await c.landing.tick("auto_merge");

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "rev-parse", `${head}^1`)).toBe(pushed);
  expect(git(c.workspace.path, "show", `${head}:next.txt`)).toBe("next");
});

it("conflict と読んだ後、収束の読みまでに head が外で動いた PR は、その回の収束が退き、作業台も question も立てない", async () => {
  const c = await prOnMovedProtected("conflicting-moved-before-convergence", "auto_if_ci_green");
  c.github.scriptMergeable(1, "CONFLICTING");
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    await pushOutsideBoard(c.workspace, c.work.id);
    return read(ref);
  });

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toEqual([]);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(c.github.pushes).toEqual([]);
});

it("根の解き手が託した question が開いている間は、CONFLICTING と読んでも収束を回さない", async () => {
  const c = await prOnMovedProtected("held-by-handoff", "external");
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  await handOffResolver(c, c.resolvers()[0]!);
  const before = c.converged();

  await c.landing.tick("outside_merge");

  expect(c.converged()).toBe(before);
});

// 作業台に倒れた根は人間の retry を待つ —— tick ごとに収束を回さない
it.each(["success", "failure"] as const)("昇格の失敗の question が開いている根の PR は、CONFLICTING と読んでも追いつきへ渡さず、収束を回さず、CI が %s でも merge question を重ねない", async (ci) => {
  const c = await prOnMovedProtected("conflicting-with-open-failure", "auto_if_ci_green");
  registerPrPromotionFailureQuestion(c.db, c.work, "push failed", c.clock.now());
  c.github.scriptMergeable(1, "CONFLICTING");
  c.github.scriptCiStatus(ci);

  await c.landing.tick("auto_merge");

  expect(c.converged()).toBe(0);
  expect(c.resolvers()).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
});

// ADR 0482 決定4: 外の head の PR には解き手を立てない —— 今の外の head の道が受ける
it("無人 merge のキューの PR が CONFLICTING でも、head が盤面の push していないものなら解き手を立てず、外の head の question を立てる", async () => {
  const c = await prOnMovedProtected("conflicting-queue-outside-head", "auto_if_ci_green");
  const outside = await pushOutsideBoard(c.workspace, c.work.id);
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toEqual([]);
  expect(mergeQuestions(c.db).map(({ purpose }) => purpose)).toEqual([expect.stringContaining(`PR #1's head ${outside}`)]);
  expect(c.github.pushes).toEqual([]);
});

it("merge question の開いている PR が CONFLICTING でも、head が盤面の push していないものなら走査は解き手を立てない", async () => {
  const c = await prOnMovedProtected("conflicting-escalate-outside-head", "escalate");
  const asked = mergeQuestions(c.db);
  await pushOutsideBoard(c.workspace, c.work.id);
  conflictBeforeGreen(c);

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual(asked);
  expect(c.github.pushes).toEqual([]);
});

it("base が保護ブランチでない PR は、CONFLICTING と読んでも走査が追いつきへ渡さない", async () => {
  const c = await prOnMovedProtected("conflicting-retargeted", "escalate");
  c.github.scriptPullRequestBase(1, "release");
  conflictBeforeGreen(c);

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toEqual([]);
  expect(c.converged()).toBe(0);
});

// ADR 0482 / ADR 0227 の Status 追記(#5523): conflict は PR の読みの base でなく保護ブランチの今の先端で判じる —— GitHub の返す base は PR への push まで動かない
const UNREPORTED_GRACE_MS = 5 * 60_000;
type Unattended = { ci: "unreported" | "failure" | "success"; mergeable: "CONFLICTING" | "UNKNOWN" };

/** 無人 merge のキューの PR。GitHub の返す base は保護ブランチが進む前のままで、未報告の猶予は過ぎている。 */
async function queuedOnLaggingBase(name: string, { ci, mergeable }: Unattended, { conflict = true } = {}) {
  const c = await prOnMovedProtected(name, "auto_if_ci_green", { conflict });
  c.github.scriptPullRequestBaseSha(1, git(c.workspace.path, "rev-parse", "origin/main"));
  c.github.scriptMergeable(1, mergeable);
  c.github.scriptCiStatus(ci);
  await c.clock.advance(UNREPORTED_GRACE_MS);
  return c;
}
/** 開いている merge question の理由。 */
const askedReasons = ({ db }: Conflicting) => askedMergeQuestions(db).map((q) => q.question_pr_merge_reason);

it.each<Unattended>([
  { ci: "unreported", mergeable: "CONFLICTING" },
  { ci: "failure", mergeable: "CONFLICTING" },
  { ci: "unreported", mergeable: "UNKNOWN" },
])("PR の読みの base が古くても、今の保護ブランチと conflict する PR(CI $ci・$mergeable)は追いつきへ渡って解き手が立ち、merge question は立たない", async (read) => {
  const c = await queuedOnLaggingBase("lagging-base-conflict", read);

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toHaveLength(1);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(c.github.merged).toEqual([]);
});

/** 名前の場所の全 ref・HEAD・index・worktree。 */
const placeState = ({ workspace: { path } }: Conflicting) => [git(path, "for-each-ref"), git(path, "rev-parse", "HEAD"), git(path, "ls-files", "--stage"), git(path, "status", "--porcelain")];

it("未報告のまま猶予を過ぎた PR は、保護ブランチが進んでいても conflict しなければ push されず、手元の merge の試しは ref も worktree も動かさずに未報告の question に倒れる", async () => {
  const c = await queuedOnLaggingBase("lagging-base-clean", { ci: "unreported", mergeable: "UNKNOWN" }, { conflict: false });
  const before = placeState(c);

  await c.landing.tick("auto_merge");

  expect(askedReasons(c)).toEqual(["ci_unreported"]);
  expect(c.pushes()).toEqual([]);
  expect(c.converged()).toBe(0);
  expect(placeState(c)).toEqual(before);
});

it.each<[string, (c: Conflicting) => unknown]>([
  ["保護ブランチの先端", (c) => c.github.scriptCommitChecksFailure(new Error("HTTP 502: Bad Gateway"))],
  ["手元に無い先端の commit", () => shimGit({ fails: ["fetch", "fatal: unable to access the remote"] })],
  ["祖先関係", () => shimGit({ fails: ["--is-ancestor", "fatal: the object store cannot be read"] })],
  ["手元の merge", () => shimGit({ fails: ["merge-tree", "fatal: the object store cannot be read"] })],
])("%sが読めない回は、未報告のまま猶予を過ぎた PR を追いつきにも question にも渡さず、次の tick を待つ", async (_read, fail) => {
  const c = await queuedOnLaggingBase("lagging-base-unread", { ci: "unreported", mergeable: "UNKNOWN" });
  await fail(c);

  await c.landing.tick("auto_merge");

  expect(c.converged()).toBe(0);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(await readOnNextTick(c.landing, c.github)).toEqual([1]);
});

it.each(["unreported", "failure"] as const)("base が保護ブランチでない無人 merge の PR は、保護ブランチと conflict する CONFLICTING でも追いつきへ渡らず、CI %s の question に倒れる", async (ci) => {
  const c = await queuedOnLaggingBase("queue-retargeted", { ci, mergeable: "CONFLICTING" });
  c.github.scriptPullRequestBase(1, "release");

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toEqual([]);
  expect(c.converged()).toBe(0);
  expect(askedReasons(c)).toEqual([ci === "failure" ? "ci_red" : "ci_unreported"]);
});

// ADR 0225: 断念した根には盤面が push しない —— 追いつきへ渡すと、PR が黙って止まる
it.each<Unattended>([
  { ci: "unreported", mergeable: "CONFLICTING" },
  { ci: "unreported", mergeable: "UNKNOWN" },
  { ci: "failure", mergeable: "CONFLICTING" },
])("昇格を断念した根の、保護ブランチと conflict する PR(CI $ci・$mergeable)は、追いつきへ渡らず question に倒れる", async (read) => {
  const c = await queuedOnLaggingBase("abandoned-conflict", read);
  await abandonPromotion(c, c.work);
  const converged = c.converged();

  await c.landing.tick("auto_merge");

  expect(askedReasons(c)).toEqual([read.ci === "failure" ? "ci_red" : "ci_unreported"]);
  expect(c.resolvers()).toEqual([]);
  expect(c.converged()).toBe(converged);
});

it.each(["escalate", "external"] as const)("昇格を断念した根の %s の PR は、遅い走査が CONFLICTING と読んでも追いつきへ渡さず、収束を回さない", async (dial) => {
  const c = await prOnMovedProtected("abandoned-scan", dial);
  await abandonPromotion(c, c.work);
  conflictBeforeGreen(c);
  const converged = c.converged();

  await c.landing.tick("outside_merge");

  expect(c.converged()).toBe(converged);
});

it("merge に失敗した PR の追いつきと走らせ直しの決定の先端は、読み直した base が古くても、今の保護ブランチの先端で判じる", async () => {
  const c = await staleQueue("merge-fails-lagging-base", []);
  await c.landing.tick("auto_merge");
  c.github.scriptPullRequestBaseSha(1, git(c.workspace.path, "rev-parse", "origin/main"));
  c.github.scriptMergeFailure(1, new GhProcessError("Base branch was modified. Review and try the merge again."));
  const window = heldInPrepareMerge(c.github);
  const merging = c.landing.tick("auto_merge");
  await window.entered;
  c.publish("direct.txt", "advanced again\n", "another commit on main");
  window.open();
  await merging;

  expect(c.retested()).toEqual([1, 1]);
  expect(boardEvents(c.db, c.work.id, "ci_pair_stale").at(-1)?.payload).toMatchObject({ tip: git(c.workspace.repo!, "rev-parse", "main") });
  expect(mergeQuestions(c.db)).toEqual([]);
});

/** 緑の PR の merge が断られ、その間に保護ブランチの先端が読めなくなる tick を1回まわす。 */
async function mergeFailsWithTipUnread(c: Conflicting) {
  c.github.scriptMergeFailure(1, new GhProcessError("Base branch was modified. Review and try the merge again."));
  const window = heldInPrepareMerge(c.github);
  const merging = c.landing.tick("auto_merge");
  await window.entered;
  c.github.scriptCommitChecksFailure(new Error("HTTP 502: Bad Gateway"));
  window.open();
  await merging;
}

it("merge に失敗した後に保護ブランチの先端が読めなければ、追いつきにも question にも渡さず、PR はキューに残る", async () => {
  const c = await prOnMovedProtected("merge-fails-tip-unread", "auto_if_ci_green");
  await testedOnTip(c);

  await mergeFailsWithTipUnread(c);

  expect(mergeQuestions(c.db)).toEqual([]);
  expect(c.converged()).toBe(0);
  expect(await readOnNextTick(c.landing, c.github)).toEqual([1]);
});

// ADR 0225 の Status 追記: 断念した根の PR は、盤面が merge を試みないので merge の失敗にも着かない
it("昇格を断念した根の PR の merge を、CI が緑で組が新しくても、盤面は試みない", async () => {
  const c = await prOnMovedProtected("merge-fails-abandoned", "auto_if_ci_green");
  await testedOnTip(c);
  await abandonPromotion(c, c.work);
  const prepareMerge = vi.spyOn(c.github, "prepareMerge");

  await c.landing.tick("auto_merge");

  expect(prepareMerge).not.toHaveBeenCalled();
});

// ADR 0227 / ADR 0217 の Status 追記(#5523): 立った未報告の question は、盤面が最後に push した head に check が報告されれば、盤面が閉じて無人 merge のキューに戻す
/** 猶予を過ぎて未報告の question が開いている PR。まだ check は報告されていない。 */
async function askedUnreported(name: string, options: Parameters<typeof prOnMovedProtected>[2] = {}) {
  const c = await prOnMovedProtected(name, "auto_if_ci_green", { moved: false, ...options });
  c.github.scriptCiStatus("unreported");
  await c.clock.advance(UNREPORTED_GRACE_MS);
  await c.landing.tick("auto_merge");
  expect(askedReasons(c)).toEqual(["ci_unreported"]);
  return { ...c, question: openPrMergeQuestion(c.db)!.id };
}
const landingOf = (c: Conflicting) => landingState(c.db, getTask(c.db, c.work.id)!);

it("未報告の question は、check が報告された後の走査で回答なしに閉じて PR がキューに戻り、緑なら次の tick で merge され、その後もキューに戻して閉じたと言う", async () => {
  const c = await askedUnreported("requeue-green");
  await c.landing.tick("outside_merge");
  expect(askedReasons(c)).toEqual(["ci_unreported"]);

  c.github.scriptCiStatus("success");
  await c.landing.tick("outside_merge");

  const settled = () => settledByObservation(c.db, getTask(c.db, c.question)!);
  expect(askedReasons(c)).toEqual([]);
  expect(settled()).toBe("auto_merge_requeued");
  expect(landingOf(c)).toBe("auto_merge_queue");

  await c.landing.tick("auto_merge");
  expect(c.github.mergedHeads).toEqual([c.pushed]);
  expect(rootPrOutcome(c.db, c.work.id)).toMatchObject({ state: "MERGED", observed: false });
  expect(settled()).toBe("auto_merge_requeued");
});

it("実行中の check でも未報告の question は閉じ、PR はキューで緑を待つ", async () => {
  const c = await askedUnreported("requeue-running");
  c.github.scriptCiStatus("pending");
  await c.landing.tick("outside_merge");

  expect(await readOnNextTick(c.landing, c.github)).toEqual([1]);
  expect(askedReasons(c)).toEqual([]);
  expect(c.github.merged).toEqual([]);
});

it("キューに戻った PR は、戻る前に着地の面が変わっていれば、次の tick で変わった先の面へ渡る", async () => {
  let dial: MergeDial = "auto_if_ci_green";
  const c = await askedUnreported("requeue-surface-changed", { authority: () => profile(dial) });
  dial = "escalate";
  c.github.scriptCiStatus("success");

  await c.landing.tick("outside_merge");
  await c.landing.tick("auto_merge");

  expect(askedReasons(c)).toEqual(["surface_changed"]);
  expect(c.github.merged).toEqual([]);
});

it("キューに戻す書き込みが落ちれば question も開いたまま残り、次の走査が戻す", async () => {
  const c = await askedUnreported("requeue-write-fails");
  c.github.scriptCiStatus("success");
  vi.spyOn(console, "error").mockImplementation(() => {});
  failPrepareOnce(c.db, "INSERT INTO pending_auto_merges", "disk I/O error");

  await c.landing.tick("outside_merge");
  expect(askedReasons(c)).toEqual(["ci_unreported"]);

  await c.landing.tick("outside_merge");
  expect(landingOf(c)).toBe("auto_merge_queue");
});

const OUTSIDE = { kind: "not_pushed", sha: "a".repeat(40) } as const;
it.each<{ reason: PrMergeReason; outside: typeof OUTSIDE | null }>([
  { reason: "ci_red", outside: null },
  { reason: "merge_failed", outside: null },
  { reason: "surface_changed", outside: null },
  { reason: "commit_references", outside: null },
  { reason: "pr_opened", outside: null },
  { reason: "outside_head", outside: OUTSIDE },
  // 外の head が盤面の push した head へ戻された後も、外の head を問うた question のまま
  { reason: "ci_unreported", outside: OUTSIDE },
])("理由が $reason(外の head: $outside.kind)の question は、check が報告されていても走査が閉じない", async ({ reason, outside }) => {
  const c = await askedUnreported("requeue-other-question");
  const question = registerMergeQuestion(
    c.db, c.work, { pr: 1, tip: c.pushed, outside, missingBranches: null, reason }, "merge or hold?", "hold", c.clock.now(), undefined, undefined, { replaceOpen: true },
  );
  c.github.scriptCiStatus("success");

  await c.landing.tick("outside_merge");

  expect(openPrMergeQuestion(c.db)?.id).toBe(question);
  expect(landingOf(c)).toBe("merge_question");
});

it.each<[string, (c: Conflicting) => unknown]>([
  ["head が盤面の外で動いた PR", (c) => pushOutsideBoard(c.workspace, c.work.id)],
  ["回答か merge の処理中の PR", (c) => c.landing.takeInFlightMark(c.work.id)],
  ["昇格を断念した根の PR", (c) => abandonPromotion(c, c.work)],
])("%sの未報告の question は、check が報告されても開いたまま残る", async (_pr, arrange) => {
  const c = await askedUnreported("requeue-refused");
  await arrange(c);
  c.github.scriptCiStatus("success");

  await c.landing.tick("outside_merge");

  expect(openPrMergeQuestion(c.db)?.id).toBe(c.question);
  expect(landingOf(c)).toBe("merge_question");
});

it("hold の回答が PR を読む間に走査が check の報告を読んでも、question を閉じずに hold が記録され、PR はキューに戻らず merge されない", async () => {
  const c = await askedUnreported("requeue-hold-in-progress");
  c.github.scriptCiStatus("success");

  await answerAcrossScan(c, () => answerHoldOnPr(c));

  expect(boardEvents(c.db, c.question, "question_answered")).toHaveLength(1);
  expect(boardEvents(c.db, c.work.id, "landing_declined")).toHaveLength(1);
  expect(await readOnNextTick(c.landing, c.github)).toEqual([]);
  expect(c.github.merged).toEqual([]);
});

it("処理中の merge の回答が拒まれれば question は開いたまま残り、後の走査が PR をキューに戻す", async () => {
  const c = await askedUnreported("requeue-after-refused-answer");
  c.github.scriptCiStatus("pending");

  await expect(answerAcrossScan(c, () => answerMergeQuestion(c))).rejects.toThrow(/CI/);
  expect(landingOf(c)).toBe("merge_question");

  await c.landing.tick("outside_merge");
  expect(landingOf(c)).toBe("auto_merge_queue");
});

it("走査が PR を読む間に人間が hold と答えれば、PR はキューに戻らない", async () => {
  const c = await askedUnreported("requeue-held-while-reading");
  c.github.scriptCiStatus("success");
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    await answerHoldOnPr(c);
    return state;
  });

  await c.landing.tick("outside_merge");

  expect(await readOnNextTick(c.landing, c.github)).toEqual([]);
  expect(settledByObservation(c.db, getTask(c.db, c.question)!)).toBeNull();
});

// ADR 0502 決定2・3: 遅い走査は決着を根へ刻み、次に走査を作り直しても刻み直さない。閉じた PR は、残った仕事を問う question が
// 開いている間だけ次の回から読む(ADR 0555 決定8)
it.each([
  ["MERGED", "未決着の子があっても読み直さない", true, 1],
  ["CLOSED", "未決着の子が無ければ読み直さない", false, 1],
  ["CLOSED", "未決着の子を問う question が立てば次の回から読み直すが、merge のほかは何も刻まない", true, 3],
] as const)("遅い走査が %s と読んだ external の PR は、着地を作り直した後も、%s", async (state, _, withChild, reads) => {
  const c = await prOnMovedProtected(`external-settled-${state}-${withChild}`, "external");
  const child = withChild ? attachUnsettledChild(c.db, c.clock, c.work.id) : undefined;
  if (state === "MERGED") c.github.scriptMergedOutside(1);
  else c.github.scriptClosedOutside(1);

  await c.landing.tick("outside_merge");
  await c.landing.converge();
  await c.landing.tick("outside_merge");
  const restarted = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, resolveAuthority: () => profile("external") });
  await restarted.tick("outside_merge");

  expect(c.github.stateChecks).toHaveLength(reads);
  expect(rootPrOutcome(c.db, c.work.id)).toMatchObject({ state, observed: true, prNumber: 1 });
  const kind = state === "MERGED" ? "pr_merge_observed" : "pr_close_observed";
  expect(listEvents(c.db, c.work.id).filter((event) => OUTCOMES.includes(event.kind))).toMatchObject([
    { kind, actor_id: BOARD_ACTOR_ID, origin: "board", payload: { pr_number: 1 } },
  ]);
  expect(c.github.merged).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
  if (state === "CLOSED" && child) {
    const blockingRoot = blockingRootOf(c.db, () => c.workspace);
    expect(blockingRoot(child)).toEqual({ task_id: c.work.id, pr_number: 1, kind: "pr_closed" });
    expect(nextSlotTask(c.db, undefined, undefined, undefined, undefined, undefined, blockingRoot)).toBeUndefined();
  }
});

it("external の PR を遅い走査が読む間に収束が閉じた観測を刻めば、遅い走査は記録を重ねない", async () => {
  const c = await prOnMovedProtected("external-close-overlapping-convergence", "external", { moved: false });
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, c.work, "after-push.txt", "unpublished\n");
  c.github.scriptClosedOutside(1);
  const window = awaitWindow();
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const result = await read(ref);
    await window.hold();
    return result;
  });

  const scan = c.landing.tick("outside_merge");
  await window.entered;
  try {
    await expect(convergeOn(c.landing, c.work.id)).resolves.toMatchObject({ kind: "failed", reason: "pull_request_closed" });
  } finally {
    window.open();
    await scan;
  }

  expect(boardEvents(c.db, c.work.id, "pr_close_observed")).toHaveLength(1);
});

it("external の PR を遅い走査が読む間に根が内容で着地を終えたら、走査が後から閉じた観測で塞がない", async () => {
  const c = await prOnMovedProtected("external-content-while-reading", "external", { moved: false });
  attachUnsettledChild(c.db, c.clock, c.work.id);
  await mergeOnGitHub(c.workspace, c.work.id);
  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), c.work.id);
  c.github.scriptClosedOutside(1);
  const window = awaitWindow();
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const result = await read(ref);
    await window.hold();
    return result;
  });

  const scan = c.landing.tick("outside_merge");
  await window.entered;
  try {
    await expect(convergeOn(c.landing, c.work.id)).resolves.toMatchObject({ kind: "nothing_to_land" });
  } finally {
    window.open();
    await scan;
  }

  expect(boardEvents(c.db, c.work.id, "landing_finished").map(({ payload }) => payload)).toMatchObject([{ basis: "content" }]);
  expect(rootPrOutcome(c.db, c.work.id)).toBeNull();
  expect(boardEvents(c.db, c.work.id, "decision_logged")).toEqual([]);
});

it("収束が external の PR の開いた head を読む間に遅い走査が close を刻めば、収束は古い head で push しない", async () => {
  const c = await prOnMovedProtected("external-close-before-push", "external", { moved: false });
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, c.work, "after-push.txt", "unpublished\n");
  const window = awaitWindow();
  const find = c.github.findPullRequestByHead.bind(c.github);
  vi.spyOn(c.github, "findPullRequestByHead").mockImplementationOnce(async (ref) => {
    const result = await find(ref);
    await window.hold();
    return result;
  });

  const converging = convergeOn(c.landing, c.work.id);
  await window.entered;
  try {
    c.github.scriptClosedOutside(1);
    await c.landing.tick("outside_merge");
    expect(rootPrOutcome(c.db, c.work.id)).toEqual({ state: "CLOSED", observed: true, prNumber: 1 });
  } finally {
    window.open();
  }

  await expect(converging).resolves.toMatchObject({ kind: "failed", reason: "pull_request_closed" });
  expect(c.github.pushes).toEqual([]);
  expect(forkHead(c.workspace, c.work.id)).toBe(c.pushed);
  expect(c.github.stateChecks.map(({ number }) => number)).toEqual([1, 1]);
  expect(promotionFailures(c.db, c.work.id)).toMatchObject([{ question_pr_promotion_pr_closed: 1 }]);
  expect(mergeQuestions(c.db)).toEqual([]);
});

// ADR 0482 決定4: 解き手は自分が立った conflict が残る間だけ生きる —— 外の push・merge・close を tick が観測すれば盤面の名義で cancel し、観測の種類を記録する
it.each([
  ["escalate", "外で merge された", "pr_merge_observed", (c: Conflicting) => c.github.scriptMergedOutside(1)],
  ["external", "外で close された", "pr_close_observed", (c: Conflicting) => c.github.scriptClosedOutside(1)],
  ["auto_if_ci_green", "head が外で動いた", "pr_head_moved", (c: Conflicting) => pushOutsideBoard(c.workspace, c.work.id)],
] as const)("%s の PR が%sと tick が読めば、pickup 待ちの解き手を盤面の名義で cancel して観測の種類を記録し、作業台へ倒さない", async (dial, _, observed, change) => {
  const c = await prOnMovedProtected(`resolver-observed-${observed}`, dial);
  conflictBeforeGreen(c);
  await c.landing.tick(dial === "auto_if_ci_green" ? "auto_merge" : "outside_merge");
  const [resolver] = c.resolvers();
  await change(c);

  await c.landing.tick("outside_merge");

  expect(getTask(c.db, resolver!.id)?.status).toBe("cancelled");
  expect(listEvents(c.db, resolver!.id).find(({ kind }) => kind === "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_observed: observed } });
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
});

it("走っている解き手は、外の merge を読んだ tick が watchdog にその session を止めさせ、止める手の中で盤面の名義で cancel する", async () => {
  const stopped: string[] = [];
  const stopSession: StopSession = (taskId, recordStop) => {
    stopped.push(taskId);
    recordStop();
    return undefined;
  };
  const c = await prOnMovedProtected("resolver-observed-running", "escalate", { stopSession });
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const resolver = pickupTask(c.db, c.resolvers()[0]!, "worker", c.clock.now())!;
  c.github.scriptMergedOutside(1);

  await c.landing.tick("outside_merge");

  expect(stopped).toEqual([resolver.id]);
  expect(getTask(c.db, resolver.id)?.status).toBe("cancelled");
  expect(listEvents(c.db, resolver.id).find(({ kind }) => kind === "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_observed: "pr_merge_observed" } });
});

it("external の外の merge を conflict の走査が先に見つけ、解き手を止められなければ、着地後も記録から止め直す", async () => {
  const stopped: string[] = [];
  const stopSession: StopSession = (taskId, recordStop) => {
    stopped.push(taskId);
    if (stopped.length === 1) return "already ending";
    recordStop();
    return undefined;
  };
  const c = await prOnMovedProtected("resolver-stop-after-external-landing", "external", { stopSession });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const resolver = pickupTask(c.db, c.resolvers()[0]!, "worker", c.clock.now())!;
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const result = await read(ref);
    await resolveAndMergeOutside(c);
    return result;
  });

  await c.landing.tick("outside_merge");
  expect(stopped).toEqual([resolver.id]);
  expect(getTask(c.db, resolver.id)?.status).toBe("in_progress");
  await expect(convergeOn(c.landing, c.work.id)).resolves.toMatchObject({ kind: "nothing_to_land" });
  expect(boardEvents(c.db, c.work.id, "landing_finished")).toHaveLength(1);

  const reads = c.github.stateChecks.length;
  const restarted = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, workspace: c.workspace, github: c.github, stopSession, resolveAuthority: () => profile("external") });
  await restarted.tick("outside_merge");

  expect(stopped).toEqual([resolver.id, resolver.id]);
  expect(getTask(c.db, resolver.id)?.status).toBe("cancelled");
  expect(listEvents(c.db, resolver.id).find(({ kind }) => kind === "task_cancelled")?.payload).toMatchObject({ resolver_observed: "pr_merge_observed" });
  expect(c.github.stateChecks).toHaveLength(reads);
});

// ADR 0482 決定4: pickup の直前の読み直し —— tick の観測を待つ間に解き手が走り出さない
it("pickup の直前の読み直しで PR が外で merge されていれば、解き手を盤面の名義で cancel して拾わせない", async () => {
  const c = await prOnMovedProtected("resolver-pickup-merged", "external");
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  c.github.scriptMergedOutside(1);

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(true);

  expect(listEvents(c.db, resolver!.id).find(({ kind }) => kind === "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_observed: "pr_merge_observed" } });
});

it("閉じた PR の根の解き手は、pickup の前に決着の記録で cancel し PR を読み直さない", async () => {
  const c = await prOnMovedProtected("resolver-pickup-recorded-close", "external");
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  appendEvent(c.db, { taskId: c.work.id, actorId: BOARD_ACTOR_ID, origin: "board", at: c.clock.now(), payload: { kind: "pr_close_observed", pr_number: 1 } });
  const reads = c.github.stateChecks.length;

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(true);

  expect(getTask(c.db, resolver!.id)?.status).toBe("cancelled");
  expect(c.github.stateChecks).toHaveLength(reads);
});

// ADR 0387 決定4 と Status 追記(2): 盤面自身の push を外の head と読まない —— 印がある間は判じず、読む間に最後に push した値が変われば判じない
it("pickup の直前の読み直しは、盤面の push の印がある間の新しい head を外の head と読まず、解き手を拾わせる", async () => {
  const c = await prOnMovedProtected("resolver-pickup-own-push-marked", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  const release = c.landing.takeInFlightMark(c.work.id)!;
  await pushOutsideBoard(c.workspace, c.work.id);

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(false);

  release();
  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
});

it("pickup の直前の読み直しは、読む間に盤面が push して記録した head の前の head を外の head と読まない", async () => {
  const c = await prOnMovedProtected("resolver-pickup-own-push-recorded", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    // 読んだ後・判じる前に、盤面の push が届いて記録された
    const sha = await pushOutsideBoard(c.workspace, c.work.id);
    appendEvent(c.db, { taskId: c.work.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_branch_pushed", pr_number: 1, sha }, at: c.clock.now() });
    return state;
  });

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(false);

  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
});

/** 盤面が push して記録した直後に、GitHub がまだその push の置き換えた head を返す(ADR 0387 の Status 追記(#3551))。 */
async function readReplacedHead(c: Conflicting) {
  const sha = await pushOutsideBoard(c.workspace, c.work.id);
  appendEvent(c.db, { taskId: c.work.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_branch_pushed", pr_number: 1, sha, replaced_head: c.pushed }, at: c.clock.now() });
  c.github.scriptHead(1, c.pushed);
}

// ADR 0482 決定5 / ADR 0503 決定2: 外の merge・close か、head が外で動いて conflict が無くなったときに、作業台の question は観測で閉じて専有が解ける
it.each([
  ["外で merge されたと読めば、作業台の question を観測で閉じる", (c: Conflicting) => c.github.scriptMergedOutside(1), "closed", "merged"],
  ["外で閉じられたと読めば、作業台の question を観測で閉じる", (c: Conflicting) => c.github.scriptClosedOutside(1), "closed", "pr-closed"],
  ["外で動いた head を MERGEABLE と読めば、作業台の question を観測で閉じる", async (c: Conflicting) => {
    await pushOutsideBoard(c.workspace, c.work.id);
    c.github.scriptMergeable(1, "MERGEABLE");
  }, "closed", "moved-clean"],
  ["外で動いた head がまだ CONFLICTING なら、作業台の question を残す", (c: Conflicting) => pushOutsideBoard(c.workspace, c.work.id), "open", "moved-conflicting"],
  ["盤面の push が置き換えた head を MERGEABLE と読めば、作業台の question を残す", async (c: Conflicting) => {
    await readReplacedHead(c);
    c.github.scriptMergeable(1, "MERGEABLE");
  }, "open", "replaced-clean"],
] as const)("作業台へ倒れた external の PR が%s", async (_, change, expected, slug) => {
  const c = await prOnMovedProtected(`resolver-mark-${slug}`, "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  expect(promotionFailures(c.db, c.work.id).filter(({ status }) => status === "todo")).toHaveLength(1);
  expect(nextCatchUpReceiver(c.db, c.work.id, "refs/remotes/origin/main")).toBe("workbench");
  const [question] = promotionFailures(c.db, c.work.id);
  if (slug === "merged") {
    const read = c.github.getPullRequestState.bind(c.github);
    vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
      const result = await read(ref);
      await change(c);
      return result;
    });
  } else await change(c);

  await c.landing.tick("outside_merge");

  const open = promotionFailures(c.db, c.work.id).filter(({ status }) => status === "todo");
  expect(open).toHaveLength(expected === "open" ? 1 : 0);
  expect(settledByObservation(c.db, getTask(c.db, question!.id)!)).toBe(expected === "open" ? null : "conflict_settled_outside_observed");
  expect(nextCatchUpReceiver(c.db, c.work.id, "refs/remotes/origin/main")).toBe(expected === "open" ? "workbench" : "resolver");
  expect(listEvents(c.db, c.work.id).filter(({ kind }) => OUTCOMES.includes(kind)).map(({ kind }) => kind)).toEqual(slug === "merged" ? ["pr_merge_observed"] : slug === "pr-closed" ? ["pr_close_observed"] : []);
});

/** 人間が外で解く: PR の head に GitHub の保護ブランチを merge して自分の解決で push し(外の push)、GitHub で merge する。 */
async function resolveAndMergeOutside(c: Conflicting) {
  const clone = await tempDir("tidepool-outside-resolution-");
  git(clone, "clone", "--quiet", "--branch", c.target, c.workspace.head_repo!, ".");
  git(clone, "fetch", "--quiet", c.workspace.repo!, "main");
  expect(() => git(clone, "merge", "--quiet", "FETCH_HEAD")).toThrow();
  writeFileSync(join(clone, "feature.txt"), "resolved by the human\n");
  git(clone, "commit", "--quiet", "-am", "resolve on GitHub");
  git(clone, "push", "--quiet", "origin", c.target);
  await mergeOnGitHub(c.workspace, c.work.id);
  c.github.scriptMergedOutside(1);
}

// ADR 0482 決定4: 外の merge で着地が決着した後に task/<root> に残った解き手の解決は運ばない(spec の確かめる点: 積み残しの読みが拾うか)
it.each([
  ["external", "収束が PR を読む"],
  ["escalate", "収束が PR を読む"],
  // tick の走査が merge question を観測で閉じて根に決着を刻んだ後の収束は、PR を読まずに記録から merge 済みと読む
  ["escalate", "tick が先に決着を刻む"],
] as const)("%s の PR を人間が外で解いて merge した後(%s)、task/<root> に帰った解き手の解決は積み残しとして運ばれず、着地が終わる", async (dial, order) => {
  const c = await prOnMovedProtected(`resolution-left-after-outside-merge-${dial}-${order === "収束が PR を読む" ? "converge" : "tick"}`, dial);
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  await completeResolver(c.db, c.clock, c.workspace, resolver!, (checkout) => writeFileSync(join(checkout, "feature.txt"), "protected version\ntask version\n"));
  await resolveAndMergeOutside(c);
  if (order === "tick が先に決着を刻む") await c.landing.tick("outside_merge");

  expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "nothing_to_land" });

  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(c.github.pushes).toHaveLength(0);
  expect(listEvents(c.db, c.work.id).find(({ kind }) => kind === "landing_finished")?.payload).toMatchObject({ basis: "merge" });
  expect(boardEvents(c.db, c.work.id, "pr_merge_observed")).toHaveLength(1);
});

// ADR 0482 決定4: 外の head の PR には解き手を立てない —— 区切りに立った解き手が追いつきを撃たせる回も、外の head の PR では退く
it("外の push で解き手が cancel された PR は、次の収束が解き手を立て直さず、作業台も question も開かず push もしない", async () => {
  const c = await prOnMovedProtected("resolver-not-reraised-on-outside-head", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  await pushOutsideBoard(c.workspace, c.work.id);
  await c.landing.tick("outside_merge");
  const asked = mergeQuestions(c.db);

  await c.landing.converge();

  expect(c.resolvers().map(({ status }) => status)).toEqual(["cancelled"]);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual(asked);
  expect(c.github.pushes).toEqual([]);
});

// ADR 0482 決定4: pickup の直前の読み直しは fail-closed —— 確かめられなければ拾わず、解き手は次の pickup か tick を待つ
it("pickup の直前の読み直しで PR の状態が読めなければ、解き手を拾わせず cancel もしない", async () => {
  const c = await prOnMovedProtected("resolver-pickup-unreadable", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  c.github.scriptStateReadFailure(1, new Error("GitHub is unreachable"));

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(true);

  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
});

it("pickup の直前の読み直しが根の記録と宣言の食い違いに当たれば、tick と同じく根を question で止め、解き手を拾わせない", async () => {
  const c = await prOnMovedProtected("resolver-pickup-repo-mismatch", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  c.github.scriptStateReadFailure(1, new DeclaredRepoMismatchError("the root's recorded repo differs from the declaration"));

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(true);

  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
  expect(promotionFailures(c.db, c.work.id).map(({ question_pr_promotion_repo_mismatch }) => question_pr_promotion_repo_mismatch)).toEqual([1]);
});

it("根に盤面の印が付いている間に食い違いへ当たった読み直しは、question を立てずに解き手を拾わせない", async () => {
  const c = await prOnMovedProtected("resolver-pickup-repo-mismatch-marked", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  c.github.scriptStateReadFailure(1, new DeclaredRepoMismatchError("the root's recorded repo differs from the declaration"));
  const release = c.landing.takeInFlightMark(c.work.id)!;

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(true);

  release();
  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
});

const REGISTRY_STOP = () => new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" });
const BUG = () => new TypeError("a board bug");

/** The failures resolving the owner's workspace can meet, where the resolver's re-read judges its pair and again where it reads the PR. */
const RESOLVE_FAILURES = [
  ["drift", () => new UnknownWorkspaceError("tidepool")],
  ["registry の止まり", REGISTRY_STOP],
  ["型の無い失敗", BUG],
] as const;

/** The failures reading a PR's state can meet, besides the repo mismatch that stops the root. */
const STATE_READ_FAILURES = [
  ...RESOLVE_FAILURES,
  ["宣言が覚えた repo と違う失敗", () => new WorkspaceRepoMismatchError("workspace tidepool remembers another repo.")],
  ["宣言と実態のずれ", () => new RemoteRepositoryMismatchError("the registered checkout path changed")],
  ["gh の版の不一致", () => new GhVersionError("gh version mismatch")],
] as const;

it.each(STATE_READ_FAILURES)("pickup の直前の読み直しが%sで落ちれば、理由に依らず解き手を拾わせず、question も Quarantine も立てない", async (_family, failure) => {
  const c = await prOnMovedProtected("resolver-pickup-reread-fails", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  c.github.scriptStateReadFailure(1, failure());
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(true);

  expect(logged).toHaveBeenCalledWith(expect.stringContaining(`resolver ${resolver!.id} waits for a later pickup`), expect.any(Error));
  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(openQuarantineQuestions(c.db, "workspace").size).toBe(0);
});

// The first resolve only judges whether the pair is still carried; the re-read resolves the name again
it.each(RESOLVE_FAILURES)("組が導かれるかを判じる所だけで workspace の解決が%sで落ちれば、判じずに PR の読み直しへ進み、外の変化が無い解き手は拾わせる", async (_family, failure) => {
  let failing: (() => Error) | undefined;
  const c = await prOnMovedProtected("resolver-pickup-unjudged", "escalate", {
    resolveWorkspace: (workspace) => {
      const thrown = failing?.();
      failing = undefined;
      if (thrown) throw thrown;
      return workspace;
    },
  });
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  const reads = c.github.stateChecks.length;
  failing = failure;

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(false);

  expect(c.github.stateChecks).toHaveLength(reads + 1);
  expect(openQuarantineQuestions(c.db, "workspace").size).toBe(0);
});

const SCANNED = ["escalate", "external"] as const;

// ADR 0229 決定3. The outside-change scan and the scan of the PR's own surface each read the state
it.each(SCANNED.flatMap((merge) => STATE_READ_FAILURES.map(([family, failure]) => [merge, family, failure] as const)))("%s の PR の状態の読みが%sで落ちた回は、log にも question にも出さずに次の tick を待つ", async (merge, _family, failure) => {
  const c = await prOnMovedProtected("scan-state-unread", merge);
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  const reads = c.github.stateChecks.length;
  c.github.scriptStateReadFailure(1, failure());
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await c.landing.tick("outside_merge");

  expect(c.github.stateChecks).toHaveLength(reads + 2);
  expect(logged).not.toHaveBeenCalled();
  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(openQuarantineQuestions(c.db, "workspace").size).toBe(0);
});

// ADR 0378 決定8. The entrance compares the declaration itself, before the state is read
it.each(SCANNED)("%s の PR の workspace の宣言が覚えた repo と違う間、どちらの走査も PR を読まず、log に出さず、workspace の Quarantine のほかに question を足さない", async (merge) => {
  let repo: string | undefined;
  const c = await prOnMovedProtected("scan-remembered-mismatch", merge, { resolveWorkspace: (workspace) => (repo ? { ...workspace, repo } : workspace) });
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  const reads = c.github.stateChecks.length;
  const questions = () => listBoard(c.db).filter(({ type }) => type === "question").map(({ id }) => id);
  const before = questions();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  repo = "https://github.com/other/project.git";

  await c.landing.tick("outside_merge");
  await c.landing.tick("outside_merge");

  expect(logged.mock.calls).toEqual([]);
  expect(c.github.stateChecks).toHaveLength(reads);
  const quarantine = openQuarantineQuestion(c.db, "workspace", c.workspace.name);
  expect(getTask(c.db, quarantine!.id)?.purpose).toContain("was registered for repo");
  expect(questions().filter((id) => !before.includes(id))).toEqual([quarantine!.id]);
  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
});

// ADR 0229 決定1. A name that does not resolve (drift) stops its workspace: landing-3.test.ts
it.each(SCANNED.flatMap((merge) => ([
  ["registry の止まり", REGISTRY_STOP, 0], // ADR 0549 決定3
  ["型の無い失敗", BUG, 1],
] as const).map((failure) => [merge, ...failure] as const)))("%s の PR の workspace の解決が%sで落ちた回は、どちらの走査も question を足さずに次の tick を待ち、log には question の無い失敗だけを出す", async (merge, _family, failure, logs) => {
  let failing: (() => Error) | undefined;
  const c = await prOnMovedProtected("scan-unresolved", merge, {
    resolveWorkspace: (workspace) => {
      if (failing) throw failing();
      return workspace;
    },
  });
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const reads = c.github.stateChecks.length;
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  failing = failure;

  await c.landing.tick("outside_merge");

  expect(logged.mock.calls).toEqual(logs === 0 ? [] : [
    [expect.stringContaining("outside-change scan of PR #1 "), expect.any(Error)],
    [expect.stringContaining(merge === "escalate" ? "outside-merge scan of PR #1 " : "conflict scan of external PR #1 "), expect.any(Error)],
  ]);
  expect(c.github.stateChecks).toHaveLength(reads);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
});

// ADR 0502 決定2・3: 収束で読んだ決着は、dial に依らず根に刻み、次の回は記録で読む
it.each(["MERGED", "CLOSED"] as const)("external の PR を収束が %s と読んだら、authority profile を読まずに決着を記録する", async (state) => {
  const authority = vi.fn(unresolvable);
  const c = await prOnMovedProtected(`external-unreadable-${state}`, "external", { moved: false, authority });
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, c.work, "after-push.txt", "unpublished\n");
  if (state === "MERGED") {
    await mergeOnGitHub(c.workspace, c.work.id);
    c.github.scriptMergedOutside(1);
  } else c.github.scriptClosedOutside(1);

  await convergeOn(c.landing, c.work.id);

  const closed = { kind: "pr_close_observed", pr_number: 1 };
  const merged = { kind: "pr_merge_observed", pr_number: 1, head: c.pushed };
  expect(listEvents(c.db, c.work.id).filter(({ kind }) => OUTCOMES.includes(kind))).toMatchObject([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: state === "MERGED" ? merged : closed },
  ]);
  expect(rootPrOutcome(c.db, c.work.id)).toMatchObject({ state, observed: true, prNumber: 1 });
  expect(authority).not.toHaveBeenCalled();
  expect(openQuarantineQuestions(c.db, "agent").size).toBe(0);
  expect(mergedPr(c.db, c.work.id)).toBe(state === "MERGED" ? 1 : null);
  if (state === "MERGED") {
    expect(listEvents(c.db, c.work.id).find(({ kind }) => kind === "landing_finished")?.payload).toEqual({
      kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: c.pushed,
    });
  }

  expect(await convergeOn(c.landing, c.work.id)).toBeUndefined();
  expect(c.github.stateChecks.map(({ number }) => number)).toEqual([1]);
  expect(c.github.pushes).toEqual([]);
  expect(c.github.merged).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual([]);
});

// ADR 0500 決定3・4・8: 最後に push した head の後に根へ帰った修理は自分で根になって運び、根の解き手は根にならず、その解決は運ばない
it("最後に push した head の後に修理と解き手の解決が根へ帰った後に PR が外で merge されれば、根は失敗 question を立てずに着地を終え、修理は自分で根になり、解き手は根にならない", async () => {
  const c = await prOnMovedProtected("repair-and-resolution-after-outside-merge", "escalate");
  const repair = await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.work.id);
  tearDownRepair(c.db, c.clock, c.workspace, repair);
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  await completeResolver(c.db, c.clock, c.workspace, resolver!, (checkout) => writeFileSync(join(checkout, "feature.txt"), "protected version\ntask version\n"));
  await resolveAndMergeOutside(c);

  const verdicts = await c.landing.converge();

  expect(verdicts.map(({ taskId }) => taskId)).toEqual([c.work.id, repair.id]);
  expect(verdicts[0]!.verdict).toMatchObject({ kind: "nothing_to_land" });
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(c.github.requests.map(({ branch }) => branch)).not.toContain(`task/${resolver!.id}`);
});

// ADR 0482 決定5: 外の観測が閉じるのは作業台の question だけ —— 同じ根に開いている食い違いの question(ADR 0399 決定5)は閉じず、数え直しの起点にもしない
it("作業台へ倒れた根に食い違いの question も開いていれば、外の merge の観測は作業台の question だけを閉じる", async () => {
  const c = await prOnMovedProtected("resolver-mark-with-repo-mismatch", "external", { assigneeDeps: { agentRegistered: () => false } });
  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");
  const [workbench] = promotionFailures(c.db, c.work.id);
  c.github.scriptStateReadFailure(1, new DeclaredRepoMismatchError("the root's recorded repo differs from the declaration"));
  await c.landing.tick("outside_merge");
  const mismatch = promotionFailures(c.db, c.work.id).find(({ question_pr_promotion_repo_mismatch }) => question_pr_promotion_repo_mismatch === 1);
  expect(mismatch).toBeDefined();
  c.github.scriptStateReadFailure(1, undefined as unknown as Error);
  c.github.scriptMergedOutside(1);

  await c.landing.tick("outside_merge");

  expect(getTask(c.db, workbench!.id)?.status).toBe("done");
  expect(getTask(c.db, mismatch!.id)?.status).toBe("todo");
  expect(settledByObservation(c.db, getTask(c.db, workbench!.id)!)).toBe("conflict_settled_outside_observed");
});

it("external の merge を観測した根は、保護ブランチの写しを読めるようになった次の確かめ直しで着地を終える", async () => {
  const c = await prOnMovedProtected("external-merged-recovers", "external", { moved: false });
  await mergeOnGitHub(c.workspace, c.work.id);
  c.github.scriptMergedOutside(1);
  await c.landing.tick("outside_merge");
  const repo = c.workspace.repo!;
  renameSync(repo, `${repo}.away`);
  try {
    expect(await convergeOn(c.landing, c.work.id)).toMatchObject({ kind: "failed" });
    expect(boardEvents(c.db, c.work.id, "landing_finished")).toEqual([]);
  } finally {
    renameSync(`${repo}.away`, repo);
  }

  await recheckFor(c, 1);

  expect(boardEvents(c.db, c.work.id, "pr_merge_observed")).toHaveLength(1);
  expect(boardEvents(c.db, c.work.id, "landing_finished").map(({ payload }) => payload)).toEqual([
    { kind: "landing_finished", pr_number: 1, basis: "merge", landed_tip: c.pushed },
  ]);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
  expect(c.github.stateChecks.map(({ number }) => number)).toEqual([1]);
});

it("push が置き換えた head を pickup 前に読んでも根の解き手を残す", async () => {
  const c = await prOnMovedProtected("resolver-delayed-head", "escalate");
  conflictBeforeGreen(c);
  await c.landing.tick("outside_merge");
  const [resolver] = c.resolvers();
  await readReplacedHead(c);

  expect(await c.landing.cancelResolverBeforePickup(resolver!)).toBe(false);
  expect(getTask(c.db, resolver!.id)?.status).toBe("todo");
});
