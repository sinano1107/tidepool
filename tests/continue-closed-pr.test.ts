import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { blockingRootOf, createLanding, landingState, registerPrPromotionFailureQuestion, settledByObservation, stillToLand } from "../src/landing.js";
import { cancelTaskDirectly, countUnsettledTasksReferencing, fillEmptyWorkspace, getTask, listBoard, nextSlotTask, type Task, unsettledCiRepairOf } from "../src/tasks.js";
import { dropWorkspaceState, refreshProtectedBranch } from "../src/workspace.js";
import { awaitWindow } from "./fakes.js";
import {
  addTaskChange, api, attachChild, bootTidepool, checkoutOf, completeIntegrationReviews, completeViaMcp, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeLandingWorkspace, makeRemoteBackedWorkspace, registerWork, type Tidepool,
} from "./harness.js";
import {
  answerHoldOnPr, answerPromotion, askedPr, attachUnsettledChild, boardEvents, completeThroughTaskCheckout, externalPr, MINUTE, mergeOutside,
  openPromotionQuestions, profile, queuedPr,
} from "./landing-fixture.js";

// ADR 0555 決定2〜4・7: 閉じた PR の根を「新しい PR で続ける」。domain 層の釘(ADR 0107)。question がいつ立ち、何を名指すかは closed-pr-work-left.test.ts が、
// GitHub から返った PR をどう選ぶかは github-client.test.ts が言う。最後の1件だけが、答えから残りの pickup と新しい PR までの配線をサーバー境界で言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

const CONTINUE = "continue in a new PR";
const DROP = "drop this work";
type Scene = Pick<Awaited<ReturnType<typeof askedPr>>, "db" | "clock" | "workspace" | "github" | "landing" | "work">;
type Closed = Scene & { child: Task; question: Pick<Task, "id" | "question_items"> };

const asked = ({ db, work }: Scene) => openPromotionQuestions(db, work.id);
const rootOf = ({ db, work }: Scene) => getTask(db, work.id)!;
const stateOf = (c: Scene) => landingState(c.db, rootOf(c));
const closes = ({ db, work }: Scene) => boardEvents(db, work.id, "pr_close_observed");
const answer = (c: Scene, question: Pick<Task, "id">, pollNow?: () => void) => answerPromotion(c.db, c.clock, c.landing, c.workspace, question, CONTINUE, pollNow);
/** PR を作る要求のうち、根のブランチのもの。 */
const opened = ({ github, work }: Scene) => github.requests.filter(({ branch }) => branch === `task/${work.id}`);
const onHeadRepo = ({ workspace, work }: Scene, file: string) => git(workspace.head_repo!, "show", `task/${work.id}:${file}`);
const finishChild = (c: Closed, child = c.child, file = "repair.txt") => completeThroughTaskCheckout(c.db, c.clock, c.workspace, child, file, "fixed\n");
const nextToRun = ({ db, workspace }: Scene) => nextSlotTask(db, undefined, undefined, undefined, undefined, undefined, blockingRootOf(db, () => workspace))?.id;

/** PR #1 を持つ根 `pr` の下に修理を残して PR を閉じ、残った仕事を問う question を立てる。 */
async function closeWithWorkLeft(pr: Scene): Promise<Closed> {
  const child = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  pr.github.scriptClosedOutside(1);
  await pr.landing.tick("outside_merge");
  await pr.landing.converge();
  const [question] = asked(pr);
  return { ...pr, child, question: question! };
}

/** `closeWithWorkLeft` の question に「新しい PR で続ける」と答えた根。 */
async function continued(pr: Scene): Promise<Closed> {
  const c = await closeWithWorkLeft(pr);
  await answer(c, c.question);
  return c;
}

/** 続けた根の残りが決着し、収束が PR #2 を開いた根。 */
async function secondPr(pr: Scene): Promise<Closed> {
  const c = await continued(pr);
  await finishChild(c);
  await c.landing.converge();
  expect(rootOf(c).pr_number).toBe(2);
  return c;
}

/** 盤面が落ちて立ち上がり直した後の着地 —— DB と GitHub だけが残る。 */
const restarted = ({ db, clock, workspace, github }: Scene) => createLanding({ defaultAgentName: "tako", db, clock, workspace, github, resolveAuthority: () => profile("escalate") });

