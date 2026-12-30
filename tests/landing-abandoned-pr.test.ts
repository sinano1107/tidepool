import { expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent, listEvents } from "../src/events.js";
import { RemoteSideError } from "../src/github-auth.js";
import { createLanding, landingState, lastPushedHead, prRootIdsWithUnpushedContentInWorkspace, registerPrPromotionFailureQuestion, settledByObservation, yetToLand } from "../src/landing.js";
import type { MergeDial } from "../src/registry.js";
import { cancelTaskDirectly, getTask, listChildren, registerResolver, registerTask, settleQuestionAsObserved } from "../src/tasks.js";
import { quarantineWorkspace, UnknownWorkspaceError, type WorkspaceConfig } from "../src/workspace.js";
import { awaitWindow, type FakeGitHubClient, heldInPrepareMerge, holdAfterMerge } from "./fakes.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace } from "./harness.js";
import {
  answerAcrossScan,
  answerHoldOnPr,
  answerLocalMerge,
  answerMergeQuestion,
  answerPromotion,
  askedMergeQuestions,
  boardEvents,
  catchUpConflictRoot,
  commitThroughTaskCheckout,
  convergeOn,
  droppedRepair,
  finish,
  landingWork,
  landLocally,
  mergeOutside,
  mergeQuestions,
  openBoard,
  openLocalMergeQuestions,
  openPrMergeQuestion,
  openPromotionQuestions,
  openPushedPr,
  profile,
  pushedRoot,
  pushOutsideBoard,
  recordPushedHeadRepo,
  settleRepairNotMergedBack,
  tearDownRepair,
  unresolvable,
} from "./landing-fixture.js";
import { tookIn } from "./workbench-fixture.js";

// ADR 0225 の Status 追記(#5635): PR のある根の昇格の断念は、盤面が自分からは push も merge もしないことである。
// 断念した根の PR の行き先と、断念の始まりと終わりと、断念が同じ根の他の昇格失敗の question を閉じること(#5659 —— PR の無い根と、閉じた後の問い直しも)は
// ここで述べる(ADR 0107)。PR を持たない根の断念そのものと、内容の変化で問い直すことそのものは landing-4.test.ts、
// 走らせ直しの順番や conflict の解き手との重なりは landing-conflicting-pr.test.ts が持つ。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Scene = Awaited<ReturnType<typeof queuedPr>>;
type Answering = Pick<Scene, "db" | "clock" | "landing" | "work"> & { workspace: WorkspaceConfig };

/** PR #1 を開いた完了した根 —— 既定の dial なら無人 merge のキューで待つ。CI は緑。 */
async function queuedPr(name: string, merge: MergeDial = "auto_if_ci_green") {
  const pr = await openPushedPr(name, merge);
  git(pr.workspace.path, "checkout", "main");
  return { ...pr, work: finish(pr.db, pr.clock, pr.work) };
}

/** 根に修理 `file` が届き、収束の push が落ちて昇格失敗の question が立つ。`arrives` なら、失敗と報告された push が GitHub に届いている —— 内容は PR に載っている。 */
async function failToPush({ db, clock, workspace, github, landing, work }: Scene, { file = "repair.txt", arrives = false } = {}) {
  await commitThroughTaskCheckout(db, clock, workspace, work, file, "fixed\n");
  if (arrives) github.scriptPushFailure(new Error("push rejected"));
  else vi.spyOn(github, "preparePush").mockRejectedValueOnce(new Error("the token was refused"));
  await landing.converge();
  github.scriptPushFailure(null);
}

/** 今の tip を問う昇格失敗の question を手で立てる。 */
const askPromotion = ({ db, clock, workspace, work }: Omit<Answering, "landing">) =>
  registerPrPromotionFailureQuestion(db, work, "push failed", clock.now(), undefined, git(workspace.path, "rev-parse", `task/${work.id}`));

const answerOpen = ({ db, clock, landing, workspace, work }: Answering, answer: "retry" | "abandon promotion") =>
  answerPromotion(db, clock, landing, workspace, openPromotionQuestions(db, work.id)[0]!, answer);

const LEFT_AS_IT_IS = "the board neither pushes to the PR nor merges it on its own. If the PR lacks any of the task's finished work, " +
  "the board refuses `merge` too, and the PR can be merged only on GitHub.";

/** 開いている merge question の理由と推奨。 */
const asked = ({ db }: Pick<Scene, "db">) =>
  askedMergeQuestions(db).map((q) => [q.question_pr_merge_reason, q.question_items?.[0]?.recommendation]);

