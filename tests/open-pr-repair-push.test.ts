import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "../src/defaults.js";
import { appendEvent } from "../src/events.js";
import { workbenchPath } from "../src/workbench.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import {
  api,
  attachChild,
  bootTidepool,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  completeIntegrationReviewViaMcp,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  makeLandingWorkspace,
  makeWorkspace,
  questions,
  registerWork,
  servedQuarantineQuestion,
  sessionId,
  squashTaskIntoOrigin,
  type Tidepool,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;

afterEach(async () => {
  await t?.stop();
});

/** 「着地し終えた根 work」を作る: review 付きで完了させ、その review の決着が着地を
 *  起こす(ADR 0092 決定1 の門)。remote-backed なら PR が1本開き、purely-local なら
 *  着地 question が立つ。 */
async function landedWork(workspace: WorkspaceConfig): Promise<any> {
  t = await bootTidepool({ workspace });
  const work = await registerWork(t, "ship reviewable work");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, work.id), "feature.txt", "v1\n");
  await completeViaMcp(t, work.id);
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "review" && task.parent_id === work.id,
  );
  await t.clock.advance(HOUR);
  await completeIntegrationReviewViaMcp(t, review.id);
  return (await api(t.baseUrl, "GET", `/api/tasks/${work.id}`)).json;
}

/** 着地済みの `work` に付いた修理を1本、拾って commit して完了させる。 */
async function completeRepair(work: any): Promise<void> {
  const repair = attachChild(t, work.id, "repair the reviewed work");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "fixed\n");
  const res: any = await completeViaMcp(t, repair.id);
  expect(res.isError ?? false).toBe(false);
}

async function changeProtectedFile(
  workspace: WorkspaceConfig,
  file: string,
  body: string,
): Promise<void> {
  const publisher = await tempDir("tidepool-protected-change-");
  git(publisher, "clone", workspace.repo!, ".");
  writeFileSync(join(publisher, file), body);
  git(publisher, "add", file);
  git(publisher, "commit", "-m", `change ${file} after landing`);
  git(publisher, "push", "origin", "main");
}

it("PR が開いたままの祖先へ merge back された修理を、盤面が push して PR を更新する", async () => {
  const { workspace } = await makeLandingWorkspace("open-pr-push");
  const work = await landedWork(workspace);
  expect(t.github.requests).toHaveLength(1);

  await completeRepair(work);

  // 修理はタスクブランチに載り、PR は増えず、盤面が origin へ押し直す
  expect(git(workspace.path, "show", `task/${work.id}:repair.txt`)).toBe("fixed");
  expect(t.github.requests).toHaveLength(1);
  expect(t.github.pushes).toEqual([{ path: workspace.path, branch: `task/${work.id}` }]);
});

// 予告と畳み(ADR 0243)はここでは述べない: 釘は landing.test.ts の、盤面の書き込みを
// またいで走るセッションの解放にある。
it("push のあとに拾った次のタスクは quarantine されずに着地し、2本目の PR が開く", async () => {
  const { workspace } = await makeLandingWorkspace("push-then-release");
  const work = await landedWork(workspace);
  await completeRepair(work);

  const next = await registerWork(t, "the next slice");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, next.id), "next.txt", "more\n");
  await completeViaMcp(t, next.id);
  await completeIntegrationReviews(t, next.id);

  // quarantine なら着地そのものが飛ぶ —— 2本目の PR が開いたことが素通りの証拠
  expect(t.github.requests).toHaveLength(2);
  expect((await questions(t)).filter((q: any) => q.status === "todo")).toEqual([]);
});

it("purely-local の同じ構図では push は起きない", async () => {
  const workspace = await makeWorkspace("local-repair");
  const work = await landedWork(workspace);
  expect(work.pr_number).toBeNull();

  await completeRepair(work);

  expect(git(workspace.path, "show", `task/${work.id}:repair.txt`)).toBe("fixed");
  expect(t.github.pushes).toEqual([]);
});

it("祖先の PR が既に merge 済みなら push しない", async () => {
  const { workspace } = await makeLandingWorkspace("merged-pr");
  const work = await landedWork(workspace);
  t.github.scriptMergedOutside(work.pr_number);

  await completeRepair(work);

  expect(t.github.pushes).toEqual([]);
  expect(t.github.stateChecks).toContainEqual({ path: workspace.path, number: work.pr_number });
});

