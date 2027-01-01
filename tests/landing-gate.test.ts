import { afterEach, expect, it, vi } from "vitest";
import { latestEventOfTask } from "../src/events.js";
import { getTask } from "../src/tasks.js";
import { HAND_OVER_AFTER } from "../src/triage.js";
import { FakeAttributionClient } from "./fakes.js";
import {
  api,
  attachChild,
  bootTidepool, 
  checkoutOf,children,
  commitWork,
  completeByKindViaMcp,
  completeIntegrationReviews,
  completeIntegrationReviewViaMcp,
  completeViaMcp,
  deliverMergeBacksNow,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  handOver,
  logLine,
  makeLandingWorkspace,
  makeWorkspace,
  mcpClient,
  questions,
  registerWork,
  type Tidepool,
} from "./harness.js";
import { settleConflictingRepair } from "./landing-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;

afterEach(async () => {
  await t?.stop();
});

/** 完了 → slot が空く → 次の todo が拾われる、を待たずに任意のタスクを slot へ入れる。
 *  MCP の verb は slot task にしか attribution できない。 */
async function pickUp(pool: Tidepool, taskId: string): Promise<void> {
  await api(pool.baseUrl, "POST", `/api/tasks/${taskId}/move`, { after: null });
  await pool.clock.advance(HOUR);
}

it("purely-local: 未決着の付帯子がある間は着地 question を立てず、付帯子の完了で立つ", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");

  expect((await completeViaMcp(t, task.id)).isError ?? false).toBe(false);

  expect(await questions(t)).toEqual([]);
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.type === "review" && candidate.parent_id === task.id,
  );
  expect(review).toBeDefined();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json).toContainEqual(
    expect.objectContaining({
      actor_id: "tidepool",
      origin: "board",
      kind: "landing_deferred",
      payload: { kind: "landing_deferred", reason: "attached_children", count: 1 },
    }),
  );

  await pickUp(t, review.id);
  await completeIntegrationReviewViaMcp(t, review.id);

  const landing = await questions(t);
  expect(landing).toHaveLength(1);
  expect(landing[0]).toMatchObject({
    question_pending_local_merge_task_id: task.id,
    question_items: [{ options: ["merge", "hold"] }],
  });
});

it("remote-backed(escalate): 付帯子が未決着なら PR を開かず、決着後に PR と merge question が立つ", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship remotely");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");

  await completeViaMcp(t, task.id);

  expect(t.github.requests).toEqual([]);
  expect(await questions(t)).toEqual([]);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.type === "review" && candidate.parent_id === task.id,
  );
  await pickUp(t, review.id);
  await completeIntegrationReviewViaMcp(t, review.id);

  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.branch).toBe(`task/${task.id}`);
  expect(await questions(t)).toMatchObject([{ question_pending_merge_pr: 1 }]);
});

it("remote-backed(auto_if_ci_green、risk なし): 付帯子が未決着なら auto-merge キューに入らず、決着後に無人 merge へ進む", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship unattended");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");

  await completeViaMcp(t, task.id);

  t.github.scriptCiStatus("success");
  await t.clock.advance(60 * 1000); // auto-merge poll ticks with nothing queued
  expect(t.github.requests).toEqual([]);
  expect(t.github.merged).toEqual([]);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.type === "review" && candidate.parent_id === task.id,
  );
  await pickUp(t, review.id);
  await completeIntegrationReviewViaMcp(t, review.id);

  expect(t.github.requests).toHaveLength(1);
  await t.clock.advance(60 * 1000);
  expect(t.github.merged).toEqual([{ path: workspace.path, number: 1 }]);
});

it("remote-backed(external): 付帯子の決着後に PR が開く", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "external", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship to an outside merge surface");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");

  await completeViaMcp(t, task.id);
  expect(t.github.requests).toEqual([]);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.type === "review" && candidate.parent_id === task.id,
  );
  await pickUp(t, review.id);
  await completeIntegrationReviewViaMcp(t, review.id);

  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.branch).toBe(`task/${task.id}`);
  expect(await questions(t)).toEqual([]);
});

