import { afterEach, expect, it } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type AllocationTarget, allocationInput, allocationTargets, buildAllocationReviewInput } from "../src/allocation-review.js";
import { BoardCallUsageError, listBoardCalls } from "../src/board-call-usage.js";
import { CliAuthError, RowRefusalError } from "../src/cli-auth.js";
import { openDb } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { applyExecutionSettingsChange } from "../src/execution-setting.js";
import { setHumanShare } from "../src/human-share.js";
import { refireRetrospectiveCalls } from "../src/retrospective.js";
import { cancelTaskDirectly, completeTask, getTask, listChildren, recordTaskLog, registerTask } from "../src/tasks.js";
import { reportProviderUsage } from "../src/throttle.js";
import { tierIdOf } from "../src/tier.js";
import { BOARD_CALL_USAGE, FakeAllocationClient, noRetrospectiveCalls } from "./fakes.js";
import { api, bootTidepool, HOUR, HUMAN_WEBUI, humanDecomposeTaskViaWebui, markPickedUp, mcpClient, nextPoll, QUIET_EXIT, questions, queueWork, REVIEW_COMPLETION, reviewCompletion, WORKER_SPAWNED as spawned, type Tidepool, WORK_COMPLETION } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

const recordedExit = {
  kind: "worker_exited" as const,
  ...QUIET_EXIT,
  worker_spawned_event_id: 7,
  output_closed: true,
};

const usage = {
  input_tokens: 100,
  output_tokens: 20,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  estimated_cost_usd: 1.5,
};

const observations = {
  model_swaps: [
    { from: "sonnet", to: "opus", scope: "session" as const, category: "cyber" },
    { from: null, to: "sonnet", scope: null, category: null },
  ],
  refusals: ["cyber", null],
};

it("配分評価の入力は verdict・review の作業記録・実行設定と出所・走った段・usage・行動列マーカーの計数から組まれる", () => {
  expect(
    buildAllocationReviewInput({
      verdict: "accepted with one nit",
      review_log: [{ id: 3, line: "fine" }],
      tier: "standard",
      spawned,
      exited: {
        ...recordedExit,
        usage,
        ...observations,
      },
      markers: ["decision", "commit", "commit", "compaction"],
    }),
  ).toEqual({
    verdict: "accepted with one nit",
    review_log: [{ id: 3, line: "fine" }],
    setting: {
      provider: "anthropic",
      model: "opus",
      effort: "high",
      source: { tier: "task", provider: "only" },
    },
    tier: "standard",
    usage,
    output_observations: observations,
    actions: { compactions: 1, commits: 2 },
  });
});

it("usage と Precedent の episode が無い(投影前の)session は null で区別され、空の観測とは混ざらない", () => {
  expect(
    buildAllocationReviewInput({
      verdict: null,
      review_log: [],
      tier: "economy",
      spawned,
      exited: undefined,
      markers: null,
    }),
  ).toMatchObject({ verdict: null, review_log: [], tier: "economy", usage: null, actions: null, output_observations: null });
});

it("復旧が transcript を読めなかった Claude の session は、exit に値があっても出力の観測をまとめて null にする(ADR 0432 決定2)", () => {
  expect(
    buildAllocationReviewInput({
      verdict: null,
      review_log: [],
      tier: "economy",
      spawned,
      exited: { ...recordedExit, usage: null, ...observations, exit_observed: false, stream_read: false },
      markers: null,
    }),
  ).toMatchObject({ output_observations: null });
});

it("Claude の session は exit に差し替えと拒否が無ければ空の観測を渡す(ADR 0432 決定2)", () => {
  expect(
    buildAllocationReviewInput({
      verdict: null,
      review_log: [],
      tier: "economy",
      spawned,
      exited: {
        ...recordedExit,
        usage: null,
        model_swaps: [],
        refusals: [],
      },
      markers: null,
    }),
  ).toMatchObject({ output_observations: { model_swaps: [], refusals: [] } });
});