it("squash merge 後に review 子が決着しただけの再発火は、push も question も nothing_to_land も増やさない", async () => {
  const { workspace } = await makeLandingWorkspace("merged-pr-review-settlement");
  t = await bootTidepool({ workspace });
  const work = await registerWork(t, "ship work reviewed after PR open");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, work.id), "feature.txt", "v1\n");
  await completeViaMcp(t, work.id);
  await completeIntegrationReviews(t, work.id);
  const landed = (await api(t.baseUrl, "GET", `/api/tasks/${work.id}`)).json;
  const review = attachChild(t, work.id, "review already-landed work", undefined, "review");
  await squashTaskIntoOrigin(workspace, work.id);
  t.github.scriptMergedOutside(landed.pr_number);
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  await completeIntegrationReviewViaMcp(t, review.id);

  expect(t.github.requests).toHaveLength(1);
  expect(t.github.pushes).toEqual([]);
  expect((await questions(t)).filter((q: any) => q.status === "todo")).toEqual([]);
  expect(
    (await api(t.baseUrl, "GET", `/api/tasks/${work.id}/events`)).json.filter(
      (event: any) => event.kind === "nothing_to_land",
    ),
  ).toEqual([]);
});

it("走行中に fork 元が squash merge された修理は、保護ブランチへ追いついて自分の差分だけの PR を開く", async () => {
  const { workspace } = await makeLandingWorkspace("squash-catch-up");
  const work = await landedWork(workspace);
  const repair = attachChild(t, work.id, "repair after squash landing");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(
    git(workspace.path, "rev-parse", `task/${work.id}`),
  );

  await squashTaskIntoOrigin(workspace, work.id);
  t.github.scriptMergedOutside(work.pr_number);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "fixed after squash\n");
  // 完了の門が worker の tip を名前の場所へ引く(ADR 0356 決定3)—— 追いつき merge の第1親はその tip
  const taskHeadBeforeCatchUp = git(checkoutOf(t.db, repair.id), "rev-parse", "HEAD");
  const completed: any = await completeViaMcp(t, repair.id);
  expect(completed.isError ?? false).toBe(false);

  expect(t.github.requests.at(-1)).toMatchObject({
    branch: `task/${repair.id}`,
    base: "main",
  });
  expect(
    git(
      workspace.path,
      "diff",
      "--name-only",
      `refs/remotes/origin/main...task/${repair.id}`,
    ),
  ).toBe("repair.txt");
  const [head, firstParent, secondParent] = git(
    workspace.path,
    "rev-list",
    "--parents",
    "-n",
    "1",
    `task/${repair.id}`,
  ).split(" ") as [string, string, string];
  expect(firstParent).toBe(taskHeadBeforeCatchUp);
  expect(secondParent).toBe(git(workspace.path, "rev-parse", "refs/remotes/origin/main"));
  expect(git(workspace.path, "show", "-s", "--format=%an%n%cn", head)).toBe(
    "tidepool\ntidepool",
  );
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect((await questions(t)).filter((q: any) => q.status === "todo")).toEqual([]);
});

