import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AssigneeDeps } from "../src/assignee.js";
import { listEvents } from "../src/events.js";
import { createLanding, lastPushedHead, registerPrPromotionFailureQuestion } from "../src/landing.js";
import type { MergeDial } from "../src/registry.js";
import { completeTask, getTask, recordPrOpened, resolverMarkOf } from "../src/tasks.js";
import { workbenchPath } from "../src/workbench.js";
import { FakeGitHubClient } from "./fakes.js";
import { checkoutTaskBranch, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, headRepoRecord, makeLandingWorkspace, WORK_COMPLETION } from "./harness.js";
import {
  answerMergeQuestion,
  answerPromotion,
  CONFLICT,
  completeResolver,
  convergeOn,
  finish,
  forkHead,
  landingWork,
  mergeQuestions,
  openBoard,
  profile,
  promotionFailures,
  pushOutsideBoard,
  queueAutoMerge,
  recordPushedHeadRepo,
  resolversOf,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0482 決定9: GitHub が保護ブランチとの conflict と言う開いている PR は、tick が `mergeable` を読んで追いつきを撃つ

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 盤面が push して PR #1 を開いた done の根。その後 GitHub の保護ブランチが外で進む(`moved`)—— `conflict` なら根と同じ file を変える。
 *  盤面の保護ブランチの写しは fetch しない(追いつきの前に盤面が読み直す)。`converged` は収束の回を数える(回の始めの `pickupIdle`)。 */
async function prOnMovedProtected(
  name: string,
  merge: MergeDial,
  { conflict = true, moved = true, assigneeDeps }: { conflict?: boolean; moved?: boolean; assigneeDeps?: AssigneeDeps } = {},
) {
  const { workspace, publish } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const workbenchBase = await tempDir("tidepool-task-checkouts-");
  let converged = 0;
  const pickupIdle = async () => void converged++;
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, workspacesDir: workbenchBase, assigneeDeps, pickupIdle, resolveAuthority: () => profile(merge) });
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
  return { workspace, publish, db, clock, github, landing, work: getTask(db, work.id)!, target, pushed, resolvers, pushes, workbench, converged: () => converged };
}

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

it("MERGEABLE の PR には追いつきを撃たず、今どおり merge する", async () => {
  const c = await prOnMovedProtected("conflicting-queue-mergeable", "auto_if_ci_green");

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toEqual([]);
  expect(c.github.pushes).toEqual([]);
  expect(c.github.mergedHeads).toEqual([c.pushed]);
});

// `escalate` の PR は開いている merge question の読みで conflict を知る —— 人間が答える前に解き手が解いておく
it("merge question の開いている escalate の PR は、UNKNOWN の回は何もせず、次の回に CONFLICTING と読めば解き手が立ち、question を足さない", async () => {
  const c = await prOnMovedProtected("conflicting-escalate", "escalate");
  const asked = mergeQuestions(c.db);
  c.github.scriptMergeable(1, "UNKNOWN");

  await c.landing.tick("outside_merge");
  expect(c.resolvers()).toEqual([]);

  c.github.scriptMergeable(1, "CONFLICTING");
  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toHaveLength(1);
  expect(mergeQuestions(c.db)).toEqual(asked);
  expect(c.github.merged).toEqual([]);
});

// ADR 0482 決定9: `external` の PR の head に何を載せるかは盤面の仕事 —— conflict を解いて push するが、決着は記録しない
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

it("external の PR が外で merge・close されても、conflict の読みは着地の記録に何も書かない", async () => {
  const c = await prOnMovedProtected("conflicting-external-merged", "external");
  c.github.scriptMergeable(1, "CONFLICTING");
  c.github.scriptMergedOutside(1);

  await c.landing.tick("outside_merge");

  expect(listEvents(c.db, c.work.id).filter(({ kind }) => OUTCOMES.includes(kind))).toEqual([]);
  expect(c.resolvers()).toEqual([]);
});

it("conflict と読んだ external の PR が収束の読みまでに外で merge されても、収束は決着を記録せず push もしない", async () => {
  const c = await prOnMovedProtected("conflicting-external-merged-between", "external", { conflict: false });
  c.github.scriptMergeable(1, "CONFLICTING");
  const read = c.github.getPullRequestState.bind(c.github);
  vi.spyOn(c.github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    c.github.scriptMergedOutside(1);
    return state;
  });

  await c.landing.tick("outside_merge");

  expect(listEvents(c.db, c.work.id).filter(({ kind }) => OUTCOMES.includes(kind))).toEqual([]);
  expect(forkHead(c.workspace, c.work.id)).toBe(c.pushed);
});