it("purely-local: 人間が付帯子を cancel しても着地する — cancel も決着である", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship despite the cancelled review");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  // human 宛て: slot に入らない付帯子。agent 宛てだと完了の後始末の poll が統合点レビューより先に拾う(ADR 0119 決定3)
  const attached = attachChild(t, task.id, "review the feature", "human");

  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  expect(await questions(t)).toEqual([]);

  const cancelled = await api(t.baseUrl, "POST", `/api/tasks/${attached.id}/cancel`, {});

  expect(cancelled.status).toBe(200);
  expect(await questions(t)).toMatchObject([
    { question_pending_local_merge_task_id: task.id },
  ]);
});

it("purely-local: 人間が付帯子を complete しても着地する", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship after the human check");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  const attached = attachChild(t, task.id, "check the feature by hand", "human");

  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  expect(await questions(t)).toEqual([]);

  const completed = await api(t.baseUrl, "POST", `/api/tasks/${attached.id}/complete`, { conclusion: "done" });

  expect(completed.status).toBe(200);
  expect(await questions(t)).toMatchObject([
    { question_pending_local_merge_task_id: task.id },
  ]);
});

it("待機中に付いた2つ目の付帯子が着地をもう一度待たせ、landing_deferred は重複しない", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship after two attached children");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);

  // 待っている間に異議修理が付く — 門は着地の瞬間に読み直される(ADR 0092 決定3)
  const repair = attachChild(t, task.id, "repair: ship after two attached children", "human");
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.type === "review" && candidate.parent_id === task.id,
  );
  await pickUp(t, review.id);
  await completeIntegrationReviewViaMcp(t, review.id);

  expect(await questions(t)).toEqual([]);
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json;
  expect(events.filter((event: any) => event.kind === "landing_deferred")).toHaveLength(1);

  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/complete`, { conclusion: "done" });

  expect(await questions(t)).toMatchObject([
    { question_pending_local_merge_task_id: task.id },
  ]);
});

it("決着済み分解子に付いた異議修理が未決着なら、親の着地は待つ", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "integrate the feature");
  await t.clock.advance(HOUR);
  const decomposer = await mcpClient(t.mcpBaseUrl, parent.id);
  await decomposer.callTool({
    name: "decompose",
    arguments: {
      reason: "the child can be implemented independently",
      children: [
        {
          title: "implement the child",
          purpose: "finish one part",
          completion_criteria: "the child artifact exists",
        },
      ],
    },
  });
  await decomposer.close();
  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.parent_id === parent.id && candidate.type === "work",
  );
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, child.id), "child.txt", "child work\n");
  await completeViaMcp(t, child.id);

  // 決着済みの分解子へ付いた修理 — 系譜経由で親のタスクブランチへ流れ込むので、
  // 親の着地はこれも待つ(ADR 0092 決定1 / ADR 0053)
  const repair = attachChild(t, child.id, "repair: implement the child", "human");
  await t.clock.advance(HOUR);
  await completeViaMcp(t, parent.id);
  await completeIntegrationReviews(t, parent.id);

  expect(await questions(t)).toEqual([]);

  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/complete`, { conclusion: "done" });

  expect(await questions(t)).toMatchObject([
    { question_pending_local_merge_task_id: parent.id },
  ]);
});

it("差分ゼロの完了は付帯子に関係なく着地対象なしを即座に記録する", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "inspect without changing files");
  await t.clock.advance(HOUR);

  await completeViaMcp(t, task.id);

  const events = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json;
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: "nothing_to_land",
      // ADR 0500 決定1: event の一覧にも着地した tip(そのときの根の tip)が載る
      payload: { kind: "nothing_to_land", base: "main", landed_tip: expect.stringMatching(/^[0-9a-f]{40}$/) },
    }),
  );
  expect(events.filter((event: any) => event.kind === "landing_deferred")).toEqual([]);
  expect(await questions(t)).toEqual([]);
});

