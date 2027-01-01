import { afterEach, expect, it, vi } from "vitest";
import { blockingRootOf, createLanding, landingState, registerPrPromotionFailureQuestion } from "../src/landing.js";
import { cancelTaskDirectly, getTask, listBoard } from "../src/tasks.js";
import { dropWorkspaceState } from "../src/workspace.js";
import { awaitWindow } from "./fakes.js";
import {
  addTaskChange, api, attachChild, bootTidepool, checkoutOf, commitWork, completeIntegrationReviews, completeViaMcp, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeLandingWorkspace, makeRemoteBackedWorkspace, registerWork, type Tidepool,
} from "./harness.js";
import {
  answerPromotion, attachUnsettledChild, autoMergeOutcomeEvents, boardEvents, closedPr, completeThroughTaskCheckout, MINUTE, mergeOnGitHub, mergeOutside, profile, promotionFailures, readOnNextTick,
} from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0265 決定6 の Status 追記: 閉じた PR の出口「reopen して merge する」は、走査がその merge を観測して開く。
// domain 層の釘(ADR 0107)。最後の1件だけが、時計から子の pickup までの配線をサーバー境界で言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

type Closed = Awaited<ReturnType<typeof closedPr>>;

const blocked = ({ db, workspace }: Closed, id: string) => blockingRootOf(db, () => workspace)(getTask(db, id)!) !== null;
const outcomes = ({ db, work }: Closed) => autoMergeOutcomeEvents(db, work.id).map(({ payload }) => payload.kind);
const reads = ({ github }: Closed) => github.stateChecks.length;

it("squash で merge された後に保護ブランチが同じ file を変えていても、走査が merge を観測して子の塞ぎが外れ、次の収束が根の着地を終える", async () => {
  const c = await closedPr("reopened-squash");
  await mergeOutside(c.workspace, c.github, c.work.id, "squash");
  const publisher = await tempDir("tidepool-later-change-");
  git(publisher, "clone", c.workspace.repo!, ".");
  commitWork(publisher, "feature.txt", "edited later on main\n");
  git(publisher, "push", "origin", "main");
  expect(blocked(c, c.child.id)).toBe(true);

  await c.landing.tick("outside_merge");
  await c.landing.converge();
  await c.landing.tick("outside_merge");
  await c.landing.converge();

  expect(blocked(c, c.child.id)).toBe(false);
  expect(outcomes(c)).toEqual(["pr_merge_observed", "pr_close_observed"]);
  expect(boardEvents(c.db, c.work.id, "landing_finished")).toHaveLength(1);
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
});

it("閉じた後に完了して merge された head に入っていない修理は、未決着の子がほかに残っていても、merge の観測の後に自分の PR で着地する", async () => {
  const c = await closedPr("reopened-late-repair");
  const other = attachUnsettledChild(c.db, c.clock, c.work.id);
  await completeThroughTaskCheckout(c.db, c.clock, c.workspace, c.child, "repair.txt", "fixed\n");
  await mergeOutside(c.workspace, c.github, c.work.id, "merge commit");

  await c.landing.tick("outside_merge");
  await c.landing.converge();

  expect(blocked(c, other.id)).toBe(false);
  expect(getTask(c.db, c.child.id)!.pr_number).toBe(2);
  expect(landingState(c.db, getTask(c.db, c.child.id)!)).toBe("merge_question");
  expect(promotionFailures(c.db, c.work.id)).toEqual([]);
});

it("開き直されただけの PR は読まれるが、何も刻まれず、merge question にも無人 merge のキューにも戻らない", async () => {
  const c = await closedPr("reopened-open");
  c.github.scriptReopened(1);
  const before = reads(c);
  const board = listBoard(c.db);

  await c.landing.tick("outside_merge");

  expect(reads(c)).toBe(before + 1);
  expect(outcomes(c)).toEqual(["pr_close_observed"]);
  expect(listBoard(c.db)).toEqual(board);
  expect(await readOnNextTick(c.landing, c.github)).toEqual([]);
});

