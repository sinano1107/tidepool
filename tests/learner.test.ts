import { expect, it, onTestFinished } from "vitest";
import type { Cause } from "../src/cause.js";
import type { CodexAppServerProbe, CodexAppServerProbeResult } from "../src/codex-app-server.js";
import { type Db, openDb } from "../src/db.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { appendEvent, type EventPayload, listEventsOfKinds, type TaskScopedPayload } from "../src/events.js";
import { applyExecutionSettingsChange, type ExecutionSetting } from "../src/execution-setting.js";
import { episodeOutcome, type LearnerEpisode, loadEpisodes, loadSeeds, observedInTier, recommend, type Seed, selectorBranch } from "../src/learner.js";
import { listRoutingShadow } from "../src/routing-review.js";
import { startScheduler, type TaskExecutionCandidates } from "../src/scheduler.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { cancelTaskDirectly, completeInterview, completeTask, getTask, listBoard, listChildren, logDecision, pickupTask, registerTask } from "../src/tasks.js";
import { type Tier, tierIdOf } from "../src/tier.js";
import { recordTaskCheckoutTip, releaseWorkspace, stampTaskRecord, taskRunPlace, type WorkspaceConfig } from "../src/workspace.js";
import { declared } from "./declared.js";
import { FakeClock, fakeContainers, healthyOpenai, listedOpenaiModels, noRetrospectiveCalls, ScriptedWorker } from "./fakes.js";
import { bundledObjection, completeAtGate, executionSetting, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeWorkspace, POSED_HEAD, poseAccepted, QUIET_EXIT, REPORT_ONLY_COMPLETION, settleReview, tempDirSync, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";

const opus = executionSetting("anthropic", "claude-opus-5-5");
const sol = executionSetting("openai", "gpt-5.6-sol");

/** 観測された episode の既定形。テストが言いたい1点だけを上書きする。 */
function episode(overrides: Partial<LearnerEpisode> = {}): LearnerEpisode {
  return {
    cell: { provider: "anthropic", model: "claude-opus-5-5", effort: "high", advisor: null },
    interview: false,
    tier_id: 1,
    workspace: "tidepool",
    in_sight: true,
    outcome: "accepted",
    cost_usd: null,
    duration_ms: null,
    ...overrides,
  };
}

/** sol の行に当たる受理された episode(2番目の候補に観測を持たせる)。 */
const solAccepted = episode({ cell: { provider: "openai", model: "gpt-5.6-sol", effort: "high", advisor: null } });

/** 盤面全体の episode 列と種から、この workspace 向けの selector の分岐を1回引く。 */
function branchFor(episodes: LearnerEpisode[], candidates: ExecutionSetting[], promoted: boolean, workspace = "tidepool", seeds: Seed[] = []) {
  return selectorBranch({ promoted, candidates, ...observedInTier(episodes, seeds, candidates[0]!.tier_id, workspace) });
}

/** 盤面全体の episode 列と種から、この workspace 向けの推薦を1回引く。 */
function recommendFor(episodes: LearnerEpisode[], candidates: ExecutionSetting[], workspace = "tidepool", seeds: Seed[] = []) {
  return recommend({ candidates, ...observedInTier(episodes, seeds, candidates[0]!.tier_id, workspace) });
}

/** 候補の行に当たる種(段は候補の段 id 1)。 */
const seedOf = (s: ExecutionSetting, overrides: Partial<Seed> = {}): Seed => ({
  cell: { provider: s.provider, model: s.model, effort: s.effort },
  tier_id: 1,
  kind: "interview",
  event_id: 1,
  ...overrides,
});

it("データの無いセルでは推薦が表(selector の先頭)と一致し、basis は prior(AC1)", () => {
  expect(recommendFor([], [opus, sol])).toEqual({ recommended: opus, basis: "prior" });
  expect(recommendFor([], [sol, opus])).toEqual({ recommended: sol, basis: "prior" });
});

it("セルは綴りの一致する表の行に当たり、受理されなかった行は観測のある候補より下がる —— basis は data", () => {
  const rejected = episode({ outcome: "rejected" });
  expect(recommendFor([rejected, solAccepted], [opus, sol])).toEqual({ recommended: sol, basis: "data" });
});

it("先頭に 100 受理 / 1 却下、2番目が未観測なら推薦は先頭 —— 学習器は未観測の候補へ移らず、昇格の前後とも先頭が走る(ADR 0181 決定1)", () => {
  const episodes = [...Array.from({ length: 100 }, () => episode()), episode({ outcome: "rejected" })];
  expect(recommendFor(episodes, [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  expect(branchFor(episodes, [opus, sol], false)).toMatchObject({ chosen: opus, shadow: { recommended: opus, actual: opus } });
  expect(branchFor(episodes, [opus, sol], true)).toMatchObject({ chosen: byLearner(opus), shadow: { recommended: opus, actual: byLearner(opus) } });
});

it("先頭が未観測なら、ほかの候補に観測があっても推薦は先頭 —— basis は data のまま、昇格の前後とも先頭が走る(ADR 0181 決定2)", () => {
  expect(recommendFor([solAccepted], [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  expect(branchFor([solAccepted], [opus, sol], false)).toMatchObject({ chosen: opus, shadow: { recommended: opus, actual: opus } });
  expect(branchFor([solAccepted], [opus, sol], true)).toMatchObject({ chosen: byLearner(opus), shadow: { recommended: opus, actual: byLearner(opus) } });
});

it("候補が3行で先頭に却下、2番目が未観測、3番目に却下の無い観測があれば推薦は3番目 —— 未観測の候補は飛ばす", () => {
  const sonnet = executionSetting("anthropic", "claude-sonnet-4-5");
  const episodes = [
    episode({ outcome: "rejected" }),
    episode({ cell: { provider: "anthropic", model: "claude-sonnet-4-5", effort: "high", advisor: null } }),
  ];
  expect(recommendFor(episodes, [opus, sol, sonnet])).toEqual({ recommended: sonnet, basis: "data" });
});

it("受理1件では表の並びを追い越さない —— 表の行は受理1件分の疑似観測で、少データでも表より悪くならない(ADR 0110 決定4)", () => {
  const accepted = episode({ cell: { provider: "openai", model: "gpt-5.6-sol", effort: "high", advisor: null } });
  expect(recommendFor([episode(), accepted], [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  // 表の行に反する観測が積もれば追い越す: opus が 1勝1敗(2/3)、sol は 3勝0敗(4/4)
  const mixed = [
    episode({ outcome: "accepted" }),
    episode({ outcome: "rejected" }),
    accepted,
    accepted,
    accepted,
  ];
  expect(recommendFor(mixed, [opus, sol]).recommended).toEqual(sol);
});

it("先頭の観測が移る先より少ないあいだは却下数で比べる —— 0 受理 / 1 却下の先頭は 100 / 1 の相手に移らず、却下が2件で移り、相手に却下が並べば戻る(ADR 0182 決定4)", () => {
  const solEpisodes = (accepted: number, rejected: number) => [
    ...Array.from({ length: accepted }, () => solAccepted),
    ...Array.from({ length: rejected }, () => ({ ...solAccepted, outcome: "rejected" as const })),
  ];
  const headRejected = episode({ outcome: "rejected" });
  expect(recommendFor([headRejected, ...solEpisodes(100, 1)], [opus, sol]).recommended).toEqual(opus);
  expect(recommendFor([headRejected, headRejected, ...solEpisodes(100, 1)], [opus, sol]).recommended).toEqual(sol);
  expect(recommendFor([headRejected, headRejected, ...solEpisodes(100, 2)], [opus, sol]).recommended).toEqual(opus);
});

it("先頭の観測が移る先以上なら事後平均の比較 —— 101 / 1 の先頭は 2 / 0 の相手へ移る(ADR 0181 決定3)", () => {
  const episodes = [...Array.from({ length: 101 }, () => episode()), episode({ outcome: "rejected" }), solAccepted, solAccepted];
  expect(recommendFor(episodes, [opus, sol]).recommended).toEqual(sol);
});

it("同じ episode 列を与えると同じ推薦を返し、並び順にも依らない(AC2: 乱数を持たない)", () => {
  const episodes = [
    episode({ outcome: "rejected" }),
    episode({ cell: { provider: "openai", model: "gpt-5.6-sol", effort: "high", advisor: null }, outcome: "accepted" }),
    episode({ outcome: "accepted", workspace: "other" }),
    episode({ outcome: "excluded" }),
  ];
  const first = recommendFor(episodes, [opus, sol]);
  expect(recommendFor(episodes, [opus, sol])).toEqual(first);
  expect(recommendFor([...episodes].reverse(), [opus, sol])).toEqual(first);
});

it("盤面全体の事後分布が workspace の事前分布 —— 自分の workspace の観測が他所の観測より重く、観測の無い workspace は盤面の事後分布に従う", () => {
  const opusCell = { provider: "anthropic", model: "claude-opus-5-5", effort: "high", advisor: null } as const;
  const solCell = { provider: "openai", model: "gpt-5.6-sol", effort: "high", advisor: null } as const;
  const episodes = [
    ...Array.from({ length: 3 }, () => episode({ cell: opusCell, workspace: "other", outcome: "rejected" })),
    ...Array.from({ length: 3 }, () => episode({ cell: opusCell, workspace: "tidepool", outcome: "accepted" })),
    episode({ cell: solCell, workspace: "other", outcome: "accepted" }),
    episode({ cell: solCell, workspace: "other", outcome: "rejected" }),
  ];
  expect(recommendFor(episodes, [opus, sol], "tidepool").recommended).toEqual(opus);
  expect(recommendFor(episodes, [opus, sol], "other").recommended).toEqual(sol);
  expect(recommendFor(episodes, [opus, sol], "fresh").recommended).toEqual(sol);
});

it("受験者の episode は推薦の受理・却下の数に入らない —— 先頭の受験者の却下で先頭は観測ありにならず、集計にも載らない(ADR 0273 決定7)", () => {
  const examineeRejected = episode({ interview: true, outcome: "rejected" });
  expect(recommendFor([examineeRejected, examineeRejected, solAccepted], [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  expect(observedInTier([examineeRejected, episode({ interview: true })], [], 1, "tidepool")).toMatchObject({ board: [], workspace: [] });
});

it("種は表の事前分布を置き換えてセルを観測ありにする —— 先頭が 0 受理 / 2 却下なら本番の観測の無い種つきの候補へ移り、種が無ければ移らない(ADR 0273 決定7)", () => {
  const headRejected = [episode({ outcome: "rejected" }), episode({ outcome: "rejected" })];
  expect(recommendFor(headRejected, [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  expect(recommendFor(headRejected, [opus, sol], "tidepool", [seedOf(sol)])).toEqual({ recommended: sol, basis: "data" });
  // どの候補にも本番の観測が無くても、種があれば推薦は data —— 未観測の先頭はそのまま走る
  expect(recommendFor([], [opus, sol], "tidepool", [seedOf(sol)])).toEqual({ recommended: opus, basis: "data" });
});

it("種のある候補に本番の観測が付けば合算され、種は受理1件分のまま —— 6 受理 / 3 却下の先頭は、種 + 1 受理 / 1 却下の相手へ移らない(種を事前分布に足すと移る)", () => {
  const elsewhere = (overrides: Partial<LearnerEpisode>) => episode({ workspace: "elsewhere", ...overrides });
  const solCell = solAccepted.cell;
  const episodes = [
    ...Array.from({ length: 6 }, () => elsewhere({})),
    ...Array.from({ length: 3 }, () => elsewhere({ outcome: "rejected" })),
    elsewhere({ cell: solCell }),
    elsewhere({ cell: solCell, outcome: "rejected" }),
  ];
  // 先頭 7/10、相手 2/3(種を足せば 3/4)
  expect(recommendFor(episodes, [opus, sol], "tidepool", [seedOf(sol)]).recommended).toEqual(opus);
  // shadow 行の実績は本番の観測だけを数え、種は別の欄で運ぶ
  const { shadow } = branchFor(episodes, [opus, sol], false, "tidepool", [seedOf(sol, { kind: "human", event_id: 7 })]);
  expect(shadow.actual_record).toEqual({ board: { accepted: 6, rejected: 3 }, workspace: { accepted: 0, rejected: 0 }, seed: null });
  expect(branchFor(episodes, [sol, opus], false, "tidepool", [seedOf(sol, { kind: "human", event_id: 7 })]).shadow.actual_record).toEqual({
    board: { accepted: 1, rejected: 1 },
    workspace: { accepted: 0, rejected: 0 },
    seed: { kind: "human", event_id: 7 },
  });
});

it("種は盤面全体の層に効くので、どの workspace の pickup にも効く —— 種の段と違う段の候補には効かない(ADR 0273 決定7 / ADR 0210 決定4)", () => {
  const headRejected = [episode({ outcome: "rejected" }), episode({ outcome: "rejected" })];
  for (const workspace of ["tidepool", "elsewhere"]) {
    expect(recommendFor(headRejected, [opus, sol], workspace, [seedOf(sol)]).recommended, workspace).toEqual(sol);
  }
  expect(recommendFor(headRejected, [opus, sol], "tidepool", [seedOf(sol, { tier_id: 2 })]).recommended).toEqual(opus);
});

/** 費用を報告する claude-code harness の2行(codex は報告しない)—— 両方に費用の観測が付く、本番で同点の起きうる組(#1250)。kimi が安い。 */
const kimi = executionSetting("moonshot", "kimi-k3");
const cheapKimi = episode({ cell: { provider: "moonshot", model: "kimi-k3", effort: "high", advisor: null }, cost_usd: 0.5 });
const pricyOpus = episode({ cost_usd: 2 });

it("事後平均が同点なら、両方に費用の観測があっても推薦は先頭 —— 観測された session 費用は推薦の鍵にならない(ADR 0183)", () => {
  expect(recommendFor([cheapKimi, pricyOpus], [opus, kimi]).recommended).toEqual(opus);
});

it("両者無傷で相手が安いまま受理を積んでも、推薦はずっと先頭 —— 先頭 5/0・相手 3/0 から 7/0・8/0 まで pickup ごとに入れ替わらない(#1250)", () => {
  const steps: [number, number][] = [[5, 3], [5, 4], [5, 5], [5, 6], [6, 6], [6, 7], [7, 7], [7, 8]];
  for (const [head, other] of steps) {
    const episodes = [...Array.from({ length: head }, () => pricyOpus), ...Array.from({ length: other }, () => cheapKimi)];
    expect(recommendFor(episodes, [opus, kimi]).recommended, `${head}/0 vs ${other}/0`).toEqual(opus);
  }
});

it("selector の分岐: 両方に観測があり2番目が上なら、昇格前は表の先頭が走り shadow の推薦が学習器、昇格後は学習器の選択が出所 learner で走り shadow の推薦が表の先頭", () => {
  const episodes = [episode({ outcome: "rejected" }), episode({ outcome: "rejected" }), solAccepted];
  const learnerSol = { ...sol, source: { ...sol.source, provider: "learner" } };

  expect(branchFor(episodes, [opus, sol], false)).toMatchObject({ chosen: opus, shadow: { recommended: sol, actual: opus, basis: "data" } });
  expect(branchFor(episodes, [opus, sol], true)).toMatchObject({ chosen: learnerSol, shadow: { recommended: opus, actual: learnerSol, basis: "data" } });
});

it("shadow の組は推薦したセルと走ったセルの実績(盤面の段と workspace の段、疑似観測なし)と候補数を持つ —— 昇格後は役割が反転しても実績はセルに付いて回る(ADR 0181 決定5)", () => {
  // opus: tidepool で却下1件・他所で受理1件、sol: tidepool で受理1件、除外は数えない
  const episodes = [episode({ outcome: "rejected" }), episode({ workspace: "other" }), episode({ outcome: "excluded" }), solAccepted];
  const opusRecord = { board: { accepted: 1, rejected: 1 }, workspace: { accepted: 0, rejected: 1 } };
  const solRecord = { board: { accepted: 1, rejected: 0 }, workspace: { accepted: 1, rejected: 0 } };

  expect(branchFor(episodes, [opus, sol], false).shadow).toMatchObject({ recommended: sol, recommended_record: solRecord, actual_record: opusRecord, candidates: 2 });
  expect(branchFor(episodes, [opus, sol], true).shadow).toMatchObject({ recommended: opus, recommended_record: opusRecord, actual_record: solRecord, candidates: 2 });
  expect(branchFor([], [opus], false).shadow).toMatchObject({
    recommended_record: { board: { accepted: 0, rejected: 0 }, workspace: { accepted: 0, rejected: 0 } },
    candidates: 1,
  });
});

it("昇格後もどの候補にも観測が無ければ学習器の選択は表の先頭と一致する —— basis は prior で、出所の provider だけが learner", () => {
  const { chosen, shadow } = selectorBranch({ promoted: true, candidates: [opus, sol], board: [], workspace: [], seeds: [] });
  expect(chosen).toEqual({ ...opus, source: { ...opus.source, provider: "learner" } });
  expect(shadow).toMatchObject({ recommended: opus, actual: chosen, basis: "prior" });
});

it("outcome は受理 = 統合点レビューがすべて完了、負 = capability の帰責か underpowered × capability の配分評価、それ以外は数えない(ADR 0115 決定5)", () => {
  const facts = { accepted: false, causes: [] as const, allocations: [] as const, swapped: false };
  expect(episodeOutcome({ ...facts, accepted: true })).toBe("accepted");
  expect(episodeOutcome(facts)).toBe("excluded");
  expect(episodeOutcome({ ...facts, accepted: true, causes: ["capability"] })).toBe("rejected");
  expect(episodeOutcome({ ...facts, causes: ["preference", "requirement_change", "environment", "memory", "uncertain"] })).toBe("excluded");
  expect(episodeOutcome({ ...facts, allocations: [{ allocation: "underpowered", cause: "capability" }] })).toBe("rejected");
  expect(episodeOutcome({ ...facts, accepted: true, allocations: [{ allocation: "underpowered", cause: "environment" }] })).toBe("accepted");
  expect(episodeOutcome({ ...facts, accepted: true, allocations: [{ allocation: "overpowered", cause: "capability" }] })).toBe("accepted");
  // reviewer が複数なら配分評価も session に複数並ぶ(ADR 0111 決定2)—— 1つでも負なら負
  expect(
    episodeOutcome({
      ...facts,
      accepted: true,
      allocations: [
        { allocation: "underpowered", cause: "capability" },
        { allocation: "appropriate", cause: "uncertain" },
      ],
    }),
  ).toBe("rejected");
});

it("agent_definition / workspace_document の帰責は outcome を負にしない(ADR 0291 決定5)", () => {
  const facts = { accepted: true, causes: ["agent_definition", "workspace_document"] as const, allocations: [] as const, swapped: false };
  expect(episodeOutcome(facts)).toBe("accepted");
  expect(episodeOutcome({ ...facts, accepted: false })).toBe("excluded");
});

it("advisor pin ありの episode は advisor 無しのセルに合流しない —— 相談回数ではなく pin がセルを割る(AC4)", () => {
  const opusWithAdvisor = executionSetting("anthropic", "claude-opus-5-5", { advisor: "claude-fable-5-1" });
  // pin あり・相談0回で受理されなかった session。pin が同じセルだけが下がる
  const pinnedRejected = episode({
    cell: { provider: "anthropic", model: "claude-opus-5-5", effort: "high", advisor: "claude-fable-5-1" },
    outcome: "rejected",
  });
  // 合流すれば opus 行に却下が付いて観測のある sol へ移る
  expect(recommendFor([pinnedRejected, solAccepted], [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  expect(recommendFor([pinnedRejected, solAccepted], [opusWithAdvisor, sol])).toEqual({ recommended: sol, basis: "data" });
});

/* ------------------------------------------------------------------ *
 * ドメイン層: pickup ごとの shadow 行(選択には介入しない)。自前の db に scheduler を直接組み、
 * 行は routing meta-review の読み口(listRoutingShadow)で読む。
 * ------------------------------------------------------------------ */

/** ScriptedWorker の既定の id —— scheduler の pickup も setup の session もこの名義。 */
const WORKER = "fake-worker";
type Board = { db: Db; clock: FakeClock };

/** 自前の db に scheduler を直接組む(pickup だけが要るので、server の合成は通さない)。 */
function scheduledBoard(options: { candidates?: TaskExecutionCandidates; workspace?: WorkspaceConfig; openaiUsage?: CodexAppServerProbe } = {}) {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const slot = new Slot();
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    // task の checkout(ADR 0356 決定2)をホームの既定の基点に作らない
    workspacesDir: tempDirSync("tidepool-task-checkouts-"),
    converge: async () => [],
    db,
    clock,
    slot,
    worker,
    containers: fakeContainers(),
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    taskExecutionCandidates: options.candidates ?? implicitTaskExecutionCandidates(db),
    workspace: options.workspace,
    openaiUsage: options.openaiUsage,
  });
  onTestFinished(() => {
    scheduler.stop();
    db.close();
  });
  return { db, clock, worker, slot, workspace: options.workspace };
}
type ScheduledBoard = ReturnType<typeof scheduledBoard>;

/** scheduler の無い自前の db(episode は loadEpisodes に直接言う)。 */
function bareBoard(): Board {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  return { db, clock: new FakeClock() };
}

const queueWork = (b: Board, title: string, tier?: Tier) =>
  registerTask(b.db, { type: "work", title, purpose: `purpose of ${title}`, completion_criteria: `criteria of ${title}`, tier }, b.clock.now(), ...HUMAN_WEBUI);

/** ScriptedWorker は spawn しないので、その session の開始を setup として置く。 */
const recordSpawn = (b: Board, taskId: string, run: Partial<typeof WORKER_SPAWNED> = {}) =>
  appendEvent(b.db, { taskId, actorId: WORKER, origin: "board", at: b.clock.now(), payload: { ...WORKER_SPAWNED, ...run } });

/** scheduler 無しで work を pickup し、その session を開く。spawn の event id を返す。 */
function spawnedWork(b: Board, title: string) {
  const task = pickupTask(b.db, queueWork(b, title), WORKER, b.clock.now())!;
  return { task, spawnedId: recordSpawn(b, task.id) };
}

/** work を完了させる —— completeTask が統合点レビュー(review task)を立てる。`tip` は完了の門が着けた記録の tip。 */
const complete = (b: Board, taskId: string, tip?: string) => {
  const task = getTask(b.db, taskId)!;
  if (tip !== undefined) return completeAtGate(b.db, task, tip, b.clock.now(), WORKER);
  return completeTask(b.db, task, task.type === "work" ? WORK_COMPLETION : REPORT_ONLY_COMPLETION, WORKER, b.clock.now(), "worker");
};

/** todo の review task を Auditor の名義で pickup して完了させる。 */
const completeReview = (b: Board, reviewId: string) =>
  settleReview(b.db, pickupTask(b.db, getTask(b.db, reviewId)!, DEFAULT_AUDITOR_NAME, b.clock.now())!, DEFAULT_AUDITOR_NAME, b.clock.now());

/** work を完了させ、立った統合点レビューもドメインで完了させる —— work は受理になる。 */
function accept(b: Board, taskId: string, tip?: string) {
  complete(b, taskId, tip);
  for (const review of listChildren(b.db, taskId).filter((r) => r.type === "review" && r.status === "todo")) completeReview(b, review.id);
}

const REPAIR_TYPES = ["memory_repair", "routing_repair"] as const;
/** 受理済みの work を親に修理子(memory_repair / routing_repair、ADR 0272 / ADR 0279 決定4)を立てる。親はドメインで pickup するので slot は取らない。 */
function queueMemoryRepair(b: Board, type: "memory_repair" | "routing_repair") {
  const parent = pickupTask(b.db, queueWork(b, "parent"), WORKER, b.clock.now())!;
  accept(b, parent.id);
  return registerTask(b.db, { type, title: "memory repair: parent", purpose: "p", completion_criteria: "c", parent_id: parent.id }, b.clock.now(), ...HUMAN_WEBUI);
}

/** scheduler が pickup した work を受理させ、slot を空ける。poll が登録した meta-review は slot を取るので、後続の pickup を
 *  待たせないようドメインで完了させる。 */
function finish(b: ScheduledBoard, taskId: string) {
  // workspace 付きの pickup は task の checkout を開く。完了の tip と解放も記録してから slot を空ける(ADR 0359 決定1・2、ADR 0369 決定7)。
  const task = getTask(b.db, taskId)!;
  const place = b.workspace && taskRunPlace(b.db, task, b.workspace);
  accept(b, taskId, place && recordTaskCheckoutTip(b.db, place, taskId, b.clock.now()));
  if (place) releaseWorkspace(b.db, place, task, b.clock.now(), true, undefined, undefined, true);
  for (const review of listBoard(b.db).filter((r) => r.meta_review_subject && r.status === "todo")) completeReview(b, review.id);
  b.slot.release();
}

const shadowRows = (b: Board) =>
  listRoutingShadow(b.db, declared, "", { since_watermark: 0 }).shadow.map(({ task_id, recommended, actual, source, basis, candidates }) => ({ task_id, recommended, actual, source, basis, candidates }));

it("work task の pickup ごとに shadow 行が1件記録され、selector の選択は変わらない —— review task では学習器を参照せず行も無い", async () => {
  const b = scheduledBoard({ candidates: () => [opus, sol] });
  const work = queueWork(b, "learned");
  await b.clock.advance(HOUR);

  expect(b.worker.startedSettings).toEqual([opus]);
  const cell = { provider: "anthropic", model: "claude-opus-5-5", effort: "high", advisor: null };
  expect(shadowRows(b)).toEqual([
    { task_id: work.id, recommended: cell, actual: cell, source: opus.source, basis: "prior", candidates: 2 },
  ]);

  // 完了で統合点レビュー(review task)が生まれ、次の poll で pickup される
  complete(b, work.id);
  b.slot.release();
  await b.clock.advance(HOUR);
  expect(b.worker.started.map((task) => task.type)).toEqual(["work", "review"]);
  expect(shadowRows(b)).toHaveLength(1);
});

it("scheduler が書く shadow 行は、その pickup の task_picked_up の event に乗る —— pickup の直後に別の event が挟まっても行の watermark は pickup の id(ADR 0319 決定1)", async () => {
  const b = scheduledBoard({ candidates: () => [opus, sol] });
  const work = queueWork(b, "learned");
  // setup のみ: pickup の event の直後に盤面スコープの event を1つ挟む
  b.db.exec(`CREATE TEMP TRIGGER wedge AFTER INSERT ON events WHEN NEW.kind = 'task_picked_up' BEGIN
    INSERT INTO events (task_id, actor_id, origin, kind, payload, created_at) VALUES (NULL, 'human', 'webui', 'meta_review_settings_changed', '{"kind":"meta_review_settings_changed","period_days":7}', NEW.created_at);
  END`);
  await b.clock.advance(HOUR);

  const [pickedUp] = listEventsOfKinds(b.db, ["task_picked_up"]).filter((e) => e.task_id === work.id);
  expect(listEventsOfKinds(b.db, ["meta_review_settings_changed"]).map((e) => e.id)).toEqual([pickedUp!.id + 1]);
  const since = (watermark: number) => listRoutingShadow(b.db, declared, "", { since_watermark: watermark }).shadow.map((row) => row.task_id);
  expect([since(pickedUp!.id - 1), since(pickedUp!.id)]).toEqual([[work.id], []]);
});

/** `run` で走って完了した session がある盤面にする。`causes` を渡すとその session の1つの entry が異議群ごとに
 *  `causes` と帰責される —— capability があれば学習器はその行を下げる。渡さなければ受理された観測になる —— 学習器は
 *  未観測の候補へ移らない(ADR 0181)ので、移る先に観測を置くのに使う。 */
async function settledSession(b: ScheduledBoard, run: ExecutionSetting, causes: Cause[] = []) {
  const earlier = queueWork(b, "earlier");
  await b.clock.advance(HOUR);
  // ScriptedWorker は spawn しないので、その session の記録(spawn + 決定 + 帰責)を setup として置く
  recordSpawn(b, earlier.id, { advisor: null, provider: run.provider, model: run.model, effort: run.effort, tier_id: run.tier_id });
  if (causes.length > 0) {
    const entryId = logDecision(b.db, getTask(b.db, earlier.id)!, "took the shortcut", WORKER, b.clock.now(), "worker");
    for (const [i, cause] of causes.entries()) attribute(b, earlier.id, entryId, cause, `objection ${i}`);
  }
  finish(b, earlier.id);
}

/** setup: `entryId` に束ね済みの異議群を1つ置き、それを `cause` と帰責する。 */
function attribute(b: Board, taskId: string, entryId: number, cause: Cause, comment?: string) {
  const attributed: EventPayload = {
    kind: "objection_attributed",
    entry_id: entryId,
    objection_event_ids: [bundledObjection(b.db, taskId, entryId, b.clock.now(), comment)],
    cause,
    evidence: "the shortcut missed the second criterion",
    wrong_memory_entries: null,
    round: "initial",
  };
  appendEvent(b.db, { taskId, actorId: "board", origin: "board", at: b.clock.now(), payload: attributed });
}

it("観測が効くと shadow 行は selector と乖離しうるが、選択は変わらない —— capability と帰責された session の行が下がり、basis は data", async () => {
  const b = scheduledBoard({ candidates: () => [opus, sol] });
  await settledSession(b, opus, ["capability"]);
  await settledSession(b, sol);

  const later = queueWork(b, "later");
  await b.clock.advance(HOUR);

  expect(b.worker.startedSettings.at(-1)).toEqual(opus);
  expect(shadowRows(b).at(-1)).toEqual({
    task_id: later.id,
    recommended: { provider: "openai", model: "gpt-5.6-sol", effort: "high", advisor: null },
    actual: { provider: "anthropic", model: "claude-opus-5-5", effort: "high", advisor: null },
    source: opus.source,
    basis: "data",
    candidates: 2,
  });
});

// ADR 0233: 完了タスクの workspace は pickup で既定の名前に焼き込まれる —— 未着手の空のタスクも同じ名前の束で照合する
it("workspace 未指定の未着手タスクの実績は、既定 workspace の名前で焼き込まれた完了タスクを workspace の段に数える", async () => {
  const b = scheduledBoard({ candidates: () => [opus, sol], workspace: await makeWorkspace("learner-default") });
  await settledSession(b, opus);

  const later = queueWork(b, "later");
  await b.clock.advance(HOUR);

  const row = listRoutingShadow(b.db, declared, "", { since_watermark: 0 }).shadow.find((r) => r.task_id === later.id);
  expect(row?.actual_record).toEqual({ board: { accepted: 1, rejected: 0 }, workspace: { accepted: 1, rejected: 0 }, seed: null });
}, GIT_FIXTURE_TEST_TIMEOUT);

it("同じ entry の前の異議群が capability、後の異議群が preference と帰責された session も負として数える —— 学習器は opus の行を下げる(ADR 0170 決定3)", async () => {
  const b = scheduledBoard({ candidates: () => [opus, sol] });
  await settledSession(b, opus, ["capability", "preference"]);
  await settledSession(b, sol);

  const later = queueWork(b, "later");
  await b.clock.advance(HOUR);

  expect(shadowRows(b).at(-1)).toMatchObject({
    task_id: later.id,
    recommended: { provider: "openai", model: "gpt-5.6-sol", effort: "high", advisor: null },
    basis: "data",
  });
});

it("行を段 T から T' へ settings で移すと T' の pickup の shadow 行は未観測(prior)、T へ戻すと T の観測がまた数えられて data に戻る(ADR 0210 決定2)", async () => {
  const b = scheduledBoard();
  // 動かすのは standard の opus の行 —— 盤面既定の economy には sonnet の行が残る
  const key = { provider: "anthropic", model: "claude-opus-5-5", effort: "medium" } as const;
  // standard の opus の行で走り、受理された session
  await settledSession(b, executionSetting(key.provider, key.model, { effort: key.effort, tier_id: tierIdOf(b.db, "standard") }));
  const moveTo = (tier: Tier) =>
    applyExecutionSettingsChange(b.db, { setting: "row", key, row: { ...key, tier, price_in: 5, price_out: 25 } }, "webui", b.clock.now());
  const pickupIn = async (tier: Tier) => {
    const task = queueWork(b, `in ${tier}`, tier);
    await b.clock.advance(HOUR);
    const row = shadowRows(b).find((r) => r.task_id === task.id);
    // slot を空ける(ScriptedWorker は spawn しないので episode は増えない)
    finish(b, task.id);
    return row;
  };

  // economy の候補は sonnet(先頭)と移ってきた opus —— opus の standard の受理は数えない
  moveTo("economy");
  expect(await pickupIn("economy")).toMatchObject({ basis: "prior", candidates: 2 });
  moveTo("standard");
  expect(await pickupIn("standard")).toMatchObject({ actual: { ...key, advisor: null }, basis: "data" });
});

it("advisor pin ありで相談0回の session は、盤面の記録から読んでも advisor 無しのセルに合流しない(AC4)", async () => {
  const opusWithAdvisor = executionSetting("anthropic", "claude-opus-5-5", { advisor: "claude-fable-5-1" });
  const b = scheduledBoard({ candidates: () => [opusWithAdvisor, opus] });
  await settledSession(b, opus);
  const earlier = queueWork(b, "earlier");
  await b.clock.advance(HOUR);
  // ScriptedWorker は spawn しないので、その session の記録(pin あり spawn + 帰責 + 相談0回の exit)を setup として置く
  const spawnedId = recordSpawn(b, earlier.id, { advisor: "claude-fable-5-1", provider: "anthropic", model: "claude-opus-5-5", effort: "high" });
  attribute(b, earlier.id, logDecision(b.db, getTask(b.db, earlier.id)!, "took the shortcut", WORKER, b.clock.now(), "worker"), "capability");
  const tokens = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, estimated_cost_usd: 0.5 };
  appendEvent(b.db, {
    taskId: earlier.id,
    actorId: WORKER,
    origin: "board",
    at: b.clock.now(),
    payload: {
      kind: "worker_exited",
      ...QUIET_EXIT,
      worker_spawned_event_id: spawnedId,
      output_closed: true, advisor: null, model_swaps: [], refusals: [],
      usage: { ...tokens, models: { "claude-opus-5-5": tokens } },
    },
  });
  finish(b, earlier.id);

  const later = queueWork(b, "later");
  await b.clock.advance(HOUR);

  expect(b.worker.startedSettings.at(-1)).toEqual(opusWithAdvisor);
  expect(shadowRows(b).at(-1)).toMatchObject({
    task_id: later.id,
    recommended: { provider: "anthropic", model: "claude-opus-5-5", effort: "high", advisor: null },
    actual: { provider: "anthropic", model: "claude-opus-5-5", effort: "high", advisor: "claude-fable-5-1" },
    basis: "data",
  });
});

it("行との照合は完全一致 —— 行 claude-opus-5 は claude-opus-5-5 のセルの却下を数えず、未観測の先頭のまま(ADR 0182 決定3)", () => {
  const opus5 = executionSetting("anthropic", "claude-opus-5");
  expect(recommendFor([episode({ outcome: "rejected" }), solAccepted], [opus5, sol])).toEqual({ recommended: opus5, basis: "data" });
});

it("effort「無い」の episode は1つのセルに集まり、表の行との照合は完全一致 —— 「無い」の行の候補には当たり、同じ model の high の行には当たらない(ADR 0218 決定5)", () => {
  const model = "claude-haiku-4-5-20251001";
  const noEffort = { provider: "anthropic", model, effort: null, advisor: null } as const;
  const episodes = [episode({ cell: noEffort, outcome: "rejected" }), episode({ cell: noEffort, outcome: "rejected" }), solAccepted];
  expect(observedInTier(episodes, [], 1, "tidepool").board).toContainEqual({ cell: noEffort, accepted: 0, rejected: 2 });
  expect(recommendFor(episodes, [executionSetting("anthropic", model, { effort: null }), sol])).toEqual({ recommended: sol, basis: "data" });
  const high = executionSetting("anthropic", model);
  expect(recommendFor(episodes, [high, sol])).toEqual({ recommended: high, basis: "data" });
});

it("同じセルの episode が段 T と T' に分かれていれば、T の候補の推薦は T の観測だけで決まる —— T' の却下は盤面の段でも workspace の段でも T の推薦を動かさない(ADR 0210 決定2)", () => {
  const rejectedInOther = (workspace: string) => episode({ tier_id: 2, workspace, outcome: "rejected" });
  // T(id 1)では opus が未観測の先頭なので推薦は opus —— T' の却下が数えられれば sol へ移る
  expect(recommendFor([solAccepted, rejectedInOther("elsewhere")], [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  expect(recommendFor([solAccepted, rejectedInOther("tidepool")], [opus, sol])).toEqual({ recommended: opus, basis: "data" });
  // 同じ却下が T で起きていれば sol へ移る
  expect(recommendFor([solAccepted, episode({ outcome: "rejected" })], [opus, sol])).toEqual({ recommended: sol, basis: "data" });
  // T' の候補から見れば T' の却下だけが観測で、T の sol の受理は数えない —— 未観測の sol へは移らない
  const inOther = (s: ExecutionSetting) => ({ ...s, tier_id: 2 });
  expect(recommendFor([solAccepted, rejectedInOther("tidepool")], [inOther(opus), inOther(sol)])).toEqual({ recommended: inOther(opus), basis: "data" });
});

/** 学習器を昇格させる —— approve の適用と同じ書き口。 */
const promote = (b: Board) => applyExecutionSettingsChange(b.db, { setting: "learner_promoted", value: true }, "webui", b.clock.now());
const byLearner = (s: ExecutionSetting): ExecutionSetting => ({ ...s, source: { ...s.source, provider: "learner" } });
const cellOf = (s: ExecutionSetting) => ({ provider: s.provider, model: s.model, effort: s.effort, advisor: null });
/** task が pickup されたときの実行設定。 */
const settingsOf = (b: ScheduledBoard, taskId: string) => b.worker.startedSettings[b.worker.started.findIndex((task) => task.id === taskId)];

it("昇格中の work task は学習器の選択で走り出所は learner、shadow 行は表の選択を推薦に・学習器の選択を実際に持つ —— review task は表のまま", async () => {
  const b = scheduledBoard({ openaiUsage: healthyOpenai, candidates: () => [opus, sol] });
  promote(b);
  await settledSession(b, opus, ["capability"]);
  await settledSession(b, sol);

  const later = queueWork(b, "later");
  await b.clock.advance(HOUR);

  expect(settingsOf(b, later.id)).toEqual(byLearner(sol));
  expect(shadowRows(b).at(-1)).toEqual({
    task_id: later.id,
    recommended: cellOf(opus),
    actual: cellOf(sol),
    source: byLearner(sol).source,
    basis: "data",
    candidates: 2,
  });

  complete(b, later.id);
  b.slot.release();
  await b.clock.advance(HOUR);
  expect(b.worker.started.at(-1)).toMatchObject({ type: "review", parent_id: later.id });
  expect(b.worker.startedSettings.at(-1)).toEqual(opus);
});

it.each(REPAIR_TYPES)("%s の pickup も work と同じく shadow 行を1件残す —— 判定者ではないので学習器の work 側(ADR 0272 決定4 の追記 / ADR 0279 決定4)", async (type) => {
  const b = scheduledBoard({ candidates: () => [opus, sol] });
  const repair = queueMemoryRepair(b, type);
  await b.clock.advance(HOUR);

  expect(b.worker.started.map((task) => task.id)).toEqual([repair.id]);
  expect(shadowRows(b)).toEqual([{ task_id: repair.id, recommended: cellOf(opus), actual: cellOf(opus), source: opus.source, basis: "prior", candidates: 2 }]);
});

it("列が空の修理子の段の中の選択は、最も近い固定済みの祖先の workspace の観測を数える(ADR 0372 決定1)", async () => {
  const b = scheduledBoard({ candidates: () => [opus, sol], workspace: await makeWorkspace("reef") });
  const parent = pickupTask(b.db, registerTask(b.db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c", workspace: "reef" }, b.clock.now(), ...HUMAN_WEBUI), WORKER, b.clock.now())!;
  // pickup が書く記録(ADR 0399 決定1)—— 学習器の workspace 段は記録が今の宣言と一致する session だけを数える(ADR 0435 決定1)
  stampTaskRecord(b.db, parent.id, b.workspace!);
  recordSpawn(b, parent.id, { ...cellOf(opus), tier_id: opus.tier_id });
  accept(b, parent.id);
  const repair = registerTask(b.db, { type: "memory_repair", title: "repair", purpose: "p", completion_criteria: "c", parent_id: parent.id }, b.clock.now(), ...HUMAN_WEBUI);
  await b.clock.advance(HOUR);

  const [row] = listRoutingShadow(b.db, declared, "", { since_watermark: 0 }).shadow.filter((r) => r.task_id === repair.id);
  expect(row?.recommended_record.workspace).toEqual({ accepted: 1, rejected: 0 });
}, GIT_FIXTURE_TEST_TIMEOUT);

it.each(REPAIR_TYPES)("昇格中の %s は work と同じく学習器の選択で走り出所は learner、shadow 行を1件残す(ADR 0272 決定4 の追記 / ADR 0279 決定4)", async (type) => {
  const b = scheduledBoard({ openaiUsage: healthyOpenai, candidates: () => [opus, sol] });
  promote(b);
  await settledSession(b, opus, ["capability"]);
  await settledSession(b, sol);
  const before = shadowRows(b).length;

  const repair = queueMemoryRepair(b, type);
  await b.clock.advance(HOUR);

  expect(settingsOf(b, repair.id)).toEqual(byLearner(sol));
  expect(shadowRows(b).slice(before)).toEqual([
    { task_id: repair.id, recommended: cellOf(opus), actual: cellOf(sol), source: byLearner(sol).source, basis: "data", candidates: 2 },
  ]);
});

it("昇格中も学習器の選択は Throttle の除外を通る —— 選んだ Provider が throttle 中なら除外を当てた残りから選び直し、shadow 行の候補数は除外後の行の数", async () => {
  const throttledOpenai = async (now: () => Date): Promise<CodexAppServerProbeResult> => ({
    status: "observed",
    provider: "openai",
    cliVersion: "codex-cli 0.147.0",
    plan: "plus",
    models: listedOpenaiModels,
    windows: [{ name: "primary", model: null, usedPercent: 100, durationMs: 5 * HOUR, resetsAt: new Date(now().getTime() + 4 * HOUR).toISOString() }],
  });
  const b = scheduledBoard({ openaiUsage: throttledOpenai, candidates: () => [opus, sol] });
  promote(b);
  await settledSession(b, opus, ["capability"]);
  await settledSession(b, sol);

  const later = queueWork(b, "later");
  await b.clock.advance(HOUR);

  expect(settingsOf(b, later.id)).toEqual(byLearner(opus));
  // 候補数は除外を当てた後の行の数 —— openai が外れて opus の1行だけ
  expect(shadowRows(b).at(-1)).toMatchObject({ task_id: later.id, recommended: cellOf(opus), actual: cellOf(opus), candidates: 1 });
});

it("別タスクの entry への帰責は、id 窓が重なっても開いたままの session の episode に混ざらない —— cause はタスクの照合で決まる(loadEpisodes)", () => {
  const b = bareBoard();
  // A は完了しても session は開いたまま(exit も次の spawn も無い)。その後ろで B が spawn して帰責される —— A の id 窓は B の帰責を含む
  const a = spawnedWork(b, "a");
  accept(b, a.task.id);
  const later = spawnedWork(b, "b");
  attribute(b, later.task.id, logDecision(b.db, later.task, "took the shortcut", WORKER, b.clock.now(), "worker"), "capability");

  const episodes = loadEpisodes(b.db, declared);
  const outcomeOf = (spawnedId: number) => episodes.find((e) => e.worker_spawned_event_id === spawnedId)?.outcome;
  expect(episodes).toHaveLength(2);
  expect(outcomeOf(later.spawnedId)).toBe("rejected");
  expect(outcomeOf(a.spawnedId)).not.toBe("rejected");
});

it("session の窓の中に盤面の行への帰責があっても、worker の episode の cause にはならない(ADR 0437 決定1、loadEpisodes)", () => {
  const b = bareBoard();
  const { task, spawnedId } = spawnedWork(b, "ship the charts");
  const notice = logDecision(b.db, task, "PR closed outside the board", "tidepool", b.clock.now(), "board");
  // 旧規則で書かれた帰責を読んでも、盤面の行は worker の負の信号に数えない。
  attribute(b, task.id, notice, "capability");
  accept(b, task.id);

  expect(loadEpisodes(b.db, declared).find((e) => e.worker_spawned_event_id === spawnedId)?.outcome).toBe("accepted");
});

it("受理された work task の episode は、後から別の work task が spawn しても accepted のまま —— 次の spawn はタスクの照合で決まる(loadEpisodes)", () => {
  const b = bareBoard();
  const a = spawnedWork(b, "a");
  accept(b, a.task.id);
  spawnedWork(b, "b");

  const episodes = loadEpisodes(b.db, declared);
  expect(episodes.find((e) => e.worker_spawned_event_id === a.spawnedId)?.outcome).toBe("accepted");
});

it("行の拒否で落ちた session は、そのタスクが別の行で受理されても excluded —— 受理されたのは次の session(ADR 0184 / ADR 0115 決定5、loadEpisodes)", () => {
  const b = bareBoard();
  const { task, spawnedId: refusedId } = spawnedWork(b, "a");
  const at = b.clock.now();
  appendEvent(b.db, { taskId: task.id, actorId: WORKER, origin: "board", at, payload: { kind: "worker_exited", advisor: null, model_swaps: [], refusals: [], ...QUIET_EXIT, exit_code: 1, worker_spawned_event_id: refusedId, output_closed: true, usage: null } });
  appendEvent(b.db, { taskId: task.id, actorId: "tidepool", origin: "board", at, payload: { kind: "row_refused", provider: "anthropic", model: WORKER_SPAWNED.model, worker_spawned_event_id: refusedId, cause: "api_404" } });
  const rerunId = recordSpawn(b, task.id);
  accept(b, task.id);

  const episodes = loadEpisodes(b.db, declared);
  const outcomeOf = (spawnedId: number) => episodes.find((e) => e.worker_spawned_event_id === spawnedId)?.outcome;
  expect({ refused: outcomeOf(refusedId), rerun: outcomeOf(rerunId) }).toEqual({ refused: "excluded", rerun: "accepted" });
});

it("資源の署名で todo へ戻った0ターンの session は、そのタスクが次の session で受理されても excluded —— 行の拒否と同じ(ADR 0331 帰結、loadEpisodes)", () => {
  const b = bareBoard();
  const { task, spawnedId: stoppedId } = spawnedWork(b, "a");
  const at = b.clock.now();
  appendEvent(b.db, { taskId: task.id, actorId: WORKER, origin: "board", at, payload: { kind: "worker_exited", advisor: null, model_swaps: [], refusals: [], ...QUIET_EXIT, exit_code: 1, worker_spawned_event_id: stoppedId, output_closed: true, usage: null } });
  appendEvent(b.db, { taskId: task.id, actorId: "tidepool", origin: "board", at, payload: { kind: "session_stopped_by_resource", quarantine: "providerAuth", value: "anthropic", reason: "401", worker_spawned_event_id: stoppedId } });
  const rerunId = recordSpawn(b, task.id);
  accept(b, task.id);

  const episodes = loadEpisodes(b.db, declared);
  const outcomeOf = (spawnedId: number) => episodes.find((e) => e.worker_spawned_event_id === spawnedId)?.outcome;
  expect({ stopped: outcomeOf(stoppedId), rerun: outcomeOf(rerunId) }).toEqual({ stopped: "excluded", rerun: "accepted" });
});

it("process を持たなかった session は、そのタスクが次の session で受理されても excluded —— 受理されたのは次の session(ADR 0118 決定1 / ADR 0316 決定4、loadEpisodes)", () => {
  const b = bareBoard();
  const { task, spawnedId: neverRanId } = spawnedWork(b, "a");
  appendEvent(b.db, { taskId: task.id, actorId: WORKER, origin: "board", at: b.clock.now(), payload: { kind: "spawn_failed", error_code: "ENOENT", message: "spawn claude ENOENT" } });
  const rerunId = recordSpawn(b, task.id);
  accept(b, task.id);

  const episodes = loadEpisodes(b.db, declared);
  const outcomeOf = (spawnedId: number) => episodes.find((e) => e.worker_spawned_event_id === spawnedId)?.outcome;
  expect({ neverRan: outcomeOf(neverRanId), rerun: outcomeOf(rerunId) }).toEqual({ neverRan: "excluded", rerun: "accepted" });
});

it.each(REPAIR_TYPES)("spawn を持つ %s は episode になり、完了しても完了時レビューが無いので excluded、capability の帰責があれば rejected(ADR 0272 決定4 の追記・決定5 / ADR 0115 決定5 / ADR 0279 決定4、loadEpisodes)", (type) => {
  const b = bareBoard();
  const repair = pickupTask(b.db, queueMemoryRepair(b, type), WORKER, b.clock.now())!;
  const spawnedId = recordSpawn(b, repair.id);
  complete(b, repair.id);
  const outcome = () => loadEpisodes(b.db, declared).find((e) => e.worker_spawned_event_id === spawnedId)?.outcome;
  expect(outcome()).toBe("excluded");

  attribute(b, repair.id, logDecision(b.db, getTask(b.db, repair.id)!, "took the shortcut", WORKER, b.clock.now(), "worker"), "capability");
  expect(outcome()).toBe("rejected");
});

it("人間が止めた session は停止の帰責が capability なら rejected、preference なら数えない —— 帰責は停止 event で窓に入る(ADR 0310 決定5、loadEpisodes)", () => {
  const b = bareBoard();
  const stoppedSession = (title: string, cause: Cause) => {
    const { task, spawnedId } = spawnedWork(b, title);
    const at = b.clock.now();
    const append = (payload: TaskScopedPayload, actorId = WORKER) => appendEvent(b.db, { taskId: task.id, actorId, origin: "board", at, payload });
    const stop = append({ kind: "session_stopped_by_human", reason: "deleting files outside the workspace" }, "human");
    append({ kind: "worker_exited", advisor: null, model_swaps: [], refusals: [], ...QUIET_EXIT, exit_code: 1, worker_spawned_event_id: spawnedId, output_closed: true, usage: null });
    // 判定は session が閉じた後に書かれる —— 窓に入るのは停止 event
    append({ kind: "stop_attributed", stop_event_id: stop, cause, evidence: "the worker removed ../other", wrong_memory_entries: null, round: "initial" }, "board");
    accept(b, task.id);
    return spawnedId;
  };
  const capability = stoppedSession("a", "capability");
  const preference = stoppedSession("b", "preference");

  const episodes = loadEpisodes(b.db, declared);
  const outcomeOf = (spawnedId: number) => episodes.find((e) => e.worker_spawned_event_id === spawnedId)?.outcome;
  expect({ capability: outcomeOf(capability), preference: outcomeOf(preference) }).toEqual({ capability: "rejected", preference: "accepted" });
});

it("spawn を持つ review task は episode にならない —— 判定者は学習器の外(ADR 0111 決定3 / ADR 0272 決定4 の追記、loadEpisodes)", () => {
  const b = bareBoard();
  const { task } = spawnedWork(b, "a");
  complete(b, task.id);
  const review = listChildren(b.db, task.id).find((r) => r.type === "review")!;
  recordSpawn(b, pickupTask(b.db, review, DEFAULT_AUDITOR_NAME, b.clock.now())!.id);

  expect(loadEpisodes(b.db, declared).map((e) => e.task_id)).toEqual([task.id]);
});

// ── 差し替え(issue #1523 / ADR 0215 決定4)────────────────────────────

it("main が替わった session は受理でも却下でも excluded —— 仕事をしたのは表に無い model(episodeOutcome)", () => {
  const facts = { accepted: true, causes: [] as const, allocations: [] as const, swapped: true };
  expect(episodeOutcome(facts)).toBe("excluded");
  expect(episodeOutcome({ ...facts, causes: ["capability"] })).toBe("excluded");
  expect(episodeOutcome({ ...facts, accepted: false, allocations: [{ allocation: "underpowered", cause: "capability" }] })).toBe("excluded");
});

it("消費の報告が無く main が替わった session は capability の帰責があっても excluded(loadEpisodes)", () => {
  const b = bareBoard();
  const { task, spawnedId } = spawnedWork(b, "swapped without report");
  attribute(b, task.id, logDecision(b.db, task, "took the shortcut", WORKER, b.clock.now(), "worker"), "capability");
  appendEvent(b.db, {
    taskId: task.id, actorId: WORKER, origin: "board", at: b.clock.now(),
    payload: { kind: "worker_exited", ...QUIET_EXIT, worker_spawned_event_id: spawnedId, output_closed: true, usage: null,
      model_swaps: [{ from: "claude-fable-5-1", to: "claude-opus-4-8", scope: "session", category: "cyber" }], refusals: [], advisor: null },
  });

  expect(loadEpisodes(b.db, declared).find((e) => e.worker_spawned_event_id === spawnedId)?.outcome).toBe("excluded");
});

it.each([
  ["session", "excluded"],
  [null, "excluded"],
  ["local", "accepted"],
] as const)("scope %s の差し替えのある session が受理されたら %s —— local は subagent だけが替わり main は pin のまま(loadEpisodes)", (scope, outcome) => {
  const b = bareBoard();
  const { task, spawnedId } = spawnedWork(b, "swapped");
  const tokens = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, estimated_cost_usd: 0.5 };
  const swap = { from: "claude-fable-5-1", to: "claude-opus-4-8", scope, category: "cyber" };
  appendEvent(b.db, {
    taskId: task.id,
    actorId: WORKER,
    origin: "board",
    at: b.clock.now(),
    payload: { kind: "worker_exited", ...QUIET_EXIT, worker_spawned_event_id: spawnedId, output_closed: true, advisor: null, model_swaps: [swap], refusals: ["cyber"], usage: { ...tokens } },
  });
  accept(b, task.id);

  const episodes = loadEpisodes(b.db, declared);
  expect(episodes.find((e) => e.worker_spawned_event_id === spawnedId)?.outcome).toBe(outcome);
});

it.each([
  ["claude-code", "excluded"],
  ["codex", "accepted"],
] as const)("%s: 復旧が transcript を読めなかった session が受理されたら %s —— Claude は差し替えの有無が分からず、Codex は元から差し替えを観測しない(ADR 0432 決定3、loadEpisodes)", (harness, outcome) => {
  const b = bareBoard();
  const task = pickupTask(b.db, queueWork(b, "unread"), WORKER, b.clock.now())!;
  const spawnedId = recordSpawn(b, task.id, { harness });
  appendEvent(b.db, {
    taskId: task.id, actorId: WORKER, origin: "board", at: b.clock.now(),
    payload: { kind: "worker_exited", ...QUIET_EXIT, worker_spawned_event_id: spawnedId, output_closed: false, advisor: null, model_swaps: [], refusals: [], usage: null, exit_observed: false, stream_read: false },
  });
  accept(b, task.id);

  expect(loadEpisodes(b.db, declared).find((e) => e.worker_spawned_event_id === spawnedId)?.outcome).toBe(outcome);
});

it.each([
  [undefined, HOUR],
  [false, null],
] as const)("exit_observed %s の session の所要時間は %s —— 観測していない exit の時刻は起動時刻(ADR 0315 決定2、loadEpisodes)", (exit_observed, duration) => {
  const b = bareBoard();
  const { task, spawnedId } = spawnedWork(b, "closed by recovery");
  const at = new Date(b.clock.now().getTime() + HOUR);
  appendEvent(b.db, { taskId: task.id, actorId: WORKER, origin: "board", at, payload: { kind: "worker_exited", advisor: null, model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: spawnedId, output_closed: false, usage: null, ...(exit_observed === undefined ? {} : { exit_observed }) } });

  expect(loadEpisodes(b.db, declared).find((e) => e.worker_spawned_event_id === spawnedId)?.duration_ms).toBe(duration);
});

// ── 種(issue #2194 / ADR 0273 決定7)──────────────────────────────────

const opusTarget = { provider: "anthropic", model: "claude-opus-5-5", effort: "medium" } as const;

/** 1対象の Interview を出題し、受験者を完了させる。root と受験者を返す(採点は呼び手)。 */
function posedInterview(b: Board, tier: Tier = "standard") {
  const root = registerTask(b.db, { type: "interview", title: "interview", hypothesis: "opus writes the parser", tier, interview_targets: [opusTarget] }, b.clock.now(), ...HUMAN_WEBUI);
  const probe = { title: "add a parser", probe: "write a parser", completion_criteria: "every sample parses", rubric: "tests pass" };
  const [examinee] = poseAccepted(b.db, root, probe, "auditor", b.clock.now(), "worker", POSED_HEAD);
  completeTask(b.db, examinee!, WORK_COMPLETION, WORKER, b.clock.now(), "worker");
  return { root, examinee: examinee! };
}

/** 採点完了で root を done にし、採点の event id を返す。 */
function scoredInterview(b: Board, verdict: "accepted" | "rejected", tier?: Tier) {
  const { root, examinee } = posedInterview(b, tier);
  completeInterview(b.db, getTask(b.db, root.id)!, { scores: [{ child_id: examinee.id, verdict }], completion_report: "findings" }, "auditor", b.clock.now(), "worker");
  return listEventsOfKinds(b.db, ["interview_scored"]).find((e) => e.task_id === examinee.id)!.id;
}

it("done の root の受理の採点が (セル, 段) の種になり、同じセルの最新の受理が勝つ —— 却下の採点と cancelled・未決着の Interview は種を置かず、段ごとに別の種(loadSeeds)", () => {
  const b = bareBoard();
  const first = scoredInterview(b, "accepted");
  const latest = scoredInterview(b, "accepted");
  scoredInterview(b, "rejected");
  // cancelled と未決着の root の受理: 採点完了は採点と完了を一度に入れるのでこの状態は verb では作れない —— 読みの規則だけを
  // event で釘付けする。採点は root の完了で確定する(ADR 0251 決定4)
  for (const cancel of [true, false]) {
    const { root, examinee } = posedInterview(b);
    appendEvent(b.db, { taskId: examinee.id, actorId: "auditor", origin: "worker", at: b.clock.now(), payload: { kind: "interview_scored", verdict: "accepted" } });
    if (cancel) cancelTaskDirectly(b.db, getTask(b.db, root.id)!, null, b.clock.now(), {}, "webui");
  }
  const frontier = scoredInterview(b, "accepted", "frontier");

  expect(first).toBeLessThan(latest);
  expect(loadSeeds(b.db)).toEqual([
    { cell: opusTarget, tier_id: tierIdOf(b.db, "standard"), kind: "interview", event_id: latest },
    { cell: opusTarget, tier_id: tierIdOf(b.db, "frontier"), kind: "interview", event_id: frontier },
  ]);
});

it("同じ (セル, 段) の種は出所を問わず最新が勝つ —— 人間の種の後の Interview の受理、その後の人間の種(loadSeeds)", () => {
  const b = bareBoard();
  const reAddSeeded = () => {
    // 表の種には opus の standard の行があるので、消してから人間の種つきで足し直す
    applyExecutionSettingsChange(b.db, { setting: "delete_row", ...opusTarget }, "webui", b.clock.now());
    const row = { ...opusTarget, tier: "standard", price_in: 5, price_out: 25 };
    return applyExecutionSettingsChange(b.db, { setting: "row", row, seed: { comment: "measured" } }, "webui", b.clock.now())!;
  };
  reAddSeeded();
  const scored = scoredInterview(b, "accepted");
  const standard = tierIdOf(b.db, "standard");
  expect(loadSeeds(b.db)).toEqual([{ cell: opusTarget, tier_id: standard, kind: "interview", event_id: scored }]);
  const human = reAddSeeded();
  expect(loadSeeds(b.db)).toEqual([{ cell: opusTarget, tier_id: standard, kind: "human", event_id: human }]);
});