it("Codex の session は Episode や exit に値があっても、出力の観測と行動列の欄を入力に持たない(ADR 0432 決定2・4)", () => {
  const input = buildAllocationReviewInput({
    verdict: null,
    review_log: [],
    tier: "economy",
    spawned: { ...spawned, harness: "codex", provider: "openai", model: "gpt-6.2-sol" },
    exited: { ...recordedExit, usage, ...observations },
    markers: ["decision", "memory"],
  });

  expect(input).not.toHaveProperty("output_observations");
  expect(input).not.toHaveProperty("actions");
});

/** Recorded subject session and review completion for the allocation-input domain seam. */
function recordedAllocation(t: Tidepool, session: typeof spawned, requestedTier?: string): AllocationTarget {
  const at = t.clock.now();
  const work = registerTask(t.db, { type: "work", title: "subject", purpose: "p", completion_criteria: "c", tier: requestedTier }, at, ...HUMAN_WEBUI);
  markPickedUp(t.db, work.id, at, "reef-crab");
  const review = registerTask(t.db, { type: "review", title: "review", purpose: "p", completion_criteria: "c", parent_id: work.id }, at, ...HUMAN_WEBUI);
  const spawnedId = appendEvent(t.db, { taskId: work.id, actorId: "reef-crab", origin: "board", at, payload: session });
  const completedId = appendEvent(t.db, { taskId: review.id, actorId: HUMAN_ACTOR_ID, origin: "webui", at, payload: { kind: "task_completed" } });
  return { reviewed_task_id: work.id, review_task_id: review.id, spawned_event_id: spawnedId, completed_event_id: completedId };
}

it.each([
  { source: "agent", tier: "frontier", requestedTier: undefined },
  { source: "board", tier: "economy", requestedTier: undefined },
  { source: "task", tier: "standard", requestedTier: "standard" },
] as const)("$source 出所の入力は対象 session が走った段 $tier と出所を持ち、requested_tier は持たない", async ({ source, tier, requestedTier }) => {
  t = await bootTidepool();
  const target = recordedAllocation(t, { ...spawned, tier_id: tierIdOf(t.db, tier), source: { ...spawned.source, tier: source } }, requestedTier);
  // A later spawn must not change the session this target evaluates.
  appendEvent(t.db, { taskId: target.reviewed_task_id, actorId: "reef-crab", origin: "board", at: t.clock.now(), payload: { ...spawned, tier_id: tierIdOf(t.db, "economy") } });

  const input = allocationInput(t.db, target);

  expect(input).toMatchObject({ tier, setting: { source: { tier: source } } });
  expect(input).not.toHaveProperty("requested_tier");
});

it("対象 session の段を論理削除しても、入力は消したときの名前を持つ", async () => {
  t = await bootTidepool();
  applyExecutionSettingsChange(t.db, { setting: "insert_tier", name: "retired", description: "A former quality floor.", position: 1 }, "webui", t.clock.now());
  const target = recordedAllocation(t, { ...spawned, tier_id: tierIdOf(t.db, "retired"), source: { ...spawned.source, tier: "agent" } });
  applyExecutionSettingsChange(t.db, { setting: "delete_tier", name: "retired" }, "webui", t.clock.now());

  const input = allocationInput(t.db, target);

  expect(input.tier).toBe("retired");
});