it.each<[string, (pr: Scene) => Promise<unknown>]>([
  ["収束の失敗で立ち、内容が PR に載っている question", (pr) => failToPush(pr, { arrives: true })],
  ["収束の失敗で立ち、内容が PR に載っていない question", (pr) => failToPush(pr)],
  ["内容の変化で問い直した question", async (pr) => {
    await failToPush(pr);
    await answerOpen(pr, "abandon promotion");
    await commitThroughTaskCheckout(pr.db, pr.clock, pr.workspace, pr.work, "second.txt", "fixed\n");
    await pr.landing.converge();
    expect(openPromotionQuestions(pr.db, pr.work.id).map(({ title }) => title)).toEqual(["PR promotion re-asked: ship"]);
  }],
])("%sに断念と答えた根の PR は、CI が緑でも無人で merge されず、推奨 hold の merge question が1枚立つ", async (_, ask) => {
  const pr = await queuedPr("abandoned-green");
  await ask(pr);
  await answerOpen(pr, "abandon promotion");

  await pr.landing.tick("auto_merge");
  await pr.landing.tick("auto_merge");
  await pr.landing.converge();

  expect(pr.github.merged).toEqual([]);
  expect(asked(pr)).toEqual([["promotion_abandoned", "hold"]]);
  expect(mergeQuestions(pr.db)[0]!.purpose).toBe(
    `"ship"'s PR #1 was queued for auto_if_ci_green auto-merge, but promotion of the task was abandoned: ${LEFT_AS_IT_IS} Merge it, or hold?`,
  );
  expect(openPromotionQuestions(pr.db, pr.work.id)).toEqual([]);
});

const RED = { name: "test", verdict: "FAILURE", runId: "101", jobId: "9001" };
const BASE = "b".repeat(40);
const advanceProtectedBranch = ({ publish }: Scene) => publish("direct.txt", "advanced\n", "commit on main");

it.each<[string, (pr: Scene) => unknown, string]>([
  ["CI が実行中", ({ github }) => github.scriptCiStatus("pending"), "promotion_abandoned"],
  ["check がまだ報告されていない", ({ github }) => github.scriptCiStatus("unreported"), "promotion_abandoned"],
  ["CI が赤", ({ github }) => github.scriptChecks([RED]), "ci_red"],
  ["CI が赤で、ほかの check が実行中", ({ github }) => github.scriptChecks([RED, { name: "lint", verdict: null }]), "ci_red"],
  ["CI の試した組が古い", advanceProtectedBranch, "promotion_abandoned"],
  ["保護ブランチと conflict する", async (pr) => {
    await pr.publish("feature.txt", "protected version\n", "commit on main");
    pr.github.scriptMergeable(1, "CONFLICTING");
  }, "promotion_abandoned"],
])("断念した根の PR は、%sときも、次の tick で待たずに推奨 hold の merge question 1枚に倒れ、盤面は push も CI の修理もしない", async (_, arrange, reason) => {
  const pr = await queuedPr("abandoned-any-ci");
  await failToPush(pr);
  await answerOpen(pr, "abandon promotion");
  await arrange(pr);
  const children = listChildren(pr.db, pr.work.id).length;

  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([[reason, "hold"]]);
  await pr.landing.tick("auto_merge");
  await pr.landing.converge();

  expect(asked(pr)).toEqual([[reason, "hold"]]);
  expect(openPromotionQuestions(pr.db, pr.work.id)).toEqual([]);
  expect(pr.github.merged).toEqual([]);
  expect(pr.github.pushes).toEqual([]);
  expect(pr.github.failedJobReruns).toEqual([]);
  expect(listChildren(pr.db, pr.work.id)).toHaveLength(children);
});

it("断念した根の PR は、待っていた保護ブランチの CI が赤から緑に戻っても、走らせ直さずに推奨 hold の merge question に倒れる", async () => {
  const pr = await queuedPr("abandoned-base-green");
  pr.github.scriptChecks([RED]);
  pr.github.scriptJobLogs({ "9001": `HEAD is now at 0ecf3fe Merge ${lastPushedHead(pr.db, pr.work.id)} into ${BASE}` });
  pr.github.scriptProtectedBranchCommits([{ sha: BASE, checks: [{ name: "test", verdict: "FAILURE" }] }]);
  await pr.landing.tick("auto_merge");
  expect(landingState(pr.db, pr.work)).toBe("auto_merge_queue");
  askPromotion(pr);
  await answerOpen(pr, "abandon promotion");

  pr.github.scriptProtectedBranchCommits([
    { sha: "c".repeat(40), checks: [{ name: "test", verdict: "SUCCESS" }] },
    { sha: BASE, checks: [{ name: "test", verdict: "FAILURE" }] },
  ]);
  await pr.landing.tick("auto_merge");
  await pr.landing.converge();

  expect(asked(pr)).toEqual([["ci_red", "hold"]]);
  expect(openPromotionQuestions(pr.db, pr.work.id)).toEqual([]);
  expect(pr.github.pushes).toEqual([]);
});

/** GitHub の最初の `method` の読みの前で止まる。 */
function heldIn(github: FakeGitHubClient, method: "readFailedJobLogs" | "readCommitChecks" | "getPullRequestState" | "findPullRequestByHead") {
  const window = awaitWindow();
  const read = github[method].bind(github) as (...args: unknown[]) => Promise<never>;
  vi.spyOn(github, method).mockImplementation(async (...args: unknown[]) => {
    await window.hold();
    return read(...args);
  });
  return window;
}