// 作業台の場面そのもの(本文、取り込み、PR、差分)は landing.test.ts が述べる(ADR 0107 決定3)。ここで述べるのは盤面が組んだ着地が
// 作業台を盤面の workspacesDir の下に開くこと(server.ts の配線)と、retry が走行中の別タスクの checkout を触らないことだけ
it("追いつき merge の conflict は盤面の workspacesDir の下に作業台を開き、そこで解いた retry は走行中の別タスクの checkout を触らない", async () => {
  const { workspace } = await makeLandingWorkspace("squash-catch-up-conflict");
  const work = await landedWork(workspace);
  const repair = attachChild(t, work.id, "repair conflicting after squash");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);

  await squashTaskIntoOrigin(workspace, work.id);
  await changeProtectedFile(workspace, "repair.txt", "protected version\n");
  t.github.scriptMergedOutside(work.pr_number);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "task version\n");
  // ADR 0482 決定5: 立った解き手を人間が cancel した後 —— 追いつきの conflict は作業台と question が受ける。pickup だけを止めて、拾われる前に cancel する
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  const completed: any = await completeViaMcp(t, repair.id);
  expect(completed.isError ?? false).toBe(false);
  const resolver = await vi.waitFor(async () => {
    const raised = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.parent_id === repair.id && task.type === "work");
    expect(raised).toBeDefined();
    return raised;
  });
  expect((await api(t.baseUrl, "POST", `/api/tasks/${resolver.id}/cancel`, {})).status).toBe(200);
  await api(t.baseUrl, "POST", "/api/pause", { paused: false });
  const failure = await vi.waitFor(async () => {
    const raised = (await questions(t)).find((q: any) => q.status === "todo" && q.question_pending_pr_promotion_task_id === repair.id);
    expect(raised).toBeDefined();
    return raised;
  });

  const workbench = realpathSync(workbenchPath(join(t.dir, "workspaces"), { task: repair.id }, "origin/main"));
  expect(() => git(workbench, "merge", "board/origin/main")).toThrow();
  writeFileSync(join(workbench, "repair.txt"), "protected version\n");
  git(workbench, "commit", "-am", "resolve against the protected branch");

  const occupant = await registerWork(t, "keep another checkout occupied");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.worker.started.map((s) => s.id)).toContain(occupant.id));
  const occupantCheckout = checkoutOf(t.db, occupant.id);
  commitWork(occupantCheckout, "occupant.txt", "unrelated running work\n");
  const occupiedHead = git(occupantCheckout, "rev-parse", "HEAD");

  const retried = await api(t.baseUrl, "POST", `/api/tasks/${failure.id}/answer`, { answers: ["retry"] });

  expect(retried.status).toBe(200);
  expect(git(occupantCheckout, "rev-parse", "HEAD")).toBe(occupiedHead);
  expect(git(occupantCheckout, "status", "--porcelain")).toBe("");
});

// ADR 0482 決定6: 解き手の pickup の時点で merge が clean になっていれば、盤面が書く先を進めて解き手を cancel し、worker を起動しない
it("追いつきの conflict で立った解き手は、pickup の時点で merge が clean になっていれば起動されず、盤面が task/<root> を進めて cancel し、昇格が進む", async () => {
  const { workspace } = await makeLandingWorkspace("squash-catch-up-clean-at-pickup");
  const work = await landedWork(workspace);
  const repair = attachChild(t, work.id, "repair conflicting after squash");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  await squashTaskIntoOrigin(workspace, work.id);
  await changeProtectedFile(workspace, "repair.txt", "protected version\n");
  t.github.scriptMergedOutside(work.pr_number);
  commitWork(checkoutOf(t.db, repair.id), "repair-extra.txt", "more of the repair\n");
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "task version\n");
  // 収束は止めず、pickup だけを止めて、解き手が拾われる前の窓を作る
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  expect((await completeViaMcp(t, repair.id)).isError ?? false).toBe(false);
  const resolverOf = async () => (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.parent_id === repair.id && task.type === "work");
  await vi.waitFor(async () => expect(await resolverOf()).toBeDefined());
  const resolver = await resolverOf();
  // 解き手が拾われる前に、保護ブランチ側が task の版に揃った —— merge は clean になる
  await changeProtectedFile(workspace, "repair.txt", "task version\n");

  await api(t.baseUrl, "POST", "/api/pause", { paused: false });

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.github.requests).toContainEqual(expect.objectContaining({ branch: `task/${repair.id}`, base: "main" })));
  expect(t.worker.started.map((s) => s.id)).not.toContain(resolver.id);
  expect((await questions(t)).filter((q: any) => q.status === "todo" && q.question_pending_pr_promotion_task_id === repair.id)).toEqual([]);
});