// ADR 0482 決定9: merge の失敗も追いつきを試す。変わるものが無いときの hold の question は landing-2.test.ts が持つ
it("merge に失敗した PR は、GitHub の保護ブランチが head に無く追いつきが clean なら、question を立てずに盤面が push する", async () => {
  const c = await prOnMovedProtected("merge-fails-clean-catch-up", "auto_if_ci_green", { conflict: false });
  c.github.scriptMergeFailure(1, new Error("Head branch is out of date"));

  await c.landing.tick("auto_merge");

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "rev-parse", `${head}^1`)).toBe(c.pushed);
  expect(lastPushedHead(c.db, c.work.id)).toBe(head);
  expect(mergeQuestions(c.db)).toEqual([]);
});

it("merge に失敗した PR は、追いつきが conflict すれば解き手が立ち、hold の question を立てない", async () => {
  const c = await prOnMovedProtected("merge-fails-conflicting-catch-up", "auto_if_ci_green");
  c.github.scriptMergeFailure(1, new Error(CONFLICT));

  await c.landing.tick("auto_merge");

  expect(c.resolvers()).toHaveLength(1);
  expect(mergeQuestions(c.db)).toEqual([]);
  expect(forkHead(c.workspace, c.work.id)).toBe(c.pushed);
});

it("ある PR が conflict しても、同じ tick で後ろの PR は merge される", async () => {
  const c = await prOnMovedProtected("conflicting-does-not-delay", "auto_if_ci_green");
  c.github.scriptMergeable(1, "CONFLICTING");
  queueAutoMerge(c.db, c.clock, 2, { workspace: c.workspace, github: c.github });

  await c.landing.tick("auto_merge");

  expect(c.github.merged.map(({ number }) => number)).toEqual([2]);
  expect(c.resolvers()).toHaveLength(1);
});

it("CONFLICTING の読みが続いても、追いつきが何も変えなければ盤面は push し直さない", async () => {
  const c = await prOnMovedProtected("conflicting-nothing-changes", "escalate", { conflict: false });
  c.github.scriptMergeable(1, "CONFLICTING");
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
  c.github.scriptMergeable(1, "CONFLICTING");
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

// ADR 0482 決定5: 区切りは conflict の無い head を push するまで —— 解き手の解決の push の前にも追いつきを撃ち、conflict し直せば同じ区切りの2本目
it("解き手の作業中に保護ブランチが conflict し直すと、解決の push の前の追いつきが同じ区切りの2本目の解き手を立て、3本目が要れば作業台に倒れる", async () => {
  const c = await prOnMovedProtected("conflicting-second-in-period", "escalate");
  c.github.scriptMergeable(1, "CONFLICTING");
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
    throw new Error("Base branch was modified. Review and try the merge again.");
  });

  await c.landing.tick("auto_merge");

  const head = forkHead(c.workspace, c.work.id);
  expect(git(c.workspace.path, "rev-parse", `${head}^1`)).toBe(c.pushed);
  expect(mergeQuestions(c.db)).toEqual([]);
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

// 作業台に倒れた根は人間の retry を待つ —— tick ごとに収束を回さない
it("昇格の失敗の question が開いている根の PR は、CONFLICTING と読んでも追いつきへ渡さず、収束を回さない", async () => {
  const c = await prOnMovedProtected("conflicting-with-open-failure", "auto_if_ci_green");
  registerPrPromotionFailureQuestion(c.db, c.work, "push failed", c.clock.now());
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("auto_merge");

  expect(c.converged()).toBe(0);
  expect(c.resolvers()).toEqual([]);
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
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toEqual([]);
  expect(mergeQuestions(c.db)).toEqual(asked);
  expect(c.github.pushes).toEqual([]);
});

it("base が保護ブランチでない PR は、CONFLICTING と読んでも走査が追いつきへ渡さない", async () => {
  const c = await prOnMovedProtected("conflicting-retargeted", "escalate");
  c.github.scriptPullRequestBase(1, "release");
  c.github.scriptMergeable(1, "CONFLICTING");

  await c.landing.tick("outside_merge");

  expect(c.resolvers()).toEqual([]);
  expect(c.converged()).toBe(0);
});

it("外で merge された external の PR は、次の走査から読まない", async () => {
  const c = await prOnMovedProtected("external-settled-not-reread", "external");
  c.github.scriptMergedOutside(1);

  await c.landing.tick("outside_merge");
  await c.landing.tick("outside_merge");

  expect(c.github.stateChecks.map(({ number }) => number)).toEqual([1]);
});
