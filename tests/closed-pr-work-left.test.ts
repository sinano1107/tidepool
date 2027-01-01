import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent, latestEventOfTask } from "../src/events.js";
import { submitAnswer } from "../src/human-verbs.js";
import { blockingRootOf, landingState, lastPushedHead, registerPrPromotionFailureQuestion, settledByObservation, writePrOutcome } from "../src/landing.js";
import { cancelTaskDirectly, getTask, nextSlotTask, pickupTask, registerCiRepair, type Task } from "../src/tasks.js";
import { refreshProtectedBranch } from "../src/workspace.js";
import {
  addTaskChange, api, attachChild, bootTidepool, checkoutOf, commitWork, completeIntegrationReviews, completeViaMcp, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeLandingWorkspace, registerWork, type Tidepool,
} from "./harness.js";
import {
  askedPr, attachUnsettledChild, closedPr, commitThroughTaskCheckout, completeThroughTaskCheckout, MINUTE, mergeBackResolverUnderRoot, mergeOnGitHub, mergeOutside, openPromotionQuestions, profile,
  promotionFailures, resolvedPr, resolversOf,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0555 決定1・2・3・5・8: 閉じた PR の根に残った仕事を、昇格失敗の question で問う。domain 層の釘(ADR 0107)。question が開いている間の走査の読みと merge の観測は
// landing-reopened-pr.test.ts が言う。最後の1件だけが、時計と完了から question までの配線をサーバー境界で言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const CONTINUE = "continue in a new PR";
const DROP = "drop this work";
type Pr = Pick<Awaited<ReturnType<typeof askedPr>>, "db" | "clock" | "workspace" | "github" | "landing" | "work">;

const asked = ({ db, work }: Pick<Pr, "db" | "work">) => openPromotionQuestions(db, work.id);
const observed = ({ db }: Pick<Pr, "db">, question: Pick<Task, "id">) => settledByObservation(db, getTask(db, question.id)!);
const observeClose = ({ db, clock, work }: Pr) => writePrOutcome(db, work.id, { kind: "pr_close_observed", pr_number: 1 }, clock.now());
const answerDrop = ({ db, clock, workspace, github, landing }: Pr, question: Pick<Task, "id">) =>
  submitAnswer({ db, pollNow: () => {}, landing, workspace, github }, getTask(db, question.id)!, [DROP], undefined, () => clock.now(), "webui");

/** 1回の走査が状態を読んだ PR の番号。 */
async function readByScan({ landing, github }: Pr): Promise<number[]> {
  const before = github.stateChecks.length;
  await landing.tick("outside_merge");
  return github.stateChecks.slice(before).map(({ number }) => number);
}

/** 走っている子がある間に閉じ、その子が完了して、内容だけが残った根。 */
async function finishedAfterClose(name: string) {
  const c = await closedPr(name);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, c.child, "repair.txt", "fixed\n");
  await c.landing.converge();
  return c;
}

it.each([
  ["残りの task を cancel した", true],
  ["残りが無い", false],
])("閉じた後に完了した task の内容が残れば(%s)、その task を名指す question が、選択肢「新しい PR で続ける」と「打ち切る」で推奨なしに1つ開く", async (_, withRest) => {
  const c = await closedPr(`left-finished-${withRest}`);
  const rest = withRest ? attachUnsettledChild(c.db, c.clock, c.work.id) : undefined;
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, c.child, "repair.txt", "fixed\n");
  if (rest) cancelTaskDirectly(c.db, rest, null, c.clock.now(), {}, "webui");

  await c.landing.converge();
  await c.landing.converge();

  const questions = promotionFailures(c.db, c.work.id);
  expect(questions).toHaveLength(1);
  const [question] = questions;
  expect(question).toMatchObject({ status: "todo", question_pr_promotion_pr_closed: 1, question_items: [{ options: [CONTINUE, DROP] }] });
  expect(question!.question_items![0]!.recommendation).toBeUndefined();
  expect(question!.purpose).toContain(`Finished, but not in the PR: "repair" (task ${c.child.id}).`);
  expect(question!.purpose).toContain(`To go on, answer \`${CONTINUE}\``);
  expect(question!.purpose).not.toContain("Not finished");
  expect(landingState(c.db, getTask(c.db, c.work.id)!)).toBe("close_observed");
});