// ADR 0482 決定6: complete_task の門は、記録した相手側の値を持たない解き手の tip を、差分の判定より先に「含まない」と言って拒む
it("merge を捨てて commit した解き手の complete_task は、相手側を含まないと言って拒まれる(相手側の人間しか書けない path の拒否より先)", async () => {
  const { workspace } = await makeLandingWorkspace("resolver-complete-lacks-counterpart");
  const work = await landedWork(workspace);
  const repair = attachChild(t, work.id, "repair conflicting after squash");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  await squashTaskIntoOrigin(workspace, work.id);
  await changeProtectedFile(workspace, "repair.txt", "protected version\n");
  await changeProtectedFile(workspace, ".mcp.json", "{}\n");
  t.github.scriptMergedOutside(work.pr_number);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "task version\n");
  expect((await completeViaMcp(t, repair.id)).isError ?? false).toBe(false);
  const resolver = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.parent_id === repair.id && task.type === "work");
  await vi.waitFor(() => expect(t.worker.started.map((s) => s.id)).toContain(resolver.id));
  const checkout = checkoutOf(t.db, resolver.id);
  git(checkout, "merge", "--abort");
  commitWork(checkout, "repair.txt", "task version only\n");

  const res = await completeViaMcp(t, resolver.id);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("the task branch tip does not contain ");
  expect(res.content[0].text).toContain("which the board recorded for the merge you resolve");
  expect(res.content[0].text).not.toContain("written only by a human");
});

/** 追いつきの conflict で立った解き手が拾われ、checkout に進行中の merge がある所まで進める。書く先の持ち主(修理)は自分の review_by を持つ。 */
async function resolverAtWork(name: string) {
  const { workspace } = await makeLandingWorkspace(name);
  const work = await landedWork(workspace);
  const repair = attachChild(t, work.id, "repair conflicting after squash");
  expect((await api(t.baseUrl, "PATCH", `/api/tasks/${repair.id}`, { review_flag: true, review_by: [OWNER_REVIEWER] })).status).toBe(200);
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  await squashTaskIntoOrigin(workspace, work.id);
  await changeProtectedFile(workspace, "repair.txt", "protected version\n");
  t.github.scriptMergedOutside(work.pr_number);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "task version\n");
  expect((await completeViaMcp(t, repair.id)).isError ?? false).toBe(false);
  await teardownDone();
  await completeIntegrationReviews(t, repair.id);
  return { ...(await startedResolverOf(repair.id)), workspace };
}

/** 持ち主 `ownerId` に立った解き手が拾われるまで待ち、その行と checkout を返す。 */
async function startedResolverOf(ownerId: string) {
  const resolverOf = async () => (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.parent_id === ownerId && task.type === "work");
  await vi.waitFor(async () => expect(t.worker.started.map((s) => s.id)).toContain((await resolverOf())?.id));
  const resolver = await resolverOf();
  return { resolver, checkout: checkoutOf(t.db, resolver.id) };
}

/** 後始末(merge back と収束)が終わるまで待つ —— 負荷の下では、後始末が走っている間の盤面への読みが接続を落とすことがある(読み直す)。 */
const teardownDone = () => vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined());

/** task の完了を止めた指示の file の承認 question に、止めた session が終わってから答える(ADR 0448 決定4)。 */
async function answerInstructionStop(taskId: string, answer: string) {
  const stop = (await questions(t)).find((q: any) => q.parent_id === taskId && q.status === "todo");
  await t.clock.advance(HOUR);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: [answer] })).status).toBe(200);
}

/** Auditor でない、盤面の知っている reviewer(組み込みの Interviewer)。 */
const OWNER_REVIEWER = DEFAULT_INTERVIEWER_NAME;
const reviewsOf = async (taskId: string) => (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.parent_id === taskId && task.type === "review");
/** 回答や後始末が突いた収束が走る間の読みは接続を落としうる —— 読み直して待つ。 */
const expectReviewsOf = (taskId: string, expected: unknown) => vi.waitFor(async () => expect(await reviewsOf(taskId)).toEqual(expected));
const AUDITOR_REVIEW = [expect.objectContaining({ raw_assignee: null, assignee: DEFAULT_AUDITOR_NAME })];

// ADR 0482 決定8: 解き手の解決が新しい行を持てば review が付く。review_by は解き手自身のもの —— 子の既定に従い、書く先の持ち主のものを継がず
// Auditor に落ちる(spec #4512「review の条件」)
it("新しい行を持つ解決で完了した解き手には完了時レビューが立ち、その担い手は持ち主の review_by でなく Auditor", async () => {
  const { resolver, checkout } = await resolverAtWork("resolver-review-new-line");
  writeFileSync(join(checkout, "repair.txt"), "task version\nprotected version\nwritten by the resolver\n");
  git(checkout, "commit", "--quiet", "-am", "resolve the merge");

  expect((await completeViaMcp(t, resolver.id)).isError ?? false).toBe(false);
  await teardownDone();

  await expectReviewsOf(resolver.id, AUDITOR_REVIEW);
});