it("未決着の task が残っていても受理され、残りが走れるようになり、決着してから、閉じた PR の内容も入った新しい PR が1つだけ開く。題と本文は最初の PR と同じ作り方である", async () => {
  const c = await closeWithWorkLeft(await askedPr("continue-opens"));
  expect(c.question.question_items).toMatchObject([{ options: [CONTINUE, DROP] }]);
  expect(nextToRun(c)).toBeUndefined();
  const pollNow = vi.fn();

  await expect(answer(c, c.question, pollNow)).resolves.toMatchObject({ status: "done" });

  expect(pollNow).toHaveBeenCalled();
  expect(nextToRun(c)).toBe(c.child.id);
  await c.landing.converge();
  expect(opened(c)).toHaveLength(1);

  await finishChild(c);
  await c.landing.converge();
  await c.landing.converge();

  const [first, second, ...more] = opened(c);
  expect(more).toEqual([]);
  expect(second).toEqual(first);
  expect(rootOf(c).pr_number).toBe(2);
  expect([onHeadRepo(c, "feature.txt"), onHeadRepo(c, "repair.txt")]).toEqual(["ready", "fixed"]);
  expect(stateOf(c)).toBe("merge_question");
});

it("受理した時点から、走査・収束・無人 merge が何度回っても、盤面が再起動しても、元の PR は読まれず、閉じたとも記録されず、question も立たず、残りは塞がれない", async () => {
  const c = await continued(await askedPr("continue-waits"));
  const reads = c.github.stateChecks.length;

  for (const landing of [c.landing, restarted(c)]) {
    await landing.tick("outside_merge");
    await landing.tick("auto_merge");
    await landing.converge();
    expect(stateOf(c)).toBeNull();
    expect(stillToLand(c.db, rootOf(c))).toBe(true);
    expect(nextToRun(c)).toBe(c.child.id);
  }

  expect(c.github.stateChecks).toHaveLength(reads);
  expect(closes(c)).toHaveLength(1);
  expect(asked(c)).toEqual([]);
});

it("受理の後も根は着地し直すので、その下の別の workspace の未決着の task は、根の workspace を参照していると数えられる", async () => {
  const c = await closeWithWorkLeft(await askedPr("continue-referenced"));
  fillEmptyWorkspace(c.db, c.work.id, c.workspace.name);
  fillEmptyWorkspace(c.db, c.child.id, "elsewhere");

  await answer(c, c.question);

  expect(countUnsettledTasksReferencing(c.db, "workspace", c.workspace.name)).toBe(1);
});

it("走査が閉じた PR を読む間に続けると答えれば、その読みは閉じたことをもう一度刻まない", async () => {
  const c = await closeWithWorkLeft(await askedPr("continue-while-scanned"));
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
    await answer(c, c.question);
  } finally {
    window.open();
    await scan;
  }

  expect(closes(c)).toHaveLength(1);
  expect(nextToRun(c)).toBe(c.child.id);
});

it("前の PR に hold と答えていた根でも、新しい PR が開いて merge question が立つ", async () => {
  const pr = await askedPr("continue-held");
  await answerHoldOnPr(pr);

  const c = await secondPr(pr);

  expect(stateOf(c)).toBe("merge_question");
});

it("昇格を断念していた根でも、新しい PR が開く", async () => {
  const pr = await askedPr("continue-abandoned");
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push rejected", pr.clock.now());
  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, asked(pr)[0]!, "abandon promotion");

  const c = await secondPr(pr);

  expect(onHeadRepo(c, "repair.txt")).toBe("fixed");
});

it.each(["受理の後・作成の前", "作成の後・記録の前"])("%sに盤面が落ちても、新しい PR は1つだけになる", async (moment) => {
  const c = await continued(await askedPr(`continue-fell-${moment === "受理の後・作成の前"}`));
  await finishChild(c);
  if (moment === "作成の後・記録の前") {
    const create = c.github.createPullRequest.bind(c.github);
    const window = awaitWindow();
    vi.spyOn(c.github, "createPullRequest").mockImplementationOnce(async (input) => {
      const created = await create(input);
      await window.hold();
      return created;
    });
    // 落ちた盤面の収束は、作成から戻らない
    void c.landing.converge();
    await window.entered;
  }

  await restarted(c).converge();

  expect(opened(c)).toHaveLength(2);
  expect(rootOf(c).pr_number).toBe(2);
});

it("閉じた後に GitHub で head のブランチが消されていても、push で作り直して新しい PR が開く", async () => {
  const c = await continued(await askedPr("continue-branch-deleted"));
  git(c.workspace.head_repo!, "update-ref", "-d", `refs/heads/task/${c.work.id}`);
  await finishChild(c);

  await c.landing.converge();

  expect(rootOf(c).pr_number).toBe(2);
  expect([onHeadRepo(c, "feature.txt"), onHeadRepo(c, "repair.txt")]).toEqual(["ready", "fixed"]);
});