/** 今の tip を問う昇格失敗の question が開いたまま、無人 merge のキューで待つ PR —— 内容は PR に載っている。 */
async function queuedWithOpenFailure(name: string) {
  const pr = await queuedPr(name);
  askPromotion(pr);
  return pr;
}

it("盤面が merge の token を待つ間に断念と答えれば、受けられて merge されず、推奨 hold の merge question に倒れる", async () => {
  const pr = await queuedWithOpenFailure("abandoned-at-token");
  const window = heldInPrepareMerge(pr.github);
  const merging = pr.landing.tick("auto_merge");
  await window.entered;

  await answerOpen(pr, "abandon promotion");
  window.open();
  await merging;

  expect(pr.github.merged).toEqual([]);
  expect(asked(pr)).toEqual([["promotion_abandoned", "hold"]]);
});

it.each([
  ["盤面の側の失敗で", new UnknownWorkspaceError("reef")],
  ["GitHub の側の失敗で", new RemoteSideError("the GitHub token broker could not be reached")],
])("merge の token を待つ間に断念と答え、その token が%s取れなくても、昇格失敗や merge の失敗の question は立たず、断念の merge question に倒れる", async (_, failure) => {
  const pr = await queuedWithOpenFailure("abandoned-token-fails");
  const window = awaitWindow();
  vi.spyOn(pr.github, "prepareMerge").mockImplementation(async () => {
    await window.hold();
    throw failure;
  });
  const merging = pr.landing.tick("auto_merge");
  await window.entered;

  await answerOpen(pr, "abandon promotion");
  window.open();
  await merging;
  expect(openPromotionQuestions(pr.db, pr.work.id)).toEqual([]);

  await pr.landing.tick("auto_merge");
  expect(asked(pr)).toEqual([["promotion_abandoned", "hold"]]);
});

it("CI の赤を追う間に断念と答えれば、受けられて修理の task は立たず、同じ tick で CI の赤の question に倒れる", async () => {
  const pr = await queuedWithOpenFailure("abandoned-at-pursuit");
  pr.github.scriptChecks([RED]);
  await pr.landing.tick("auto_merge");
  const children = listChildren(pr.db, pr.work.id).length;
  const window = heldIn(pr.github, "readFailedJobLogs");
  const pursuing = pr.landing.tick("auto_merge");
  await window.entered;

  await answerOpen(pr, "abandon promotion");
  window.open();
  await pursuing;

  expect(listChildren(pr.db, pr.work.id)).toHaveLength(children);
  expect(asked(pr)).toEqual([["ci_red", "hold"]]);
});

it("保護ブランチの先端を読む間に断念と答えれば、受けられて追いつきを待たず、同じ tick で merge question に倒れる", async () => {
  const pr = await queuedWithOpenFailure("abandoned-at-tip");
  await pr.publish("feature.txt", "protected version\n", "commit on main");
  pr.github.scriptMergeable(1, "CONFLICTING");
  const window = heldIn(pr.github, "readCommitChecks");
  const ticking = pr.landing.tick("auto_merge");
  await window.entered;

  await answerOpen(pr, "abandon promotion");
  window.open();
  await ticking;

  expect(asked(pr)).toEqual([["promotion_abandoned", "hold"]]);
});

it("盤面が gh の merge を撃った後の断念は、着地を終える回答と同じ文で拒まれ、断念の記録を残さない", async () => {
  const pr = await queuedWithOpenFailure("abandoned-after-fire");
  const window = awaitWindow();
  holdAfterMerge(pr.github, window.hold);
  const merging = pr.landing.tick("auto_merge");
  await window.entered;

  await expect(answerOpen(pr, "abandon promotion")).rejects.toThrow("PR #1 is being merged or pushed to by the board right now — answer again in a moment");
  window.open();
  await merging;

  expect(landingState(pr.db, pr.work)).toBe("merged");
  expect(boardEvents(pr.db, pr.work.id, "landing_declined")).toEqual([]);
});

// 人間の `merge` の回答と収束の push は、撃つ直前に断念を読み直さない
it("無人 merge の tick でない手が PR を処理している間の断念は、同じ文で拒まれる", async () => {
  const pr = await queuedWithOpenFailure("abandoned-while-marked");
  const release = pr.landing.takeInFlightMark(pr.work.id)!;

  await expect(answerOpen(pr, "abandon promotion")).rejects.toThrow("answer again in a moment");
  release();
  await answerOpen(pr, "abandon promotion");

  expect(boardEvents(pr.db, pr.work.id, "landing_declined")).toHaveLength(1);
});

/** 断念して merge question に倒れ、昇格の question が問い直された PR。`onPr` なら問い直された内容はもう PR に載っていて、`retry` は何も push しない
 *  —— 断った question が tip を持たないので、内容が変わらなくても問い直される(ADR 0225 決定1)。`before` は無人 merge の tick の前の手。 */