function pendingAllocationReview() {
  const db = openDb(":memory:");
  const at = new Date("2026-10-19T00:00:00.000Z");
  const work = registerTask(db, { type: "work", title: "subject", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  appendEvent(db, { taskId: work.id, actorId: "reef-crab", origin: "board", at, payload: spawned });
  completeTask(db, getTask(db, work.id)!, WORK_COMPLETION, "reef-crab", at, "worker");
  const review = listChildren(db, work.id).find((child) => child.type === "review")!;
  return { db, at, work, review };
}

it("verdict は統合レビューの受理の値、review_log は修理を立てた初回の指摘と、その指摘の文を添えた答えも含む作業記録の全部で、メモを指さない(ADR 0551 決定6)", () => {
  const { db, at, review } = pendingAllocationReview();
  recordTaskLog(db, review, { findings: [{ finding: "the last line is lost", handling: "repair", repair_instruction: "read it", notes: [1] }] }, "fugu", at, "worker");
  const [repair] = humanDecomposeTaskViaWebui(db, review, { reason: "file the finding", children: [{ title: "fix it", purpose: "p", completion_criteria: "c" }] }, at);
  cancelTaskDirectly(db, repair!, null, at, {}, "webui");
  markPickedUp(db, review.id, at, "fugu");
  const current = getTask(db, review.id)!;
  const first = listEvents(db, review.id).find(({ kind }) => kind === "finding_recorded")!.id;
  recordTaskLog(db, review, { finding_answers: [{ answered: first, handling: "left", reason: "nobody repaired it", notes: [1] }] }, "fugu", at, "worker");
  completeTask(db, current, { ...reviewCompletion(db, current), findings: [{ finding: "the docs lag", handling: "left", reason: "minor" }] }, "fugu", at, "worker");

  const input = allocationInput(db, allocationTargets(db)[0]!);

  expect(input.verdict).toBe("repair_not_completed");
  const id = expect.any(Number);
  expect(input.review_log).toEqual([
    { id, finding: "the last line is lost", handling: "repair", repair_instruction: "read it" },
    // 修理の子を立てた分解の行
    { id, line: expect.any(String) },
    { id, answered_finding: { id: first, finding: "the last line is lost" }, handling: "left", reason: "nobody repaired it" },
    expect.objectContaining({ id, finding: "the docs lag", handling: "left", reason: "minor" }),
    expect.objectContaining({ id, conclusion: REVIEW_COMPLETION.completion.conclusion }),
  ]);
});

/** 統合点レビューが完了した work task を1つ持つ盤面で、配分評価の Board call を sweep から撃つ。 */
async function reviewAllocationOnBoard(allocationClient: FakeAllocationClient) {
  const { db, at, work, review } = pendingAllocationReview();
  completeTask(db, review, REVIEW_COMPLETION, "fugu", at, "worker");
  refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, allocationClient }, () => at);
  await new Promise((resolve) => setImmediate(resolve));
  return { db, work, at };
}

/** 判定の段の Board call が撃つ行(種の表の judgement tier)で残る、配分評価1回の行。 */
const allocationRow = (at: Date) => ({ use: "allocation_review", provider: "anthropic", model: "claude-fable-5-2", effort: "medium", fragments: null, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, createdAt: at.toISOString() });

it("配分評価は、撃った行の Provider / model / effort で allocation_review の行を1つ残す(ADR 0299 決定1)", async () => {
  const { db, at } = await reviewAllocationOnBoard(new FakeAllocationClient());

  expect(listBoardCalls(db)).toEqual([allocationRow(at)]);
});

it("配分評価の答えが schema に合わなくても allocation_review の行は残り、失敗は今どおり allocation_review_failed に残る(ADR 0299 決定3)", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new BoardCallUsageError("answer did not match the schema", { provider: "anthropic", model: "claude-fable-5-2", effort: "medium" }, BOARD_CALL_USAGE));

  const { db, work, at } = await reviewAllocationOnBoard(allocationClient);

  expect(listBoardCalls(db)).toEqual([allocationRow(at)]);
  expect(listEvents(db, work.id).filter((e) => e.payload.kind === "allocation_review_failed").map((e) => e.payload)).toEqual([
    expect.objectContaining({ reason: "Board call failed: answer did not match the schema" }),
  ]);
});

/** A root work task with one recorded worker session (spawn + exit), completed
 *  so its integration review exists. Returns the ids the annotation must name. */
async function reviewedWork(t: Tidepool, options: { session: boolean } = { session: true }) {
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "subject",
      purpose: "p",
      completion_criteria: "c",
      tier: "standard",
    })
  ).json;
  await t.clock.advance(HOUR);
  const spawnedId = options.session
    ? appendEvent(t.db, {
        taskId: task.id,
        actorId: "reef-crab",
        origin: "board",
        at: t.clock.now(),
        payload: { ...spawned, model: "subject-model", tier_id: tierIdOf(t.db, "standard") },
      })
    : null;
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  if (spawnedId !== null) {
    appendEvent(t.db, {
      taskId: task.id,
      actorId: "reef-crab",
      origin: "board",
      at: t.clock.now(),
      payload: {
        kind: "worker_exited", model_swaps: [], refusals: [],
        ...QUIET_EXIT,
        worker_spawned_event_id: spawnedId,
        output_closed: true,
        usage,
      },
    });
  }
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.type === "review" && x.parent_id === task.id,
  );
  return { task, review, spawnedId };
}