it("残った仕事の無い close では question が立たず、後から修理が登録されれば、question が立つ前も後もその修理は拾われない", async () => {
  const pr = await askedPr("left-registered-later");
  observeClose(pr);
  await pr.landing.converge();
  expect(promotionFailures(pr.db, pr.work.id)).toEqual([]);

  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  const next = () => nextSlotTask(pr.db, undefined, undefined, undefined, undefined, undefined, blockingRootOf(pr.db, () => pr.workspace));
  expect(next()).toBeUndefined();
  await pr.landing.converge();

  expect(asked(pr)).toMatchObject([{ purpose: expect.stringContaining(`Not finished: "repair" (task ${repair.id})`) }]);
  expect(next()).toBeUndefined();
});

it("CI 修理子だけがあった close では、それがまだ走っていても question は一度も立たない", async () => {
  const pr = await askedPr("left-ci-repair");
  const repair = registerCiRepair(pr.db, pr.work, { prNumber: 1, head: lastPushedHead(pr.db, pr.work.id)!, failedChecks: ["test"], logs: { runIds: [], unreadRunIds: [], excerpts: [] } }, pr.clock.now());
  pickupTask(pr.db, repair, "tako", pr.clock.now());
  observeClose(pr);

  await pr.landing.converge();

  expect(getTask(pr.db, repair.id)!.status).toBe("in_progress");
  expect(promotionFailures(pr.db, pr.work.id)).toEqual([]);
});

it("その PR の conflict を解く根の解き手だけがあった close では、盤面が片づける前も後も question は一度も立たない", async () => {
  const pr = await resolvedPr("left-root-resolver");
  observeClose(pr);

  await pr.landing.converge();
  expect(resolversOf(pr.db, pr.work.id)).toMatchObject([{ status: "todo" }]);
  expect(promotionFailures(pr.db, pr.work.id)).toEqual([]);
  await pr.landing.tick("outside_merge");
  await pr.landing.converge();

  expect(resolversOf(pr.db, pr.work.id)).toMatchObject([{ status: "cancelled" }]);
  expect(promotionFailures(pr.db, pr.work.id)).toEqual([]);
});