it("閉じた PR の根の下の最後の未決着の子を cancel すれば、走査はその PR を読むのをやめる", async () => {
  const c = await closedPr("reopened-cancelled");
  const before = reads(c);
  await c.landing.tick("outside_merge");
  expect(reads(c)).toBe(before + 1);

  cancelTaskDirectly(c.db, c.child, null, c.clock.now(), {}, "webui");
  await c.landing.tick("outside_merge");

  expect(reads(c)).toBe(before + 1);
});

it("走査が閉じた PR を読む間に別の走査が merge を刻めば、merge の観測を重ねない", async () => {
  const c = await closedPr("reopened-overlapping");
  await mergeOutside(c.workspace, c.github, c.work.id, "squash");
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
    await c.landing.tick("outside_merge");
  } finally {
    window.open();
    await scan;
  }

  expect(boardEvents(c.db, c.work.id, "pr_merge_observed")).toHaveLength(1);
});

it("走査が閉じた PR を読む間に人間が根を打ち切ったら、走査は merge の観測を刻まない", async () => {
  const c = await closedPr("reopened-ended-while-reading");
  registerPrPromotionFailureQuestion(c.db, c.work, "push failed", c.clock.now());
  const [question] = promotionFailures(c.db, c.work.id);
  c.github.scriptMergedOutside(1);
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
    await answerPromotion(c.db, c.clock, c.landing, c.workspace, question!, "drop this work");
  } finally {
    window.open();
    await scan;
  }

  expect(boardEvents(c.db, c.work.id, "pr_merge_observed")).toEqual([]);
});

it("閉じた PR の根の記録の repo が今の宣言と食い違えば、走査は根に食い違いの question を1枚立て、次の tick は問い直さない", async () => {
  const c = await closedPr("reopened-repo-mismatch");
  // 出元 repo の無い checkout —— 覚えた値の確かめで workspace が止まらず、根の記録との比較に届く
  const { workspace: moved } = await makeRemoteBackedWorkspace("reopened-repo-mismatch-moved");
  // 削除の扉を通らない登録し直し(tests/landing-fixture.ts の `reDeclareOutsideDoor` と同じ床)
  dropWorkspaceState(c.db, c.workspace.name);
  const landing = createLanding({
    defaultAgentName: "tako", db: c.db, clock: c.clock, github: c.github,
    resolveWorkspace: () => ({ ...moved, name: c.workspace.name }),
    resolveAuthority: () => profile("escalate"),
  });

  await landing.tick("outside_merge");
  await landing.tick("outside_merge");

  expect(promotionFailures(c.db, c.work.id)).toMatchObject([
    { question_pr_promotion_repo_mismatch: 1, purpose: expect.stringContaining(`now declares repo ${moved.repo}`) },
  ]);
});

it("閉じた PR の根の下の子だけが残る盤面で、GitHub で開き直して merge すれば、ほかの登録も pickup も無しに次の走査の後で子が走る", async () => {
  const { workspace } = await makeLandingWorkspace("reopened-server");
  const board = await bootTidepool({ workspace, resolveAuthority: () => profile("escalate") });
  t = board;
  const root = await registerWork(board, "ship");
  addTaskChange(checkoutOf(board.db, root.id), root.id);
  await completeViaMcp(board, root.id);
  await completeIntegrationReviews(board, root.id);
  await vi.waitFor(async () => expect((await api(board.baseUrl, "GET", `/api/tasks/${root.id}`)).json).toMatchObject({ pr_number: 1 }), { timeout: 15_000 });
  const child = attachChild(board, root.id, "repair");
  board.github.scriptClosedOutside(1);
  const started = () => board.worker.started.map(({ id }) => id);
  await board.clock.advance(10 * MINUTE);
  const rootKinds = async () => ((await api(board.baseUrl, "GET", `/api/tasks/${root.id}/events`)).json as Array<{ kind: string }>).map(({ kind }) => kind);
  await vi.waitFor(async () => expect(await rootKinds()).toContain("pr_close_observed"), { timeout: 15_000 });
  await board.clock.advance(HOUR);
  expect(started()).not.toContain(child.id);

  await mergeOnGitHub(workspace, root.id);
  board.github.scriptMergedOutside(1);
  await board.clock.advance(10 * MINUTE);

  await vi.waitFor(() => expect(started()).toContain(child.id), { timeout: 15_000 });
});
