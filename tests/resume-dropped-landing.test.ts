import { expect, it, vi } from "vitest";
import { blockingRootOf, createLanding, landingState, registerPrPromotionFailureQuestion, settledByObservation, stillToLand } from "../src/landing.js";
import { cancelTaskDirectly, getTask, nextSlotTask, optionDescriptions, type Task } from "../src/tasks.js";
import { dropWorkspaceState, refreshProtectedBranch } from "../src/workspace.js";
import { GIT_FIXTURE_TEST_TIMEOUT, git, makeRemoteBackedWorkspace } from "./harness.js";
import {
  answerPromotion, askedPr, attachUnsettledChild, commitThroughTaskCheckout, completeThroughTaskCheckout, doneRoot, mergeOnGitHub, mergeOutside, openPromotionQuestions, profile, pushPrHead, queuedPr,
  recordPushedHeadRepo,
} from "./landing-fixture.js";

// ADR 0555 決定6: 打ち切った根に新しい仕事が現れたら、もう一度問う。domain 層の釘(ADR 0107)。打ち切りが何を倒すかは dropped-landing.test.ts、閉じた PR の根を続けた後の
// PR の選び方・落ちた盤面・CI は continue-closed-pr.test.ts、label は issue-state-labels-domain.test.ts が言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const CONTINUE = "continue in a new PR";
const RESUME = "continue this work";
const DROP = "drop this work";
type Scene = Pick<Awaited<ReturnType<typeof askedPr>>, "db" | "clock" | "workspace" | "github" | "landing" | "work">;
type Answer = Parameters<typeof answerPromotion>[5];

const asked = ({ db, work }: Scene) => openPromotionQuestions(db, work.id);
const observed = ({ db }: Scene, question: Pick<Task, "id">) => settledByObservation(db, getTask(db, question.id)!);
const rootOf = ({ db, work }: Scene) => getTask(db, work.id)!;
const stateOf = (c: Scene) => landingState(c.db, rootOf(c));
const answer = (c: Scene, option: Answer) => answerPromotion(c.db, c.clock, c.landing, c.workspace, asked(c)[0]!, option);
const repairUnder = (c: Scene) => attachUnsettledChild(c.db, c.clock, c.work.id);
const finishRepair = (c: Scene, repair: Task) => completeThroughTaskCheckout(c.db, c.clock, c.workspace, repair, "repair.txt", "fixed\n");
const nextToRun = ({ db, workspace }: Scene) => nextSlotTask(db, undefined, undefined, undefined, undefined, undefined, blockingRootOf(db, () => workspace))?.id;
const opened = ({ github, work }: Scene) => github.requests.filter(({ branch }) => branch === `task/${work.id}`);
const onHeadRepo = ({ workspace, work }: Scene, file: string) => git(workspace.head_repo!, "show", `task/${work.id}:${file}`);

/** 打ち切った根の下に修理を登録し、収束がもう一度問うた question。 */
async function askedAgain(c: Scene) {
  const repair = repairUnder(c);
  await c.landing.converge();
  const [question] = asked(c);
  expect(question?.purpose).toContain(repair.id);
  return { repair, question: question! };
}

/** 昇格が失敗した根 `pr` を、未決着の修理 `felled` ごと打ち切る。 */
async function dropped(pr: Scene) {
  const felled = repairUnder(pr);
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push rejected", pr.clock.now());
  await answer(pr, DROP);
  expect(stateOf(pr)).toBe("dropped");
  return { ...pr, felled };
}

/** PR #1 を開いたまま打ち切った根。 */
const droppedOpen = async (name: string) => dropped(await askedPr(name));

/** 盤面が PR #1 を閉じたと記録した後に打ち切った根。 */
async function droppedClosed(name: string) {
  const c = await askedPr(name);
  const felled = repairUnder(c);
  c.github.scriptClosedOutside(1);
  await c.landing.tick("outside_merge");
  await c.landing.converge();
  await answer(c, DROP);
  expect(stateOf(c)).toBe("dropped");
  return { ...c, felled };
}