async function reasked(name: string, { onPr = false, before }: { onPr?: boolean; before?: (pr: Scene) => unknown } = {}) {
  const pr = await queuedPr(name);
  if (onPr) registerPrPromotionFailureQuestion(pr.db, pr.work, "push failed", pr.clock.now());
  else askPromotion(pr);
  await answerOpen(pr, "abandon promotion");
  await before?.(pr);
  await pr.landing.tick("auto_merge");
  if (!onPr) await commitThroughTaskCheckout(pr.db, pr.clock, pr.workspace, pr.work, "repair.txt", "fixed\n");
  await pr.landing.converge();
  expect(openPromotionQuestions(pr.db, pr.work.id).map(({ title }) => title)).toEqual(["PR promotion re-asked: ship"]);
  return pr;
}
const landed = ({ db, work }: Pick<Scene, "db" | "work">) => landingState(db, work);

it.each([
  ["push すれば", false],
  ["もう PR に載っていて何も push しなくても", true],
])("問い直しへの retry が内容を%s断念は終わり、断念を理由に立った merge question を次の走査が閉じて、PR は無人 merge のキューに戻り merge される", async (_, onPr) => {
  const pr = await reasked("abandoned-retried", { onPr });
  const question = openPrMergeQuestion(pr.db)!;
  await pr.landing.tick("outside_merge");
  expect(asked(pr)).toEqual([["promotion_abandoned", "hold"]]);

  await answerOpen(pr, "retry");
  expect(pr.github.pushes).toHaveLength(onPr ? 0 : 1);
  await pr.landing.tick("outside_merge");

  expect(asked(pr)).toEqual([]);
  expect(settledByObservation(pr.db, getTask(pr.db, question.id)!)).toBe("auto_merge_requeued");
  expect(landed(pr)).toBe("auto_merge_queue");
  await pr.landing.tick("auto_merge");
  expect(landed(pr)).toBe("merged");
});

it("何も push しなかった retry の後に届いた内容は、問い直さずに PR へ push され、それまで削除の扉が待つ", async () => {
  const pr = await reasked("abandoned-retried-then-changed", { onPr: true });
  await answerOpen(pr, "retry");

  await commitThroughTaskCheckout(pr.db, pr.clock, pr.workspace, pr.work, "later.txt", "fixed\n");
  expect(prRootIdsWithUnpushedContentInWorkspace(pr.db, () => pr.workspace, pr.workspace.name)).toEqual([pr.work.id]);
  await expect(convergeOn(pr.landing, pr.work.id)).resolves.toMatchObject({ form: "open_pull_request_updated" });

  expect(openPromotionQuestions(pr.db, pr.work.id)).toEqual([]);
});

it("拒まれた retry は断念を終わらせず、merge question は開いたまま残る", async () => {
  const pr = await reasked("abandoned-retry-refused");
  vi.spyOn(pr.github, "preparePush").mockRejectedValueOnce(new Error("the token was refused"));

  await expect(answerOpen(pr, "retry")).rejects.toThrow("the token was refused");
  await pr.landing.tick("outside_merge");

  expect(asked(pr)).toEqual([["promotion_abandoned", "hold"]]);
});

it("断念した根の merge question に hold と答えていれば、retry の後も PR はキューに戻らない", async () => {
  const pr = await reasked("abandoned-held-retried");
  await answerHoldOnPr(pr);

  await answerOpen(pr, "retry");
  await pr.landing.tick("outside_merge");
  await pr.landing.tick("auto_merge");

  expect(landed(pr)).toBeNull();
  expect(pr.github.merged).toEqual([]);
});

it.each<[string, (pr: Scene) => unknown, string]>([
  ["CI の赤", ({ github }) => github.scriptChecks([{ name: "test", verdict: "ACTION_REQUIRED" }]), "ci_red"],
  ["外の head", ({ workspace, work }) => pushOutsideBoard(workspace, work.id), "promotion_abandoned"],
])("%sを問う merge question は、retry で断念が終わっても走査が閉じない", async (_, before, reason) => {
  const pr = await reasked("abandoned-other-question", { onPr: true, before });
  expect(asked(pr)).toEqual([[reason, "hold"]]);
  pr.github.scriptCiStatus("success");

  await answerOpen(pr, "retry");
  await pr.landing.tick("outside_merge");

  expect(asked(pr)).toEqual([[reason, "hold"]]);
});

it("人間が hold と答えている途中の merge question は、断念が終わっていても走査が閉じず、hold が記録されて PR はキューに戻らない", async () => {
  const pr = await reasked("abandoned-answering", { onPr: true });
  await answerOpen(pr, "retry");

  await answerAcrossScan({ ...pr, question: openPrMergeQuestion(pr.db)!.id }, () => answerHoldOnPr(pr));
  await pr.landing.tick("outside_merge");

  expect(landed(pr)).toBeNull();
});

/** 断念した内容が PR に載っていない根。CI は緑。merge question が開いている。 */
async function lackingContent(name: string, merge: "auto_if_ci_green" | "escalate") {
  const pr = await queuedPr(name, merge);
  await failToPush(pr);
  await answerOpen(pr, "abandon promotion");
  await pr.landing.tick("auto_merge");
  return pr;
}

