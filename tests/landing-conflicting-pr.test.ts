import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { listEvents } from "../src/events.js";
import { createLanding, lastPushedHead } from "../src/landing.js";
import type { MergeDial } from "../src/registry.js";
import { getTask, listChildren, recordPrOpened, resolverMarkOf } from "../src/tasks.js";
import { recordTaskCheckoutTip, refusedEntries, releaseWorkspace } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import { checkoutTaskBranch, commitWork, completeAtGate, GIT_FIXTURE_TEST_TIMEOUT, git, headRepoRecord, makeLandingWorkspace, prepareAtPickup } from "./harness.js";
import { answerMergeQuestion, CONFLICT, convergeOn, finish, forkHead, landingWork, mergeQuestions, openBoard, profile, queueAutoMerge, recordPushedHeadRepo } from "./landing-fixture.js";

// ADR 0482 決定9: GitHub が保護ブランチとの conflict と言う開いている PR は、tick が `mergeable` を読んで追いつきを撃つ

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 盤面が push して PR #1 を開いた done の根。その後 GitHub の保護ブランチが外で進む —— `conflict` なら根と同じ file を変える。盤面の
 *  保護ブランチの写しは fetch しない(追いつきの前に盤面が読み直す)。 */
async function prOnMovedProtected(name: string, merge: MergeDial, { conflict = true } = {}) {
  const { workspace, publish } = await makeLandingWorkspace(name);
  const { db, clock } = await openBoard();
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile(merge) });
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
  publish(conflict ? "feature.txt" : "other.txt", "protected version\n", "move main on GitHub");
  const resolvers = () => listChildren(db, work.id).filter(({ id }) => resolverMarkOf(db, id) !== undefined);
  return { workspace, db, clock, github, landing, work: getTask(db, work.id)!, target, pushed, resolvers };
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

// ADR 0482 決定9: merge の失敗も追いつきを試す。変わるものが無いときの hold の question は landing-outside-head.test.ts が持つ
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
  const place = await prepareAtPickup(c.db, c.workspace, resolver!);
  writeFileSync(join(place.path, "feature.txt"), "protected version\ntask version\n");
  git(place.path, "add", "-A");
  git(place.path, "commit", "--quiet", "--no-edit");
  const judged = recordTaskCheckoutTip(c.db, place, resolver!.id, c.clock.now(), (tip) => refusedEntries(c.db, c.workspace, getTask(c.db, resolver!.id)!, () => c.clock.now(), tip));
  const done = completeAtGate(c.db, resolver!, judged.judged!.tip, c.clock.now());
  releaseWorkspace(c.db, place, done, c.clock.now(), true, undefined, undefined, true);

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