it("付帯子が abandon で決着した場合も着地する", async () => {
  const grace = 30 * 60 * 1000;
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    watchdog: { timeLimits: { work: 90 * 60 * 1000 }, grace },
  });
  const task = await registerWork(t, "ship despite the abandoned repair");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  // 完了の後始末が空けた slot には、tick を待たずに統合点レビューが入る(ADR 0119 決定3)。付帯子はその後に
  // 付ける —— 先に付けると、その poll がレビューより先に付帯子を拾う
  await new Promise((resolve) => setImmediate(resolve));
  const attached = attachChild(t, task.id, "repair: ship despite the abandoned repair");
  await completeIntegrationReviews(t, task.id);
  expect(await questions(t)).toEqual([]);

  // レビューの後始末の完走で付帯子が拾われている(ADR 0119 決定3)
  await t.clock.advance(90 * 60 * 1000); // SIGTERM
  await t.clock.advance(grace); // SIGKILL — failure question が立つ
  const failure = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.type === "question" && candidate.parent_id === attached.id,
  );

  await api(t.baseUrl, "POST", `/api/tasks/${failure.id}/answer`, { answers: ["abandon"] });

  expect((await api(t.baseUrl, "GET", `/api/tasks/${attached.id}`)).json.status).toBe("cancelled");
  expect(await questions(t)).toMatchObject([
    { question_pending_local_merge_task_id: task.id },
  ]);
});