/** 盤面が最後に push した head を、手元に無い commit にする —— 残った内容を比べられない。 */
const makeUnreadable = ({ db, clock, work }: Pr) =>
  appendEvent(db, { taskId: work.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_branch_pushed", pr_number: 1, sha: "f".repeat(40) }, at: clock.now() });

it("残った内容を読めなければ、読めなかったと言う question が1つ立ち、打ち切った後は立ち直さない", async () => {
  const pr = await askedPr("left-unreadable");
  makeUnreadable(pr);
  pr.github.scriptClosedOutside(1);
  await pr.landing.tick("outside_merge");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await pr.landing.converge();
  await pr.landing.converge();

  const [question] = asked(pr);
  expect(promotionFailures(pr.db, pr.work.id)).toHaveLength(1);
  expect(question!.purpose).toContain("The board could not read whether finished work is missing from the PR.");
  expect(logged).toHaveBeenCalledWith(expect.stringContaining(pr.work.id), expect.any(Error));

  await answerDrop(pr, question!);
  await pr.landing.converge();
  expect(asked(pr)).toEqual([]);
  expect(landingState(pr.db, getTask(pr.db, pr.work.id)!)).toBe("dropped");
});

it("昇格失敗の question が開いている根の PR が閉じられれば、それを閉じて、残った仕事を問う question に立て直す。残りが変われば今の内容で立て直し、開いているのはいつも1つである", async () => {
  const pr = await askedPr("left-replaces");
  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push rejected", pr.clock.now());
  const [failure] = asked(pr);
  observeClose(pr);

  await pr.landing.converge();

  expect(observed(pr, failure!)).toBe("landing_failure_replaced");
  const [unfinished, ...others] = asked(pr);
  expect(others).toEqual([]);
  expect(unfinished).toMatchObject({ question_pr_promotion_pr_closed: 1, purpose: expect.stringContaining("Not finished") });

  await completeThroughTaskCheckout(pr.db, pr.clock, pr.workspace, repair, "repair.txt", "fixed\n");
  await pr.landing.converge();

  expect(observed(pr, unfinished!)).toBe("landing_failure_replaced");
  expect(asked(pr)).toMatchObject([{ purpose: expect.stringContaining("Finished, but not in the PR") }]);
  expect(asked(pr)).toHaveLength(1);
});

it("残った仕事の無い根の PR が閉じられれば、開いていた昇格失敗の question は立て直されずに閉じる", async () => {
  const pr = await askedPr("left-nothing-closes-failure");
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push rejected", pr.clock.now());
  const [failure] = asked(pr);
  observeClose(pr);

  await pr.landing.converge();

  expect(asked(pr)).toEqual([]);
  expect(observed(pr, failure!)).toBe("closed_pr_nothing_left");
});

it("人間が答えている途中の question は、収束が閉じも立て直しもしない", async () => {
  const c = await finishedAfterClose("left-being-answered");
  const [question] = asked(c);
  attachUnsettledChild(c.db, c.clock, c.work.id);
  const endAnswer = c.landing.beginAnswer(question!.id);

  await c.landing.converge();
  expect(asked(c).map(({ id }) => id)).toEqual([question!.id]);

  endAnswer();
  await c.landing.converge();
  expect(observed(c, question!)).toBe("landing_failure_replaced");
});

it("完了した内容だけが残っていても、question が開いている間は走査が PR を読み、merge を観測すれば question が閉じて、残った内容は自分の PR で着地する", async () => {
  const c = await finishedAfterClose("left-content-merged");
  const [question] = asked(c);
  expect(await readByScan(c)).toEqual([1]);
  await mergeOutside(c.workspace, c.github, c.work.id, "squash");

  await c.landing.tick("outside_merge");
  expect(observed(c, question!)).toBe("root_pr_merged_observed");
  await c.landing.converge();

  expect(getTask(c.db, c.child.id)!.pr_number).toBe(2);
  expect(await readByScan(c)).not.toContain(1);
});

it("走査が merge を読む前に、merge された内容が保護ブランチの写しに届いても、question を閉じる前に PR を読んで merge を記録する", async () => {
  const c = await closedPr("left-merged-before-scan");
  await c.landing.converge();
  const [question] = asked(c);
  await mergeOutside(c.workspace, c.github, c.work.id, "merge commit");
  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), null);

  await c.landing.converge();

  expect(observed(c, question!)).toBe("root_pr_merged_observed");
  expect(landingState(c.db, getTask(c.db, c.work.id)!)).toBe("merge_observed");
  expect(asked(c)).toEqual([]);
});

it("PR が閉じたままなら、「打ち切る」は残った task を cancel し、残った内容があっても question は立ち直さず、走査は PR を読まない", async () => {
  const c = await finishedAfterClose("left-dropped");
  const rest = attachUnsettledChild(c.db, c.clock, c.work.id);
  await c.landing.converge();
  const [question] = asked(c);

  await answerDrop(c, question!);
  await c.landing.converge();

  expect(getTask(c.db, rest.id)!.status).toBe("cancelled");
  expect(landingState(c.db, getTask(c.db, c.work.id)!)).toBe("dropped");
  expect(asked(c)).toEqual([]);
  expect(await readByScan(c)).toEqual([]);
});

it("「打ち切る」は、盤面がまだ見ていない merge を受ける直前に読めば、それを記録して question を閉じ、何も cancel せずに merge されたことを返す", async () => {
  const c = await closedPr("left-drop-merged");
  await c.landing.converge();
  const [question] = asked(c);
  await mergeOutside(c.workspace, c.github, c.work.id, "squash");

  await expect(answerDrop(c, question!)).resolves.toMatchObject({
    status: "done", question_answer: null, settled_by_observation: "root_pr_merged_observed", notice: expect.stringContaining("PR #1 is already merged"),
  });

  expect(getTask(c.db, c.child.id)!.status).toBe("todo");
  expect(landingState(c.db, getTask(c.db, c.work.id)!)).toBe("merge_observed");
  expect(latestEventOfTask(c.db, c.work.id, "landing_declined")).toBeUndefined();
});