/** PR を持たないまま打ち切った根。出元 repo への push は記録されている。 */
async function droppedWithoutPr(name: string) {
  const scene = await doneRoot(name);
  recordPushedHeadRepo(scene.db, scene.root.id, scene.workspace);
  return dropped({ ...scene, work: scene.root });
}

it.each([
  ["閉じた PR", droppedClosed, "PR #1 is closed", CONTINUE],
  ["開いた PR", droppedOpen, "PR #1 is still open", RESUME],
  ["PR なし", droppedWithoutPr, "It has no PR", RESUME],
])("打ち切った根(%s)の下に修理が登録されれば、根の今の状態とその修理を言う question が推奨なしに1つ立ち、新しい PR は閉じた PR の根にだけ約束する", async (_, scene, state, goOn) => {
  const c = await scene("resume-asks");
  const repair = repairUnder(c);

  await c.landing.converge();
  await c.landing.converge();

  const questions = asked(c);
  expect(questions).toHaveLength(1);
  const [question] = questions;
  expect(question!.question_items).toMatchObject([{ options: [goOn, DROP] }]);
  expect(question!.question_items![0]!.recommendation).toBeUndefined();
  expect(question!.purpose).toContain(state);
  expect(question!.purpose).toContain(`Not finished: "repair" (task ${repair.id})`);
  expect(question!.purpose).not.toContain(c.felled.id);
  const shown = [question!.title, question!.purpose, optionDescriptions(c.db, question!)[goOn]!].join("\n");
  expect(/new PR/.test(shown)).toBe(goOn === CONTINUE);
  expect(nextToRun(c)).toBeUndefined();
});

it("打ち切った後に何も変わっていなければ、question が立ってから答えるまでに完了した内容があっても、もう一度は問わない", async () => {
  const c = await askedPr("resume-unchanged");
  const repair = repairUnder(c);
  registerPrPromotionFailureQuestion(c.db, c.work, "push rejected", c.clock.now(), undefined, git(c.workspace.path, "rev-parse", `task/${c.work.id}`));
  await finishRepair(c, repair);

  await answer(c, DROP);
  await c.landing.converge();

  expect(asked(c)).toEqual([]);
});

it("打ち切った後に根の内容が変われば、登録された task が無くても、完了した内容を持つ task を名指す question が立つ", async () => {
  const c = await droppedOpen("resume-content");
  await commitThroughTaskCheckout(c.db, c.clock, c.workspace, c.work, "late.txt", "late\n");

  await c.landing.converge();

  expect(asked(c)).toMatchObject([{ purpose: expect.stringContaining(`Finished after it was dropped: "ship" (task ${c.work.id}).`) }]);
});

it("打ち切った時の内容を読めなかった根では、内容を変わったとは読まず、後から task が登録された時だけ問う", async () => {
  const c = await askedPr("resume-unreadable");
  registerPrPromotionFailureQuestion(c.db, c.work, "push rejected", c.clock.now());
  await answerPromotion(c.db, c.clock, c.landing, undefined, asked(c)[0]!, DROP);
  await c.landing.converge();
  expect(asked(c)).toEqual([]);

  await askedAgain(c);
});

it("現れた修理が増えれば今の内容で立て直し、全部 cancel すれば閉じ、開いているのはいつも1つである", async () => {
  const c = await droppedOpen("resume-nothing-left");
  const first = await askedAgain(c);
  const more = repairUnder(c);
  await c.landing.converge();
  expect(observed(c, first.question)).toBe("landing_failure_replaced");
  const [second, ...others] = asked(c);
  expect(others).toEqual([]);
  expect(second!.purpose).toContain(more.id);

  for (const repair of [first.repair, more]) cancelTaskDirectly(c.db, getTask(c.db, repair.id)!, null, c.clock.now(), {}, "webui");
  await c.landing.converge();

  expect(asked(c)).toEqual([]);
  expect(observed(c, second!)).toBe("closed_pr_nothing_left");
  expect(stateOf(c)).toBe("dropped");
});

