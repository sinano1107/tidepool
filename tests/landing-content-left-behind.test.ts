import { expect, it, vi } from "vitest";
import { landingAnnotation, landingWait, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { getTask, listBoard, recordPrNumber } from "../src/tasks.js";
import { quarantineWorkspace, UnknownWorkspaceError, type WorkspaceConfig, withRememberedRepoCheck } from "../src/workspace.js";
import { checkoutTaskBranch, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, makeLandingWorkspace } from "./harness.js";
import {
  answerHoldOnPr,
  answerPromotion,
  breakPackedRefs,
  convergeOn,
  finish,
  landingWork,
  landLocally,
  mergeQuestion,
  openBoard,
  openPrMergeQuestion,
  openPushedPr,
  promotionFailures,
  pushedRoot,
  pushOutsideBoard,
  settleRepairNotMergedBack,
  tearDownRepair,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// 着地の待ちの欄 `content_left_behind`: 積み残しは門でないので `blocked_by` に混ぜず(ADR 0231 決定3)、別の欄で見せる。
// 欄が載る・載らないの規則はここ(domain の seam)で1度だけ言う(ADR 0107)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type Pr = Awaited<ReturnType<typeof openPushedPr>>;
const prQuestion = ({ db }: Pick<Pr, "db">) => getTask(db, openPrMergeQuestion(db)!.id)!;
const LEFT_BEHIND = { blocked_by: null, content_left_behind: true };

/** PR の merge question の注釈と、同じ根の task の行の待ち。 */
const shownOn = (pr: Pick<Pr, "db" | "work">, resolve: () => WorkspaceConfig, question = prQuestion(pr)) => ({
  question: landingAnnotation(pr.db, question, resolve),
  root: landingWait(pr.db, getTask(pr.db, pr.work.id)!, resolve),
});
const NOTHING_SHOWN = { question: { blocked_by: null }, root: null };

/** 積み残し(push 前の修理)のある、完了した PR の根。 */
async function leftBehindPr(name: string, merge: "escalate" | "auto_if_ci_green" = "escalate") {
  const pr = await openPushedPr(name, merge);
  finish(pr.db, pr.clock, pr.work);
  commitWork(pr.workspace.path, "repair.txt", "fixed\n");
  return pr;
}

it.each<[string, (pr: Pr) => unknown]>([
  ["子孫の merge back 前", ({ workspace, db, clock, work }) => settleRepairNotMergedBack(db, clock, workspace, work.id)],
  ["merge back 済み・push 前", ({ workspace }) => commitWork(workspace.path, "repair.txt", "fixed\n")],
  ["merge back が workspace の Quarantine に落ちた", async ({ workspace, db, clock, work }) => {
    await settleRepairNotMergedBack(db, clock, workspace, work.id);
    quarantineWorkspace(db, workspace.name, new Error("merge back conflicted"), clock.now());
  }],
  ["push が昇格失敗 question に落ちた", ({ workspace, db, clock, work }) => {
    commitWork(workspace.path, "repair.txt", "fixed\n");
    registerPrPromotionFailureQuestion(db, work, "push failed", clock.now());
  }],
])("積み残し(%s)のある PR の merge question は、門が開いたまま content_left_behind を持つ", async (_, leaveBehind) => {
  const pr = await openPushedPr("left-behind-shown", "escalate");
  const shown = () => landingAnnotation(pr.db, prQuestion(pr), () => pr.workspace);
  expect(shown()).toEqual({ blocked_by: null });

  await leaveBehind(pr);

  expect(shown()).toEqual(LEFT_BEHIND);
});

it("修理の merge back と push が済めば、PR の merge question からも根の行からも欄が消える", async () => {
  const pr = await openPushedPr("left-behind-carried", "escalate");
  finish(pr.db, pr.clock, pr.work);
  const repair = await settleRepairNotMergedBack(pr.db, pr.clock, pr.workspace, pr.work.id);
  expect(shownOn(pr, () => pr.workspace)).toEqual({ question: LEFT_BEHIND, root: { content_left_behind: true } });

  tearDownRepair(pr.db, pr.clock, pr.workspace, repair);
  await expect(convergeOn(pr.landing, pr.work.id)).resolves.toMatchObject({ form: "open_pull_request_updated" });

  expect(shownOn(pr, () => pr.workspace)).toEqual(NOTHING_SHOWN);
});

it("ローカル着地の question も、修理が task/<root> へ merge back されるまで欄を持つ", async () => {
  const { db, clock, workspace, work, question } = await landLocally("left-behind-local");
  const shown = () => landingAnnotation(db, getTask(db, question.id)!, () => workspace);
  expect(shown()).toEqual({ blocked_by: null });

  const repair = await settleRepairNotMergedBack(db, clock, workspace, work.id);
  expect(shown()).toEqual(LEFT_BEHIND);

  tearDownRepair(db, clock, workspace, repair);
  expect(shown()).toEqual({ blocked_by: null });
});

it("無人 merge のキューにある PR の根の行も、積み残しがあれば欄を持つ", async () => {
  const pr = await leftBehindPr("left-behind-queued", "auto_if_ci_green");

  expect(landingWait(pr.db, getTask(pr.db, pr.work.id)!, () => pr.workspace)).toEqual({ content_left_behind: true });
});

// 断念の後は収束が運ばないので、内容が変わるまで消えない
it("昇格を abandon した後の積み残しにも欄が載る", async () => {
  const pr = await leftBehindPr("left-behind-abandoned");
  registerPrPromotionFailureQuestion(pr.db, pr.work, "push failed", pr.clock.now());
  await answerPromotion(pr.db, pr.clock, pr.landing, pr.workspace, promotionFailures(pr.db, pr.work.id)[0]!, "abandon promotion");

  expect(shownOn(pr, () => pr.workspace)).toEqual({ question: LEFT_BEHIND, root: { content_left_behind: true } });
});

it("決着した merge question は欄を持たず、まだ着地していない根の行だけが持つ", async () => {
  const pr = await leftBehindPr("left-behind-held");
  const held = await answerHoldOnPr(pr);

  expect(shownOn(pr, () => pr.workspace, getTask(pr.db, held.id)!)).toEqual({ question: { blocked_by: null }, root: { content_left_behind: true } });
});

it("書き換えられた head を問う merge question が開いている間は、その question にも根の行にも欄を出さない", async () => {
  const c = await pushedRoot("left-behind-rewritten", { pr: "recorded", commits: 2, merge: "auto_if_ci_green" });
  await pushOutsideBoard(c.workspace, c.work.id, git(c.workspace.path, "rev-parse", `${c.pushed}~1`));
  await convergeOn(c.landing, c.work.id);
  expect(prQuestion(c).question_pr_merge_outside_kind).toBe("rewritten");

  expect(shownOn(c, () => c.workspace)).toEqual(NOTHING_SHOWN);
});

it("盤面の push していない head を問う merge question が開いている間は、その head が修理をもう運んでいるので、question にも根の行にも欄を出さない", async () => {
  const pr = await openPushedPr("left-behind-not-pushed", "auto_if_ci_green");
  finish(pr.db, pr.clock, pr.work);
  const repair = await settleRepairNotMergedBack(pr.db, pr.clock, pr.workspace, pr.work.id);
  const clone = await tempDir("tidepool-outside-push-");
  git(clone, "clone", pr.workspace.head_repo!, ".");
  git(clone, "fetch", pr.workspace.path, `task/${repair.id}`);
  git(clone, "push", "origin", `FETCH_HEAD:refs/heads/task/${pr.work.id}`);
  await pr.landing.tick("auto_merge");
  expect(prQuestion(pr).question_pr_merge_outside_kind).toBe("not_pushed");

  expect(shownOn(pr, () => pr.workspace)).toEqual(NOTHING_SHOWN);
});

it("盤面が push した記録の無い PR は、比べる head が無いので欄を出さない", async () => {
  const { workspace } = await makeLandingWorkspace("left-behind-no-record");
  const { db, clock } = await openBoard();
  const work = landingWork(db, clock);
  checkoutTaskBranch(db, workspace, work.id);
  commitWork(workspace.path, "feature.txt", "ready\n");
  finish(db, clock, work);
  recordPrNumber(db, work.id, 1);
  mergeQuestion(db, clock, { pending_merge_pr: 1, root: work.id });

  expect(shownOn({ db, work }, () => workspace)).toEqual(NOTHING_SHOWN);
});

it.each([
  ["registry に無い名前", new UnknownWorkspaceError("reef")],
  ["読めない registry", new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" })],
])("workspace を解決できなければ(%s)、欄を出さず、読みは失敗しない", async (_, failure) => {
  const pr = await leftBehindPr("left-behind-unresolved");

  expect(shownOn(pr, () => { throw failure; })).toEqual(NOTHING_SHOWN);
});

// ADR 0242 決定3: 比べられなければ積み残し
it("ref を読めず積み残しを比べられなければ欄が載り、question も Quarantine も増えない", async () => {
  const pr = await openPushedPr("left-behind-unreadable", "escalate");
  finish(pr.db, pr.clock, pr.work);
  breakPackedRefs(pr.workspace);
  const before = listBoard(pr.db).map(({ id }) => id);

  expect(shownOn(pr, () => pr.workspace)).toEqual({ question: LEFT_BEHIND, root: { content_left_behind: true } });

  expect(listBoard(pr.db).map(({ id }) => id)).toEqual(before);
});

// 盤面の解決が返す workspace は覚えた repo の照らしを持ち、食い違えば Quarantine を立てる(ADR 0378 決定8)—— 表示の読みは照らさない
it("盤面が覚えていない出元 repo を宣言する workspace でも、Quarantine を立てずに比べる", async () => {
  const pr = await openPushedPr("left-behind-unremembered", "escalate");
  finish(pr.db, pr.clock, pr.work);
  const before = listBoard(pr.db).map(({ id }) => id);
  const checked = withRememberedRepoCheck(pr.db, { ...pr.workspace, head_repo: "/nowhere/another-fork.git" }, () => pr.clock.now());

  expect(shownOn(pr, () => checked)).toEqual(NOTHING_SHOWN);

  expect(listBoard(pr.db).map(({ id }) => id)).toEqual(before);
});