it("付帯子の付帯子(修理に付いたレビュー)も、根の着地を待たせる", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  const repair = attachChild(t, task.id, "repair the feature", "human");
  const repairReview = attachChild(t, repair.id, "review the repair", "human");

  await completeViaMcp(t, task.id);
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/complete`, { conclusion: "done" });
  await completeIntegrationReviews(t, task.id);

  // 修理は決着したが、その成果は根のブランチへ流れ込んでおり、そのレビューが未決着
  expect(await questions(t)).toEqual([]);

  await api(t.baseUrl, "POST", `/api/tasks/${repairReview.id}/complete`, { conclusion: "done" });

  expect(await questions(t)).toMatchObject([
    { question_pending_local_merge_task_id: task.id },
  ]);
});

it("着地済みの根の下で自分が着地の根になった付帯子も、自分の付帯子の決着で着地する", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  const [landing] = await questions(t);
  await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, { answers: ["merge"] });

  // 着地後に付いた修理は保護ブランチと同じ地点から切られるので、自分が着地の根になる
  const repair = attachChild(t, task.id, "repair the landed feature");
  const repairReview = attachChild(t, repair.id, "review the repair", "human");
  await pickUp(t, repair.id);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "repaired\n");
  await completeViaMcp(t, repair.id);
  expect((await questions(t)).filter((q: any) => q.status === "todo")).toEqual([]);

  await api(t.baseUrl, "POST", `/api/tasks/${repairReview.id}/complete`, { conclusion: "done" });

  expect((await questions(t)).filter((q: any) => q.status === "todo")).toMatchObject([
    { question_pending_local_merge_task_id: repair.id },
  ]);
});

/** 異議は log entry に対して出る — 完了を出した記録(`completion_reported`)がそのエントリ。 */
const completionEntry = async (pool: Tidepool, taskId: string): Promise<any> => latestEventOfTask(pool.db, taskId, "completion_reported");

/** 渡した異議から立った子(修理 + RCA レビュー)を全部決着させる。渡すことが促す poll が
 *  すでに1つを slot へ入れているので、in_progress のものから順に完了させる。 */
async function settleAttachedChildren(pool: Tidepool, taskId: string): Promise<void> {
  for (let round = 0; ; round++) {
    expect(round, "attached children keep appearing").toBeLessThan(10);
    const board = (await api(pool.baseUrl, "GET", "/api/tasks")).json;
    const pending = board.filter(
      (candidate: any) =>
        candidate.parent_id === taskId && !["done", "cancelled"].includes(candidate.status),
    );
    if (pending.length === 0) return;
    const child = pending.find((candidate: any) => candidate.status === "in_progress") ?? pending[0];
    if (child.status !== "in_progress") await pickUp(pool, child.id);
    const res = await completeByKindViaMcp(pool, child);
    expect(res.isError ?? false).toBe(false);
  }
}

/** Complete an external-dial work task while an objection against its running
 *  session is still waiting to be handed over to repair. */
async function completeObjectedExternalWorkAndExpectNoPr(): Promise<any> {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "external", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the objected feature");
  await t.clock.advance(HOUR);
  await api(t.baseUrl, "POST", "/api/triage/objection", {
    entry_id: logLine(t, task.id, "ship the implementation as written"),
    comment: "the implementation still needs the agreed repair",
  });
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");

  expect((await completeViaMcp(t, task.id)).isError ?? false).toBe(false);
  expect(t.github.requests).toEqual([]);
  return task;
}

it("remote-backed(external): 異議中の完了は PR を開かず、修理へ渡して付帯子が決着した後に開く", async () => {
  const task = await completeObjectedExternalWorkAndExpectNoPr();

  await handOver(t);
  expect(t.github.requests).toEqual([]);

  await settleAttachedChildren(t, task.id);

  expect(t.github.requests).toHaveLength(1);
});

it("渡しても修理も RCA も立たない異議なら、渡すことが促す poll の収束が、待たせていた着地を時計を進めずに進める", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox"), attributionClient });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  // 取りやめた子の判断に直す成果は無く、好みの異議は RCA を要さない
  const dropped = attachChild(t, task.id, "the dropped part");
  const entry = logLine(t, dropped.id, "use red");
  await api(t.baseUrl, "POST", `/api/tasks/${dropped.id}/cancel`, {});
  attributionClient.scriptJudgment(entry, { cause: "preference", evidence: "taste" });
  await api(t.baseUrl, "POST", "/api/triage/objection", { entry_id: entry, comment: "use blue" });
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  expect(await questions(t)).toEqual([]);

  await handOver(t);

  await vi.waitFor(async () => expect(await questions(t)).toMatchObject([{ question_pending_local_merge_task_id: task.id }]));
  expect(await children(t, dropped.id)).toEqual([]);
});

it("remote-backed(external): 期限で渡った異議でも付帯子の決着後に PR が開く", async () => {
  const task = await completeObjectedExternalWorkAndExpectNoPr();

  await t.clock.advance(HAND_OVER_AFTER);
  expect(t.github.requests).toEqual([]);

  await settleAttachedChildren(t, task.id);

  expect(t.github.requests).toHaveLength(1);
});

/** 門(#402)を抜けて question が立った**後**に付帯子が付く盤面 — 回答時検証が要る理由そのもの。 */
async function landingQuestionThenAttachedChild(): Promise<{ task: any; landing: any; workspace: any }> {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  const [landing] = await questions(t);
  attachChild(t, task.id, "repair: ship the feature", "human");
  return { task, landing, workspace };
}

it("着地 question への merge 回答は、後から付いた未決着の付帯子を理由に 409 になり question は開いたまま", async () => {
  const { task, landing, workspace } = await landingQuestionThenAttachedChild();

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, {
    answers: ["merge"],
  });

  expect(answered).toMatchObject({
    status: 409,
    json: { error: "cannot merge yet: 1 attached child task(s) unsettled" },
  });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${landing.id}`)).json).toMatchObject({
    status: "todo",
    question_answer: null,
  });
  expect(git(workspace.path, "rev-list", "--count", `main..task/${task.id}`)).toBe("1");
});