it.each(["auto_if_ci_green", "escalate"] as const)("断念した内容が PR に載っていない %s の根への merge の回答は、盤面は運ばないことと、GitHub で merge する手を言って拒まれる", async (merge) => {
  const pr = await lackingContent("abandoned-merge-refused", merge);

  const refusal = await answerMergeQuestion(pr).then(() => undefined, (error: Error) => error.message);

  expect(refusal).toBe(
    "cannot merge: PR #1 does not carry all of the task's content, and the board does not carry the rest because promotion of this task was abandoned. " +
      "To merge the PR as it is, merge it on GitHub",
  );
  expect(pr.github.merged).toEqual([]);
});

it("断念した内容が PR に載っていない根への merge の拒否は、workspace の Quarantine が開いていても断念を言う —— Quarantine に答えても盤面は運ばない", async () => {
  const pr = await lackingContent("abandoned-merge-quarantined", "escalate");
  quarantineWorkspace(pr.db, pr.workspace.name, new Error("repair the checkout"), pr.clock.now());

  await expect(answerMergeQuestion(pr)).rejects.toThrow("the board does not carry the rest because promotion of this task was abandoned");
});

// 書く先の pass は断念に依らず運ぶ(ADR 0492 決定4)ので、PR の無い根では待てば通る
it("昇格を断念したローカル着地の根への merge の拒否は、まだ運んでいると言い、届いた後の merge は通る", async () => {
  const c = await landLocally("abandoned-local-merge");
  askPromotion(c);
  await answerOpen(c, "abandon promotion");
  const repair = await settleRepairNotMergedBack(c.db, c.clock, c.workspace, c.work.id);
  await expect(answerLocalMerge(c)).rejects.toThrow("the board is still carrying it; answer again later");

  tearDownRepair(c.db, c.clock, c.workspace, repair);
  await expect(answerLocalMerge(c)).resolves.toMatchObject({ status: "done" });
});

it("断念した根が問い直されていれば、merge の回答の拒否は、内容を運ぶその question を名指す", async () => {
  const pr = await reasked("abandoned-merge-reasked");

  await expect(answerMergeQuestion(pr)).rejects.toThrow(`(${openPromotionQuestions(pr.db, pr.work.id)[0]!.id}) carries it; answer that question first`);
});

it.each([
  ["auto_if_ci_green", "question が開いている間に", false],
  ["auto_if_ci_green", "hold と答えた後に", true],
  ["escalate", "question が開いている間に", false],
  ["escalate", "hold と答えた後に", true],
] as const)("断念した %s の根の PR が、merge question の%s GitHub で merge されれば、走査が観測して着地が終わる", async (merge, _, held) => {
  const pr = await lackingContent("abandoned-merged-outside", merge);
  if (held) await answerHoldOnPr(pr);
  await pr.landing.tick("outside_merge");
  expect(pr.github.pushes).toEqual([]);

  await mergeOutside(pr.workspace, pr.github, pr.work.id, "squash");
  await pr.landing.tick("outside_merge");
  await pr.landing.converge();

  expect(landed(pr)).toBe("merge_observed");
  expect(yetToLand(pr.db, pr.work.id)).toBe(false);
  expect(boardEvents(pr.db, pr.work.id, "landing_finished")).toHaveLength(1);
});

it("断念した根の PR が、hold と答えた後に GitHub で閉じられれば、profile が引けなくても走査が観測する", async () => {
  const pr = await lackingContent("abandoned-closed-outside", "escalate");
  await answerHoldOnPr(pr);
  pr.github.scriptClosedOutside(1);

  const { db, clock, workspace, github } = pr;
  await createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: unresolvable }).tick("outside_merge");

  expect(landed(pr)).toBe("close_observed");
});

it("hold と答えた後の断念した根の PR を、走査は conflict していても CI が赤でも決着だけ観測し、追いつきも再実行も修理もしない", async () => {
  const pr = await lackingContent("abandoned-held-scan", "auto_if_ci_green");
  await answerHoldOnPr(pr);
  pr.github.scriptChecks([RED]);
  const events = listEvents(pr.db, pr.work.id).length;

  await pr.landing.tick("outside_merge");
  pr.github.scriptMergeable(1, "CONFLICTING");
  await pr.landing.tick("outside_merge");

  expect(listEvents(pr.db, pr.work.id)).toHaveLength(events);
  expect(pr.github.failedJobReruns).toEqual([]);
  expect(pr.github.pushes).toEqual([]);
});

it("断念の後の retry が初めて PR を開いた auto_if_ci_green の根は、断念の記録があっても無人 merge のキューに入り、次の tick で merge される", async () => {
  const c = await pushedRoot("abandoned-first-pr", { merge: "auto_if_ci_green", openFailure: true });
  await answerOpen(c, "abandon promotion");
  await c.landing.converge();

  await answerOpen(c, "retry");

  expect(landed(c)).toBe("auto_merge_queue");
  await c.landing.tick("auto_merge");
  expect(landed(c)).toBe("merged");
});