it.each([
  ["閉じた PR", droppedClosed, CONTINUE, 2, 2],
  ["開いた PR", droppedOpen, RESUME, 1, 1],
  ["PR なし", droppedWithoutPr, RESUME, 1, 1],
] as const)("打ち切った根(%s)を続ければ、打ち切りが効かなくなって修理が走り、決着すると元の内容と一緒に PR で届く。打ち切りで cancel した task は戻らない", async (_, scene, goOn, pr, created) => {
  const c = await scene("resume-goes-on");
  const { repair } = await askedAgain(c);

  await answer(c, goOn);

  expect(stateOf(c)).toBeNull();
  expect(stillToLand(c.db, rootOf(c))).toBe(true);
  expect(nextToRun(c)).toBe(repair.id);
  await finishRepair(c, repair);
  await c.landing.converge();
  await c.landing.converge();

  expect(rootOf(c).pr_number).toBe(pr);
  expect(opened(c)).toHaveLength(created);
  expect([onHeadRepo(c, "feature.txt"), onHeadRepo(c, "repair.txt")]).toEqual(["ready", "fixed"]);
  expect(stateOf(c)).toBe("merge_question");
  expect(getTask(c.db, c.felled.id)!.status).toBe("cancelled");
  expect(asked(c)).toEqual([]);
});

it("`auto_if_ci_green` の根でも、続けた根の開いたままの PR は無人で merge されず、merge question が立つ", async () => {
  const c = await dropped(await queuedPr("resume-auto"));
  const { repair } = await askedAgain(c);
  await answer(c, RESUME);
  await finishRepair(c, repair);
  await c.landing.converge();

  await c.landing.tick("auto_merge");

  expect(stateOf(c)).toBe("merge_question");
  expect(c.github.merged).toEqual([]);
});

it.each([
  ["修理が登録された後の最初の収束", "before"],
  ["その merge がもう保護ブランチの写しに届いた後の収束", "refreshed"],
  ["question が開いている間の走査", "scanned"],
  ["答える直前の読み", "answered"],
])("打ち切った後に PR が GitHub で merge されたと、%sで分かれば、merge を記録して question は残らず、修理は自分の PR で着地する", async (_, moment) => {
  const c = await droppedOpen(`resume-merged-${moment}`);
  const merge = () => mergeOutside(c.workspace, c.github, c.work.id, "squash");
  let repair: Task;
  if (moment === "before" || moment === "refreshed") {
    await merge();
    if (moment === "refreshed") await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), null);
    repair = repairUnder(c);
  } else {
    const again = await askedAgain(c);
    repair = again.repair;
    await merge();
    if (moment === "scanned") await c.landing.tick("outside_merge");
    else await expect(answer(c, RESUME)).resolves.toMatchObject({ notice: expect.stringContaining("PR #1 is already merged") });
    expect(observed(c, again.question)).toBe("root_pr_merged_observed");
  }
  await c.landing.converge();

  expect(asked(c)).toEqual([]);
  expect(stateOf(c)).toBe("merge_observed");
  expect(nextToRun(c)).toBe(repair.id);
  await finishRepair(c, repair);
  await c.landing.converge();
  expect(getTask(c.db, repair.id)!.pr_number).toBe(2);
});

it.each([RESUME, DROP] as const)("答える直前に PR を読めなければ「%s」は拒まれ、question は開いたまま、修理は残る", async (option) => {
  const c = await droppedOpen("resume-answer-unread");
  const { repair, question } = await askedAgain(c);
  c.github.scriptStateReadFailure(1, new Error("gh pr view failed"));

  await expect(answer(c, option)).rejects.toThrow("PR #1's state could not be read (gh pr view failed), so the answer was not accepted");

  expect(asked(c).map(({ id }) => id)).toEqual([question.id]);
  expect(getTask(c.db, repair.id)!.status).toBe("todo");
  expect(stateOf(c)).toBe("dropped");
});

it("PR の番号の記録が無い根に PR が見つかれば、それを今の状態として言い、question が開いている間の merge も記録する", async () => {
  const c = await droppedWithoutPr("resume-found-pr");
  pushPrHead(c.github, c.workspace, c.work.id, 7);
  const { question } = await askedAgain(c);
  expect(question.purpose).toContain("PR #7 is still open");

  c.github.scriptMergedOutside(7);
  await c.landing.tick("outside_merge");

  expect(stateOf(c)).toBe("merge_observed");
  expect(asked(c)).toEqual([]);
});

