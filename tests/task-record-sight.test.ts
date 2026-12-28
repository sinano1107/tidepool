import { cp } from "node:fs/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import type { Declaration, Declarations } from "../src/declarations.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { appendEvent } from "../src/events.js";
import { matchesRowKey, readExecutionSettings } from "../src/execution-setting.js";
import { networkDestination } from "../src/github-auth.js";
import { loadEpisodes, observedInTier, recordShadow } from "../src/learner.js";
import { registerMetaReview } from "../src/meta-review.js";
import { listAllocations, listRoutingShadow, proposeRoutingChange } from "../src/routing-review.js";
import { completeTask, getTask, listBoard, listChildren, pickupTask, presentTask, registerTask, type Task } from "../src/tasks.js";
import { tierIdOf } from "../src/tier.js";
import { recordHeadRepo, recordPublishedDeclaredRepo, stampTaskRecord } from "../src/workspace.js";
import { declared } from "./declared.js";
import {
  commitWork,
  executionSetting,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  makeWorkspace,
  markPickedUp,
  NO_RECORD,
  OPUS_ROW,
  prepareAtPickup,
  settleReview,
  WORK_COMPLETION,
  WORKER_SPAWNED,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** task の行の記録(ADR 0435 決定1・2 / ADR 0399 決定1)を読む読み手の domain 層: 学習器・routing review・起草は、記録が task の workspace の
 *  今の宣言と一致する行だけを使う。宣言は読み手に渡す一覧で表し、repo の無い宣言は本物の checkout で比べる。 */
const at = new Date("2026-11-30T00:00:00.000Z");
const WORKER = "deckhand";
const registered = (declaration: Declaration): Declarations => (name) => (name === declaration.name ? declaration : undefined);

const first: Declaration = { name: "charts", path: "/workspaces/charts", repo: "https://github.com/sinano/charts.git" };
const relocated: Declaration = { ...first, path: "/elsewhere/charts" };
const reRepoed: Declaration = { ...first, repo: "sinano/charts-next" };

function board() {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  return db;
}

const queued = (db: Db, type: "work" | "memory_repair" = "work", parent_id?: string): Task =>
  registerTask(db, { type, title: type, purpose: "why", completion_criteria: "done", parent_id }, at, ...HUMAN_WEBUI);

/** worker の session を1つ開く(spawn の event id を返す)。 */
const spawn = (db: Db, taskId: string) => appendEvent(db, { taskId, actorId: WORKER, origin: "board", at, payload: WORKER_SPAWNED });

/** work を完了させ、統合点レビューもドメインで決着させる —— work は受理になる。 */
function accept(db: Db, taskId: string): void {
  completeTask(db, getTask(db, taskId)!, WORK_COMPLETION, WORKER, at, "worker");
  for (const review of listChildren(db, taskId).filter((r) => r.type === "review" && r.status === "todo")) {
    settleReview(db, pickupTask(db, getTask(db, review.id)!, DEFAULT_AUDITOR_NAME, at)!, DEFAULT_AUDITOR_NAME, at);
  }
}

/** `charts` で受理された session を1つ —— `declaration` は pickup が記録した宣言(無ければ記録の無い行)。 */
function acceptedSession(db: Db, declaration?: Declaration): number {
  const task = pickupTask(db, queued(db), WORKER, at, { workspace: "charts" })!;
  if (declaration) stampTaskRecord(db, task.id, declaration);
  const spawned = spawn(db, task.id);
  accept(db, task.id);
  return spawned;
}

/** 学習器が workspace `charts` の段に数える受理数と、盤面の段の受理数。 */
function tiers(db: Db, declarations: Declarations) {
  const observed = observedInTier(loadEpisodes(db, declarations), [], 1, "charts");
  const accepted = (stats: typeof observed.board) => stats.reduce((n, s) => n + s.accepted, 0);
  return { board: accepted(observed.board), workspace: accepted(observed.workspace) };
}

/** repo を宣言しない `charts` の checkout(根の commit だけの checkout は同じ秒の別の checkout と同じ sha になるので仕事を1つ積む)。 */
async function localCharts(): Promise<Declaration> {
  const { path } = await makeWorkspace("charts");
  commitWork(path, "tide.csv", `tides of ${path}\n`);
  return { name: "charts", path };
}

it("学習器の workspace 段は、同じ名前を別の repo で登録し直すと旧い repo の session を数えず、path だけの登録し直しでは数え続ける —— 盤面の段は名前を問わない", () => {
  const db = board();
  acceptedSession(db, first);

  expect(tiers(db, registered(relocated))).toEqual({ board: 1, workspace: 1 });
  expect(tiers(db, registered(reRepoed))).toEqual({ board: 1, workspace: 0 });
});

it("記録を持たない task の行は、学習器の workspace 段に数えない(食い違いと同じ)", () => {
  const db = board();
  acceptedSession(db);
  expect(tiers(db, registered(first))).toEqual({ board: 1, workspace: 0 });

  acceptedSession(db, first);
  expect(tiers(db, registered(first))).toEqual({ board: 2, workspace: 1 });
});

it("repo の無い宣言で決着した task の session は publish の後も数え、同じ名前で作り直した別の project では数えない", async () => {
  const db = board();
  const charts = await localCharts();
  acceptedSession(db, charts);
  const origin = await tempDir("tidepool-charts-origin-");
  git(origin, "init", "--quiet", "--bare", "-b", "main");
  git(charts.path, "remote", "add", "origin", origin);
  git(charts.path, "push", "--quiet", "-u", "origin", "main");
  const other = await localCharts();

  expect(tiers(db, registered({ ...charts, repo: origin }))).toEqual({ board: 1, workspace: 1 });
  expect(tiers(db, registered(other))).toEqual({ board: 1, workspace: 0 });
});

// ADR 0435 決定2(Status 追記)/ ADR 0399 決定3: 行に残る commit は今の checkout の履歴に在るが、repo を持つ記録は commit で比べない
it("repo の無い宣言で拾われ、publish の後の最初の push で repo を記録した task の session は、同じ checkout を repo の無い宣言で登録し直すと数えない", async () => {
  const db = board();
  const charts = await localCharts();
  const spawned = acceptedSession(db, charts);
  expect(tiers(db, registered(charts))).toEqual({ board: 1, workspace: 1 });

  const { task_id } = loadEpisodes(db, registered(charts)).find((e) => e.worker_spawned_event_id === spawned)!;
  recordPublishedDeclaredRepo(db, task_id, networkDestination(first.repo!, charts.path));

  expect(tiers(db, registered({ ...charts, repo: first.repo }))).toEqual({ board: 1, workspace: 1 });
  expect(tiers(db, registered(charts))).toEqual({ board: 1, workspace: 0 });
});

it.each(["work", "memory_repair"] as const)("%s の task の pickup は、repo の無い宣言の下でタスクブランチを切る時に task の記録を書く —— その checkout の視界に入り、複製の後に進んだ別の checkout には入らない", async (type) => {
  const db = board();
  const charts = await localCharts();
  const copy = { ...charts, path: await tempDir("tidepool-charts-copy-") };
  await cp(charts.path, copy.path, { recursive: true });
  commitWork(copy.path, "copy.csv", "only in the copy\n");
  commitWork(charts.path, "more.csv", "more tides\n");
  const task = type === "work" ? queued(db) : queued(db, type, queued(db).id);
  await prepareAtPickup(db, charts, task);
  const spawned = spawn(db, task.id);
  const inSight = (declaration: Declaration) => loadEpisodes(db, registered(declaration)).find((e) => e.worker_spawned_event_id === spawned)?.in_sight;

  expect(inSight(charts)).toBe(true);
  expect(inSight(copy)).toBe(false);
});

it("task の行の記録(宣言の repo・commit と出元 repo)は、task の object にも盤面の task の object にも載らない", () => {
  const db = board();
  const { id } = queued(db);
  stampTaskRecord(db, id, first);
  recordHeadRepo(db, id, networkDestination("sinano/charts-fork", first.path));

  for (const task of [getTask(db, id), listBoard(db).find((row) => row.id === id), presentTask(db, { id })]) {
    expect(task).toMatchObject({ id });
    for (const column of ["declared_repo", "declared_commit", "head_repo"]) expect(task).not.toHaveProperty(column);
  }
});

/** `charts` で、表の opus の行の今の段で走った本番の session を1つ —— pickup が `declaration` を記録し、学習器と表が分かれた shadow 行と
 *  配分評価が1つずつ付く。worker_spawned の id を返す。 */
function routedSession(db: Db, declaration: Declaration, workspace = "charts"): number {
  const tier = readExecutionSettings(db).table.find((r) => matchesRowKey(r, OPUS_ROW))!.tier;
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", tier, workspace }, at, ...HUMAN_WEBUI).id;
  stampTaskRecord(db, task, declaration);
  const run = executionSetting("anthropic", OPUS_ROW.model, { tier_id: tierIdOf(db, tier) });
  recordShadow(db, task, { recommended: executionSetting("anthropic", "claude-sonnet-5-6"), actual: run, basis: "prior", recommended_record: NO_RECORD, actual_record: NO_RECORD, candidates: 2 }, at, markPickedUp(db, task, at));
  const spawned = appendEvent(db, { taskId: task, actorId: WORKER, origin: "board", at, payload: { ...WORKER_SPAWNED, ...OPUS_ROW, tier_id: tierIdOf(db, tier), source: { tier: "task", provider: "rank" } } });
  const review = { kind: "allocation_reviewed", review_task_id: "r", worker_spawned_event_id: spawned, judge: { provider: "anthropic", model: "fable", effort: "high" }, allocation: "overpowered", cause: "uncertain", evidence: "e" } as const;
  appendEvent(db, { taskId: task, actorId: "tidepool", origin: "board", at, payload: review });
  return spawned;
}

/** routing meta-review を1つ登録し、`declarations` を今の宣言として提案する口。 */
function routingBoard() {
  const db = board();
  registerMetaReview(db, "routing", at);
  const review = listBoard(db).find((task) => task.meta_review_subject === "routing")!.id;
  const propose = (declarations: Declarations, input: Omit<Parameters<typeof proposeRoutingChange>[2], "rationale">) =>
    proposeRoutingChange(db, review, { rationale: "r", ...input }, "auditor", at, declarations);
  const outside = (questionId: string) => getTask(db, questionId)!.question_items![0]!.detail!.split("\n").find((line) => line.startsWith("All "));
  return { db, propose, outside };
}

it("routing review の配分の行と shadow 行は、別の repo で登録し直した workspace の旧い session を載せず、path だけの登録し直しでは載せる", () => {
  const db = board();
  routedSession(db, first);
  const read = (declaration: Declaration) => ({
    allocations: listAllocations(db, registered(declaration), "", { since_watermark: 0 }).allocations.length,
    shadow: listRoutingShadow(db, registered(declaration), "", { since_watermark: 0 }).shadow.length,
  });

  expect(read(relocated)).toEqual({ allocations: 1, shadow: 1 });
  expect(read(reRepoed)).toEqual({ allocations: 0, shadow: 0 });
});

it("routing の行の提案は旧い repo の session を根拠に引けず(登録し直しを名指して拒む)、引用の外にも数えない —— path だけの登録し直しでは引け、数える", () => {
  const { db, propose, outside } = routingBoard();
  const old = routedSession(db, first);
  const lagoon = routedSession(db, declared("lagoon"), "lagoon");
  const now = (charts: Declaration): Declarations => (name) => (name === "charts" ? charts : declared(name));
  const row = (declarations: Declarations, evidence: number[]) => propose(declarations, { op: "row", row: OPUS_ROW, change: { tier: "frontier" }, evidence }).question_id;

  expect(() => row(now(reRepoed), [old])).toThrow(`evidence ${old} ran under an earlier registration of workspace charts: its task's record does not match the workspace's current declaration`);
  expect(outside(row(now(reRepoed), [lagoon]))).toMatch(/: 1 in 1 line\(s\), 1 cited; lines not cited: none\.$/);
  expect(outside(row(now(relocated), [lagoon]))).toMatch(/: 2 in 2 line\(s\), 1 cited; lines not cited: .*workspace charts.*: 1\.$/);
});

it("Interview の提案は旧い repo の session を根拠に引けず、path だけの登録し直しでは引ける", () => {
  const { db, propose } = routingBoard();
  const old = routedSession(db, first);
  const interview = (declaration: Declaration) =>
    propose(registered(declaration), { op: "interview", hypothesis: "h", tier: "standard", targets: [{ ...OPUS_ROW, effort: "max" }], workspace: "charts", evidence: [old] });

  expect(() => interview(reRepoed)).toThrow(`evidence ${old} ran under an earlier registration of workspace charts`);
  expect(interview(relocated).question_id).toBeTruthy();
});