it.each([
  ["external", "withdrawn", []],
  ["escalate", "merge_question", [["surface_changed", "merge"]]],
] as const)("断念した根の PR は、キューにいる間にダイヤルが %s に変わっていれば、今どおりその行き先へ渡る", async (dial, state, questions) => {
  const pr = await queuedPr("abandoned-dial-changed");
  askPromotion(pr);
  await answerOpen(pr, "abandon promotion");

  const { db, clock, workspace, github } = pr;
  await createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile(dial) }).tick("auto_merge");

  expect(landed(pr)).toBe(state);
  expect(asked(pr)).toEqual(questions);
  for (const { purpose } of mergeQuestions(db)) expect(purpose).toContain(LEFT_AS_IT_IS);
  expect(github.merged).toEqual([]);
});

// ADR 0289 決定3: ローカル着地の hold の後に内容が変われば、問い直すのは local merge question
it("ローカル着地の根でも retry は断念を終わらせ、その後の hold の問い直しは昇格の question でなく local merge question になる", async () => {
  const workspace = await makeWorkspace("abandoned-local");
  const { db, clock } = await openBoard();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github: null });
  const work = landingWork(db, clock, workspace.name);
  await commitThroughTaskCheckout(db, clock, workspace, work, "feature.txt", "ready\n");
  finish(db, clock, work);
  const c = { db, clock, workspace, landing, work };
  registerPrPromotionFailureQuestion(db, work, "landing failed", clock.now());
  await answerOpen(c, "abandon promotion");
  await landing.converge();
  await answerOpen(c, "retry");
  await answerLocalMerge({ ...c, question: openLocalMergeQuestions(db, work.id)[0]!, base: "" }, "hold");

  await commitThroughTaskCheckout(db, clock, workspace, work, "later.txt", "fixed\n");
  await landing.converge();

  expect(openPromotionQuestions(db, work.id)).toEqual([]);
  expect(openLocalMergeQuestions(db, work.id)).toHaveLength(1);
});

// 収束の回が PR を読み始めてから push の印を取るまで、断念は受けられる
it.each(["getPullRequestState", "findPullRequestByHead"] as const)("収束が push の前に GitHub を読む間(%s)に断念と答えれば、その回は push せず、断念は効いたまま次の tick で merge question に倒れる", async (read) => {
  const pr = await queuedPr("abandoned-mid-pass");
  await commitThroughTaskCheckout(pr.db, pr.clock, pr.workspace, pr.work, "repair.txt", "fixed\n");
  const window = heldIn(pr.github, read);
  const converging = pr.landing.converge();
  await window.entered;

  askPromotion(pr);
  await answerOpen(pr, "abandon promotion");
  window.open();
  await converging;
  await pr.landing.tick("auto_merge");

  expect(pr.github.pushes).toEqual([]);
  expect(pr.github.merged).toEqual([]);
  expect(asked(pr)).toEqual([["promotion_abandoned", "hold"]]);
});

it.each(["列で待つ", "GitHub を読む"])("retry の収束が%s間に、別の昇格失敗の question に断念と答えれば、retry は拒まれて push せず、断念が効いたまま残る", async (wait) => {
  const c = await pushedRoot("abandoned-mid-retry", { pr: "recorded", merge: "auto_if_ci_green", openFailure: true });
  askPromotion(c);
  const [retried, abandoned] = openPromotionQuestions(c.db, c.work.id);
  const queue = awaitWindow();
  const window = wait === "列で待つ" ? queue : heldIn(c.github, "getPullRequestState");
  const landing = c.landingWith(wait === "列で待つ" ? { pickupIdle: queue.hold } : {});
  const retrying = answerPromotion(c.db, c.clock, landing, c.workspace, retried!, "retry").catch((error: Error) => error.message);
  await window.entered;

  await answerPromotion(c.db, c.clock, landing, c.workspace, abandoned!, "abandon promotion");
  window.open();

  expect(await retrying).toContain("promotion of this task was abandoned");
  expect(c.github.pushes).toEqual([]);
  await landing.tick("auto_merge");
  expect(asked(c)).toEqual([["promotion_abandoned", "hold"]]);
});

it("書き換えられた head の question への merge が内容を運ぶ間に断念と答えれば、merge は拒まれて何も push しない", async () => {
  const { c } = await droppedRepair("abandoned-mid-merge");
  await c.landing.tick("auto_merge");
  expect(await c.answerMerge()).toContain("opened the workbench");
  const pushes = c.github.pushes.length;
  const window = heldIn(c.github, "findPullRequestByHead");
  const merging = c.answerMerge();
  await window.entered;

  askPromotion(c);
  await answerOpen(c, "abandon promotion");
  window.open();

  expect(await merging).toContain("promotion of this task was abandoned");
  expect(c.github.pushes).toHaveLength(pushes);
});

// ADR 0225 の Status 追記(#5659): 断念は根への判断なので、同じ根の開いている他の昇格失敗の question も回答と同じ transaction で閉じる