/** worker が MCP の complete_task で review を完了する —— 後始末が poll を促す。 */
async function completeReview(t: Tidepool, reviewId: string) {
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, reviewId);
  await client.callTool({
    name: "complete_task",
    arguments: REVIEW_COMPLETION,
  });
  await client.close();
}

/** 人間が書き手の完了(actor_id human の task_completed)を置く —— poll は促さない。統合点レビューは盤面が agent 名義で
 *  登録し review_by も human を拒むので、人間の扉で完了できる公開の経路が今は無く、完了の verb を直に呼ぶ。 */
function completeReviewByHand(t: Tidepool, reviewId: string) {
  completeTask(t.db, getTask(t.db, reviewId)!, REVIEW_COMPLETION, HUMAN_ACTOR_ID, t.clock.now(), "webui");
}

const events = async (t: Tidepool, taskId: string, kind: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.filter((e: any) => e.kind === kind);
const annotations = (t: Tidepool, taskId: string) => events(t, taskId, "allocation_reviewed");
const failures = (t: Tidepool, taskId: string) => events(t, taskId, "allocation_review_failed");

/** Board call の model(fable)の窓を閉じる / 開ける。 */
function reportFableWindow(t: Tidepool, throttled: boolean) {
  const resetsAt = new Date(t.clock.now().getTime() + HOUR);
  reportProviderUsage(t.db, {
    provider: "anthropic",
    status: "observed",
    plan: null,
    cliVersion: null,
    observedAt: t.clock.now(),
    windows: throttled ? [{ window: "fable", model: "fable", usedPercent: 100, durationMs: HOUR, resetsAt }] : [],
  });
}

it("統合点レビューを worker が MCP で完了した後の poll で、sweep が被レビュー task の episode に配分評価の注釈を1件だけ載せ、Board call は盤面自身の行で撃つ", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptJudgment({
    allocation: "overpowered",
    cause: "uncertain",
    evidence: "a small diff, no consultations",
  });
  t = await bootTidepool({ allocationClient });
  const { task, review, spawnedId } = await reviewedWork(t);

  await completeReview(t, review.id);
  await nextPoll(t);

  expect((await annotations(t, task.id)).map((e: any) => e.payload)).toEqual([
    {
      kind: "allocation_reviewed",
      review_task_id: review.id,
      worker_spawned_event_id: spawnedId,
      judge: { provider: "anthropic", model: "claude-fable-5-2", effort: "medium" },
      allocation: "overpowered",
      cause: "uncertain",
      evidence: "a small diff, no consultations",
    },
  ]);
  expect(allocationClient.calls).toEqual([
    expect.objectContaining({
      // the board's own frontier row (seed), never the reviewed session's model
      setting: expect.objectContaining({ model: "claude-fable-5-2", effort: "medium" }),
    }),
  ]);
});

it("人間が完了した統合点レビューも評価される —— 完了そのものは撃たず、次の poll の sweep が撃つ", async () => {
  const allocationClient = new FakeAllocationClient();
  t = await bootTidepool({ allocationClient });
  const { task, review, spawnedId } = await reviewedWork(t);

  completeReviewByHand(t, review.id);
  expect(allocationClient.calls).toEqual([]);
  expect(await annotations(t, task.id)).toEqual([]);
  await nextPoll(t);

  expect((await annotations(t, task.id)).map((e: any) => e.payload)).toMatchObject([{ review_task_id: review.id, worker_spawned_event_id: spawnedId }]);
});