it("`auto_if_ci_green` の根でも、続けた PR は無人で merge されず、merge question が立つ", async () => {
  const c = await secondPr(await queuedPr("continue-auto"));

  await c.landing.tick("auto_merge");

  expect(stateOf(c)).toBe("merge_question");
  expect(c.github.merged).toEqual([]);
});

it("`external` の根の続けた PR は、盤面が question を立てずに GitHub に任せる", async () => {
  const pr = await externalPr("continue-external");
  // 前の PR は、無人 merge のキューから外れて `external` になっていた
  appendEvent(pr.db, { taskId: pr.work.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "auto_merge_withdrawn", pr_number: 1, merge: "external" }, at: pr.clock.now() });
  const c = await secondPr(pr);

  expect(stateOf(c)).toBeNull();
  expect(opened(c)).toHaveLength(1);
});

it("続けた PR の CI が赤ければ、CI 修理子が立ち、後の走査も、閉じた PR のものとして止めない", async () => {
  const c = await secondPr(await queuedPr("continue-ci-red"));
  c.github.scriptChecks([{ name: "test", verdict: "FAILURE" }]);

  await c.landing.tick("outside_merge");
  await c.landing.tick("outside_merge");

  expect(boardEvents(c.db, c.work.id, "ci_repair_registered")).toMatchObject([{ payload: { pr_number: 2, failed_checks: ["test"] } }]);
  expect(unsettledCiRepairOf(c.db, c.work.id)).toBeDefined();
});

it("続けた PR の merge は、その PR のものとして記録される", async () => {
  const c = await secondPr(await askedPr("continue-merged"));
  c.github.scriptMergedOutside(2);

  await c.landing.tick("outside_merge");

  expect(stateOf(c)).toBe("merge_observed");
  expect(boardEvents(c.db, c.work.id, "pr_merge_observed")).toMatchObject([{ payload: { pr_number: 2 } }]);
});

it("続けた PR も閉じられて仕事が残っていれば、その PR を名指す question がもう一度立ち、もう一度続けられる", async () => {
  const c = await secondPr(await askedPr("continue-closed-again"));
  const late = attachUnsettledChild(c.db, c.clock, c.work.id);
  c.github.scriptClosedOutside(2);
  await c.landing.tick("outside_merge");
  await c.landing.converge();

  expect(closes(c)).toMatchObject([{ payload: { pr_number: 1 } }, { payload: { pr_number: 2 } }]);
  const [question] = asked(c);
  expect(question!.purpose).toContain("PR #2");
  expect(nextToRun(c)).toBeUndefined();

  await answer(c, question!);
  await finishChild(c, late, "late.txt");
  await c.landing.converge();
  expect(rootOf(c).pr_number).toBe(3);
});

it("元の PR に載せた後の task のコメントは、新しい PR にも載る", async () => {
  const pr = await askedPr("continue-comments");
  const early = attachUnsettledChild(pr.db, pr.clock, pr.work.id);
  await completeThroughTaskCheckout(pr.db, pr.clock, pr.workspace, early, "early.txt", "fixed\n");
  await pr.landing.converge();

  const c = await secondPr(pr);

  const commentsOn = (number: number) => c.github.issueComments.filter(({ ref }) => ref.number === number).map(({ body }) => body).join("\n");
  expect(commentsOn(1)).toContain(`(task ${early.id})`);
  expect(commentsOn(2)).toContain(`(task ${early.id})`);
  expect(commentsOn(2)).toContain(`(task ${c.child.id})`);
});

it("答える直前に元の PR が merge されていたと読めば、それを記録して question を閉じ、merge されたことを返し、新しい PR は開かない", async () => {
  const c = await closeWithWorkLeft(await askedPr("continue-was-merged"));
  await mergeOutside(c.workspace, c.github, c.work.id, "squash");

  await expect(answer(c, c.question)).resolves.toMatchObject({ settled_by_observation: "root_pr_merged_observed", notice: expect.stringContaining("PR #1 is already merged") });
  await c.landing.converge();

  expect(stateOf(c)).toBe("merge_observed");
  expect(opened(c)).toHaveLength(1);
});