it("持ち越しになる retry の回が別の根の GitHub の読みを待つ間に、別の昇格失敗の question に断念と答えれば、retry は断念を名指して拒まれ、受け手が片づいた後も PR は push も merge もされない", async () => {
  const c = await pushedRoot("abandoned-mid-deferred-retry", { pr: "recorded", merge: "auto_if_ci_green", openFailure: true });
  const { db, clock, workspace, landing, github, work } = c;
  const other = openPromotionQuestions(db, work.id)[0]!;
  const resolver = registerResolver(db, work, { mark: { target: c.target, counterpart: "refs/heads/task/x" }, conflicted: ["x.txt"], prNumber: null }, clock.now())!;
  const title = "PR promotion left content behind: ship";
  const leftBehind = registerTask(db, {
    type: "question", title, purpose: "content was left behind", completion_criteria: "answered",
    question: [{ title, options: ["retry", "abandon promotion"], recommendation: "retry" }],
    question_kind: { kind: "pr_promotion_retry", task_id: work.id, tip: git(workspace.path, "rev-parse", c.target), left_behind: true },
  }, clock.now(), BOARD_ACTOR_ID, "board");
  const second = landingWork(db, clock);
  await commitThroughTaskCheckout(db, clock, workspace, second, "second.txt", "ready\n");
  finish(db, clock, second);
  const window = heldIn(github, "findPullRequestByHead");
  const retrying = answerPromotion(db, clock, landing, workspace, leftBehind, "retry").then(() => "accepted", (error: Error) => error.message);
  await window.entered;

  await answerPromotion(db, clock, landing, workspace, other, "abandon promotion");
  window.open();

  expect(await retrying).toContain("promotion of this task was abandoned");
  cancelTaskDirectly(db, resolver, null, clock.now(), {}, "webui");
  await landing.converge();
  await landing.tick("auto_merge");
  await landing.tick("auto_merge");
  expect(github.pushes.filter(({ branch }) => branch === c.target)).toEqual([]);
  expect(github.merged.map(({ number }) => number)).not.toContain(1);
  expect(asked(c)).toContainEqual(["promotion_abandoned", "hold"]);
});

it("追いつきの作業台を取り込んで残した retry が、別の昇格失敗の question への断念で閉じられれば、拒否は断念と残した作業台の両方を言う", async () => {
  const c = await catchUpConflictRoot("abandoned-after-take-in", { openFailure: true, fallen: true });
  const { db, clock, workspace, landing, github, repair, target, workbench } = c;
  const [other] = openPromotionQuestions(db, repair.id);
  await expect(answerPromotion(db, clock, landing, workspace, other!, "retry")).rejects.toThrow("does not merge cleanly");
  const catchUp = openPromotionQuestions(db, repair.id).find(({ id }) => id !== other!.id)!;
  c.resolve();
  const tip = git(workbench(), "rev-parse", "HEAD");
  git(workbench(), "checkout", "--quiet", "-b", "side");
  commitWork(workbench(), "side.txt", "the human's other work\n");
  git(workbench(), "checkout", "--quiet", target);
  const second = landingWork(db, clock);
  await commitThroughTaskCheckout(db, clock, workspace, second, "second.txt", "ready\n");
  finish(db, clock, second);
  const window = awaitWindow();
  const refused = new Error("the token was refused");
  vi.spyOn(github, "preparePush").mockRejectedValueOnce(refused).mockImplementationOnce(async () => {
    await window.hold();
    throw refused;
  });
  const retrying = answerPromotion(db, clock, landing, workspace, catchUp, "retry").then(() => "accepted", (error: Error) => error.message);
  await window.entered;

  await answerPromotion(db, clock, landing, workspace, other!, "abandon promotion");
  window.open();

  const refusal = await retrying;
  expect(refusal).toContain("promotion of this task was abandoned");
  expect(refusal).toContain(tookIn(tip, git(workspace.path, "rev-parse", target), target));
});

const closedByAbandoning = (db: Scene["db"], rootId: string) =>
  listEvents(db, rootId).flatMap(({ payload }) => (payload.kind === "landing_declined" ? [payload.closed_question_ids] : []));

it("断念は、追いつきの作業台を含む同じ根の他の昇格失敗の question を閉じ、閉じた id を断念の記録に残す", async () => {
  const { db, clock, workspace, landing, repair } = await catchUpConflictRoot("abandoned-closes-catch-up", { openFailure: true, fallen: true });
  const [first] = openPromotionQuestions(db, repair.id);
  await expect(answerPromotion(db, clock, landing, workspace, first!, "retry")).rejects.toThrow("does not merge cleanly");
  askPromotion({ db, clock, workspace, work: repair });
  const others = openPromotionQuestions(db, repair.id).map(({ id }) => id).filter((id) => id !== first!.id);
  expect(others).toHaveLength(2);

  await answerPromotion(db, clock, landing, workspace, first!, "abandon promotion");

  expect(openPromotionQuestions(db, repair.id)).toEqual([]);
  expect(closedByAbandoning(db, repair.id).map((ids) => new Set(ids))).toEqual([new Set(others)]);
  // 観測で閉じた印は付かない —— 付くと、処理中の retry が成功の応答になる(ADR 0288 決定4)
  expect(others.map((id) => settledByObservation(db, getTask(db, id)!))).toEqual([null, null]);
});