it("「打ち切る」は、受ける直前に PR を読めなければ拒まれ、question は開いたまま何も cancel されない", async () => {
  const c = await closedPr("left-drop-unread");
  await c.landing.converge();
  const [question] = asked(c);
  c.github.scriptStateReadFailure(1, new Error("gh pr view failed"));

  await expect(answerDrop(c, question!)).rejects.toThrow("PR #1's state could not be read (gh pr view failed), so the answer was not accepted");

  expect(asked(c).map(({ id }) => id)).toEqual([question!.id]);
  expect(getTask(c.db, c.child.id)!.status).toBe("todo");
  expect(landingState(c.db, getTask(c.db, c.work.id)!)).toBe("close_observed");
});

it("別の理由の昇格失敗の question でも、「打ち切る」は盤面がまだ見ていない merge を読めば実行されない", async () => {
  const pr = await askedPr("left-drop-other-merged");
  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push rejected", pr.clock.now());
  const [failure] = asked(pr);
  await mergeOutside(pr.workspace, pr.github, pr.work.id, "squash");

  await answerDrop(pr, failure!);

  expect(observed(pr, failure!)).toBe("root_pr_merged_observed");
  expect(getTask(pr.db, repair.id)!.status).toBe("todo");
  expect(landingState(pr.db, getTask(pr.db, pr.work.id)!)).toBe("merge_observed");
});

it("根の内容が別の経路で保護ブランチに届いていれば、根はもう子を塞がないので、残った task があっても question は立たない", async () => {
  const pr = await askedPr("left-landed-elsewhere");
  await mergeOutside(pr.workspace, pr.github, pr.work.id, "squash");
  await refreshProtectedBranch(pr.db, pr.workspace, undefined, () => pr.clock.now(), null);
  observeClose(pr);
  const repair = attachUnsettledChild(pr.db, pr.clock, pr.work.id);

  await pr.landing.converge();

  expect(blockingRootOf(pr.db, () => pr.workspace)(repair)).toBeNull();
  expect(promotionFailures(pr.db, pr.work.id)).toEqual([]);
});

/** 閉じた PR #1 の根の内容が別の経路で保護ブランチに届き、下の修理 `landed` が、自分の修理 `nested` ごと自分の PR #2 で着地した後、保護ブランチで根と
 *  `landed` の行が変わった根 —— 根のブランチはもう一度、着地していないと読まれる。根の行だけでは足りない: 次の収束が `landed` を根へ帰し、それが根の行の conflict を解く。 */
async function landedRepairUnderConflictingRoot(name: string) {
  const pr = await askedPr(name);
  const { db, clock, workspace, github, landing, work } = pr;
  await mergeOnGitHub(workspace, work.id);
  await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);
  observeClose(pr);
  const landed = attachUnsettledChild(db, clock, work.id);
  await completeThroughTaskCheckout(db, clock, workspace, landed, "repair.txt", "fixed\n");
  const nested = attachUnsettledChild(db, clock, landed.id);
  await completeThroughTaskCheckout(db, clock, workspace, nested, "nested.txt", "fixed\n");
  await landing.converge();
  expect(getTask(db, landed.id)!.pr_number).toBe(2);
  await mergeOnGitHub(workspace, landed.id);
  github.scriptMergedOutside(2);
  await landing.tick("outside_merge");
  await landing.converge();
  expect(landingState(db, getTask(db, landed.id)!)).toBe("merge_observed");

  const publisher = await tempDir("tidepool-later-change-");
  git(publisher, "clone", workspace.repo!, ".");
  for (const file of ["feature.txt", "repair.txt"]) commitWork(publisher, file, "edited later on main\n");
  git(publisher, "push", "origin", "main");
  await refreshProtectedBranch(db, workspace, undefined, () => clock.now(), null);
  return pr;
}