it.each([
  ["残りを届ける時", false],
  ["その merge がもう保護ブランチの写しに届き、届けるものが無い時", true],
])("残りの決着を待つ間に元の PR が merge されていれば、%sに記録し、新しい PR は開かない", async (_, nothingLeft) => {
  const c = await continued(await askedPr(`continue-merged-meanwhile-${nothingLeft}`));
  await mergeOutside(c.workspace, c.github, c.work.id, "merge commit");
  if (nothingLeft) {
    await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), null);
    cancelTaskDirectly(c.db, c.child, null, c.clock.now(), {}, "webui");
  } else await finishChild(c);

  await c.landing.converge();

  expect(stateOf(c)).toBe("merge_observed");
  expect(opened(c)).toHaveLength(1);
});

it.each(["答える前", "残りの決着を待つ間"])("元の PR が%sに開き直されていれば、2つ目を作らずその PR に push し、`auto_if_ci_green` でも merge は人間に問う", async (moment) => {
  const before = moment === "答える前";
  const c = await closeWithWorkLeft(await queuedPr(`continue-reopened-${before}`));
  if (before) c.github.scriptReopened(1);
  await answer(c, c.question);
  if (!before) c.github.scriptReopened(1);
  await finishChild(c);

  await c.landing.converge();

  expect(opened(c)).toEqual([]);
  expect(rootOf(c).pr_number).toBe(1);
  expect(onHeadRepo(c, "repair.txt")).toBe("fixed");
  expect(stateOf(c)).toBe("merge_question");
});

it("答えた時に元の PR を読めなければ拒まれ、question は開いたまま、残りは塞がれたままになる", async () => {
  const c = await closeWithWorkLeft(await askedPr("continue-unread"));
  c.github.scriptStateReadFailure(1, new Error("gh pr view failed"));

  await expect(answer(c, c.question)).rejects.toThrow("PR #1's state could not be read (gh pr view failed), so the answer was not accepted");

  expect(asked(c).map(({ id }) => id)).toEqual([c.question.id]);
  expect(settledByObservation(c.db, getTask(c.db, c.question.id)!)).toBeNull();
  expect(nextToRun(c)).toBeUndefined();
});

it("question が立った後に宣言の repo が変わった根では、続ける答えは拒まれ、question は開いたまま残る", async () => {
  const c = await closeWithWorkLeft(await askedPr("continue-repo-mismatch"));
  // 覚えた値の確かめで workspace が止まらず、根の記録との比較に届く(landing-reopened-pr.test.ts と同じ床)
  dropWorkspaceState(c.db, c.workspace.name);
  const { workspace: elsewhere } = await makeRemoteBackedWorkspace("continue-repo-mismatch-moved");
  const moved = { ...elsewhere, name: c.workspace.name };
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, github: c.github, resolveWorkspace: () => moved, resolveAuthority: () => profile("escalate") });

  await expect(answer({ ...c, landing }, c.question)).rejects.toThrow(`now declares repo ${moved.repo}`);
  expect(asked(c).map(({ id }) => id)).toEqual([c.question.id]);
  expect(stateOf(c)).toBe("close_observed");
});

/** PR `pr` を問う開いた merge question の id。 */
const mergeAsked = ({ db }: Scene, pr: number) => listBoard(db).find(({ question_pending_merge_pr, status }) => question_pending_merge_pr === pr && status === "todo")!.id;
const settledAs = ({ db }: Scene, question: string) => settledByObservation(db, getTask(db, question)!);

it.each([
  ["merge された", (c: Scene) => c.github.scriptMergedOutside(2), "pr_merge_observed"],
  ["閉じられた", (c: Scene) => c.github.scriptClosedOutside(2), "pr_close_observed"],
])("merge question が閉じた理由は、続けた直後も、次の PR が%s後も、その question が問うた PR の決着を言う", async (_, settle, outcome) => {
  const pr = await askedPr(`continue-old-question-${outcome}`);
  const first = mergeAsked(pr, 1);
  const c = await continued(pr);
  expect(settledAs(c, first)).toBe("pr_close_observed");

  await finishChild(c);
  await c.landing.converge();
  const second = mergeAsked(c, 2);
  settle(c);
  await c.landing.tick("outside_merge");

  expect(settledAs(c, first)).toBe("pr_close_observed");
  expect(settledAs(c, second)).toBe(outcome);
});

it("開き直された元の PR を問う merge question を打ち切りが閉じれば、前に閉じられたことを理由に言わない", async () => {
  const c = await continued(await askedPr("continue-reopened-dropped"));
  c.github.scriptReopened(1);
  await finishChild(c);
  await c.landing.converge();
  const reopened = mergeAsked(c, 1);
  registerPrPromotionFailureQuestion(c.db, rootOf(c), "push rejected", c.clock.now());

  await answerPromotion(c.db, c.clock, c.landing, c.workspace, asked(c)[0]!, DROP);

  expect(getTask(c.db, reopened)!.status).toBe("done");
  expect(settledAs(c, reopened)).toBeNull();
});