it("断念は、同じ根の merge question と merge back の作業台の question も、別の根の昇格失敗の question も閉じない", async () => {
  const pr = await queuedPr("abandoned-closes-only-promotion", "escalate");
  const { db, clock, workspace, work } = pr;
  const target = `task/${work.id}`;
  const title = `take in the merge of task/child into ${target}`;
  const mergeBack = registerTask(db, {
    type: "question", parent_id: work.id, title, purpose: "p", completion_criteria: "c",
    question: [{ title, options: ["take in"], recommendation: "take in" }],
    question_kind: { kind: "merge_back_workbench", target, carried: "task/child" },
  }, clock.now(), BOARD_ACTOR_ID, "board");
  const otherRoot = landingWork(db, clock, workspace.name);
  registerPrPromotionFailureQuestion(db, otherRoot, "push failed", clock.now());
  askPromotion(pr);

  await answerOpen(pr, "abandon promotion");

  expect(closedByAbandoning(db, work.id)).toEqual([[]]);
  expect(openPrMergeQuestion(db)).toBeDefined();
  expect(getTask(db, mergeBack.id)!.status).toBe("todo");
  expect(openPromotionQuestions(db, otherRoot.id)).toHaveLength(1);
});

it("盤面が PR を処理していて拒まれた断念は、どの question も閉じない", async () => {
  const pr = await queuedWithOpenFailure("abandoned-refused-closes-nothing");
  askPromotion(pr);
  pr.landing.takeInFlightMark(pr.work.id);

  await expect(answerOpen(pr, "abandon promotion")).rejects.toThrow("answer again in a moment");

  expect(openPromotionQuestions(pr.db, pr.work.id)).toHaveLength(2);
});

it("PR を探す間に答えている question が閉じて拒まれた断念は、他の question を閉じず、断念も記録しない", async () => {
  const c = await pushedRoot("abandoned-closed-while-searching", { openFailure: true });
  recordPushedHeadRepo(c.db, c.work.id, c.workspace);
  askPromotion(c);
  const [answered, other] = openPromotionQuestions(c.db, c.work.id);
  const window = heldIn(c.github, "findPullRequestByHead");
  const abandoning = answerPromotion(c.db, c.clock, c.landing, c.workspace, answered!, "abandon promotion").then(() => "accepted", (error: Error) => error.message);
  await window.entered;

  settleQuestionAsObserved(c.db, answered!.id, null, c.clock.now());
  window.open();

  expect(await abandoning).toBe("this question was settled while the answer was being checked — read it again");
  expect(openPromotionQuestions(c.db, c.work.id).map(({ id }) => id)).toEqual([other!.id]);
  expect(closedByAbandoning(c.db, c.work.id)).toEqual([]);
});

it("古い tip の question に断念と答えれば、今の tip を問う question も閉じ、次の収束が今の内容を1枚で問い直して、その間は push も merge もしない", async () => {
  const pr = await queuedWithOpenFailure("abandoned-old-tip");
  await commitThroughTaskCheckout(pr.db, pr.clock, pr.workspace, pr.work, "repair.txt", "fixed\n");
  const [old] = openPromotionQuestions(pr.db, pr.work.id);
  askPromotion(pr);

  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, old!, "abandon promotion");
  expect(openPromotionQuestions(pr.db, pr.work.id)).toEqual([]);
  await pr.landing.converge();
  await pr.landing.tick("auto_merge");
  await pr.landing.converge();

  expect(openPromotionQuestions(pr.db, pr.work.id).map((q) => q.title)).toEqual(["PR promotion re-asked: ship"]);
  expect(pr.github.pushes).toEqual([]);
  expect(pr.github.merged).toEqual([]);
});

it("閉じた question の欄を持たない古い断念の記録がある根で、断念でない理由で question が閉じた retry は、断念を名指さない今どおりの文で拒まれる", async () => {
  const c = await pushedRoot("abandoned-old-row", { pr: "recorded", openFailure: true });
  const { db, clock, work } = c;
  const [declined] = openPromotionQuestions(db, work.id);
  settleQuestionAsObserved(db, declined!.id, null, clock.now());
  appendEvent(db, {
    taskId: work.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at: clock.now(),
    payload: { kind: "landing_declined", question_id: declined!.id, tip: null, outside: null, missing_branches: null },
  });
  askPromotion(c);
  const [retried] = openPromotionQuestions(db, work.id);
  const window = heldIn(c.github, "getPullRequestState");
  const retrying = c.retry(retried!);
  await window.entered;

  settleQuestionAsObserved(db, retried!.id, null, clock.now());
  window.open();

  expect(await retrying).toBe("this question was settled while the answer was being checked — read it again");
});