it("撃って失敗すると review の完了 event を鍵にした失敗 event だけが残り、注釈は無く、完了は倒れない", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new Error("claude CLI timed out"));
  t = await bootTidepool({ allocationClient });
  const { task, review } = await reviewedWork(t);

  await completeReview(t, review.id);
  await nextPoll(t);

  const [completed] = await events(t, review.id, "task_completed");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${review.id}`)).json.status).toBe("done");
  expect(await annotations(t, task.id)).toEqual([]);
  expect((await failures(t, task.id)).map((e: any) => [e.actor_id, e.origin, e.payload])).toEqual([
    [
      "tidepool",
      "board",
      { kind: "allocation_review_failed", review_completed_event_id: completed.id, review_task_id: review.id, reviewed_task_id: task.id, reason: "Board call failed: claude CLI timed out" },
    ],
  ]);
});

it("行の拒否で断られると行の Quarantine が立ち、失敗 event も注釈も残らない(ADR 0202)", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new RowRefusalError("anthropic", "claude-fable-5-2", "cli_version_too_old"));
  t = await bootTidepool({ allocationClient });
  const { task, review } = await reviewedWork(t);

  await completeReview(t, review.id);
  await nextPoll(t);

  expect((await questions(t)).filter((q: any) => q.title.startsWith("execution-setting row")).map((q: any) => [q.title, q.purpose.split(". ")[0]])).toEqual([
    [
      "execution-setting row anthropic / claude-fable-5-2 cannot run on this board",
      `The allocation review Board call for task ${task.id} ended with API error code claude_code_version_too_old`,
    ],
  ]);
  expect([...(await annotations(t, task.id)), ...(await failures(t, task.id))]).toEqual([]);
});

it("401 で終わると Provider 認証の Quarantine が立ち、失敗 event も注釈も残らない(ADR 0205)", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new CliAuthError("Invalid API key"));
  t = await bootTidepool({ allocationClient });
  const { task, review } = await reviewedWork(t);

  await completeReview(t, review.id);
  await nextPoll(t);

  expect((await questions(t)).filter((q: any) => q.title.startsWith("anthropic authentication")).map((q: any) => [q.title, q.purpose.split(", so ")[0]])).toEqual([
    [
      "anthropic authentication is unavailable — pickup of anthropic-speaking agents is stopped",
      `The allocation review Board call for task ${task.id} ended with an authentication failure`,
    ],
  ]);
  expect([...(await annotations(t, task.id)), ...(await failures(t, task.id))]).toEqual([]);
});

it("撃って失敗してから1時間未満の poll では撃たず、1時間以上空けた poll で撃ち直して注釈が載る", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new Error("claude CLI timed out"));
  t = await bootTidepool({ allocationClient });
  const { task, review, spawnedId } = await reviewedWork(t);
  await completeReview(t, review.id);
  allocationClient.scriptJudgment({ allocation: "appropriate", cause: "uncertain", evidence: "fine" });

  await t.clock.advance(HOUR / 2);
  await nextPoll(t);
  expect(allocationClient.calls).toHaveLength(1);
  await t.clock.advance(HOUR / 2);
  await nextPoll(t);

  expect(allocationClient.calls).toHaveLength(2);
  expect((await annotations(t, task.id)).map((e: any) => e.payload)).toMatchObject([
    { review_task_id: review.id, worker_spawned_event_id: spawnedId, allocation: "appropriate" },
  ]);
});

it("撃って3回失敗すると、以後の tick では撃たない", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new Error("claude CLI timed out"));
  t = await bootTidepool({ allocationClient });
  const { task, review } = await reviewedWork(t);
  await completeReview(t, review.id);

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);
  expect(await failures(t, task.id)).toHaveLength(3);
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(allocationClient.calls).toHaveLength(3);
  expect(await failures(t, task.id)).toHaveLength(3);
});

it("Board call の model の窓が閉じている間は client を呼ばず何も書かず、窓が開いた次の poll で撃つ", async () => {
  const allocationClient = new FakeAllocationClient();
  t = await bootTidepool({ allocationClient });
  const { task, review } = await reviewedWork(t);
  reportFableWindow(t, true);

  completeReviewByHand(t, review.id);
  await nextPoll(t);
  expect(allocationClient.calls).toEqual([]);
  expect([...(await annotations(t, task.id)), ...(await failures(t, task.id))]).toEqual([]);
  reportFableWindow(t, false);
  await nextPoll(t);

  expect(await annotations(t, task.id)).toHaveLength(1);
});

it("queue の skipped と振り返り Board call の門は、起きる時刻の線の同じ上限で答える", async () => {
  const allocationClient = new FakeAllocationClient();
  t = await bootTidepool({ allocationClient });
  const { review } = await reviewedWork(t);
  // 盤面の 10:00(Asia/Tokyo)は Quiet hours の中。session は 09:00〜14:00 で、今の線は 0%、起きる 12:00 の線は 40%(どちらも既定オフセット 20 込み)
  await api(t.baseUrl, "POST", "/api/settings/quiet-hours", { start: "09:00", end: "12:00" });
  const waiting = queueWork(t, "waiting");
  const now = t.clock.now();
  const windows = [{ window: "session", model: null, usedPercent: 40, durationMs: 5 * HOUR, resetsAt: new Date(now.getTime() + 4 * HOUR) }];
  reportProviderUsage(t.db, { provider: "anthropic", status: "observed", plan: null, cliVersion: null, observedAt: now, windows });
  completeReviewByHand(t, review.id);
  const answers = async () => {
    const { tasks, providerUsage } = (await api(t.baseUrl, "GET", "/api/queue")).json;
    await nextPoll(t);
    return { row: tasks.find((row: { id: string }) => row.id === waiting.id).status, calls: allocationClient.calls.length, window: providerUsage[0].windows[0] };
  };

  expect(await answers()).toMatchObject({ row: "skipped", calls: 0, window: { limit: 0, limitUntil: null } });
  setHumanShare(t.db, { provider: "anthropic", window: "session", kept: "awake" }, "webui", new Date(0));
  expect(await answers()).toMatchObject({ row: "todo", calls: 1, window: { limit: 40, limitUntil: new Date(now.getTime() + 2 * HOUR).toISOString() } });
});

it("被レビュー task に worker session の記録が無ければ client を呼ばず何も書かない(1時間後の tick でも)", async () => {
  const allocationClient = new FakeAllocationClient();
  t = await bootTidepool({ allocationClient });
  const { task, review } = await reviewedWork(t, { session: false });

  await completeReview(t, review.id);
  await nextPoll(t);
  await t.clock.advance(HOUR);

  expect(allocationClient.calls).toEqual([]);
  expect([...(await annotations(t, task.id)), ...(await failures(t, task.id))]).toEqual([]);
});

it("review の完了の後に被レビュー task が再 spawn されても、撃つ時点で問うのは完了より前の session", async () => {
  const allocationClient = new FakeAllocationClient();
  t = await bootTidepool({ allocationClient });
  const { task, review, spawnedId } = await reviewedWork(t);
  completeReviewByHand(t, review.id);
  appendEvent(t.db, { taskId: task.id, actorId: "reef-crab", origin: "board", at: t.clock.now(), payload: { ...spawned, model: "respawned-model" } });

  await nextPoll(t);

  expect((await annotations(t, task.id)).map((e: any) => e.payload.worker_spawned_event_id)).toEqual([spawnedId]);
  expect(allocationClient.calls.map((c) => [c.input.setting.model, c.input.usage])).toEqual([["subject-model", usage]]);
});

it("盤面設定 judgement_tier を standard にすると、次の配分評価は anthropic × standard の行で撃たれ、judge もその行を指す(issue #914)", async () => {
  const allocationClient = new FakeAllocationClient();
  t = await bootTidepool({ allocationClient });
  const { task, review, spawnedId } = await reviewedWork(t);
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "judgement_tier", value: "standard" })).status).toBe(200);

  await completeReview(t, review.id);
  await nextPoll(t);

  expect((await annotations(t, task.id)).map((e: any) => e.payload)).toMatchObject([
    {
      worker_spawned_event_id: spawnedId,
      judge: { provider: "anthropic", model: "claude-opus-5-6", effort: "medium" },
    },
  ]);
  expect(allocationClient.calls).toEqual([
    expect.objectContaining({ setting: expect.objectContaining({ model: "claude-opus-5-6", effort: "medium" }) }),
  ]);
});

it("選んだティアの anthropic 行が無ければ、frontier に退避せず client を呼ばず何も書かない(issue #914)", async () => {
  const allocationClient = new FakeAllocationClient();
  t = await bootTidepool({ allocationClient });
  const { task, review } = await reviewedWork(t);
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "judgement_tier", value: "standard" })).status).toBe(200);
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "delete_row", provider: "anthropic", model: "claude-opus-5-6", effort: "medium" })).status).toBe(200);

  await completeReview(t, review.id);
  await nextPoll(t);

  expect(allocationClient.calls).toEqual([]);
  expect([...(await annotations(t, task.id)), ...(await failures(t, task.id))]).toEqual([]);
});