it("立てる時に PR を読めなければ、読めなかったと言う question が立ち、新しい PR を約束しない", async () => {
  const c = await droppedOpen("resume-raise-unread");
  c.github.scriptStateReadFailure(1, new Error("gh pr view failed"));

  const { question } = await askedAgain(c);

  expect(question.purpose).toContain("The board could not read the state of PR #1.");
  expect(question.question_items).toMatchObject([{ options: [RESUME, DROP] }]);
});

it("question が開いている間だけ走査が PR を読み、閉じたと読めば、question は閉じた PR の根として立て直る", async () => {
  const c = await droppedOpen("resume-closed-while-open");
  const readsOfScan = async () => {
    const before = c.github.stateChecks.length;
    await c.landing.tick("outside_merge");
    return c.github.stateChecks.length - before;
  };
  expect(await readsOfScan()).toBe(0);
  await askedAgain(c);
  c.github.scriptClosedOutside(1);

  expect(await readsOfScan()).toBe(1);
  await c.landing.converge();

  expect(asked(c)).toMatchObject([{ purpose: expect.stringContaining("PR #1 is closed"), question_items: [{ options: [CONTINUE, DROP] }] }]);
  await answer(c, DROP);
  expect(await readsOfScan()).toBe(0);
});

it("もう一度「打ち切る」と答えれば、その修理は cancel され、次に何か現れるまで問われない", async () => {
  const c = await droppedOpen("resume-dropped-again");
  const { repair } = await askedAgain(c);

  await answer(c, DROP);
  await c.landing.converge();
  expect(getTask(c.db, repair.id)!.status).toBe("cancelled");
  expect(stateOf(c)).toBe("dropped");
  expect(asked(c)).toEqual([]);

  expect((await askedAgain(c)).question.purpose).not.toContain(repair.id);
});

it("打ち切った根の下でも、自分の PR で着地する task への修理は、根を問わずに走る", async () => {
  const c = await askedPr("resume-nested");
  await mergeOnGitHub(c.workspace, c.work.id);
  await refreshProtectedBranch(c.db, c.workspace, undefined, () => c.clock.now(), null);
  const own = repairUnder(c);
  await finishRepair(c, own);
  registerPrPromotionFailureQuestion(c.db, c.work, "push rejected", c.clock.now());
  await answer(c, DROP);
  await c.landing.converge();
  expect(getTask(c.db, own.id)!.pr_number).toBe(2);
  const repair = attachUnsettledChild(c.db, c.clock, own.id);

  await c.landing.converge();

  expect(asked(c)).toEqual([]);
  expect(nextToRun(c)).toBe(repair.id);
});

it("記録の repo が今の宣言と食い違う根では、食い違いを言って「打ち切る」だけを出し、PR は読まずに受ける", async () => {
  const c = await droppedOpen("resume-repo-mismatch");
  // 覚えた値の確かめで workspace が止まらず、根の記録との比較に届く(landing-reopened-pr.test.ts と同じ床)
  dropWorkspaceState(c.db, c.workspace.name);
  const { workspace: elsewhere } = await makeRemoteBackedWorkspace("resume-repo-mismatch-moved");
  const moved = { ...elsewhere, name: c.workspace.name };
  const landing = createLanding({ defaultAgentName: "tako", db: c.db, clock: c.clock, github: c.github, resolveWorkspace: () => moved, resolveAuthority: () => profile("escalate") });
  const reads = c.github.stateChecks.length;

  const { question } = await askedAgain({ ...c, landing });
  expect(question).toMatchObject({ question_items: [{ options: [DROP] }], purpose: expect.stringContaining(`now declares repo ${moved.repo}`) });
  await answerPromotion(c.db, c.clock, landing, undefined, question, DROP);

  expect(c.github.stateChecks).toHaveLength(reads);
  expect(stateOf(c)).toBe("dropped");
});