// ADR 0448 決定4 ①: 指示の file で止めた完了は、門が判じた記録で後から完了する —— 解決の review もその記録に乗る
it("指示の file を変えて完了が止まった解き手を approve で通すと、conflict していない箇所を変えた解決に完了時レビューが立つ", async () => {
  const { resolver, checkout } = await resolverAtWork("resolver-review-approved");
  writeFileSync(join(checkout, "repair.txt"), "protected version\ntask version\n");
  writeFileSync(join(checkout, "CLAUDE.md"), "A rule the resolver wrote.\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "--quiet", "-m", "resolve the merge");
  expect((await completeViaMcp(t, resolver.id)).isError ?? false).toBe(false);
  await teardownDone();
  expect(await reviewsOf(resolver.id)).toEqual([]);

  await answerInstructionStop(resolver.id, "approve");

  await expectReviewsOf(resolver.id, AUDITOR_REVIEW);
});

// #4516: review の要否は門が判じた tip でだけ分かる —— 指示の file の conflict を並べて解いた解決(門は review を要らないと判じる)を、盤面が戻した
// 版で完了させるなら、判じていない解決として review に回す(fail-closed)
it("指示の file の conflict を並べて解いた解き手を revert and continue で通すと、盤面が戻した版に完了時レビューが立つ", async () => {
  const { resolver, checkout, workspace } = await resolverAtWork("resolver-review-reverted");
  // setup: 解き手が走っている間に、conflict した file を installer が指示の file と宣言した(ADR 0448 決定2)
  workspace.instruction_paths = ["repair.txt"];
  writeFileSync(join(checkout, "repair.txt"), "protected version\ntask version\n");
  git(checkout, "commit", "--quiet", "-am", "resolve the merge");
  expect((await completeViaMcp(t, resolver.id)).isError ?? false).toBe(false);
  await teardownDone();
  expect(await reviewsOf(resolver.id)).toEqual([]);

  await answerInstructionStop(resolver.id, "revert and continue");

  await expectReviewsOf(resolver.id, AUDITOR_REVIEW);
});

/** setup: 書く先の持ち主 `ownerId` の着地を終えた記録 —— 走っている解き手の (書く先, 保護ブランチ) は収束にもう導かれない(ADR 0504 決定1)。収束が記録を
 *  書けば同じ回に走っている解き手を退かせる(tests/conflict-receiver-retires.test.ts)ので、完了の門の窓を作るために記録だけを置く。 */
function endOwnerLanding(ownerId: string, workspace: WorkspaceConfig) {
  const tip = git(workspace.path, "rev-parse", `task/${ownerId}`);
  appendEvent(t.db, { taskId: ownerId, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "nothing_to_land", base: "refs/remotes/origin/main", landed_tip: tip }, at: t.clock.now() });
  return tip;
}