// ADR 0492 決定3・4: 決着済みの書く先の生きている受け手は根の着地を待たせる —— 拒否文そのものは landing-3 のローカル着地の回答が言う(ADR 0107 決定3)
it("決着済みの根の書く先に merge back の作業台の question が開いている間、着地 question への merge 回答は 409 になり question は開いたまま", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  const [landing] = await questions(t);
  // setup: 根の書く先と conflict する done の修理 —— 収束の書く先の pass が作業台の question で受ける
  await settleConflictingRepair(t.db, t.clock, workspace, getTask(t.db, task.id)!);
  deliverMergeBacksNow(t.db, workspace, t.clock.now());
  const receiver = (await questions(t)).find((q: any) => q.status === "todo" && q.question_merge_back_target === `task/${task.id}`);

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, { answers: ["merge"] });

  expect(answered).toMatchObject({
    status: 409,
    json: { error: expect.stringContaining(`the open merge back workbench question(s) (${receiver.id})`) },
  });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${landing.id}`)).json).toMatchObject({ status: "todo", question_answer: null });
});

it("hold は付帯子が未決着でも受理される — 着地しない決定はいつでもできる", async () => {
  const { task, landing, workspace } = await landingQuestionThenAttachedChild();
  const entry = await completionEntry(t, task.id);
  await api(t.baseUrl, "POST", "/api/triage/objection", {
    entry_id: entry.id,
    comment: "この方針では直らない — やり直してほしい",
  });

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, {
    answers: ["hold"],
  });

  expect(answered.status).toBe(200);
  expect(git(workspace.path, "rev-list", "--count", `main..task/${task.id}`)).toBe("1");
});

it("まだ修理へ渡していない異議は、着地 question への merge 回答を 409 にする", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the objected feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  const [landing] = await questions(t);
  const entry = await completionEntry(t, task.id);
  await api(t.baseUrl, "POST", "/api/triage/objection", {
    entry_id: entry.id,
    comment: "この完了報告の判断に異議がある",
  });

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, {
    answers: ["merge"],
  });

  expect(answered).toMatchObject({
    status: 409,
    json: { error: "cannot merge yet: 1 objection(s) to this work are not handed over to repair yet; hand them over in the conversation, or the board does it 30 minutes after the last one" },
  });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${landing.id}`)).json).toMatchObject({
    status: "todo",
    question_answer: null,
  });
});

it("分解子の判断への異議も親の着地 question を 409 にし、渡した後は付帯子として捕まり、決着で受理される", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "integrate the feature");
  await t.clock.advance(HOUR);
  const decomposer = await mcpClient(t.mcpBaseUrl, parent.id);
  await decomposer.callTool({
    name: "decompose",
    arguments: {
      reason: "the child can be implemented independently",
      children: [
        {
          title: "implement the child",
          purpose: "finish one part",
          completion_criteria: "the child artifact exists",
        },
      ],
    },
  });
  await decomposer.close();
  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (candidate: any) => candidate.parent_id === parent.id && candidate.type === "work",
  );
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, child.id), "child.txt", "child work\n");
  await completeViaMcp(t, child.id);
  await t.clock.advance(HOUR);
  await completeViaMcp(t, parent.id);
  await completeIntegrationReviews(t, parent.id);
  const [landing] = await questions(t);
  const entry = await completionEntry(t, child.id);
  await api(t.baseUrl, "POST", "/api/triage/objection", {
    entry_id: entry.id,
    comment: "分解子の判断に異議がある",
  });

  const objected = await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, {
    answers: ["merge"],
  });

  expect(objected).toMatchObject({
    status: 409,
    json: { error: "cannot merge yet: 1 objection(s) to this work are not handed over to repair yet; hand them over in the conversation, or the board does it 30 minutes after the last one" },
  });

  // 渡せば修理子になる — 以後は (b) ではなく (a) の付帯子側で捕まる
  await handOver(t);
  const bundled = await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, {
    answers: ["merge"],
  });

  expect(bundled.status).toBe(409);
  expect(bundled.json.error).toContain("attached child task(s) unsettled");

  await settleAttachedChildren(t, child.id);
  const landed = await api(t.baseUrl, "POST", `/api/tasks/${landing.id}/answer`, {
    answers: ["merge"],
  });

  expect(landed.status).toBe(200);
  expect(git(workspace.path, "rev-list", "--count", `main..task/${parent.id}`)).toBe("0");
});

it("PR の merge question も同じ検証を通る — 未決着の付帯子があれば CI も見ずに 409", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship remotely");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  const [merge] = await questions(t);
  attachChild(t, task.id, "repair: ship remotely", "human");
  t.github.scriptCiStatus("success");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${merge.id}/answer`, {
    answers: ["merge"],
  });

  expect(answered).toMatchObject({
    status: 409,
    json: { error: "cannot merge yet: 1 attached child task(s) unsettled" },
  });
  expect(t.github.merged).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${merge.id}`)).json).toMatchObject({
    status: "todo",
    question_answer: null,
  });
});