/** 続けた後、次の PR を記録する前に昇格が失敗した根の、昇格失敗の question。 */
async function failedAfterContinuing(name: string) {
  const c = await continued(await askedPr(name));
  registerPrPromotionFailureQuestion(c.db, rootOf(c), "push rejected", c.clock.now());
  return { c, failure: asked(c)[0]! };
}

it("続けた後の昇格が失敗した根を打ち切る時も、元の PR が merge されていれば、それを記録して question を閉じ、何も cancel せずに PR を名指して返す", async () => {
  const { c, failure } = await failedAfterContinuing("continue-failed-merged");
  await mergeOutside(c.workspace, c.github, c.work.id, "squash");

  await expect(answerPromotion(c.db, c.clock, c.landing, c.workspace, failure, DROP)).resolves.toMatchObject({
    settled_by_observation: "root_pr_merged_observed", notice: expect.stringContaining("PR #1 is already merged"),
  });

  expect(stateOf(c)).toBe("merge_observed");
  expect(asked(c)).toEqual([]);
  expect(getTask(c.db, c.child.id)!.status).toBe("todo");
});

it.each([
  ["元の PR が閉じたままなら", false],
  ["元の PR を読めなくても", true],
])("続けた後の昇格が失敗した根は、%s打ち切れる", async (_, unread) => {
  const { c, failure } = await failedAfterContinuing(`continue-failed-dropped-${unread}`);
  if (unread) c.github.scriptFindFailure(new Error("HTTP 502"));

  await answerPromotion(c.db, c.clock, c.landing, c.workspace, failure, DROP);

  expect(stateOf(c)).toBe("dropped");
  expect(getTask(c.db, c.child.id)!.status).toBe("cancelled");
});

it("着地の門で待ったことは、続けた後の着地でももう一度、1回だけ記録される", async () => {
  const pr = await askedPr("continue-deferred");
  // 最初の着地も門で待っていた
  appendEvent(pr.db, { taskId: pr.work.id, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_deferred", reason: "attached_children", count: 1 }, at: pr.clock.now() });
  const c = await continued(pr);

  await c.landing.converge();
  await c.landing.converge();

  expect(boardEvents(c.db, c.work.id, "landing_deferred")).toHaveLength(2);
});

it("閉じた PR の根に「新しい PR で続ける」と答えれば、残りの task が走り、それが完了すると新しい PR が開く", async () => {
  const { workspace } = await makeLandingWorkspace("continue-server");
  const board = await bootTidepool({ workspace, resolveAuthority: () => profile("escalate") });
  t = board;
  const read = async (path: string) => (await api(board.baseUrl, "GET", path)).json;
  const root = await registerWork(board, "ship");
  addTaskChange(checkoutOf(board.db, root.id), root.id);
  await completeViaMcp(board, root.id);
  await completeIntegrationReviews(board, root.id);
  await vi.waitFor(async () => expect(await read(`/api/tasks/${root.id}`)).toMatchObject({ pr_number: 1 }), { timeout: 15_000 });
  const late = attachChild(board, root.id, "late repair");
  board.github.scriptClosedOutside(1);
  await board.clock.advance(10 * MINUTE);
  await vi.waitFor(async () => expect(await read(`/api/tasks/${root.id}`)).toMatchObject({ landing_state: "close_observed" }), { timeout: 15_000 });
  await board.clock.advance(HOUR);
  const questions = async () =>
    ((await read("/api/tasks")) as Array<{ id: string; type: string; status: string; purpose: string }>).filter(({ type, status }) => type === "question" && status === "todo");
  await vi.waitFor(async () => expect(await questions()).toMatchObject([{ purpose: expect.stringContaining(`"late repair" (task ${late.id})`) }]), { timeout: 15_000 });
  expect(board.worker.started.map(({ id }) => id)).not.toContain(late.id);

  const [question] = await questions();
  const answered = await api(board.baseUrl, "POST", `/api/tasks/${question!.id}/answer`, { answers: [CONTINUE] });

  expect(answered.status).toBe(200);
  await vi.waitFor(() => expect(board.worker.started.map(({ id }) => id)).toContain(late.id), { timeout: 15_000 });
  addTaskChange(checkoutOf(board.db, late.id), late.id);
  await completeViaMcp(board, late.id);
  await vi.waitFor(async () => expect(await read(`/api/tasks/${root.id}`)).toMatchObject({ pr_number: 2, landing_state: "merge_question" }), { timeout: 15_000 });
});