/** 盤面の名義で退いた解き手 —— 完了せず、書く先へ merge back されず、review も workspace の Quarantine も立たない(ADR 0504 決定2・3)。 */
async function expectRetiredWithoutCompleting(resolver: { id: string; parent_id: string }, workspace: WorkspaceConfig, ownerTip: string) {
  await teardownDone();
  const cancelled = (await api(t.baseUrl, "GET", `/api/tasks/${resolver.id}/events`)).json.find(({ kind }: any) => kind === "task_cancelled");
  expect(cancelled).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_retired: { reason: "landing_ended", task: resolver.parent_id } } });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${resolver.id}`)).json.status).toBe("cancelled");
  expect(git(workspace.path, "rev-parse", `task/${resolver.parent_id}`)).toBe(ownerTip);
  expect(await reviewsOf(resolver.id)).toEqual([]);
  expect(await servedQuarantineQuestion(t, "workspace", workspace.name)).toBeUndefined();
}

// ADR 0504 決定3: 解き手の完了の門 —— 書く先の着地が終わった後の complete_task は、完了させずに盤面の名義で cancel して session を終える
it("書く先の持ち主の着地が終わった後に complete_task を呼んだ解き手は、merge back されず、review も Quarantine も立てずに盤面の名義で cancel される", async () => {
  const { resolver, checkout, workspace } = await resolverAtWork("resolver-retired-at-completion");
  writeFileSync(join(checkout, "repair.txt"), "protected version\ntask version\n");
  git(checkout, "commit", "--quiet", "-am", "resolve the merge");
  const ownerTip = endOwnerLanding(resolver.parent_id, workspace);

  const completed = await completeViaMcp(t, resolver.id);

  expect(completed.isError ?? false, JSON.stringify(completed)).toBe(false);
  expect(JSON.parse((completed.content as [{ text: string }])[0].text)).toMatchObject({ id: resolver.id, status: "cancelled" });
  await expectRetiredWithoutCompleting(resolver, workspace, ownerTip);
});

// ADR 0504 決定3: 指示の file の承認が止めた完了を通すときも同じ門 —— 書く先の着地が終わっていれば、完了させずに盤面の名義で cancel する
it("指示の file を変えて完了が止まった解き手を、書く先の持ち主の着地が終わった後に approve しても、完了せず盤面の名義で cancel される", async () => {
  const { resolver, checkout, workspace } = await resolverAtWork("resolver-retired-at-instruction-approval");
  writeFileSync(join(checkout, "repair.txt"), "protected version\ntask version\n");
  writeFileSync(join(checkout, "CLAUDE.md"), "A rule the resolver wrote.\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "--quiet", "-m", "resolve the merge");
  expect((await completeViaMcp(t, resolver.id)).isError ?? false).toBe(false);
  await teardownDone();
  const stop = (await questions(t)).find((q: any) => q.parent_id === resolver.id && q.status === "todo");
  const ownerTip = endOwnerLanding(resolver.parent_id, workspace);

  // 時計を進めない —— 毎時の収束が先に走れば、それが解き手を退かせる
  const answered = await api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: ["approve"] });

  expect(answered.status, JSON.stringify(answered.json)).toBe(200);

  await expectRetiredWithoutCompleting(resolver, workspace, ownerTip);
});

it("追いつきの git 道具が壊れた失敗を conflict と偽らず PR 昇格失敗 question に残す", async () => {
  const { workspace } = await makeLandingWorkspace("squash-catch-up-tool-error");
  const work = await landedWork(workspace);
  const repair = attachChild(t, work.id, "repair before a git tool error");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);

  await squashTaskIntoOrigin(workspace, work.id);
  t.github.scriptMergedOutside(work.pr_number);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "repair survives tool failure\n");
  // 完了の門はタスクブランチの ref を名前の場所に書く(ADR 0356 決定3)ので、lock は門の後・後始末の前に置く
  t.containers.hold(repair.id);
  const completed: any = await completeViaMcp(t, repair.id);
  expect(completed.isError ?? false).toBe(false);
  writeFileSync(
    join(workspace.path, ".git", "refs", "heads", "task", `${repair.id}.lock`),
    "locked\n",
  );
  t.containers.fireEmpty(String(sessionId(t.db, repair.id)));
  // 後始末と収束は回収の観測の後ろで非同期に走る
  for (let i = 0; i < 200 && !(await questions(t)).some((q: any) => q.question_pending_pr_promotion_task_id === repair.id); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const failure = (await questions(t)).find(
    (q: any) => q.status === "todo" && q.question_pending_pr_promotion_task_id === repair.id,
  );
  expect(failure.purpose).toContain("cannot lock ref");
  expect(failure.purpose).not.toContain("does not merge cleanly");
  expect(failure.purpose).not.toContain("conflict");
  expect(await servedQuarantineQuestion(t, "workspace", "squash-catch-up-tool-error")).toBeUndefined();
});

it("push の失敗は PR 昇格失敗 question として人間に見える", async () => {
  const { workspace } = await makeLandingWorkspace("push-failure");
  const work = await landedWork(workspace);
  t.github.scriptPushFailure(new Error("remote hung up after upload"));

  await completeRepair(work);

  expect(t.github.pushes).toHaveLength(1);
  expect((await questions(t)).filter((q: any) => q.status === "todo")).toMatchObject([
    { question_pending_pr_promotion_task_id: work.id },
  ]);
});