it("自分の PR で着地した修理と、その PR が運んだ修理は、後で保護ブランチが根と食い違っても残った仕事に数えず、ほかに残りが無ければ question は立たず、開いていた question は閉じる", async () => {
  const c = await landedRepairUnderConflictingRoot("left-own-pr");
  await c.landing.converge();
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);

  const rest = attachUnsettledChild(c.db, c.clock, c.work.id);
  await c.landing.converge();
  const [question] = asked(c);
  expect(question!.purpose).toContain(`Not finished: "repair" (task ${rest.id})`);
  expect(question!.purpose).not.toContain("Finished, but not in the PR");

  cancelTaskDirectly(c.db, rest, null, c.clock.now(), {}, "webui");
  await c.landing.converge();
  expect(observed(c, question!)).toBe("closed_pr_nothing_left");
  expect(asked(c)).toEqual([]);
});

it("自分の PR で着地した修理があっても、閉じた PR にも自分の PR にも入っていない完了した修理は名指す", async () => {
  const c = await landedRepairUnderConflictingRoot("left-own-pr-and-late");
  const late = attachUnsettledChild(c.db, c.clock, c.work.id);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, late, "late.txt", "late\n");

  await c.landing.converge();

  expect(asked(c)).toMatchObject([{ purpose: expect.stringContaining(`Finished, but not in the PR: "repair" (task ${late.id}).`) }]);
});

it("自分の PR で着地した修理があっても、どの PR にも入っていない根自身の内容は、根の task を名指す", async () => {
  const c = await landedRepairUnderConflictingRoot("left-own-pr-and-root");
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, c.work, "late.txt", "late\n");

  await c.landing.converge();

  expect(asked(c)).toMatchObject([{ purpose: expect.stringContaining(`Finished, but not in the PR: "ship" (task ${c.work.id}).`) }]);
});

it("修理を根へ帰す merge の解き手は、根の解き手と違い、残った未決着の task に数える", async () => {
  const c = await mergeBackResolverUnderRoot("left-merge-back-resolver", { pr: true });
  const pr = { ...c, work: c.root };
  observeClose(pr);

  await pr.landing.converge();

  expect(asked(pr)).toMatchObject([{ purpose: expect.stringMatching(new RegExp(`Not finished: .*\\(task ${c.resolver.id}\\)`)) }]);
});

it("子の無い根自身の内容が PR に入っていなければ、根の task を名指す", async () => {
  const pr = await askedPr("left-root-content");
  await commitThroughTaskCheckout(pr.db, pr.clock, pr.workspace, pr.work, "late.txt", "late\n");
  observeClose(pr);

  await pr.landing.converge();

  expect(asked(pr)).toMatchObject([{ purpose: expect.stringContaining(`Finished, but not in the PR: "ship" (task ${pr.work.id}).`) }]);
});

it("走っている子がある間に根の PR が GitHub で閉じられ、子が完了すれば、人間の一覧に、その子の内容が残ったことを問う question が出る", async () => {
  const { workspace } = await makeLandingWorkspace("left-server");
  const board = await bootTidepool({ workspace, resolveAuthority: () => profile("escalate") });
  t = board;
  const read = async (path: string) => (await api(board.baseUrl, "GET", path)).json;
  const root = await registerWork(board, "ship");
  addTaskChange(checkoutOf(board.db, root.id), root.id);
  await completeViaMcp(board, root.id);
  await completeIntegrationReviews(board, root.id);
  await vi.waitFor(async () => expect(await read(`/api/tasks/${root.id}`)).toMatchObject({ pr_number: 1 }), { timeout: 15_000 });
  const late = attachChild(board, root.id, "late repair");
  await board.clock.advance(HOUR);
  await vi.waitFor(() => expect(board.worker.started.map(({ id }) => id)).toContain(late.id), { timeout: 15_000 });

  board.github.scriptClosedOutside(1);
  await board.clock.advance(10 * MINUTE);
  await vi.waitFor(async () => expect(await read(`/api/tasks/${root.id}`)).toMatchObject({ landing_state: "close_observed" }), { timeout: 15_000 });
  addTaskChange(checkoutOf(board.db, late.id), late.id);
  await completeViaMcp(board, late.id);

  await vi.waitFor(async () => {
    const open = ((await read("/api/tasks")) as Array<{ type: string; status: string; purpose: string }>).filter(({ type, status }) => type === "question" && status === "todo");
    expect(open).toMatchObject([{ purpose: expect.stringContaining(`Finished, but not in the PR: "late repair" (task ${late.id}).`) }]);
  }, { timeout: 15_000 });
});
