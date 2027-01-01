import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { BoardCallUsageError, listBoardCalls } from "../src/board-call-usage.js";
import type { PromptPart } from "../src/board-prose.js";
import { BOARD_TERMS, definitionsOf } from "../src/board-terms.js";
import type { Cause } from "../src/cause.js";
import { CliAuthError, RowRefusalError } from "../src/cli-auth.js";
import { readConversation } from "../src/conversations.js";
import { type Db, openDb } from "../src/db.js";
import type { Declaration } from "../src/declarations.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents, taskDecisionLog } from "../src/events.js";
import { applyExecutionSettingsChange } from "../src/execution-setting.js";
import { completeThroughHumanDoor } from "../src/human-verbs.js";
import { announceBlockingRoot } from "../src/landing.js";
import { buildMemoryInjection, defineMemoryBranch, HUMAN_AUTHOR, humanEntryInput, listMemoryEntries, listPrecedents, readMemory, readMemoryEntries, recordBehavior, recordKnowledge, recordMemoryInjection, searchMemory } from "../src/memory.js";
import { attributeObjections, completeRca, type GatedJudgment, listHaltedRefires, markHaltedRefire, type RetrospectiveCallDeps, refireRetrospectiveCalls } from "../src/retrospective.js";
import { cancelTaskDirectly, completeTask, getTask, listBoard, listChildren, logDecision, moveTask, pickupTask, recordPrOpened, recordTaskLog, registerTask, type Task } from "../src/tasks.js";
import { reportProviderUsage } from "../src/throttle.js";
import { closeTriageSessionOnly, commitTriage, raiseObjection, registerRcaReview, startTriage, TRIAGE_TIMEOUT } from "../src/triage.js";
import { stampTaskRecord } from "../src/workspace.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import {
  BOARD_CALL_USAGE,
  definitionPart,
  FakeAllocationClient,
  FakeAttributionClient,
  FakeBehaviorDraftClient,
  FakeContainerRuntime,
  fakeContainers,
  healthyUsageText,
  noRetrospectiveCalls,
  recordPrompt,
  usagePanelText,
} from "./fakes.js";
import { api, bootTidepool, bundledObjection, children, commit, completeByKindViaMcp, completeIntegrationReviews, completeViaMcp, conversationEntry, decomposedChild, followedRows, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, haltedRefires, KEEP_FIXTURES, loggedEntry, makeRemoteBackedWorkspace, markPickedUp, mcpClient, memoryEntries, nextPoll, object, objectedForDraft, pickedInterviewRoot, propose, QUIET_EXIT, questions, RCA_ROOT_CAUSE, rcaFindings, registerWork, runNow, settleRcaByWorker, settleReview, skillCall, skillsInit, type Tidepool, toolCall, WORK_COMPLETION, WORKER_SPAWNED, workCompletion } from "./harness.js";
import { tempDir } from "./temp-dir.js";

let t: Tidepool;
afterEach(() => {
  vi.restoreAllMocks();
  return t?.stop();
});

/** 定型の outcome で完了した RCA 子が findings に残す1行(RCA review は人間の直接 cancel の範囲外 —— ADR 0194)。 */
const RCA_OUTCOME = `completion report: ${WORK_COMPLETION.completion.conclusion}`;
/** RCA の所見の行の文(harness の complete_rca は材料を1つの所見に no_act で入れる、ADR 0280 決定3)。 */
const noAct = (entry: number, rootCause = RCA_ROOT_CAUSE) => `no_act: entries ${entry} — ${rootCause}`;
/** 判事の入力の行(ADR 0322 決定5): 文を釘付けし、id は行の形だけを見る。 */
const rows = (...lines: string[]) => lines.map((line) => ({ id: expect.any(Number), line }));
/** 完了の記録の行 —— 欄の中身は tests/task-log-rows.test.ts。 */
const completed = (conclusion: string) => expect.objectContaining({ id: expect.any(Number), conclusion, not_done: [] });
/** 第2回の rca_findings の RCA 子1つ(self だけが assignee の actor を持つ)。 */
const finding = (review: "self" | "auditor", ...lines: string[]) => ({ review, task_id: expect.any(String), ...(review === "self" && { actor: expect.any(String) }), entries: rows(...lines) });

async function objectedWork(t: Tidepool, title: string, lines: string[]) {
  const task = await registerWork(t, title);
  await t.clock.advance(HOUR);
  const entries = [];
  for (const line of lines) entries.push(await loggedEntry(t, task.id, line));
  await api(t.baseUrl, "POST", "/api/triage/start");
  return { task, entries };
}

async function attributions(t: Tidepool, taskId: string) {
  return (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.filter(
    (e: any) => e.kind === "objection_attributed",
  );
}

const attributionsFailed = async (t: Tidepool, taskId: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.filter((e: any) => e.kind === "objection_attribution_failed");

it("好みの異議(preference)だけの commit では修理だけが立ち、帰責は entry ごとの判断種別の event に残る", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "naming", ["named the flag --dry"]);
  attributionClient.scriptJudgment(entries[0].id, {
    cause: "preference",
    evidence: "the steering asks for a different spelling of the same flag",
  });
  const objectionId = await object(t, entries[0].id, "call it --dry-run, that's what I'm used to");

  await api(t.baseUrl, "POST", "/api/triage/close");

  const kids = await children(t, task.id);
  expect(kids.map((x: any) => x.title)).toEqual(["repair: naming"]);
  expect(kids[0].purpose).toContain("call it --dry-run, that's what I'm used to");
  expect((await attributions(t, task.id)).map((e: any) => [e.actor_id, e.origin, e.payload])).toEqual([
    [
      "tidepool",
      "board",
      {
        kind: "objection_attributed",
        entry_id: entries[0].id,
        objection_event_ids: [objectionId],
        cause: "preference",
        evidence: "the steering asks for a different spelling of the same flag",
        wrong_memory_entries: null,
        round: "initial",
      },
    ],
  ]);
  // the judgment is not a log entry: the human's decision log does not show it
  const { json } = await api(t.baseUrl, "GET", `/api/conversations/${task.id}`);
  expect(json.entries.filter((e: any) => e.task_id === task.id).map((e: any) => e.kind)).toEqual(["line"]);
});

it("a delayed commit reports the judged session's timeout without triggering pickup during a replacement session (#4101)", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries: [entry] } = await objectedWork(t, "naming", ["named the flag --dry"]);
  const originalObjection = await object(t, entry.id, "use --dry-run");
  const line = (await api(t.baseUrl, "POST", "/api/triage/scratchpad", { line: "review the docs" })).json;
  let release!: () => void;
  attributionClient.scriptJudgment(entry.id, new Promise((resolve) => (release = () => resolve({ cause: "preference", evidence: "spelling" }))));
  const committing = api(t.baseUrl, "POST", "/api/triage/close", { scratchpad: [{ id: line.id, disposition: "task" }] });
  await vi.waitFor(() => expect(attributionClient.calls.map(({ input }) => input.steering)).toEqual([["use --dry-run"]]));

  await t.clock.advance(TRIAGE_TIMEOUT);
  const closedAt = t.clock.now().toISOString();
  await object(t, entry.id, "keep --dry for CI");
  // A completed RCA gives the poll's retrospective sweep observable work even while pickup pauses.
  for (const rca of listChildren(t.db, task.id).filter((child) => child.type === "review")) {
    settleReview(t.db, rca, rca.assignee ?? "auditor", t.clock.now());
  }
  release();

  expect(await committing).toEqual({
    status: 200,
    json: { outcome: "already_closed_by_timeout", closed_at: closedAt, created_tasks: 1 },
  });
  expect((await attributionsFailed(t, task.id)).map((event: any) => event.payload)).toEqual([
    { kind: "objection_attribution_failed", entry_id: entry.id, objection_event_id: originalObjection, round: "initial", reason: "Triage session closed by timeout while waiting for the judge" },
  ]);
  expect(attributionClient.calls).toHaveLength(1);

  await api(t.baseUrl, "POST", "/api/triage/close", { close_only: true });
  await vi.waitFor(() => expect(attributionClient.calls.map(({ input }) => input.steering)).toEqual([["use --dry-run"], ["use --dry-run"]]));
});

it.each(["capability", "task_ambiguity", "missing_information"] as const)(
  "同じタスクに好みと %s の異議が混ざると entry ごとに別の cause が残り、RCA の purpose には RCA を要する entry だけ、修理には全 entry が載る",
  async (rcaCause) => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "mixed", ["named the flag --dry", "skipped the fixtures"]);
  attributionClient.scriptJudgment(entries[0].id, { cause: "preference", evidence: "spelling" });
  attributionClient.scriptJudgment(entries[1].id, { cause: rcaCause, evidence: "the fixtures were required" });
  await object(t, entries[0].id, "call it --dry-run");
  await object(t, entries[1].id, "bring the fixtures back");

  await api(t.baseUrl, "POST", "/api/triage/close");

  const kids = await children(t, task.id);
  expect(kids.map((x: any) => x.title).sort()).toEqual([
    "rca (auditor): mixed",
    "rca (self): mixed",
    "repair: mixed",
  ]);
  const repair = kids.find((x: any) => x.title === "repair: mixed");
  expect(repair.purpose).toBe(
    'objections raised against decisions of "mixed":\n\n' +
      "> named the flag --dry\n- call it --dry-run\nboard judged: preference — spelling\n\n" +
      `> skipped the fixtures\n- bring the fixtures back\nboard judged: ${rcaCause} — the fixtures were required` + `\n\n${definitionsOf("objection", "attribution")}`,
  );
  expect(kids.find((x: any) => x.title === "rca (self): mixed").purpose).toBe(
    'objections raised against decisions fake-worker made on "mixed":\n\n' +
      `> entry ${entries[1].id}: skipped the fixtures\n- bring the fixtures back` + `\n\n${BOARD_TERMS.objection.definition}.`,
  );
  for (const rca of kids.filter((x: any) => x.title.startsWith("rca "))) {
    expect(rca.completion_criteria).toBe(
      "Every item of material this review was opened on has its root cause found, and if an act open to you would keep that cause from recurring, it has been taken.",
    );
  }
  expect(kids.find((x: any) => x.title === "rca (auditor): mixed").purpose).toBe(
    'objections raised against decisions of "mixed":\n\n' +
      `> entry ${entries[1].id}: skipped the fixtures\n- bring the fixtures back` + `\n\n${BOARD_TERMS.objection.definition}.`,
  );
  expect((await attributions(t, task.id)).map((e: any) => [e.payload.entry_id, e.payload.cause])).toEqual([
    [entries[0].id, "preference"],
    [entries[1].id, rcaCause],
  ]);
  },
);

it("初回の Board call の失敗は帰責を書かず round initial の失敗 event を残し、commit は止まらず RCA が立つ(他の entry の判定は生きる)", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "flaky", ["named the flag --dry", "skipped the fixtures"]);
  attributionClient.scriptJudgment(entries[0].id, { cause: "preference", evidence: "spelling" });
  attributionClient.scriptJudgment(entries[1].id, new Error("claude CLI timed out"));
  await object(t, entries[0].id, "call it --dry-run");
  await object(t, entries[1].id, "bring the fixtures back");

  const res = await api(t.baseUrl, "POST", "/api/triage/close");

  expect(res.json.outcome).toBe("closed_now");
  expect((await attributions(t, task.id)).map((e: any) => [e.payload.entry_id, e.payload.cause])).toEqual([
    [entries[0].id, "preference"],
  ]);
  expect((await attributionsFailed(t, task.id)).map((e: any) => [e.actor_id, e.origin, e.payload])).toEqual([
    ["tidepool", "board", { kind: "objection_attribution_failed", entry_id: entries[1].id, objection_event_id: expect.any(Number), round: "initial", reason: "Board call failed: claude CLI timed out" }],
  ]);
  const kids = await children(t, task.id);
  expect(kids.map((x: any) => x.title).sort()).toEqual([
    "rca (auditor): flaky",
    "rca (self): flaky",
    "repair: flaky",
  ]);
  expect(kids.find((x: any) => x.title === "rca (self): flaky").purpose).not.toContain("--dry");
});

/** 行の拒否(ADR 0202): 判定の段の最安の行(fable)が Board call で断られた証拠。 */
const refused = (model = "claude-fable-5-2") => new RowRefusalError("anthropic", model, "api_404");

/** 盤面の行の Quarantine の question —— 題と、理由(purpose の ", so" より前)。 */
const rowQuarantines = async (t: Tidepool) =>
  (await questions(t)).filter((q: any) => q.title.startsWith("execution-setting row")).map((q: any) => [q.title, q.purpose.split(". ")[0]]);

it("初回の帰責が行の拒否で断られると、並列の entry がそろって断られても行の Quarantine が1枚だけ立ち、失敗 event は残らず、commit は RCA を立てる(ADR 0202)", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "refused", ["named the flag --dry", "skipped the fixtures"]);
  for (const e of entries) attributionClient.scriptJudgment(e.id, refused());
  await object(t, entries[0].id, "call it --dry-run");
  await object(t, entries[1].id, "bring the fixtures back");

  const res = await api(t.baseUrl, "POST", "/api/triage/close");

  expect(res.json.outcome).toBe("closed_now");
  expect(await rowQuarantines(t)).toEqual([
    ["execution-setting row anthropic / claude-fable-5-2 cannot run on this board", `The attribution Board call for task ${task.id} ended with API error 404 for this model id`],
  ]);
  expect(await attributions(t, task.id)).toEqual([]);
  expect(await attributionsFailed(t, task.id)).toEqual([]);
  expect((await children(t, task.id)).map((x: any) => x.title).sort()).toEqual(["rca (auditor): refused", "rca (self): refused", "repair: refused"]);
});

/** Provider 認証の Quarantine の question —— 題と、理由(purpose の ", so" より前)。 */
const providerAuthQuarantines = async (t: Tidepool) =>
  (await questions(t)).filter((q: any) => q.title.startsWith("anthropic authentication")).map((q: any) => [q.title, q.purpose.split(", so ")[0]]);

const PROVIDER_AUTH_TITLE = "anthropic authentication is unavailable — pickup of anthropic-speaking agents is stopped";

it("初回の帰責が 401 で終わると、anthropic の Provider 認証の Quarantine が立ち、失敗 event は残らず、commit は RCA を立てる(ADR 0205)", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "unauthorized", ["named the flag --dry"]);
  attributionClient.scriptJudgment(entries[0].id, new CliAuthError("Invalid API key"));
  await object(t, entries[0].id, "call it --dry-run");

  const res = await api(t.baseUrl, "POST", "/api/triage/close");

  expect(res.json.outcome).toBe("closed_now");
  expect(await providerAuthQuarantines(t)).toEqual([
    [PROVIDER_AUTH_TITLE, `The attribution Board call for task ${task.id} ended with an authentication failure`],
  ]);
  expect(await attributions(t, task.id)).toEqual([]);
  expect(await attributionsFailed(t, task.id)).toEqual([]);
  expect((await children(t, task.id)).map((x: any) => x.title).sort()).toEqual([
    "rca (auditor): unauthorized",
    "rca (self): unauthorized",
    "repair: unauthorized",
  ]);
});

it("断られた行が表から消えていれば、行の Quarantine は立たず失敗 event も残らない(ADR 0202 決定2)", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "gone", ["picked the quick hack"]);
  attributionClient.scriptJudgment(entries[0].id, refused("claude-retired-1"));
  await object(t, entries[0].id, "do it properly");

  await api(t.baseUrl, "POST", "/api/triage/close");

  expect(await rowQuarantines(t)).toEqual([]);
  expect(await attributionsFailed(t, task.id)).toEqual([]);
});

it("容器の前提が成り立たない間の commit は初回の Board call を撃たず、帰責も失敗 event も書かず、RCA が立つ", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "no containment", ["skipped the fixtures"]);
  // 実物の client は前提が不成立だと spawn できずに投げる
  attributionClient.scriptJudgment(entries[0].id, new Error("Board call container precondition failed"));
  await object(t, entries[0].id, "bring the fixtures back");
  t.containers.scriptPreflight("cgroup v2 is not mounted at /sys/fs/cgroup");

  await api(t.baseUrl, "POST", "/api/triage/close");

  expect(attributionClient.calls).toEqual([]);
  expect(await attributions(t, task.id)).toEqual([]);
  expect(await attributionsFailed(t, task.id)).toEqual([]);
  expect((await children(t, task.id)).map((x: any) => x.title).sort()).toEqual([
    "rca (auditor): no containment",
    "rca (self): no containment",
    "repair: no containment",
  ]);
});

it.each([
  ["close-only", () => api(t.baseUrl, "POST", "/api/triage/close", { close_only: true })],
  ["the timeout watchdog", () => t.clock.advance(TRIAGE_TIMEOUT)],
])("%s で閉じる session は Board call を呼ばず帰責の event を1つも書かず、従来どおり RCA が立つ", async (_path, close) => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "skimmed", ["picked the quick hack"]);
  attributionClient.scriptJudgment(entries[0].id, { cause: "preference", evidence: "would be ignored" });
  await object(t, entries[0].id, "do it properly");

  await close();

  expect(attributionClient.calls).toEqual([]);
  expect(await attributions(t, task.id)).toEqual([]);
  expect(await attributionsFailed(t, task.id)).toEqual([]);
  expect((await children(t, task.id)).map((x: any) => x.title).sort()).toEqual([
    "rca (auditor): skimmed",
    "rca (self): skimmed",
    "repair: skimmed",
  ]);
});

it("Board call は異議されたエントリ本文・steering 列・当時の作業記録(完了込み)を受け取り、model 名や価格は受け取らない", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const task = await registerWork(t, "context");
  await t.clock.advance(HOUR);
  const first = await loggedEntry(t, task.id, "chose plan B");
  await loggedEntry(t, task.id, "dropped the cache layer");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({
    name: "complete_task",
    arguments: workCompletion("shipped plan B", "ran it"),
  });
  await client.close();
  await api(t.baseUrl, "POST", "/api/triage/start");
  await object(t, first.id, "plan A was the agreed plan");
  await object(t, first.id, "and plan B breaks the fixtures");

  await api(t.baseUrl, "POST", "/api/triage/close");

  expect(attributionClient.calls).toEqual([
    {
      input: {
        entry_id: first.id,
        entry: { id: first.id, line: "chose plan B" },
        actor: t.worker.id,
        steering: ["plan A was the agreed plan", "and plan B breaks the fixtures"],
        notes: [], commits: null, task_log: [...rows("chose plan B", "dropped the cache layer"), completed("shipped plan B")],
        memory_read: [],
        agent_definition: null,
        board_text: [],
        task: null,
        skills: null,
        skills_followed: null,
      },
      // the board's own frontier row (seed) pins the judge, never the worker's model
      setting: expect.objectContaining({ model: "claude-fable-5-2", effort: "medium" }),
    },
  ]);
});

it("Board call の model の窓が閉じている間は client を呼ばず、帰責の event を1つも書かず、commit は RCA を立てる", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "throttled", ["picked the quick hack"]);
  attributionClient.scriptJudgment(entries[0].id, { cause: "preference", evidence: "would be ignored" });
  await object(t, entries[0].id, "do it properly");
  reportFableWindow(t, true);

  await api(t.baseUrl, "POST", "/api/triage/close");

  expect(attributionClient.calls).toEqual([]);
  expect(await attributions(t, task.id)).toEqual([]);
  expect(await attributionsFailed(t, task.id)).toEqual([]);
  expect((await children(t, task.id)).map((x: any) => x.title).sort()).toEqual([
    "rca (auditor): throttled",
    "rca (self): throttled",
    "repair: throttled",
  ]);
});

it("判定の段の最安の行の model 固有の窓だけが閉じていれば、Board call は同じ段の次に安い行で撃ち、失敗も残さない(#1445)", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "next row", ["picked the quick hack"]);
  attributionClient.scriptJudgment(entries[0].id, { cause: "preference", evidence: "taste" });
  await object(t, entries[0].id, "do it properly");
  const row = { provider: "anthropic", tier: "frontier", model: "claude-opus-5-6", effort: "max", price_in: 5, price_out: 25 };
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "row", row })).status).toBe(200);
  const resetsAt = new Date(t.clock.now().getTime() + HOUR);
  reportProviderUsage(t.db, {
    provider: "anthropic",
    status: "observed",
    plan: null,
    cliVersion: null,
    observedAt: t.clock.now(),
    windows: [{ window: "opus", model: "opus", usedPercent: 100, durationMs: HOUR, resetsAt }],
  });

  await api(t.baseUrl, "POST", "/api/triage/close");

  expect(attributionClient.calls).toEqual([
    expect.objectContaining({ setting: expect.objectContaining({ model: "claude-fable-5-2", effort: "medium" }) }),
  ]);
  expect((await attributions(t, task.id)).map((e: any) => e.payload.cause)).toEqual(["preference"]);
  expect(await attributionsFailed(t, task.id)).toEqual([]);
});

it("requirement_change / environment だけの commit でも修理だけが立つ", async () => {
  const attributionClient = new FakeAttributionClient();
  t = await bootTidepool({ attributionClient });
  const { task, entries } = await objectedWork(t, "shifted", ["kept the v1 endpoint", "retried the flaky mirror"]);
  attributionClient.scriptJudgment(entries[0].id, { cause: "requirement_change", evidence: "v2 came later" });
  attributionClient.scriptJudgment(entries[1].id, { cause: "environment", evidence: "mirror outage" });
  await object(t, entries[0].id, "we moved to v2 yesterday");
  await object(t, entries[1].id, "use the primary mirror");

  await api(t.baseUrl, "POST", "/api/triage/close");

  expect((await children(t, task.id)).map((x: any) => x.title)).toEqual(["repair: shifted"]);
});

/** 完了済みの work に異議を打って commit まで進める(`initial` 未指定 = Fake は未スクリプトの
 *  まま = 初回は uncertain)。完了時に立った統合 review は残る(slot を使う test が片付ける)。 */
async function objectedAndCommitted(title: string, initial?: { cause: Cause; evidence: string }) {
  const attributionClient = new FakeAttributionClient();
  const t = await bootTidepool({ attributionClient });
  const task = await registerWork(t, title);
  await t.clock.advance(HOUR);
  const entry = await loggedEntry(t, task.id, "skipped the fixtures");
  if (initial) attributionClient.scriptJudgment(entry.id, initial);
  await completeViaMcp(t, task.id);
  await api(t.baseUrl, "POST", "/api/triage/start");
  await object(t, entry.id, "bring the fixtures back");
  await api(t.baseUrl, "POST", "/api/triage/close");
  const kids = await children(t, task.id);
  return {
    t,
    attributionClient,
    task,
    entry,
    self: kids.find((x: any) => x.title === `rca (self): ${title}`),
    auditor: kids.find((x: any) => x.title === `rca (auditor): ${title}`),
  };
}

/** 次に空く slot を self RCA に回し、auditor RCA を最後尾へ下げる(どちらも Run now でない
 *  並べ替えなので poll を撃たない)。後始末の完走が pickup の契機なので(ADR 0119 決定3)、
 *  slot は空いた瞬間に先頭へ渡る —— 待たせたい auditor を先頭に残しておくと、それが拾われて
 *  直接 cancel できなくなる。 */
async function lineUpSelfRca(t: Tidepool, selfId: string, auditorId: string) {
  await api(t.baseUrl, "POST", `/api/tasks/${selfId}/move`, { after: null });
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  await api(t.baseUrl, "POST", `/api/tasks/${auditorId}/move`, { after: board.at(-1).id });
}

/** RCA 子を worker として決着させる: 先頭へ移して pickup、材料を1つの所見(`finding` が根本原因)にして complete_rca で完了。 */
async function settleRca(t: Tidepool, reviewId: string, finding: string, outcome: string) {
  await api(t.baseUrl, "POST", `/api/tasks/${reviewId}/move`, { after: null });
  // 先頭での2回目の move が Run now(harness の completeIntegrationReviews と同じ)
  await api(t.baseUrl, "POST", `/api/tasks/${reviewId}/move`, { after: null });
  const client = await mcpClient(t.mcpBaseUrl, reviewId);
  await client.callTool({ name: "complete_rca", arguments: { ...rcaFindings(t.db, reviewId, finding), completion_report: outcome } });
  await client.close();
}

it("uncertain の entry は RCA 子がすべて決着した後に1度だけ第2回が走り、RCA の findings を証拠にした cause が追記される(初回は消えず、1つでも未決着なら走らない)", async () => {
  const s = await objectedAndCommitted("uncertain");
  t = s.t;
  await lineUpSelfRca(t, s.self.id, s.auditor.id);
  await completeIntegrationReviews(t, s.task.id);
  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.cause, e.payload.round])).toEqual([
    ["uncertain", "initial"],
  ]);
  s.attributionClient.scriptJudgment(s.entry.id, {
    cause: "capability",
    evidence: "the self RCA found the criteria named the fixtures",
  });

  await settleRca(t, s.self.id, "the criteria named the fixtures explicitly", "fixtures were required");

  // the auditor RCA is still open: no second round yet
  expect(s.attributionClient.calls).toHaveLength(1);
  expect(await attributions(t, s.task.id)).toHaveLength(1);

  await settleRcaByWorker(t, s.auditor.id);
  await nextPoll(t);

  expect((await attributions(t, s.task.id)).map((e: any) => e.payload)).toEqual([
    expect.objectContaining({ entry_id: s.entry.id, cause: "uncertain", round: "initial" }),
    {
      kind: "objection_attributed",
      entry_id: s.entry.id,
      objection_event_ids: [expect.any(Number)],
      cause: "capability",
      evidence: "the self RCA found the criteria named the fixtures",
      wrong_memory_entries: null,
      round: "after_rca",
    },
  ]);
  expect(s.attributionClient.calls[1]?.input).toEqual({
    entry_id: s.entry.id,
    entry: { id: s.entry.id, line: "skipped the fixtures" },
    actor: t.worker.id,
    steering: ["bring the fixtures back"],
    notes: [], commits: null, task_log: [...rows("skipped the fixtures"), completed("done as specified")],
    memory_read: [],
    agent_definition: null,
    board_text: [],
    task: null,
    skills: null,
    skills_followed: null,
    rca_findings: [finding("auditor", noAct(s.entry.id), RCA_OUTCOME), finding("self", noAct(s.entry.id, "the criteria named the fixtures explicitly"), "completion report: fixtures were required")],
  });
});

it("初回で uncertain が無いタスクでは RCA 子がすべて決着しても第2回は走らない", async () => {
  const s = await objectedAndCommitted("decided", { cause: "capability", evidence: "clear" });
  t = s.t;

  await settleRcaByWorker(t, s.self.id);
  await settleRcaByWorker(t, s.auditor.id);
  await nextPoll(t);

  const status = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.status;
  expect([await status(s.self.id), await status(s.auditor.id)]).toEqual(["done", "done"]);
  expect(s.attributionClient.calls).toHaveLength(1);
  expect((await attributions(t, s.task.id)).map((e: any) => e.payload.round)).toEqual(["initial"]);
});

it("会話の HTTP 読取は異議の隣に最新の cause を返す", async () => {
  const s = await objectedAndCommitted("read attribution");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, {
    cause: "capability",
    evidence: "RCA found that the implementation skipped an explicit criterion",
  });
  await settleRcaByWorker(t, s.self.id);
  await settleRcaByWorker(t, s.auditor.id);
  await nextPoll(t);

  const httpEntry = (await api(t.baseUrl, "GET", `/api/conversations/${s.task.id}`)).json.entries.find(
    (entry: any) => entry.id === s.entry.id,
  );
  expect(httpEntry).toMatchObject({
    objections: [{ comment: "bring the fixtures back", session_id: expect.any(Number) }],
    cause: "capability",
  });
});

// Board call の Behavior candidate 起草(ADR 0120 決定1(b)(c) / issue #617)

const draftsFailed = async (t: Tidepool, taskId: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.filter((e: any) => e.kind === "memory_draft_failed");

it.each([
  ["worker", (t: Tidepool) => t.worker.id],
  ["all", () => null],
] as const)(
  "初回の帰責が preference のエントリは commit が促す次の poll で Board call が起草し、author board・出所 = 帰責 event・scope = task の workspace・宛先 = Board call の %s の candidate が載る",
  async (addressee, expected) => {
    // 起草の INDEX に charts の定義が載るのは、charts が repo を宣言するとき(ADR 0435 決定1)
    const { workspace: boardWorkspace } = await makeRemoteBackedWorkspace("charts");
    const s = await objectedForDraft("naming", { initial: { cause: "preference", evidence: "taste" }, boardWorkspace });
    t = s.t;
    await api(t.baseUrl, "POST", "/api/settings/memory/definitions", { workspace: "charts", path: "testing", text: "how tests are run" });
    s.behaviorDraftClient.scriptDraft(s.entry.id, { path: "testing/fixtures", title: "Keep fixtures", text: "Always keep the fixtures.", addressee });

    await commit(t, s.task.id, "naming");

    const [attributionEvent] = await attributions(t, s.task.id);
    expect((await memoryEntries(t)).filter((e: any) => e.kind === "behavior")).toEqual([
      expect.objectContaining({
        state: "candidate",
        scope: "charts",
        path: "testing/fixtures",
        title: "Keep fixtures",
        text: "Always keep the fixtures.",
        addressee: expected(t),
        source: { kind: "event", ref: attributionEvent.id },
        // Board call は task を持たない書き手 —— 系譜の外と言えないので inference(fail-closed)
        source_kind: "inference",
        author: { activity: "board", name: "tidepool" },
      }),
    ]);
    expect(s.behaviorDraftClient.calls).toEqual([
      {
        input: {
          entry_id: s.entry.id,
          entry: { id: s.entry.id, line: "skipped the fixtures" },
          actor: t.worker.id,
          steering: ["always keep the fixtures"],
          task_log: [...rows("skipped the fixtures"), completed("done as specified")],
          memory_read: [],
          agent_definition: null,
          board_text: [],
          task: null,
          skills: null,
          skills_followed: null,
          index: expect.stringContaining("testing/ — how tests are run"),
        },
        setting: expect.objectContaining({ model: "claude-fable-5-2", effort: "medium" }),
      },
    ]);
  },
  GIT_FIXTURE_TEST_TIMEOUT,
);



it("選んだティアの anthropic 行が無ければ、帰責も起草も client を呼ばず帰責の event も書かず、commit から例外は出ない(issue #914)", async () => {
  // preference を scriptJudgment しても、行が無ければ帰責自身の Board call が撃てず判断が無いので
  // 起草の条件(初回は preference のみ)に届かない —— 3用途は同じ欄を共有する(ADR 0111 追記4)
  const s = await objectedForDraft("tiered-draft-fail", { initial: { cause: "preference", evidence: "taste" } });
  t = s.t;
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "judgement_tier", value: "standard" })).status).toBe(200);
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "delete_row", provider: "anthropic", model: "claude-opus-5-6", effort: "medium" })).status).toBe(200);

  const { res } = await commit(t, s.task.id, "tiered-draft-fail");

  expect(res.json.outcome).toBe("closed_now");
  expect(s.attributionClient.calls).toEqual([]);
  expect(s.behaviorDraftClient.calls).toEqual([]);
  expect(await attributions(t, s.task.id)).toEqual([]);
  expect(await attributionsFailed(t, s.task.id)).toEqual([]);
  expect(await memoryEntries(t)).toEqual([]);
});


it.each(["requirement_change", "environment"] as const)(
  "第2回で %s に確定した場合は起草しない",
  async (cause) => {
    const s = await objectedForDraft("unlearned");
    t = s.t;
    const { self, auditor } = await commit(t, s.task.id, "unlearned");
    s.attributionClient.scriptJudgment(s.entry.id, { cause, evidence: "outside the worker" });

    await settleRcaByWorker(t, self.id);
    await settleRcaByWorker(t, auditor.id);
    await nextPoll(t);

    expect((await attributions(t, s.task.id)).map((e: any) => e.payload.cause)).toEqual(["uncertain", cause]);
    expect(s.behaviorDraftClient.calls).toEqual([]);
    expect(await draftsFailed(t, s.task.id)).toEqual([]);
  },
);

it.each([
  ["capability", {}],
  ["task_ambiguity", { decomposedBy: "planner" }],
  ["missing_information", { decomposedBy: "planner" }],
] as const)("初回の帰責が %s のエントリは起草しない —— 宛先が導出できても、初回の起草は preference だけ(#2835)", async (cause, source) => {
  const s = await objectedForDraft("not yet", { ...source, initial: { cause, evidence: "first look" } });
  t = s.t;

  await commit(t, s.task.id, "not yet");
  await nextPoll(t);

  expect((await attributions(t, s.task.id)).map((e: any) => e.payload)).toEqual([expect.objectContaining({ cause, round: "initial" })]);
  expect(s.behaviorDraftClient.calls).toEqual([]);
  expect(await draftsFailed(t, s.task.id)).toEqual([]);
  expect(await memoryEntries(t)).toEqual([]);
});

it("discards an initial judgment when another objection joins the bundle while the judge is reading it (#4101)", async () => {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  markPickedUp(db, task.id, at);
  const entry = logDecision(db, task, "named the flag --dry", "deckhand", at, "worker");
  const session = startTriage(db, at);
  const first = raiseObjection(db, entry, "use --dry-run", at);
  const attributionClient = new FakeAttributionClient();
  let release!: () => void;
  attributionClient.scriptJudgment(entry, new Promise((resolve) => (release = () => resolve({ cause: "preference", evidence: "spelling" }))));
  const judging = attributeObjections(db, { ...noRetrospectiveCalls, attributionClient }, session.id, () => at);
  expect(attributionClient.calls.map(({ input }) => input.steering)).toEqual([["use --dry-run"]]);
  raiseObjection(db, entry, "keep the flag in CI", at);
  release();

  commitTriage(db, at, [], await judging);

  expect(attributed(db, task.id)).toEqual([]);
  expect(listEvents(db, task.id).filter((event) => event.kind === "objection_attribution_failed").map((event) => event.payload)).toEqual([
    { kind: "objection_attribution_failed", entry_id: entry, objection_event_id: first, round: "initial", reason: "Objection bundle changed after the judge read it" },
  ]);
  const kids = listChildren(db, task.id);
  expect(kids.map((child) => child.title).sort()).toEqual(["rca (auditor): t", "rca (self): t", "repair: t"]);
  expect(kids.find((child) => child.type === "work")?.purpose).toBe(
    'objections raised against decisions of "t":\n\n> named the flag --dry\n- use --dry-run\n- keep the flag in CI' + `\n\n${BOARD_TERMS.objection.definition}.`,
  );
});

it("人間担当の work の完了への異議は修理子だけを立て、帰責の対象外(ADR 0437 決定2)", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "approve the invoice", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, at, ...HUMAN_WEBUI);
  await completeThroughHumanDoor({ db, pollNow: () => {} }, task.id, { conclusion: "done" }, () => at, "webui");
  const [entry] = taskDecisionLog(db, task.id);
  const session = startTriage(db, at);
  raiseObjection(db, entry!.id, "require a second signature", at);
  const client = new FakeAttributionClient();
  const drafter = new FakeBehaviorDraftClient();
  const deps = { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter };

  commitTriage(db, at, [], await attributeObjections(db, deps, session.id, () => at));
  refireRetrospectiveCalls(db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(listChildren(db, task.id).map(({ type, title, assignee }) => ({ type, title, assignee }))).toEqual([
    { type: "work", title: "repair: approve the invoice", assignee: HUMAN_ACTOR_ID },
  ]);
  expect(client.calls).toEqual([]);
  expect(drafter.calls).toEqual([]);
  expect(listHaltedRefires(db)).toEqual([]);
  expect(listEvents(db, task.id).filter((e) => e.kind === "objection_attributed" || e.kind === "objection_attribution_failed")).toEqual([]);
  expect(conversationEntry(db, entry!.id)).toMatchObject({ cause: null, objections: [{ session_id: session.id, comment: "require a second signature" }] });
});

it("盤面の行に以前の RCA 子や帰責があっても第2回と起草の対象外(ADR 0437 決定2)", async () => {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "publish charts", purpose: "p", completion_criteria: "c", workspace: "charts" }, at, ...HUMAN_WEBUI);
  const unjudged = logDecision(db, task, "closed outside the board", BOARD_ACTOR_ID, at, "board");
  const judged = logDecision(db, task, "landing ended", BOARD_ACTOR_ID, at, "board");
  // 旧規則が残した異議群を用意し、掃引自体の対象を確かめる。
  const material = bundledObjection(db, task.id, unjudged, at);
  registerRcaReview(db, task.id, { title: "old auditor RCA", purpose: "p", opened_on_event_ids: [material] }, at);
  settleReview(db, listChildren(db, task.id)[0]!, "auditor", at);
  const objection = bundledObjection(db, task.id, judged, at);
  appendEvent(db, { taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "objection_attributed", entry_id: judged, objection_event_ids: [objection], cause: "preference", evidence: "taste", wrong_memory_entries: null, round: "initial" } });
  const client = new FakeAttributionClient();
  const drafter = new FakeBehaviorDraftClient();

  refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, workspace: declared("charts"), attributionClient: client, behaviorDraftClient: drafter }, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(client.calls.map(({ input }) => input.entry_id)).toEqual([]);
  expect(drafter.calls.map(({ input }) => input.entry_id)).toEqual([]);
  expect(listEvents(db, task.id).filter((e) => e.kind === "objection_attribution_failed" || e.kind === "memory_draft_failed")).toEqual([]);
});

it("着地の根への告知は worker が走行中でも会話の行に spawn が付かず、異議は修理子だけを立てる(ADR 0437)", async () => {
  const db = openDb(":memory:");
  const work = registerTask(db, { type: "work", title: "publish charts", purpose: "p", completion_criteria: "c", assignee: "deckhand" }, at, ...HUMAN_WEBUI);
  const spawned = appendEvent(db, { taskId: work.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  const root = completeTask(db, work, WORK_COMPLETION, "deckhand", at, "worker");
  recordPrOpened(db, root, 42, "f".repeat(40), at, undefined, false);
  registerTask(db, { type: "work", title: "pending follow-up", purpose: "p", completion_criteria: "c", parent_id: root.id }, at, ...HUMAN_WEBUI);
  db.transaction(() => {
    appendEvent(db, { taskId: root.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "pr_close_observed", pr_number: 42 } });
    announceBlockingRoot(db, root.id, at);
  })();
  const notice = taskDecisionLog(db, root.id).find((e) => e.payload.kind === "decision_logged")!;
  const priorChildren = new Set(listChildren(db, root.id).map((child) => child.id));
  const session = startTriage(db, at);
  raiseObjection(db, notice.id, "explain how to reopen it", at);
  const client = new FakeAttributionClient();

  commitTriage(db, at, [], await attributeObjections(db, { ...noRetrospectiveCalls, attributionClient: client }, session.id, () => at));

  expect(taskDecisionLog(db, root.id).map((e) => [e.kind, conversationEntry(db, e.id).worker_spawned_event_id])).toEqual([
    ["completion_reported", spawned],
    ["decision_logged", null],
  ]);
  expect(listChildren(db, root.id).filter((child) => !priorChildren.has(child.id)).map((child) => child.title)).toEqual(["repair: publish charts"]);
  expect(client.calls).toEqual([]);
});


/** 第2回の帰責を `cause` に確定させる(RCA 子は2つとも worker の完了で決着)。 */
async function settleSecondRound(t: Tidepool, s: { attributionClient: FakeAttributionClient; task: any; entry: any }, title: string, cause: Cause) {
  const { self, auditor } = await commit(t, s.task.id, title);
  s.attributionClient.scriptJudgment(s.entry.id, { cause, evidence: "decided after the RCA" });
  await settleRcaByWorker(t, self.id);
  await settleRcaByWorker(t, auditor.id);
}

it("workspace を持たない task は Memory の置き場が無いので、起草の呼び出しも失敗 event も無い(1時間後の tick でも)", async () => {
  const s = await objectedForDraft("undraftable", { workspace: null });
  t = s.t;

  await settleSecondRound(t, s, "undraftable", "preference");
  await t.clock.advance(HOUR);

  expect(s.behaviorDraftClient.calls).toEqual([]);
  expect(await draftsFailed(t, s.task.id)).toEqual([]);
});

it("人間が登録した task の task_ambiguity は宛先の agent がいないので、起草の呼び出しも失敗 event も無い(1時間後の tick でも)", async () => {
  const s = await objectedForDraft("no addressee");
  t = s.t;

  await settleSecondRound(t, s, "no addressee", "task_ambiguity");
  await t.clock.advance(HOUR);

  expect((await attributions(t, s.task.id)).map((e: any) => e.payload.cause)).toEqual(["uncertain", "task_ambiguity"]);
  expect(s.behaviorDraftClient.calls).toEqual([]);
  expect(await draftsFailed(t, s.task.id)).toEqual([]);
});

// 起草と第2回の帰責の撃ち直し(ADR 0164 / issue #1065)

// 起草の domain 層: 起草は task の記録が今の宣言と一致する workspace にだけ書く(ADR 0435 決定1)ので、宣言を持たないサーバ境界の盤面から
// ここへ移した。commit → poll → 起草の配線は「初回の帰責が preference のエントリは commit が促す次の poll で …」が、commit の応答は
// 「選んだティアの anthropic 行が無ければ …」が持つ。

const DRAFT_WORKER = "deckhand";

/** charts の work(pickup が今の宣言 `declared("charts")` で記録した)に worker が1行 log → 完了 → 統合レビューの決着 → 異議まで進めた盤面。
 *  `commit` は triage を閉じて初回の帰責を撃ち、その直後の sweep を撃つ(commit が促す poll)。`tick` は時刻を進めて sweep を撃つ。 */
async function draftable(
  opts: { title?: string; initial?: { cause: Cause; evidence: string }; registrant?: string; decomposedBy?: string; agentRegistered?: (name: string) => boolean; allocationClient?: FakeAllocationClient } = {},
) {
  const db = openDb(":memory:");
  onTestFinished(() => {
    db.close();
  });
  let now = at;
  const attributionClient = new FakeAttributionClient();
  const behaviorDraftClient = new FakeBehaviorDraftClient();
  const runtime = new FakeContainerRuntime();
  const deps: RetrospectiveCallDeps = {
    ...noRetrospectiveCalls,
    attributionClient,
    behaviorDraftClient,
    allocationClient: opts.allocationClient,
    workspace: declared("charts"),
    containers: fakeContainers(runtime),
    agentRegistered: opts.agentRegistered,
  };
  const title = opts.title ?? "t";
  const work = { type: "work" as const, title, purpose: "p", completion_criteria: "c", workspace: "charts" };
  const registered = opts.decomposedBy
    ? decomposedChild(db, registerTask(db, { ...work, title: `parent of ${title}` }, now, ...HUMAN_WEBUI), title, opts.decomposedBy, now)
    : opts.registrant
      ? registerTask(db, work, now, opts.registrant, "worker")
      : registerTask(db, work, now, ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, DRAFT_WORKER, now)!;
  // pickup が書く記録(ADR 0399 決定1)
  stampTaskRecord(db, task.id, declared("charts"));
  // 配分評価は worker session に付く —— その盤面だけ session を置く
  if (opts.allocationClient) appendEvent(db, { taskId: task.id, actorId: DRAFT_WORKER, origin: "board", at: now, payload: WORKER_SPAWNED });
  const entry = logDecision(db, task, "skipped the fixtures", DRAFT_WORKER, now, "worker");
  completeTask(db, getTask(db, task.id)!, WORK_COMPLETION, DRAFT_WORKER, now, "worker");
  for (const review of listChildren(db, task.id).filter((c) => c.type === "review")) settleReview(db, review, "auditor", now);
  if (opts.initial) attributionClient.scriptJudgment(entry, opts.initial);
  const session = startTriage(db, now);
  const objection = raiseObjection(db, entry, "always keep the fixtures", now);
  const sweep = async () => {
    refireRetrospectiveCalls(db, deps, () => now);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const commit = async () => {
    commitTriage(db, now, [], await attributeObjections(db, deps, session.id, () => now));
    await sweep();
  };
  const tick = async (ms = HOUR) => {
    now = new Date(now.getTime() + ms);
    await sweep();
  };
  const rca = (who: "self" | "auditor") => listChildren(db, task.id).find((c) => c.title.startsWith(`rca (${who})`))!;
  /** RCA 子を先頭へ動かして(人間の run now と同じ)complete_rca で決着させる —— 所見は材料を1つに、`outcome` は完了報告。 */
  const settleRca = (who: "self" | "auditor", rootCause?: string, outcome = WORK_COMPLETION.completion.conclusion) => {
    moveTask(db, rca(who), null, now, HUMAN_ACTOR_ID, "webui");
    completeRca(db, rca(who), { ...rcaFindings(db, rca(who).id, rootCause), completion_report: outcome }, who === "self" ? DRAFT_WORKER : "auditor", now, "worker");
  };
  /** 第2回の帰責を `cause` に確定させる(RCA 子は2つとも決着)。 */
  const settleSecondRound = async (cause: Cause) => {
    await commit();
    attributionClient.scriptJudgment(entry, { cause, evidence: "decided after the RCA" });
    settleRca("self");
    settleRca("auditor");
    await sweep();
  };
  const ofKind = (kind: string) => listEvents(db, task.id).filter((e) => e.kind === kind);
  return {
    db,
    task,
    entry,
    objection,
    deps,
    runtime,
    attributionClient,
    behaviorDraftClient,
    now: () => now,
    sweep,
    commit,
    tick,
    settleRca,
    settleSecondRound,
    attributions: () => ofKind("objection_attributed"),
    attributionsFailed: () => ofKind("objection_attribution_failed"),
    draftsFailed: () => ofKind("memory_draft_failed"),
    behaviors: () => listMemoryEntries(db, {}).filter((e) => e.kind === "behavior"),
    questions: () => listBoard(db).filter((q) => q.type === "question"),
  };
}

const PREFERENCE = { cause: "preference", evidence: "taste" } as const;

it.each([
  ["英語の view があれば、その view で引いた", { view: "Fetch the attic ladder" }, true],
  ["view が無ければ、原語で引いた", { reason: "throttled" }, false],
] as const)("起草に渡す注入節は、task の最新の注入の記録から%s節(翻訳は撃たない —— ADR 0175 決定6)", async (_, query, hit) => {
  const s = await draftable({ initial: PREFERENCE });
  const ladder = recordKnowledge(s.db, fixtureMemoryWrites(declared), { scope: null, path: "build", title: "Attic ladder", text: "Attic ladder.", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  recordMemoryInjection(s.db, s.task.id, DRAFT_WORKER, 0, buildMemoryInjection(s.db, getTask(s.db, s.task.id)!, declared("charts"), DRAFT_WORKER, query), s.now());
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.commit();

  expect(s.behaviorDraftClient.calls[0]!.input.index!.includes(`- #${ladder} Attic ladder`)).toBe(hit);
});

it("盤面設定 judgement_tier を standard にすると、帰責の判定も Behavior candidate の起草も anthropic × standard の行で撃たれる(issue #914)", async () => {
  const s = await draftable({ initial: PREFERENCE });
  applyExecutionSettingsChange(s.db, { setting: "judgement_tier", value: "standard" }, "webui", at);
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.commit();

  expect(s.attributionClient.calls).toEqual([
    expect.objectContaining({ setting: expect.objectContaining({ model: "claude-opus-5-6", effort: "medium" }) }),
  ]);
  expect(s.behaviorDraftClient.calls).toEqual([
    expect.objectContaining({ setting: expect.objectContaining({ model: "claude-opus-5-6", effort: "medium" }) }),
  ]);
});

it.each([
  ["preference", null],
  ["capability", "worker"],
  ["task_ambiguity", "planner"],
  ["missing_information", "planner"],
] as const)(
  "第2回で %s に確定すると RCA の findings を入力に Board call が起草し、宛先は cause から導出される(Board call の addressee は preference だけが読む)",
  async (cause, addressee) => {
    const s = await draftable({ registrant: "planner" });
    await s.commit();
    expect(s.behaviorDraftClient.calls).toEqual([]);
    s.attributionClient.scriptJudgment(s.entry, { cause, evidence: "the RCA decided it" });
    s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

    s.settleRca("self", "the criteria named the fixtures", "fixtures were required");
    s.settleRca("auditor");
    await s.sweep();

    const second = s.attributions().find((e) => e.payload.kind === "objection_attributed" && e.payload.round === "after_rca")!;
    expect(s.behaviors()).toEqual([
      expect.objectContaining({
        scope: "charts",
        addressee: addressee === "worker" ? DRAFT_WORKER : addressee,
        source: { kind: "event", ref: second.id },
        author: { activity: "board", name: "tidepool" },
      }),
    ]);
    expect(s.behaviorDraftClient.calls.map((c) => c.input)).toEqual([
      expect.objectContaining({
        entry_id: s.entry,
        rca_findings: [finding("auditor", noAct(s.entry), RCA_OUTCOME), finding("self", noAct(s.entry, "the criteria named the fixtures"), "completion report: fixtures were required")],
      }),
    ]);
  },
);

it("commit が促す poll の起草の Board call が失敗すると memory_draft_failed を残し、初回の帰責の event はそのまま", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));

  await s.commit();

  expect(s.attributions().map((e) => [e.actor_id, e.origin, e.payload])).toEqual([
    [
      "tidepool",
      "board",
      {
        kind: "objection_attributed",
        entry_id: s.entry,
        objection_event_ids: [expect.any(Number)],
        cause: "preference",
        evidence: "taste",
        wrong_memory_entries: null,
        round: "initial",
      },
    ],
  ]);
  expect(s.draftsFailed().map((e) => [e.actor_id, e.origin, e.payload])).toEqual([
    [
      "tidepool",
      "board",
      { kind: "memory_draft_failed", log_entry_id: s.entry, round: "initial", attribution_event_id: expect.any(Number), reason: "Board call failed: claude CLI timed out" },
    ],
  ]);
  expect(listMemoryEntries(s.db, {})).toEqual([]);
});

it.each([
  ["承認で実体化した子(Registrant は human)は文面の書き手 = 分解した agent 宛てに起草する", "planner", 1],
  ["人間の分解の子は文面の書き手が人間なので起草しない", HUMAN_ACTOR_ID, 0],
] as const)("第2回で task_ambiguity に確定したとき、%s(ADR 0197)", async (_, decomposedBy, drafts) => {
  const s = await draftable({ decomposedBy });
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.settleSecondRound("task_ambiguity");
  await s.tick();

  expect(s.attributions().map((e) => e.payload.kind === "objection_attributed" && e.payload.cause)).toEqual(["uncertain", "task_ambiguity"]);
  expect(s.behaviorDraftClient.calls).toHaveLength(drafts);
  expect(s.draftsFailed()).toEqual([]);
  expect(s.behaviors().map((e) => e.addressee)).toEqual(drafts ? ["planner"] : []);
});

it.each([
  ["preference", false],
  ["capability", false],
  ["preference", true],
  ["capability", true],
] as const)("第2回で %s に確定した起草は、entry の worker が registry にいる(%s)ときだけ撃ち、いなければ呼び出しも失敗 event も candidate も残さない(ADR 0173 決定4)", async (cause, registered) => {
  const s = await draftable({ agentRegistered: (name) => registered || name !== DRAFT_WORKER });
  const drafts = registered ? 1 : 0;
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.settleSecondRound(cause);
  await s.tick();

  expect(s.attributions().map((e) => e.payload.kind === "objection_attributed" && e.payload.cause)).toEqual(["uncertain", cause]);
  expect(s.behaviorDraftClient.calls).toHaveLength(drafts);
  expect(s.draftsFailed()).toEqual([]);
  expect(s.behaviors()).toHaveLength(drafts);
});

it("起草が1回失敗すると帰責 id つきの memory_draft_failed が残り、1時間後の tick で撃ち直して author board・出所 = その帰責の candidate が載る", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  const [attributionEvent] = s.attributions();
  expect(s.draftsFailed().map((e) => e.payload)).toEqual([
    { kind: "memory_draft_failed", log_entry_id: s.entry, round: "initial", attribution_event_id: attributionEvent!.id, reason: "Board call failed: claude CLI timed out" },
  ]);
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.tick();

  expect(s.behaviors()).toEqual([
    expect.objectContaining({ source: { kind: "event", ref: attributionEvent!.id }, author: { activity: "board", name: "tidepool" } }),
  ]);
  expect(s.behaviorDraftClient.calls).toHaveLength(2);
});

it("第2回の帰責の失敗は after_rca を書かず失敗 event を残し、1時間後の tick の撃ち直しで確定し、学習向きなら candidate まで載る", async () => {
  const s = await draftable();
  await s.commit();
  s.attributionClient.scriptJudgment(s.entry, new Error("claude CLI timed out"));

  s.settleRca("self");
  s.settleRca("auditor");
  await s.sweep();

  expect(s.attributions().map((e) => e.payload.kind === "objection_attributed" && e.payload.round)).toEqual(["initial"]);
  expect(s.attributionsFailed().map((e) => [e.actor_id, e.origin, e.payload])).toEqual([
    ["tidepool", "board", { kind: "objection_attribution_failed", entry_id: s.entry, objection_event_id: s.objection, round: "after_rca", reason: "Board call failed: claude CLI timed out" }],
  ]);
  s.attributionClient.scriptJudgment(s.entry, { cause: "capability", evidence: "the RCA decided it" });
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.tick();

  const second = s.attributions().find((e) => e.payload.kind === "objection_attributed" && e.payload.round === "after_rca")!;
  expect(second.payload).toMatchObject({ cause: "capability", round: "after_rca" });
  expect(s.attributionClient.calls.map((c) => c.input.rca_findings)).toEqual([undefined, [finding("auditor", noAct(s.entry), RCA_OUTCOME), finding("self", noAct(s.entry), RCA_OUTCOME)], [finding("auditor", noAct(s.entry), RCA_OUTCOME), finding("self", noAct(s.entry), RCA_OUTCOME)]]);
  expect(s.behaviors()).toEqual([
    expect.objectContaining({ addressee: DRAFT_WORKER, source: { kind: "event", ref: second.id }, author: { activity: "board", name: "tidepool" } }),
  ]);
});

it("起草が行の拒否で断られると行の Quarantine が立ち、memory_draft_failed は残らない(ADR 0202)", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, refused());

  await s.commit();

  expect(s.questions().filter((q) => q.title.startsWith("execution-setting row")).map((q) => [q.title, q.purpose.split(". ")[0]])).toEqual([
    ["execution-setting row anthropic / claude-fable-5-2 cannot run on this board", `The behavior draft Board call for task ${s.task.id} ended with API error 404 for this model id`],
  ]);
  expect(s.draftsFailed()).toEqual([]);
});

it("起草が 401 で終わると Provider 認証の Quarantine が立ち、memory_draft_failed は残らない(ADR 0205)", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new CliAuthError("Invalid API key"));

  await s.commit();

  expect(s.questions().filter((q) => q.title.startsWith("anthropic authentication")).map((q) => [q.title, q.purpose.split(", so ")[0]])).toEqual([
    [PROVIDER_AUTH_TITLE, `The behavior draft Board call for task ${s.task.id} ended with an authentication failure`],
  ]);
  expect(s.draftsFailed()).toEqual([]);
});

// 撃ち直しの打ち切りと Retry(ADR 0164 決定5 / issue #1066)の domain 層 —— 一覧と Retry / Dismiss の扉の配線は tests/halted-refires-endpoints.test.ts

it("起草が撃って3回失敗すると、打ち切りの一覧に行が出る(2回ではまだ出ない)", async () => {
  const s = await draftable({ title: "hopeless", initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  await s.tick();
  expect(listHaltedRefires(s.db)).toEqual([]);

  await s.tick();

  const [attributionEvent] = s.attributions();
  const [, , last] = s.draftsFailed();
  expect(listHaltedRefires(s.db)).toEqual([
    {
      refire: "draft",
      target: attributionEvent!.id,
      entry: { id: s.entry, text: "skipped the fixtures" },
      task: { id: s.task.id, title: "hopeless" },
      cause: "preference",
      round: "initial",
      last_failure: { reason: "Board call failed: claude CLI timed out", at: last!.created_at },
    },
  ]);
});

it("打ち切りの起草の Retry は次の poll ですぐ撃たれ、失敗はもう3回まで数え直す。Retry で撃った起草が成功すると candidate が載って一覧から消え、以後の Retry / Dismiss は拒まれる", async () => {
  const s = await draftable({ title: "retried", initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  await s.tick();
  await s.tick();
  const [attribution] = s.attributions();
  const key = { refire: "draft" as const, target: attribution!.id };

  expect(markHaltedRefire(s.db, "refire_retried", key, "webui", s.now())).toEqual(expect.any(Number));
  expect(listHaltedRefires(s.db)).toEqual([]);
  await s.sweep();
  expect(s.behaviorDraftClient.calls).toHaveLength(4);
  await s.tick();
  await s.tick();
  await s.tick();
  expect(s.behaviorDraftClient.calls).toHaveLength(6);
  expect(listHaltedRefires(s.db)).toEqual([expect.objectContaining(key)]);

  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);
  markHaltedRefire(s.db, "refire_retried", key, "mcp", s.now());
  await s.sweep();

  expect(listMemoryEntries(s.db, { kind: "behavior" })).toEqual([expect.objectContaining({ state: "candidate", source: { kind: "event", ref: attribution!.id } })]);
  expect(listHaltedRefires(s.db)).toEqual([]);
  expect(listEvents(s.db, s.task.id).filter((e) => e.kind === "refire_retried").map((e) => [e.actor_id, e.origin, e.payload])).toEqual([
    ["human", "webui", { kind: "refire_retried", ...key }],
    ["human", "mcp", { kind: "refire_retried", ...key }],
  ]);
  // 撃ち直しが成功して candidate のある起草は打ち切りでない
  for (const kind of ["refire_retried", "refire_dismissed"] as const) expect(() => markHaltedRefire(s.db, kind, key, "webui", s.now())).toThrow(DomainError);
});

it("配分評価が撃って3回失敗すると、打ち切りの一覧に起草の行と並んで review と被レビュー task の行が出る", async () => {
  const allocationClient = new FakeAllocationClient();
  allocationClient.scriptFailure(new Error("claude CLI timed out"));
  const s = await draftable({ title: "hopeless", initial: PREFERENCE, allocationClient });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  await s.tick();
  await s.tick();

  const review = listChildren(s.db, s.task.id).find((x) => x.title === "review: hopeless")!;
  const [completed] = listEvents(s.db, review.id).filter((e) => e.kind === "task_completed");
  const [, , last] = listEvents(s.db, s.task.id).filter((e) => e.kind === "allocation_review_failed");
  expect(listHaltedRefires(s.db)).toEqual([
    expect.objectContaining({ refire: "draft", task: { id: s.task.id, title: "hopeless" } }),
    {
      refire: "allocation",
      target: completed!.id,
      review: { id: review.id, title: "review: hopeless" },
      task: { id: s.task.id, title: "hopeless" },
      last_failure: { reason: "Board call failed: claude CLI timed out", at: last!.created_at },
    },
  ]);
});

it(
  "Interview の root の行への preference の異議は、pickup が root に書いた実環境の宣言の記録で、実環境の workspace に起草する(ADR 0435 決定1)",
  async () => {
    const db = openDb(":memory:");
    onTestFinished(() => {
      db.close();
    });
    const { workspace, root } = await pickedInterviewRoot(db, "charts", at);
    const entry = logDecision(db, getTask(db, root.id)!, "measured the parser on two targets", "interviewer", at, "worker");
    const session = startTriage(db, at);
    raiseObjection(db, entry, "measure three targets", at);
    const attributionClient = new FakeAttributionClient();
    attributionClient.scriptJudgment(entry, PREFERENCE);
    const behaviorDraftClient = new FakeBehaviorDraftClient();
    behaviorDraftClient.scriptDraft(entry, KEEP_FIXTURES);
    const deps = { ...noRetrospectiveCalls, attributionClient, behaviorDraftClient, workspace };

    commitTriage(db, at, [], await attributeObjections(db, deps, session.id, () => at));
    refireRetrospectiveCalls(db, deps, () => at);
    await new Promise((resolve) => setImmediate(resolve));

    expect(listMemoryEntries(db, { kind: "behavior" })).toEqual([expect.objectContaining({ state: "candidate", scope: "charts" })]);
  },
  GIT_FIXTURE_TEST_TIMEOUT,
);

it("起草の失敗から1時間未満の pickup 契機では撃たない", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.tick(HOUR / 2);
  await s.sweep();

  expect(s.behaviorDraftClient.calls).toHaveLength(1);
  expect(s.behaviors()).toEqual([]);
});

it("起草が撃って3回失敗すると、以後の tick では撃たない", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();

  await s.tick();
  await s.tick();
  expect(s.draftsFailed()).toHaveLength(3);
  await s.tick();
  await s.tick();

  expect(s.behaviorDraftClient.calls).toHaveLength(3);
  expect(s.draftsFailed()).toHaveLength(3);
});

it("throttle の間は起草を撃たず、失敗 event も書かず回数にも数えない。窓が開けば、使用量の記録が新しくならなくても撃つ", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  // Board call の model(fable)の窓が、4つ目の tick でリセットされる
  reportProviderUsage(s.db, {
    provider: "anthropic",
    status: "observed",
    plan: null,
    cliVersion: null,
    observedAt: s.now(),
    windows: [{ window: "fable", model: "fable", usedPercent: 100, durationMs: 5 * HOUR, resetsAt: new Date(s.now().getTime() + 4 * HOUR) }],
  });

  await s.tick();
  await s.tick();
  await s.tick();

  expect(s.behaviorDraftClient.calls).toHaveLength(1);
  expect(s.draftsFailed()).toHaveLength(1);

  await s.tick();
  await s.tick();

  // throttle の3時間は数えていない: 開いてから2回撃って、失敗は計3回
  expect(s.behaviorDraftClient.calls).toHaveLength(3);
  expect(s.draftsFailed()).toHaveLength(3);
});

it("解決しない起草を保留にしたまま poll を2回回しても、起草の呼び出しは1回", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Promise(() => {}));
  await s.commit();

  await s.tick();
  await s.tick();

  expect(s.behaviorDraftClient.calls).toHaveLength(1);
  expect(s.draftsFailed()).toEqual([]);
});

it("commit 直後の起草が error handling の外で投げても(失敗 event も残らない)、次の tick で拾われて candidate が載る", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const s = await draftable({ initial: PREFERENCE });
  // 失敗の記録そのものが投げる: 1度目の message の読み取りだけが落ちる
  let read = false;
  const unrecordable = Object.defineProperty(new Error(), "message", {
    get: () => {
      if (read) return "unrecordable";
      read = true;
      throw new Error("the failure could not be recorded");
    },
  });
  s.behaviorDraftClient.scriptDraft(s.entry, unrecordable);
  await s.commit();
  expect(s.draftsFailed()).toEqual([]);
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.tick();

  const [attributionEvent] = s.attributions();
  expect(s.behaviors()).toEqual([expect.objectContaining({ source: { kind: "event", ref: attributionEvent!.id } })]);
});

it("前の異議群の起草が失敗した後に同じ entry が再異議されても、後の異議群が第2回を待つ間に次の tick で前の異議群の帰責から起草し直し、candidate の出所は前の帰責", async () => {
  const s = await draftable({ initial: PREFERENCE });
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  const [first] = s.attributions();
  // 同じ entry への2度目の異議を close-only で束ねる —— 後の異議群は未帰責のまま第2回を待つ
  startTriage(s.db, s.now());
  raiseObjection(s.db, s.entry, "and name the fixtures in the report", s.now());
  closeTriageSessionOnly(s.db, s.now(), "commit");
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  await s.tick();

  expect(s.behaviorDraftClient.calls).toHaveLength(2);
  expect(s.behaviors()).toEqual([expect.objectContaining({ source: { kind: "event", ref: first!.id } })]);
});

it("容器の前提が成り立たない間は起草を撃ち直さず、失敗 event も増えない。前提が戻れば撃って candidate が載る", async () => {
  const s = await draftable({ initial: PREFERENCE });
  // 初回の帰責も前提を見る(ADR 0168 追記)ので、帰責は前提が成り立つ間に済ませ、起草は撃ち直しを待たせる
  s.behaviorDraftClient.scriptDraft(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  s.runtime.scriptPreflight("cgroup v2 is not mounted at /sys/fs/cgroup");

  await s.tick();

  expect(s.behaviorDraftClient.calls).toHaveLength(1);
  expect(s.draftsFailed()).toHaveLength(1);

  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);
  s.runtime.scriptPreflight();
  await s.tick();

  const [attributionEvent] = s.attributions();
  expect(s.behaviors()).toEqual([expect.objectContaining({ source: { kind: "event", ref: attributionEvent!.id } })]);
});

it("初回の帰責が失敗した未帰責の entry は、RCA 子がすべて決着すると次の poll で第2回が撃たれ、その session の異議を出所に確定し、学習向きなら candidate まで載る", async () => {
  const s = await draftable();
  s.attributionClient.scriptJudgment(s.entry, new Error("claude CLI timed out"));
  await s.commit();
  expect(s.attributions()).toEqual([]);
  s.attributionClient.scriptJudgment(s.entry, { cause: "capability", evidence: "the RCA decided it" });
  s.behaviorDraftClient.scriptDraft(s.entry, KEEP_FIXTURES);

  s.settleRca("self", "the criteria named the fixtures", "fixtures were required");
  s.settleRca("auditor");
  await s.sweep();

  const [second] = s.attributions();
  expect(second!.payload).toEqual({
    kind: "objection_attributed",
    entry_id: s.entry,
    objection_event_ids: [s.objection],
    cause: "capability",
    evidence: "the RCA decided it",
    wrong_memory_entries: null,
    round: "after_rca",
  });
  expect(s.attributionClient.calls[1]?.input).toEqual({
    entry_id: s.entry,
    entry: { id: s.entry, line: "skipped the fixtures" },
    actor: DRAFT_WORKER,
    steering: ["always keep the fixtures"],
    notes: [], commits: null, task_log: [...rows("skipped the fixtures"), completed("done as specified")],
    memory_read: [],
    agent_definition: null,
    board_text: [],
    task: null,
    skills: null,
    skills_followed: null,
    rca_findings: [finding("auditor", noAct(s.entry), RCA_OUTCOME), finding("self", noAct(s.entry, "the criteria named the fixtures"), "completion report: fixtures were required")],
  });
  expect(s.behaviors()).toEqual([
    expect.objectContaining({ addressee: DRAFT_WORKER, source: { kind: "event", ref: second!.id }, author: { activity: "board", name: "tidepool" } }),
  ]);
});

it("第2回の帰責が行の拒否で断られると行の Quarantine が立ち失敗 event は残らず、次の poll は待たずに同じ段の次の行で撃って確定する(ADR 0202 決定3)", async () => {
  const s = await objectedForDraft("refused-rca");
  t = s.t;
  const row = { provider: "anthropic", tier: "frontier", model: "claude-opus-5-6", effort: "max", price_in: 50, price_out: 250 };
  expect((await api(t.baseUrl, "POST", "/api/settings/execution", { setting: "row", row })).status).toBe(200);
  const { self, auditor } = await commit(t, s.task.id, "refused-rca");
  s.attributionClient.scriptJudgment(s.entry.id, refused());

  await settleRcaByWorker(t, self.id);
  await settleRcaByWorker(t, auditor.id);

  expect(await rowQuarantines(t)).toEqual([
    ["execution-setting row anthropic / claude-fable-5-2 cannot run on this board", `The attribution Board call for task ${s.task.id} ended with API error 404 for this model id`],
  ]);
  expect(await attributionsFailed(t, s.task.id)).toEqual([]);
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "requirement_change", evidence: "the RCA decided it" });

  await nextPoll(t);

  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.round, e.payload.cause])).toEqual([
    ["initial", "uncertain"],
    ["after_rca", "requirement_change"],
  ]);
  expect(s.attributionClient.calls.map((c) => c.setting.model)).toEqual(["claude-fable-5-2", "claude-fable-5-2", "claude-opus-5-6"]);
});

it("第2回の帰責が 401 で終わると Provider 認証の Quarantine が立ち、失敗 event は残らない(ADR 0205)", async () => {
  const s = await objectedForDraft("unauthorized-rca");
  t = s.t;
  const { self, auditor } = await commit(t, s.task.id, "unauthorized-rca");
  s.attributionClient.scriptJudgment(s.entry.id, new CliAuthError("Invalid API key"));

  await settleRcaByWorker(t, self.id);
  await settleRcaByWorker(t, auditor.id);

  expect(await providerAuthQuarantines(t)).toEqual([
    [PROVIDER_AUTH_TITLE, `The attribution Board call for task ${s.task.id} ended with an authentication failure`],
  ]);
  expect((await attributions(t, s.task.id)).map((e: any) => e.payload.round)).toEqual(["initial"]);
  expect(await attributionsFailed(t, s.task.id)).toEqual([]);
});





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





it("第2回の帰責が判断として uncertain を返したら、それが after_rca として残り撃ち直されない", async () => {
  const s = await objectedForDraft("undecidable");
  t = s.t;

  await settleSecondRound(t, s, "undecidable", "uncertain");
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.cause, e.payload.round])).toEqual([
    ["uncertain", "initial"],
    ["uncertain", "after_rca"],
  ]);
  expect(s.attributionClient.calls).toHaveLength(2);
  expect(await attributionsFailed(t, s.task.id)).toEqual([]);
});

it("throttle の間は第2回の帰責を撃たず、失敗 event も after_rca も書かない。窓が開けば撃って確定する", async () => {
  const s = await objectedForDraft("throttled rca");
  t = s.t;
  const { self, auditor } = await commit(t, s.task.id, "throttled rca");
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the RCA decided it" });
  reportFableWindow(t, true);
  // RCA を拾う pickup は usage を観測し直すので、worker の観測も同じ窓を返す
  const later = (ms: number) => new Date(t.clock.now().getTime() + ms);
  t.worker.scriptUsage(usagePanelText({ session: { percent: 0, resetsAt: later(3 * HOUR) }, week: { percent: 0, resetsAt: later(48 * HOUR) }, fable: { percent: 100, resetsAt: later(2 * HOUR) } }));

  await settleRcaByWorker(t, self.id);
  await settleRcaByWorker(t, auditor.id);
  await t.clock.advance(HOUR);

  expect((await api(t.baseUrl, "GET", `/api/tasks/${auditor.id}`)).json.status).toBe("done");
  expect(s.attributionClient.calls).toHaveLength(1);
  expect((await attributions(t, s.task.id)).map((e: any) => e.payload.round)).toEqual(["initial"]);
  expect(await attributionsFailed(t, s.task.id)).toEqual([]);

  reportFableWindow(t, false);
  t.worker.scriptUsage(healthyUsageText(t.clock.now()));
  await t.clock.advance(HOUR);

  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.cause, e.payload.round])).toEqual([
    ["uncertain", "initial"],
    ["capability", "after_rca"],
  ]);
});


it("第2回の帰責が確定した entry は、同じタスクに新しい RCA 群が決着しても問い直されず、新しい entry だけが問われる", async () => {
  const s = await objectedAndCommitted("settled-rca");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the RCA decided it" });
  await settleRcaByWorker(t, s.self.id);
  await settleRcaByWorker(t, s.auditor.id);
  await nextPoll(t);
  expect(s.attributionClient.calls).toHaveLength(2);

  await completeIntegrationReviews(t, s.task.id);
  const second = (await api(t.baseUrl, "GET", `/api/tasks/${s.task.id}/events`)).json.find(
    (e: any) => e.kind === "completion_reported",
  );
  await api(t.baseUrl, "POST", "/api/triage/start");
  await object(t, second.id, "the report should name the fixtures");
  await api(t.baseUrl, "POST", "/api/triage/close");
  const fresh = (await children(t, s.task.id)).filter(
    (x: any) => x.title.startsWith("rca (") && x.status === "todo",
  );
  for (const rca of fresh) await settleRcaByWorker(t, rca.id);
  await t.clock.advance(HOUR);

  expect(s.attributionClient.calls.slice(2).map((c) => c.input.entry_id)).toEqual([second.id, second.id]);
});

// 初回の帰責の失敗は未帰責のまま RCA に倒れ、第2回が拾う(ADR 0168 / issue #1082)


it("open session の未帰責の異議は、同じタスクの RCA 子がすべて決着しても第2回の対象にならない", async () => {
  const s = await objectedForDraft("still open");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, new Error("claude CLI timed out"));
  const { self, auditor } = await commit(t, s.task.id, "still open");
  const completion = (await api(t.baseUrl, "GET", `/api/tasks/${s.task.id}/events`)).json.find((e: any) => e.kind === "completion_reported");
  // session の間は pickup が止まるので、最後の RCA は開く前に slot へ入れておき、開いている間に完了させる
  await settleRcaByWorker(t, self.id);
  await runNow(t, auditor.id);
  await api(t.baseUrl, "POST", "/api/triage/start");
  await object(t, completion.id, "the report should name the fixtures");
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the RCA decided it" });

  await completeByKindViaMcp(t, auditor);
  await nextPoll(t);

  expect(s.attributionClient.calls.map((c) => c.input.entry_id)).toEqual([s.entry.id, s.entry.id]);
  expect((await attributions(t, s.task.id)).map((e: any) => e.payload.entry_id)).toEqual([s.entry.id]);
});

it("前の RCA 群の第2回が次の session の開いている間に確定しても、その session が close-only で閉じた未帰責の異議は、新しい RCA 群の決着で第2回が撃たれる", async () => {
  const s = await objectedForDraft("reobjected");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, new Error("claude CLI timed out"));
  const first = await commit(t, s.task.id, "reobjected");
  // session の間は pickup が止まるので、最後の RCA は開く前に slot へ入れておき、開いている間に完了させる
  await settleRcaByWorker(t, first.self.id);
  await runNow(t, first.auditor.id);
  await api(t.baseUrl, "POST", "/api/triage/start");
  const again = await object(t, s.entry.id, "the fixtures, again");
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the first RCA decided it" });
  await completeByKindViaMcp(t, first.auditor);
  await nextPoll(t);
  await api(t.baseUrl, "POST", "/api/triage/close", { close_only: true });
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "task_ambiguity", evidence: "the second RCA decided it" });

  const fresh = (await children(t, s.task.id)).filter((x: any) => x.title.startsWith("rca (") && x.status === "todo");
  for (const rca of fresh) await settleRcaByWorker(t, rca.id);
  await nextPoll(t);

  expect(fresh).toHaveLength(2);
  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.cause, e.payload.round, e.payload.objection_event_ids])).toEqual([
    ["capability", "after_rca", [s.objection]],
    ["task_ambiguity", "after_rca", [again]],
  ]);
});

it("初回の帰責の失敗は poll で撃ち直されず、round initial の失敗が3つあっても第2回の回数と間隔には数えず、3つの異議群はそれぞれ第2回で確定する", async () => {
  const s = await objectedForDraft("failing first");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, new Error("claude CLI timed out"));
  await commit(t, s.task.id, "failing first");
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);
  expect(s.attributionClient.calls).toHaveLength(1);
  const bundles = [s.objection];
  for (const comment of ["still no fixtures", "the fixtures, please"]) {
    await api(t.baseUrl, "POST", "/api/triage/start");
    bundles.push(await object(t, s.entry.id, comment));
    await commit(t, s.task.id, "failing first");
  }
  expect((await attributionsFailed(t, s.task.id)).map((e: any) => e.payload.round)).toEqual(["initial", "initial", "initial"]);
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the RCA decided it" });

  const rcas = (await children(t, s.task.id)).filter((x: any) => x.title.startsWith("rca ("));
  for (const rca of rcas) await settleRcaByWorker(t, rca.id);
  await nextPoll(t);

  expect(rcas).toHaveLength(6);
  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.cause, e.payload.round, e.payload.objection_event_ids])).toEqual(
    bundles.map((id) => ["capability", "after_rca", [id]]),
  );
});

// 帰責の単位は異議群(ADR 0170 / issue #1129)

/** 同じ entry に後の triage session で異議を打って閉じ、後の異議群の名前(その異議 event の id)を返す。 */
async function reobject(t: Tidepool, entryId: number, comment: string, closeOnly = false) {
  await api(t.baseUrl, "POST", "/api/triage/start");
  const id = await object(t, entryId, comment);
  await api(t.baseUrl, "POST", "/api/triage/close", closeOnly ? { close_only: true } : undefined);
  return id;
}

/** まだ決着していない RCA 子をすべて決着させ(待っているものは取り消し、走っているものは完了させる)、決着後の tick を
 *  次の poll を1つ起こす(第2回を撃つのは sweep だけ、ADR 0169)。 */
async function settleRcasThenTick(t: Tidepool, taskId: string) {
  for (;;) {
    const rca = (await children(t, taskId)).find((x: any) => x.title.startsWith("rca (") && ["todo", "in_progress"].includes(x.status));
    if (!rca) break;
    if (rca.status === "todo") await settleRcaByWorker(t, rca.id);
    else await completeByKindViaMcp(t, rca);
  }
  await nextPoll(t);
}

it("初回と第2回の失敗 event は異議群の名前を持ち、第2回の回数は異議群ごとに数える —— 前の異議群が2回・後が1回失敗しても打ち切りは無く、次の tick で3回目に達した前の異議群だけが打ち切られる", async () => {
  const s = await objectedForDraft("per bundle");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, new Error("claude CLI timed out"));
  await commit(t, s.task.id, "per bundle");
  await settleRcasThenTick(t, s.task.id);
  await t.clock.advance(HOUR);
  const again = await reobject(t, s.entry.id, "and name the fixtures in the report");

  await settleRcasThenTick(t, s.task.id);

  expect((await attributionsFailed(t, s.task.id)).map((e: any) => [e.payload.objection_event_id, e.payload.round])).toEqual([
    [s.objection, "initial"],
    [s.objection, "after_rca"],
    [s.objection, "after_rca"],
    [again, "initial"],
    [again, "after_rca"],
  ]);
  expect(await haltedRefires(t)).toEqual([]);

  await t.clock.advance(HOUR);

  expect((await haltedRefires(t)).map((r: any) => [r.refire, r.target])).toEqual([["second_round", s.objection]]);
});

const logCause = async (t: Tidepool, { id, task_id }: { id: number; task_id: string }) =>
  (await api(t.baseUrl, "GET", `/api/conversations/${task_id}`)).json.entries.find((e: any) => e.id === id).cause;

it("前の異議群で capability と判定された entry を後の session が再異議して close-only で閉じると、一覧の cause は空になり起草 verb は uncertain と同じ文言で拒む。RCA 群の決着後の tick で後の異議だけを steering に第2回が撃たれ、着地後の cause は後の判定", async () => {
  const s = await objectedForDraft("reobjected capability", { initial: { cause: "capability", evidence: "skipped a named criterion" } });
  t = s.t;
  const { self: firstSelf } = await commit(t, s.task.id, "reobjected capability");
  expect(await logCause(t, s.entry)).toBe("capability");

  await reobject(t, s.entry.id, "and name the fixtures in the report", true);

  expect(await logCause(t, s.entry)).toBeNull();
  const self = (await children(t, s.task.id)).find((x: any) => x.title === "rca (self): reobjected capability" && x.id !== firstSelf.id);
  await runNow(t, self.id);
  expect(await propose(t, self.id, { material_id: s.entry.id })).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("the entry's cause is uncertain: nothing to learn from it") }],
  });
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "task_ambiguity", evidence: "the second RCA decided it" });
  await settleRcasThenTick(t, s.task.id);
  await t.clock.advance(HOUR);

  expect(s.attributionClient.calls.map((c) => c.input.steering)).toEqual([["always keep the fixtures"], ["and name the fixtures in the report"]]);
  expect(await logCause(t, s.entry)).toBe("task_ambiguity");
});

it("前の異議群の第2回が打ち切られていても後の異議群の第2回は撃たれ、打ち切りの一覧には異議群ごとの行が異議の id を target に並ぶ。前の Dismiss の後、前への Retry は拒まれ、後への Retry は効いて確定する", async () => {
  const s = await objectedForDraft("halted bundles");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, new Error("claude CLI timed out"));
  await commit(t, s.task.id, "halted bundles");
  await settleRcasThenTick(t, s.task.id);
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);
  expect((await haltedRefires(t)).map((r: any) => r.target)).toEqual([s.objection]);
  const again = await reobject(t, s.entry.id, "and name the fixtures in the report", true);

  await settleRcasThenTick(t, s.task.id);
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(s.attributionClient.calls.map((c) => c.input.steering)).toEqual([
    ...Array(4).fill(["always keep the fixtures"]),
    ...Array(3).fill(["and name the fixtures in the report"]),
  ]);
  expect((await haltedRefires(t)).map((r: any) => [r.refire, r.target, r.entry.id, r.cause])).toEqual([
    ["second_round", s.objection, s.entry.id, null],
    ["second_round", again, s.entry.id, null],
  ]);
  const post = async (target: number, verb: "retry" | "dismiss") =>
    (await api(t.baseUrl, "POST", `/api/settings/execution/halted-refires/second_round/${target}/${verb}`)).status;
  expect(await post(s.objection, "dismiss")).toBe(200);
  expect(await post(s.objection, "retry")).toBe(400);
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the second RCA decided it" });
  expect(await post(again, "retry")).toBe(200);
  await nextPoll(t);

  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.cause, e.payload.objection_event_ids])).toEqual([["capability", [again]]]);
  expect(await haltedRefires(t)).toEqual([]);
  expect(await logCause(t, s.entry)).toBe("capability");
});

it("後の異議群の第2回が確定した後に前の異議群の第2回が遅れて着地しても、一覧の cause は後の判定のままで、追加の第2回は撃たれない", async () => {
  const s = await objectedForDraft("late landing");
  t = s.t;
  s.attributionClient.scriptJudgment(s.entry.id, new Error("claude CLI timed out"));
  await commit(t, s.task.id, "late landing");
  await settleRcasThenTick(t, s.task.id);
  const again = await reobject(t, s.entry.id, "and name the fixtures in the report", true);
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "capability", evidence: "the second RCA decided it" });
  await settleRcasThenTick(t, s.task.id);
  s.attributionClient.scriptJudgment(s.entry.id, { cause: "task_ambiguity", evidence: "the first RCA decided it, late" });

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect((await attributions(t, s.task.id)).map((e: any) => [e.payload.cause, e.payload.objection_event_ids])).toEqual([
    ["capability", [again]],
    ["task_ambiguity", [s.objection]],
  ]);
  expect(await logCause(t, s.entry)).toBe("capability");
  expect(s.attributionClient.calls.map((c) => c.input.steering)).toEqual([
    ["always keep the fixtures"],
    ["always keep the fixtures"],
    ["and name the fixtures in the report"],
    ["always keep the fixtures"],
  ]);
});

// 読んだ記憶への帰責(ADR 0166 / issue #1045)—— ドメイン層

const at = new Date("2026-09-28T00:00:00.000Z");

/** worker session を event で開き、記憶を読ませ、decision に異議を打つまでを1つの盤面で組む(harness の worker は
 *  worker_spawned を書かないので、session の開始は setup として event を直接足す)。 */
function memoryBoard(declaration: Declaration = declared("charts")) {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  // pickup が書く記録(ADR 0399 決定1)—— 起草は記録が盤面の今の宣言と一致する task からだけ(ADR 0435 決定1)
  stampTaskRecord(db, task.id, declaration);
  markPickedUp(db, task.id, at);
  const reader = { taskId: task.id, scope: null, agent: "deckhand" };
  const spawn = () =>
    appendEvent(db, {
      taskId: task.id,
      actorId: "deckhand",
      origin: "board",
      at,
      payload: WORKER_SPAWNED,
    });
  // 読んだ記憶は approved —— 人間の書き込み(AI の Knowledge は candidate で始まる、ADR 0449 決定1)
  const knowledge = (title: string) => recordKnowledge(db, fixtureMemoryWrites(declared), { scope: null, path: "build", title, text: `${title}.`, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const read = (id: number) => readMemory(db, declared, reader, { ids: [id] }, at);
  const decide = (line: string) => logDecision(db, task, line, "deckhand", at, "worker");
  const objectTo = (entryId: number) => {
    const session = startTriage(db, at);
    raiseObjection(db, entryId, "the note was wrong", at);
    return session.id;
  };
  return { db, task, reader, spawn, knowledge, read, decide, objectTo };
}

it("worker の出所でも exit 後の行には前の session を借りず、記録なしで帰責を問う(#3978)", async () => {
  const b = memoryBoard();
  const spawned = b.spawn();
  b.read(b.knowledge("Keep the fixtures"));
  appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", ...QUIET_EXIT, worker_spawned_event_id: spawned, model_swaps: [], refusals: [], usage: null, output_closed: true } });
  const entry = b.decide("dropped the fixtures after exit");
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.objectTo(entry), () => at);

  expect(client.calls.map(({ input }) => input)).toMatchObject([{
    entry_id: entry, actor: "deckhand", memory_read: [], agent_definition: null, board_text: [], task: null, skills: null, skills_followed: null,
  }]);
});

it("帰責の入力の読んだ記憶は、異議された decision と同じ worker session でそれより前に read_memory が返した entry だけ —— 前の session・他の verb・decision より後の pull は入らない", async () => {
  const b = memoryBoard();
  const previous = b.knowledge("Previous session note");
  const mine = b.knowledge("Squash before merge");
  const searched = b.knowledge("Searched note");
  const later = b.knowledge("Later note");
  b.spawn();
  b.read(previous);
  b.spawn();
  b.read(mine);
  expect(searchMemory(b.db, declared, b.reader, { query: "Searched" }, at).results.map((r) => r.id)).toEqual([searched]);
  const decision = b.decide("squashed the branch");
  b.read(later);
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.objectTo(decision), () => at);

  expect(client.calls.map((c) => c.input.memory_read)).toEqual([
    [{ id: mine, kind: "knowledge", title: "Squash before merge", text: "Squash before merge." }],
  ]);
});

it.each(["memory", "routing"] as const)("主題 %s の meta-review の帰責の入力の読んだ記憶は、その session の指針の節に載っていて read_memory_entries で読んだ entry —— 材料の節に載って読んだ entry は入らない(ADR 0279 決定2 / #1927)", async (subject) => {
  const b = memoryBoard();
  const guidance = recordBehavior(b.db, declared, humanEntryInput(b.db, { workspace: null, path: "review", title: "Fold duplicates first", text: "Fold duplicates first.", addressee: "deckhand" }), "webui", at).entry_id;
  const material = b.knowledge("Material note");
  const review = registerTask(b.db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: subject }, at, ...HUMAN_WEBUI);
  const spawned = appendEvent(b.db, { taskId: review.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  recordMemoryInjection(b.db, review.id, "deckhand", spawned, buildMemoryInjection(b.db, review, null, "deckhand"), at);
  // setup のみ: 材料の節に material が載った記録(エントリを運ぶのは主題 memory の材料だけ)
  const common = { kind: "meta_review_material_injected" as const, worker_spawned_event_id: spawned, previous_watermark: 0, material_watermark: spawned, tokens: 1, tokenizer: "t", tokenizer_version: "1" };
  appendEvent(b.db, {
    taskId: review.id,
    actorId: "deckhand",
    origin: "board",
    at,
    payload:
      subject === "memory"
        ? { ...common, subject, changed_memory_entry_ids: [material], candidates: [], precedents: [], precedent_memory_entry_ids: [], stop_attributed_event_ids: [], proposals: [], proposal_memory_entry_ids: [], branch_definition_ids: [], items: [] }
        : { ...common, subject, shadow: [], shadow_rows: 0, shadow_rows_multi_candidate: 0, allocation_review_event_ids: [], cell_event_ids: [], closed_sessions: 0, row_change_event_ids: [], precedents: [], precedent_memory_entry_ids: [], stop_attributed_event_ids: [], proposals: [], items: [] },
  });
  readMemoryEntries(b.db, { taskId: review.id, agent: "deckhand" }, { ids: [guidance, material] }, at);
  const decision = logDecision(b.db, review, "kept candidate 12", "deckhand", at, "worker");
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.objectTo(decision), () => at);

  expect(client.calls.map((c) => c.input.memory_read)).toEqual([[{ id: guidance, kind: "behavior", title: "Fold duplicates first", text: "Fold duplicates first." }]]);
});

it.each([
  ["memory", "memory_repair"],
  ["routing", "routing_repair"],
] as const)("主題 %s の meta-review の下の %s の帰責の入力の読んだ記憶は、spawn の注入(worker と同じく既定 workspace を渡す)の指針の節に載っていて read_memory_entries で読んだ entry(ADR 0283 決定3 / ADR 0279 決定2)", async (subject, type) => {
  const b = memoryBoard();
  const guidance = recordBehavior(b.db, declared, humanEntryInput(b.db, { workspace: null, path: "review", title: "Fold duplicates first", text: "Fold duplicates first.", addressee: "deckhand" }), "webui", at).entry_id;
  const review = registerTask(b.db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: subject }, at, ...HUMAN_WEBUI);
  const repair = registerTask(b.db, { type, title: `${subject} repair`, purpose: "undo it", completion_criteria: "c", parent_id: review.id }, at, ...HUMAN_WEBUI);
  const spawned = appendEvent(b.db, { taskId: repair.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  recordMemoryInjection(b.db, repair.id, "deckhand", spawned, buildMemoryInjection(b.db, repair, declared("charts"), "deckhand"), at);
  readMemoryEntries(b.db, { taskId: repair.id, agent: "deckhand" }, { ids: [guidance] }, at);
  const decision = logDecision(b.db, repair, "kept the note", "deckhand", at, "worker");
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.objectTo(decision), () => at);

  expect(client.calls.map((c) => c.input.memory_read)).toEqual([[{ id: guidance, kind: "behavior", title: "Fold duplicates first", text: "Fold duplicates first." }]]);
});

/** 同じ session で `read` を読んでから decision を書き、異議を打つ(`unread` は読まずに店にあるだけの entry)。 */
function objectedAfterReading(declaration?: Declaration) {
  const b = memoryBoard(declaration);
  const read = b.knowledge("Squash before merge");
  const unread = b.knowledge("Rebase before merge");
  b.spawn();
  b.read(read);
  const decision = b.decide("squashed the branch");
  return { ...b, read, unread, decision, sessionId: b.objectTo(decision) };
}

/** 判定の段の Board call が撃つ行(種の表の judgement tier)で残る、帰責1回の行。 */
const ATTRIBUTION_ROW = { use: "attribution", provider: "anthropic", model: "claude-fable-5-2", effort: "medium", fragments: null, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, createdAt: at.toISOString() };

it("初回の帰責は、撃った行の Provider / model / effort で attribution の行を1つ残す(ADR 0299 決定1)", async () => {
  const b = objectedAfterReading();

  await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: new FakeAttributionClient() }, b.sessionId, () => at);

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW]);
});

/** schema に合わない答え(CLI は usage を報告した)を、判定の段の行で撃った失敗。 */
const schemaMismatch = () => new BoardCallUsageError("answer did not match the schema", { provider: "anthropic", model: "claude-fable-5-2", effort: "medium" }, BOARD_CALL_USAGE);

it("初回の帰責の答えが schema に合わなくても attribution の行は残り、失敗は今どおり objection_attribution_failed に残る(ADR 0299 決定3)", async () => {
  const b = objectedAfterReading();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, schemaMismatch());

  await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.sessionId, () => at);

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.payload.kind === "objection_attribution_failed").map((e) => e.payload)).toEqual([
    expect.objectContaining({ round: "initial", reason: "Board call failed: answer did not match the schema" }),
  ]);
});

/** 初回を撃たずに(未帰責で)commit し、覆う RCA 子を決着させて、第2回が撃てる盤面にする。 */
function awaitingSecondRound() {
  const b = objectedAfterReading();
  commitTriage(b.db, at, [], new Map());
  for (const r of listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca ("))) settleReview(b.db, r, "auditor", at);
  return b;
}

it("帰責の第2回は、撃った行の Provider / model / effort で attribution の行を1つ残す(ADR 0299 決定1)", async () => {
  const b = awaitingSecondRound();

  refireRetrospectiveCalls(b.db, { ...noRetrospectiveCalls, attributionClient: new FakeAttributionClient() }, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW]);
});

it("帰責の第2回の答えが schema に合わなくても attribution の行は残り、失敗は今どおり objection_attribution_failed に残る(ADR 0299 決定3)", async () => {
  const b = awaitingSecondRound();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, schemaMismatch());

  refireRetrospectiveCalls(b.db, { ...noRetrospectiveCalls, attributionClient: client }, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.payload.kind === "objection_attribution_failed").map((e) => e.payload)).toEqual([
    expect.objectContaining({ round: "after_rca", reason: "Board call failed: answer did not match the schema" }),
  ]);
});

/** 初回の帰責が preference で確定した異議に、起草の Board call を撃つ(`draft` は起草 client の答え)。 */
/** `recorded` は task の pickup が記録した宣言(既定は今の宣言)。 */
async function draftAfterPreference(
  draft: Parameters<FakeBehaviorDraftClient["scriptDraft"]>[1],
  workspace: () => RetrospectiveCallDeps["workspace"] = () => declared("charts"),
  recorded = workspace(),
) {
  const b = objectedAfterReading(recorded);
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause: "preference", evidence: "taste" });
  const drafter = new FakeBehaviorDraftClient();
  drafter.scriptDraft(b.decision, draft);
  const deps = {
    ...noRetrospectiveCalls,
    attributionClient: client,
    behaviorDraftClient: drafter,
    get workspace() {
      return workspace();
    },
  };
  commitTriage(b.db, at, [], await attributeObjections(b.db, deps, b.sessionId, () => at));
  refireRetrospectiveCalls(b.db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));
  return b;
}

it("異議の起草は、判事が読んだ作業記録を、メモも commit もメモの id も無しで受け取る(ADR 0551 決定5)", async () => {
  const db = openDb(":memory:");
  const task = pickupTask(db, registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI), "deckhand", at)!;
  stampTaskRecord(db, task.id, declared("charts"));
  appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  const note = appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "worker", at, payload: { kind: "note_written", body: "Skip the fixtures? Yes." } });
  const record = { decision: "Skipped the fixtures.", why: "They are slow." };
  recordTaskLog(db, task, { decisions: [{ ...record, notes: [note] }] }, "deckhand", at, "worker");
  const id = listEvents(db, task.id).at(-1)!.id;
  const session = startTriage(db, at);
  raiseObjection(db, id, "keep the fixtures", at);
  const client = new FakeAttributionClient();
  client.scriptJudgment(id, { cause: "preference", evidence: "taste" });
  const drafter = new FakeBehaviorDraftClient();
  const deps = { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") };
  commitTriage(db, at, [], await attributeObjections(db, deps, session.id, () => at));
  refireRetrospectiveCalls(db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(client.calls[0]!.input).toMatchObject({ entry: { id, ...record, notes: [note] }, task_log: [{ id, ...record, notes: [note] }], notes: [{ id: note, note: "Skip the fixtures? Yes." }], commits: null });
  const [{ input }] = drafter.calls as [(typeof drafter.calls)[number]];
  expect(input).toMatchObject({ entry_id: id, steering: ["keep the fixtures"] });
  expect([input.entry, input.task_log]).toEqual([{ id, ...record }, [{ id, ...record }]]);
  expect(input).not.toHaveProperty("notes");
  expect(input).not.toHaveProperty("commits");
});

it("Behavior candidate の起草は、撃った行の Provider / model / effort で behavior_draft の行を1つ残す(ADR 0299 決定1)", async () => {
  const b = await draftAfterPreference({ path: "review", title: "Squash", text: "Squash before merge.", addressee: "worker" });

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW, { ...ATTRIBUTION_ROW, use: "behavior_draft" }]);
});

it("Board call の起草は task の workspace の今の宣言で candidate の記録を付ける(ADR 0435 決定1)", async () => {
  const current = { name: "charts", path: "/workspaces/charts", repo: "sinano/charts-next" };
  const b = await draftAfterPreference({ path: "review", title: "Squash", text: "Squash before merge.", addressee: "worker" }, () => current);

  expect(listMemoryEntries(b.db, { state: "candidate" }).map((e) => e.declared_repo)).toEqual(["sinano/charts-next"]);
});

it("Board call は記録が今の宣言と食い違う task(同じ名前を別の repo で登録し直した)から起草せず、失敗も残さない —— path だけの登録し直しでは起草する(ADR 0435 決定1 / ADR 0173 決定4)", async () => {
  const draft = { path: "review", title: "Squash", text: "Squash before merge.", addressee: "worker" } as const;
  const old = await draftAfterPreference(draft, () => ({ ...declared("charts"), repo: "sinano/charts-next" }), declared("charts"));
  const moved = await draftAfterPreference(draft, () => ({ ...declared("charts"), path: "/elsewhere/charts" }), declared("charts"));

  expect(listBoardCalls(old.db)).toEqual([ATTRIBUTION_ROW]);
  expect(listMemoryEntries(old.db, { state: "candidate" })).toEqual([]);
  expect(listEvents(old.db, old.task.id).filter((e) => e.payload.kind === "memory_draft_failed")).toEqual([]);
  expect(listMemoryEntries(moved.db, { state: "candidate" })).toEqual([expect.objectContaining({ scope: "charts", title: "Squash" })]);
});

it("起草の答えが schema に合わなくても behavior_draft の行は残り、失敗は今どおり memory_draft_failed に残る(ADR 0299 決定3)", async () => {
  const b = await draftAfterPreference(schemaMismatch());

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW, { ...ATTRIBUTION_ROW, use: "behavior_draft" }]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.payload.kind === "memory_draft_failed").map((e) => e.payload)).toEqual([
    expect.objectContaining({ reason: "Board call failed: answer did not match the schema" }),
  ]);
});

const attributed = (db: ReturnType<typeof openDb>, taskId: string) =>
  listEvents(db, taskId).flatMap((e) => (e.payload.kind === "objection_attributed" ? [e.payload] : []));

/** 第2回を task_ambiguity に確定させ、起草 client のある sweep を回して、起草も memory_draft_failed も無いことを確かめる
 *  (`danglingBasedOn` を渡すと、task の based_on_decision を存在しない event id に書き換える setup をしてから回す)。 */
async function draftAfterTaskAmbiguity(danglingBasedOn?: number) {
  const b = awaitingSecondRound();
  if (danglingBasedOn !== undefined) b.db.prepare("UPDATE tasks SET based_on_decision = ? WHERE id = ?").run(danglingBasedOn, b.task.id);
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause: "task_ambiguity", evidence: "the second RCA decided it" });
  const drafter = new FakeBehaviorDraftClient();
  refireRetrospectiveCalls(b.db, { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") }, () => at);
  await new Promise((resolve) => setImmediate(resolve));
  expect(attributed(b.db, b.task.id).map((p) => p.cause)).toEqual(["task_ambiguity"]);
  expect(drafter.calls).toEqual([]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.payload.kind === "memory_draft_failed")).toEqual([]);
}

it("人間が登録した task の task_ambiguity は宛先が無いので起草せず、sweep の console にも何も出ない(ADR 0336 決定1 の決めた skip)", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await draftAfterTaskAmbiguity();

  expect(logged).not.toHaveBeenCalled();
});

it("workspace を持たない task の preference は置き場が無いので起草せず、sweep の console にも何も出ない(ADR 0336 決定1 の決めた skip)", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  const b = await draftAfterPreference({ path: "review", title: "Squash", text: "Squash before merge.", addressee: "worker" }, () => undefined);

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.payload.kind === "memory_draft_failed")).toEqual([]);
  expect(logged).not.toHaveBeenCalled();
});

it("文面の書き手の導出が DomainError 以外で投げると、起草せず失敗 event も残さず、sweep の console に [retrospective] で届く(ADR 0336 決定3)", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  await draftAfterTaskAmbiguity(999_999);

  expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^\[retrospective\] .*TypeError/));
});

it("置き場の導出が DomainError 以外で投げると、起草せず失敗 event も残さず、sweep の console に [retrospective] で届く(ADR 0336 決定3)", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  const b = await draftAfterPreference(
    { path: "review", title: "Squash", text: "Squash before merge.", addressee: "worker" },
    () => {
      throw new TypeError("workspace unreadable");
    },
    declared("charts"),
  );

  expect(listBoardCalls(b.db)).toEqual([ATTRIBUTION_ROW]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.payload.kind === "memory_draft_failed")).toEqual([]);
  expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^\[retrospective\] .*TypeError: workspace unreadable/));
});

it.each(["capability", "environment", "uncertain"] as const)("初回: %s に空の wrong_memory_entries が付いても cause と evidence がそのまま載り、RCA は cause に従う", async (cause) => {
  const b = objectedAfterReading();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause, evidence: "the judge's observations", wrong_memory_entries: [] });

  commitTriage(b.db, at, [], await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.sessionId, () => at));

  expect(attributed(b.db, b.task.id)).toEqual([
    expect.objectContaining({ cause, evidence: "the judge's observations", wrong_memory_entries: null, round: "initial" }),
  ]);
  // 判事自身の uncertain も、門が退けた判定ではない
  expect(attributed(b.db, b.task.id)[0]).not.toHaveProperty("rejected_judgment");
  expect(listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca (")).length).toBe(cause === "environment" ? 0 : 2);
});

it.each<[string, (ids: { read: number; unread: number }) => { cause: Cause; wrong_memory_entries?: number[] }, string]>([
  ["読んでいない entry を名指す memory", ({ read, unread }) => ({ cause: "memory", wrong_memory_entries: [read, unread] }), "was not read before the decision"],
  ["wrong_memory_entries が空の memory", () => ({ cause: "memory", wrong_memory_entries: [] }), "names no memory entry"],
  ["wrong_memory_entries の無い memory", () => ({ cause: "memory" }), "names no memory entry"],
  ["wrong_memory_entries つきの capability", ({ read }) => ({ cause: "capability", wrong_memory_entries: [read] }), "only for cause memory"],
])("初回: %s は門で uncertain に倒れ、evidence が理由を言い、判事の答えは rejected_judgment に逐語で残る", async (_, judgment, reason) => {
  const b = objectedAfterReading();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { ...judgment(b), evidence: "followed the note" });

  commitTriage(b.db, at, [], await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.sessionId, () => at));

  expect(attributed(b.db, b.task.id)).toEqual([
    expect.objectContaining({
      cause: "uncertain",
      evidence: expect.stringContaining(reason),
      wrong_memory_entries: null,
      rejected_judgment: { evidence: "followed the note", wrong_memory_entries: null, ...judgment(b) },
    }),
  ]);
});

it("初回: 読んだ集合の中の entry を名指す memory は entries ごと帰責に載り、memory だけの commit は修理だけが立つ(RCA も candidate も立たない)", async () => {
  const b = objectedAfterReading();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause: "memory", evidence: "followed the squash note", wrong_memory_entries: [b.read] });

  commitTriage(b.db, at, [], await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.sessionId, () => at));

  expect(attributed(b.db, b.task.id)).toEqual([
    { kind: "objection_attributed", entry_id: b.decision, objection_event_ids: [expect.any(Number)], cause: "memory", evidence: "followed the squash note", wrong_memory_entries: [b.read], round: "initial" },
  ]);
  expect(listChildren(b.db, b.task.id).map((c) => c.title)).toEqual(["repair: t"]);
});

it("門が退けた判事の答えは、会話の行・Precedent・第2回の判事と起草の入力のどれにも現れない", async () => {
  const b = objectedAfterReading();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause: "capability", evidence: "REFUSED ANSWER", wrong_memory_entries: [b.read] });
  commitTriage(b.db, at, [], await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.sessionId, () => at));
  const reads = [readConversation({ db: b.db }, b.task.id), listPrecedents(b.db, { taskId: b.task.id, agent: "deckhand" }, {}, at)];
  client.scriptJudgment(b.decision, { cause: "preference", evidence: "taste" });
  const drafter = new FakeBehaviorDraftClient();
  for (const r of listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca ("))) settleReview(b.db, r, "auditor", at);

  refireRetrospectiveCalls(b.db, { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") }, () => at);
  await new Promise((resolve) => setImmediate(resolve));
  refireRetrospectiveCalls(b.db, { ...noRetrospectiveCalls, behaviorDraftClient: drafter, workspace: declared("charts") }, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect([client.calls.length, drafter.calls.length]).toEqual([2, 1]);
  const seen = JSON.stringify([reads, client.calls[1]!.input, drafter.calls[0]!.input]);
  expect(seen).toContain(b.decision.toString());
  expect(seen).not.toMatch(/REFUSED ANSWER|rejected_judgment/);
});

it.each<[string, (ids: { read: number; unread: number }) => number[], Partial<GatedJudgment>]>([
  ["読んだ集合の中の entry を名指す memory は wrong_memory_entries ごと載り、candidate は起草されない", ({ read }) => [read], { cause: "memory", evidence: "the RCA traced it to the note" }],
  ["読んでいない entry を名指す memory は uncertain に倒れる", ({ unread }) => [unread], { cause: "uncertain", evidence: expect.stringContaining("was not read before the decision"), wrong_memory_entries: null }],
])("第2回: %s", async (_, entries, expected) => {
  const b = objectedAfterReading();
  const client = new FakeAttributionClient();
  commitTriage(b.db, at, [], await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.sessionId, () => at));
  client.scriptJudgment(b.decision, { cause: "memory", evidence: "the RCA traced it to the note", wrong_memory_entries: entries(b) });
  const drafter = new FakeBehaviorDraftClient();
  const rca = listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca ("));
  for (const r of rca) settleReview(b.db, r, "auditor", at);

  refireRetrospectiveCalls(b.db, { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") }, () => at);
  // sweep は fire-and-forget: fake の返答が着地するまで回す
  await new Promise((resolve) => setImmediate(resolve));

  expect(attributed(b.db, b.task.id).map((p) => p.round)).toEqual(["initial", "after_rca"]);
  expect(attributed(b.db, b.task.id)[1]).toMatchObject({ wrong_memory_entries: entries(b), ...expected });
  expect(attributed(b.db, b.task.id)[1]!.rejected_judgment).toEqual(
    expected.cause === "memory" ? undefined : { cause: "memory", evidence: "the RCA traced it to the note", wrong_memory_entries: entries(b) },
  );
  expect(drafter.calls).toEqual([]);
});

it.each(["capability", "environment", "uncertain"] as const)("第2回: %s に空の wrong_memory_entries が付いても cause と evidence がそのまま載る", async (cause) => {
  const b = awaitingSecondRound();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause, evidence: "the RCA's observations", wrong_memory_entries: [] });

  refireRetrospectiveCalls(b.db, { ...noRetrospectiveCalls, attributionClient: client }, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(attributed(b.db, b.task.id)).toEqual([
    expect.objectContaining({ cause, evidence: "the RCA's observations", wrong_memory_entries: null, round: "after_rca" }),
  ]);
});

/** 主題 memory の meta-review の判断の行(`onRepair` ならその下の memory_repair の判断の行)に preference の異議を帰責し、起草の Board call を
 *  撃つ(盤面には既定 workspace がある)。 */
async function draftOnMetaReviewRow(draftPath: string, onRepair = false) {
  const db = openDb(":memory:");
  defineMemoryBranch(db, declared, { scope: null, path: "review", text: "How meta-reviews judge.", author: HUMAN_AUTHOR }, "webui", at);
  defineMemoryBranch(db, declared, { scope: "charts", path: "charts-only", text: "Charts workspace notes.", author: HUMAN_AUTHOR }, "webui", at);
  const registered = registerTask(db, { type: "review", title: "memory meta-review", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const parent = onRepair ? registerTask(db, { type: "memory_repair", title: "memory repair", purpose: "p", completion_criteria: "c", parent_id: registered.id }, at, ...HUMAN_WEBUI) : registered;
  const review = pickupTask(db, parent, "deckhand", at)!;
  const entry = logDecision(db, review, "kept candidate 12", "deckhand", at, "worker");
  const session = startTriage(db, at);
  raiseObjection(db, entry, "fold it into 5", at);
  const client = new FakeAttributionClient();
  client.scriptJudgment(entry, { cause: "preference", evidence: "taste" });
  const drafter = new FakeBehaviorDraftClient();
  drafter.scriptDraft(entry, { path: draftPath, title: "Fold near-duplicates", text: "Fold near-duplicate candidates.", addressee: "worker" });
  const deps = { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") };
  commitTriage(db, at, [], await attributeObjections(db, deps, session.id, () => at));
  refireRetrospectiveCalls(db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));
  return { db, review, drafter };
}

it.each([
  ["主題つきの task(meta-review)", false],
  ["meta-review の下の memory_repair", true],
] as const)("%s の行への Board call の起草は、盤面に既定 workspace があっても scope null の candidate を作り、INDEX は盤面全体の木で組む(ADR 0279 決定1 / ADR 0283 決定1)", async (_, onRepair) => {
  const { db, drafter } = await draftOnMetaReviewRow("review", onRepair);

  expect(listMemoryEntries(db, {}).filter((m) => m.kind === "behavior")).toEqual([
    expect.objectContaining({ title: "Fold near-duplicates", state: "candidate", scope: null, addressee: "deckhand" }),
  ]);
  const index = drafter.calls[0]!.input.index!;
  expect(index).toContain("- review/ — How meta-reviews judge.");
  expect(index).not.toContain("charts-only");
});

it("盤面全体で起草した candidate が一木の門に当たると、例外を漏らさず起草の失敗 event を残し、店には何も載らない(ADR 0279 帰結 / ADR 0164)", async () => {
  const { db, review } = await draftOnMetaReviewRow("charts-only");

  expect(listMemoryEntries(db, {}).filter((m) => m.kind === "behavior")).toEqual([]);
  expect(listEvents(db, review.id).filter((e) => e.kind === "memory_draft_failed").map((e) => e.payload)).toEqual([
    expect.objectContaining({ kind: "memory_draft_failed", round: "initial", reason: expect.stringMatching(/^Result could not be recorded: .*charts-only/) }),
  ]);
});

// 異議群を覆う RCA 子(ADR 0171 / issue #1124)—— ドメイン層

it("2人の actor の行が同じ session で異議されると、第2回の rca_findings は RCA ごとに1要素で、self は RCA の assignee を actor に持ち、auditor は actor を持たない(ADR 0322 決定5 / 追記、#3937)", async () => {
  const db = openDb(":memory:");
  try {
    const registered = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
    const task = pickupTask(db, registered, "deckhand", at)!;
    const deckhands = logDecision(db, task, "skipped the fixtures", "deckhand", at, "worker");
    const bosuns = logDecision(db, task, "dropped the cache", "bosun", at, "worker");
    startTriage(db, at);
    raiseObjection(db, deckhands, "keep the fixtures", at);
    raiseObjection(db, bosuns, "keep the cache", at);
    const client = new FakeAttributionClient();
    const deps = { ...noRetrospectiveCalls, attributionClient: client };
    commitTriage(db, at, [], new Map());
    const rcas = listChildren(db, task.id).filter((c) => c.type === "review");
    expect(rcas.map((r) => r.assignee)).toEqual(["deckhand", "bosun", null]);
    for (const rca of rcas) completeRca(db, rca, rcaFindings(db, rca.id, `finding from ${rca.assignee ?? "auditor"}`), "auditor", at, "worker");
    const [deckhandsRca, bosunsRca, auditor] = rcas.map((r) => ({ task_id: r.id, rows: taskDecisionLog(db, r.id).map((e) => ({ id: e.id, line: expect.any(String) })) }));

    refireRetrospectiveCalls(db, deps, () => at);
    await new Promise((resolve) => setImmediate(resolve));

    expect(client.calls.map((c) => [c.input.entry, c.input.actor, c.input.rca_findings])).toEqual([
      [
        { id: deckhands, line: "skipped the fixtures" },
        "deckhand",
        [
          { review: "self", task_id: deckhandsRca!.task_id, actor: "deckhand", entries: deckhandsRca!.rows },
          { review: "auditor", task_id: auditor!.task_id, entries: auditor!.rows },
        ],
      ],
      [
        { id: bosuns, line: "dropped the cache" },
        "bosun",
        [
          { review: "self", task_id: bosunsRca!.task_id, actor: "bosun", entries: bosunsRca!.rows },
          { review: "auditor", task_id: auditor!.task_id, entries: auditor!.rows },
        ],
      ],
    ]);
    expect(client.calls[0]!.input.rca_findings![0]!.entries).toEqual(rows(noAct(deckhands, "finding from deckhand"), RCA_OUTCOME));
    // toEqual は undefined の欄を無視するので、欄そのものが無いことを別に言う
    expect(client.calls[0]!.input.rca_findings![1]).not.toHaveProperty("actor");
  } finally {
    db.close();
  }
});

it.each([
  ["初回 uncertain", true, false],
  ["未帰責", false, false],
  ["初回 uncertain の起草の撃ち直し", true, true],
  ["未帰責の起草の撃ち直し", false, true],
] as const)("%s の異議群は、第2回の判定と起草の両方が commit 後の判断と完了報告を当時の作業記録 に含めない", async (_, initial, retry) => {
  const db = openDb(":memory:");
  try {
    const registered = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
    const task = pickupTask(db, registered, "deckhand", at)!;
    stampTaskRecord(db, task.id, declared("charts"));
    const entry = logDecision(db, task, "skipped the fixtures", "deckhand", at, "worker");
    const session = startTriage(db, at);
    const objection = raiseObjection(db, entry, "keep the fixtures", at);
    const client = new FakeAttributionClient();
    const drafter = new FakeBehaviorDraftClient();
    const deps = { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") };
    commitTriage(db, at, [], initial ? await attributeObjections(db, deps, session.id, () => at) : new Map());
    logDecision(db, task, "decided after the commit", "deckhand", at, "worker");
    completeTask(db, task, WORK_COMPLETION, "deckhand", at, "worker");
    for (const rca of listChildren(db, task.id).filter((c) => c.type === "review" && listEvents(db, c.id).some((e) => e.payload.kind === "task_registered" && e.payload.opened_on_event_ids?.includes(objection)))) {
      completeRca(db, rca, rcaFindings(db, rca.id, `finding from ${rca.title}`), "auditor", at, "worker");
    }
    client.scriptJudgment(entry, { cause: "capability", evidence: "the RCA explained it" });
    const draft = { path: "build", title: "Keep fixtures", text: "Keep the fixtures.", addressee: "worker" as const };
    drafter.scriptDraft(entry, retry ? new Error("temporary draft failure") : draft);

    refireRetrospectiveCalls(db, deps, () => at);
    await new Promise((resolve) => setImmediate(resolve));

    const material = {
      task_log: rows("skipped the fixtures"),
      steering: ["keep the fixtures"],
      rca_findings: [finding("self", noAct(entry, "finding from rca (self): t"), RCA_OUTCOME), finding("auditor", noAct(entry, "finding from rca (auditor): t"), RCA_OUTCOME)],
    };
    expect(client.calls.at(-1)!.input).toMatchObject(material);
    expect(drafter.calls.map((c) => c.input)).toEqual([expect.objectContaining(material)]);
    if (retry) {
      expect(listMemoryEntries(db, {})).toEqual([]);
      expect(listEvents(db, task.id).filter((e) => e.kind === "memory_draft_failed")).toHaveLength(1);
      logDecision(db, task, "decided before the retry", "deckhand", at, "worker");
      drafter.scriptDraft(entry, draft);
      // 起草だけを撃ち直す sweep は after_rca の帰責 event を手がかりに出所を復元する。
      refireRetrospectiveCalls(db, { ...deps, attributionClient: undefined }, () => new Date(at.getTime() + HOUR));
      await new Promise((resolve) => setImmediate(resolve));
      expect(drafter.calls.map((c) => c.input)).toEqual([expect.objectContaining(material), expect.objectContaining(material)]);
    }
    expect(listMemoryEntries(db, {}).map((m) => [m.kind, m.title])).toEqual([["behavior", "Keep fixtures"]]);
  } finally {
    db.close();
  }
});

it.each([
  ["初回 preference の起草", "preference", false, "await"],
  ["初回 uncertain の第2回とそこからの起草", "uncertain", false, "await"],
  ["初回 preference の起草の撃ち直し", "preference", true, "await"],
  ["初回 uncertain の第2回からの起草の撃ち直し", "uncertain", true, "await"],
  ["判定が返った後・commit の前に判断が書かれた初回 preference の起草", "preference", false, "after"],
] as const)("%s は、初回の判定の後に書かれた判断を、初回の判定と同じく当時の作業記録 に含めない(#1572)", async (_, cause, retry, when) => {
  const db = openDb(":memory:");
  try {
    const registered = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
    const task = pickupTask(db, registered, "deckhand", at)!;
    stampTaskRecord(db, task.id, declared("charts"));
    const entry = logDecision(db, task, "skipped the fixtures", "deckhand", at, "worker");
    const session = startTriage(db, at);
    raiseObjection(db, entry, "keep the fixtures", at);
    const client = new FakeAttributionClient();
    const drafter = new FakeBehaviorDraftClient();
    const deps = { ...noRetrospectiveCalls, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") };
    let release!: () => void;
    client.scriptJudgment(entry, new Promise((resolve) => (release = () => resolve({ cause, evidence: "taste" }))));
    const attributing = attributeObjections(db, deps, session.id, () => at);
    const decideLater = () => logDecision(db, task, "decided after the judgment read the log", "deckhand", at, "worker");
    if (when === "await") decideLater();
    release();
    const judgments = await attributing;
    if (when === "after") decideLater();
    commitTriage(db, at, [], judgments);
    for (const rca of listChildren(db, task.id).filter((c) => c.type === "review")) settleReview(db, rca, "auditor", at);
    client.scriptJudgment(entry, { cause: "capability", evidence: "the RCA explained it" });
    const draft = { path: "build", title: "Keep fixtures", text: "Keep the fixtures.", addressee: "worker" as const };
    drafter.scriptDraft(entry, retry ? new Error("temporary draft failure") : draft);

    refireRetrospectiveCalls(db, deps, () => at);
    await new Promise((resolve) => setImmediate(resolve));
    if (retry) {
      drafter.scriptDraft(entry, draft);
      refireRetrospectiveCalls(db, deps, () => new Date(at.getTime() + HOUR));
      await new Promise((resolve) => setImmediate(resolve));
    }

    const judged = cause === "uncertain" ? 2 : 1;
    expect(client.calls.map((c) => c.input.task_log)).toEqual(Array(judged).fill(rows("skipped the fixtures")));
    expect(drafter.calls.map((c) => c.input.task_log)).toEqual(Array(retry ? 2 : 1).fill(rows("skipped the fixtures")));
    expect(listMemoryEntries(db, {}).map((m) => m.title)).toEqual(["Keep fixtures"]);
  } finally {
    db.close();
  }
});

it("修理子の無い未帰責の異議群(cancelled の task への異議)も、第2回の当時の作業記録 を commit の登録で切る(ADR 0268 決定3)", async () => {
  const db = openDb(":memory:");
  try {
    const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
    const entry = logDecision(db, task, "skipped the fixtures", "deckhand", at, "worker");
    cancelTaskDirectly(db, task, null, at, {}, "webui");
    startTriage(db, at);
    raiseObjection(db, entry, "keep the fixtures", at);
    commitTriage(db, at, [], new Map());
    const rcas = listChildren(db, task.id);
    expect(rcas.map((c) => c.type)).toEqual(["review", "review"]);
    for (const rca of rcas) settleReview(db, rca, "auditor", at);
    const client = new FakeAttributionClient();
    client.scriptJudgment(entry, { cause: "capability", evidence: "the RCA explained it" });

    refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, attributionClient: client }, () => at);
    await new Promise((resolve) => setImmediate(resolve));

    expect(client.calls.map((c) => c.input.task_log)).toEqual([rows("skipped the fixtures")]);
  } finally {
    db.close();
  }
});

it("判断の行と記憶の行が混在した task の未帰責の異議群は、commit が修理子を2本(work / memory_repair)立てても、どちらの第2回も当時の作業記録 を commit の登録で切る(ADR 0272 決定2 / #1572)", async () => {
  const db = openDb(":memory:");
  try {
    const registered = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
    const task = pickupTask(db, registered, "deckhand", at)!;
    const decision = logDecision(db, task, "skipped the fixtures", "deckhand", at, "worker");
    const wrote = recordKnowledge(
      db,
      fixtureMemoryWrites(declared),
      { scope: "charts", path: "build", title: "Skip fixtures", text: "Fixtures are optional.", source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } },
      "worker",
      at,
      task.id,
    ).event_id;
    startTriage(db, at);
    raiseObjection(db, decision, "keep the fixtures", at);
    raiseObjection(db, wrote, "drop the note", at);
    commitTriage(db, at, [], new Map());
    expect(listChildren(db, task.id).map((c) => c.type)).toEqual(["work", "memory_repair", "review", "review"]);
    logDecision(db, task, "decided after the commit", "deckhand", at, "worker");
    for (const rca of listChildren(db, task.id).filter((c) => c.type === "review")) settleReview(db, rca, "auditor", at);
    const client = new FakeAttributionClient();
    for (const entry of [decision, wrote]) client.scriptJudgment(entry, { cause: "capability", evidence: "the RCA explained it" });

    refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, attributionClient: client }, () => at);
    await new Promise((resolve) => setImmediate(resolve));

    const atCommit = [{ id: decision, line: "skipped the fixtures" }, { id: wrote, line: expect.stringContaining('"Skip fixtures"') }];
    expect(client.calls.map((c) => c.input.task_log)).toEqual([atCommit, atCommit]);
  } finally {
    db.close();
  }
});

/** 同じ task に2つの異議群を並べる: session A が entry X を異議して commit し、A の RCA が未決着のうちに session B が
 *  `same` なら同じ X を、でなければ entry Y を異議して commit する。どちらも初回は未帰責(第2回を待つ)。
 *  各 RCA 子には異議群ごとに見分けのつく decision を書く。子は題でなく登録の異議 id 列で見分ける。 */
function twoBundles(same: boolean) {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  const x = logDecision(db, task, "picked X", "deckhand", at, "worker");
  const y = same ? x : logDecision(db, task, "picked Y", "deckhand", at, "worker");
  const objectAndCommit = (entry: number, comment: string) => {
    startTriage(db, at);
    const objection = raiseObjection(db, entry, comment, at);
    commitTriage(db, at, [], new Map());
    return objection;
  };
  const rcasOf = (objection: number) =>
    listChildren(db, task.id).filter((c) => {
      const registered = listEvents(db, c.id).find((e) => e.kind === "task_registered")!.payload;
      return c.type === "review" && "opened_on_event_ids" in registered && registered.opened_on_event_ids!.includes(objection);
    });
  const a = objectAndCommit(x, "A's direction");
  const b = objectAndCommit(y, "B's direction");
  for (const [objection, name] of [[a, "A"], [b, "B"]] as const) {
    for (const r of rcasOf(objection)) logDecision(db, r, `${name}'s finding from ${r.title}`, "auditor", at, "worker");
  }
  const settle = (objection: number) => {
    for (const r of rcasOf(objection)) completeRca(db, r, rcaFindings(db, r.id), "auditor", at, "worker");
  };
  const client = new FakeAttributionClient();
  const sweep = async (now = at) => {
    refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, attributionClient: client }, () => now);
    // sweep は fire-and-forget: fake の返答が着地するまで回す
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { db, task, x, y, a, b, settle, client, sweep };
}

it.each([
  ["別の entry Y", false],
  ["同じ entry X", true],
])("B が %s を異議して RCA が未決着でも、A の RCA 子の決着で A の第2回が撃たれ、rca_findings は A の RCA 子の decision だけ", async (_, same) => {
  const s = twoBundles(same);
  s.settle(s.a);

  await s.sweep();

  expect(s.client.calls.map((c) => [c.input.entry_id, c.input.steering, c.input.rca_findings])).toEqual([
    [s.x, ["A's direction"], [finding("self", "A's finding from rca (self): t", noAct(s.x), RCA_OUTCOME), finding("auditor", "A's finding from rca (auditor): t", noAct(s.x), RCA_OUTCOME)]],
  ]);
});

it.each([
  ["別の entry Y", false],
  ["同じ entry X", true],
])("B が %s を異議したとき、B の RCA 子だけを決着させても A の第2回は撃たれない", async (_, same) => {
  const s = twoBundles(same);
  s.settle(s.b);

  await s.sweep();

  expect(s.client.calls.map((c) => [c.input.steering, c.input.rca_findings])).toEqual([
    [["B's direction"], [finding("self", "B's finding from rca (self): t", noAct(s.y), RCA_OUTCOME), finding("auditor", "B's finding from rca (auditor): t", noAct(s.y), RCA_OUTCOME)]],
  ]);
});

it("打ち切りの一覧も同じ照合で読む —— B の RCA が未決着でも、A の RCA 子の決着後に3回失敗した A の異議群は second_round の行になる", async () => {
  const s = twoBundles(false);
  s.client.scriptJudgment(s.x, new Error("claude CLI timed out"));
  s.settle(s.a);

  for (const hours of [0, 1, 2]) await s.sweep(new Date(at.getTime() + hours * HOUR));

  expect(listHaltedRefires(s.db).map((r) => [r.refire, r.target])).toEqual([["second_round", s.a]]);
});

// 従った agent 定義と workspace の文書への帰責(ADR 0291 / #2364)—— ドメイン層

/** deckhand の spawn で記録した prompt の部分(`WorkerSessions` が `TranscriptStore.open` に渡す形、ADR 0313 決定2)。 */
const DECKHAND_RECORD: PromptPart[] = [
  definitionPart("You are Deckhand."),
  { part: "authority", text: "\n\n## Authority\n\nPrefer reversible actions.", source: "profile", profile: "standard" },
  { part: "roster", text: "\n\n## Roster\n\ndeckhand — General work agent" },
  { part: "doctrine", text: "\n\n## Board doctrine\n\nStay on the board." },
  { part: "protocol", text: "\n\n## Rules of the road\n\nLog every decision." },
  { part: "memory", text: "\n\n## Memory\n\nThe tide is high." },
];

/** `DECKHAND_RECORD` から judge が受ける当時版(ADR 0314 決定3)。 */
const DECKHAND_THEN = {
  registry_commit: "c0ffee",
  builtin: false,
  body: "You are Deckhand.",
  authority: { source: "profile", profile: "standard", text: "\n\n## Authority\n\nPrefer reversible actions." },
  roster: "\n\n## Roster\n\ndeckhand — General work agent",
};

/** 当時版を読める盤面: spawn の prompt を記録の器に書いた session で decision を書き、異議を打つ。`system` は記録する部分、
 *  `sessionTask` は session の task を組む(既定は memoryBoard の work task)。 */
async function definitionBoard({ system = DECKHAND_RECORD, harness = "claude-code", sessionTask }: { harness?: "claude-code" | "codex"; system?: PromptPart[]; sessionTask?: (db: ReturnType<typeof openDb>) => Task } = {}) {
  const recordDir = await tempDir("tidepool-records-");
  const b = memoryBoard();
  const task = sessionTask?.(b.db) ?? b.task;
  const spawn = (parts: PromptPart[]) => {
    const spawned = appendEvent(b.db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
    recordPrompt(recordDir, task.id, spawned, parts, "", harness);
    return spawned;
  };
  const spawned = spawn(system);
  const decision = logDecision(b.db, task, "kept the v1 endpoint", "deckhand", at, "worker");
  const deps = { ...noRetrospectiveCalls, recordDir };
  return { ...b, task, recordDir, spawned, spawn, decision, deps, sessionId: b.objectTo(decision) };
}

const injectMemory = (b: ReturnType<typeof memoryBoard>, spawned: number, ids: number[]) =>
  appendEvent(b.db, {
    taskId: b.task.id,
    actorId: "deckhand",
    origin: "board",
    at,
    payload: { kind: "memory_injected", worker_spawned_event_id: spawned, watermark: spawned, entries: ids.map((id) => ({ id, version: 1 })), tokens: 1, index_depth: 1, index_max_depth: 1, omitted: 0, tokenizer: "t", tokenizer_version: "1" },
  });

const defineBranch = (b: ReturnType<typeof memoryBoard>, path: string, text: string) =>
  defineMemoryBranch(b.db, declared, { scope: null, path, text, author: { activity: "worker_verb", name: "deckhand" } }, "worker", at).entry_id;

it.each(["claude-code", "codex"] as const)("%s: 帰責の当時版とboard_textは持ち主付き部分から読み、記憶の節は混ぜない(ADR 0314 / 0326)", async (harness) => {
  const instructionFiles = "\n\n## Instruction files\n\nOnly an instruction maintainer may change them.";
  const b = await definitionBoard({ harness, system: [...DECKHAND_RECORD, { part: "instruction_files", text: instructionFiles }] });
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.sessionId, () => at);

  expect(client.calls.map((c) => [c.input.agent_definition, c.input.board_text])).toEqual([
    [DECKHAND_THEN, ["\n\n## Board doctrine\n\nStay on the board.", "\n\n## Rules of the road\n\nLog every decision.", instructionFiles]],
  ]);
  expect(client.calls[0]!.input).not.toHaveProperty("workspace_instructions");
});

it.each(["claude-code", "codex"] as const)("%s: 異議の帰責のtaskは記録したtask固有部分だけ、記録が無ければnull(ADR 0326)", async (harness) => {
  const b = await definitionBoard();
  const user = "First call get_current_task for task t, then complete this task: v2 API\n\nPurpose: ship\nCompletion criteria: done";
  recordPrompt(b.recordDir, b.task.id, b.spawned, DECKHAND_RECORD, user, harness);
  const lost = await definitionBoard();
  rmSync(join(lost.recordDir, `${lost.task.id}.${lost.spawned}.prompt.json`));
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.sessionId, () => at);
  await attributeObjections(lost.db, { ...lost.deps, attributionClient: client }, lost.sessionId, () => at);

  expect(client.calls.map((c) => c.input.task)).toEqual([user, null]);
});

it("異議の判事はその Codex session の workspace の指示を独立した欄で逐語で読む(ADR 0326 追記)", async () => {
  const b = await definitionBoard({ harness: "codex" });
  const text = "\n\n## Workspace instructions (AGENTS.md)\n\nKeep the versioned endpoint.\n\n";
  const user = "Ship the v2 API";
  recordPrompt(b.recordDir, b.task.id, b.spawned, DECKHAND_RECORD, user, "codex", text);
  const later = b.spawn(DECKHAND_RECORD);
  recordPrompt(b.recordDir, b.task.id, later, DECKHAND_RECORD, user, "codex", "Keep the latest endpoint.");
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.sessionId, () => at);

  expect(client.calls.map(({ input }) => input)).toEqual([expect.objectContaining({
    workspace_instructions: text,
    task: user,
    board_text: ["\n\n## Board doctrine\n\nStay on the board.", "\n\n## Rules of the road\n\nLog every decision."],
  })]);
});

it("記録が読めない session(記録の器を持たない呼び手・記録が後から失われた)では帰責の入力の当時版の欄は null で、盤面の文は空(ADR 0314 決定2)", async () => {
  const lost = await definitionBoard();
  rmSync(join(lost.recordDir, `${lost.task.id}.${lost.spawned}.prompt.json`));
  const noRecordDir = await definitionBoard();
  const client = new FakeAttributionClient();

  await attributeObjections(lost.db, { ...lost.deps, attributionClient: client }, lost.sessionId, () => at);
  await attributeObjections(noRecordDir.db, { ...noRetrospectiveCalls, attributionClient: client }, noRecordDir.sessionId, () => at);

  expect(client.calls.map((c) => [c.input.agent_definition, c.input.board_text])).toEqual([
    [null, []],
    [null, []],
  ]);
});

it.each(["reviewer", "repair"] as const)("Authority の部分が盤面の文(%s)の記録なら、帰責の入力の当時版の authority は出所の印を持ち、profile 名を持たない(ADR 0314 決定5)", async (source) => {
  const authority = { part: "authority" as const, text: "\n\n## Authority\n\nYou are reviewing read-only.", source };
  const b = await definitionBoard({ system: DECKHAND_RECORD.map((part) => (part.part === "authority" ? authority : part)) });
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.sessionId, () => at);

  expect(client.calls.map((c) => c.input.agent_definition?.authority)).toEqual([{ source, text: authority.text }]);
});

it("組み込みの agent の spawn の記録なら、帰責の入力の当時版は builtin を持つ(ADR 0314 決定3)", async () => {
  const b = await definitionBoard({ system: [definitionPart("", true)] });
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.sessionId, () => at);

  expect(client.calls.map((c) => c.input.agent_definition?.builtin)).toEqual([true]);
});

it("異議された entry の後で同じ task が再 spawn されても、帰責の入力の当時版は entry の session の spawn の記録(ADR 0295 決定3 / #2374)", async () => {
  const b = await definitionBoard({ system: DECKHAND_RECORD.filter((part) => part.part !== "roster") });
  b.spawn(DECKHAND_RECORD);
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.sessionId, () => at);

  expect(client.calls.map((c) => c.input.agent_definition?.roster)).toEqual([null]);
});

it("帰責の入力の読んだ記憶に、同じ spawn で注入された Definition が入る —— 注入された他の leaf・前の session の注入は入らず、pull と重なれば1つ", async () => {
  const b = memoryBoard();
  const previous = defineBranch(b, "old", "Old notes.");
  const injected = defineBranch(b, "build", "Build notes.");
  const pulledToo = defineBranch(b, "deploy", "Deploy notes.");
  const leaf = b.knowledge("Squash before merge");
  injectMemory(b, b.spawn(), [previous]);
  injectMemory(b, b.spawn(), [injected, pulledToo, leaf]);
  b.read(pulledToo);
  const decision = b.decide("squashed the branch");
  const client = new FakeAttributionClient();

  await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.objectTo(decision), () => at);

  expect(client.calls.map((c) => c.input.memory_read.map((m) => [m.id, m.kind, m.text]))).toEqual([
    [
      [injected, "definition", "Build notes."],
      [pulledToo, "definition", "Deploy notes."],
    ],
  ]);
});

it("初回: memory で注入された Definition を名指すと門を通って entries に載る", async () => {
  const b = memoryBoard();
  const definition = defineBranch(b, "build", "Build notes.");
  injectMemory(b, b.spawn(), [definition]);
  const decision = b.decide("built from the notes");
  const client = new FakeAttributionClient();
  client.scriptJudgment(decision, { cause: "memory", evidence: "followed the build notes", wrong_memory_entries: [definition] });

  commitTriage(b.db, at, [], await attributeObjections(b.db, { ...noRetrospectiveCalls, attributionClient: client }, b.objectTo(decision), () => at));

  expect(attributed(b.db, b.task.id)).toEqual([expect.objectContaining({ cause: "memory", wrong_memory_entries: [definition] })]);
});

it("初回: agent_definition は当時版の欄が null なら uncertain に倒れ、欄があれば agent_definition のまま載る", async () => {
  const resolved = await definitionBoard();
  const unresolved = objectedAfterReading();
  const client = new FakeAttributionClient();
  for (const decision of [resolved.decision, unresolved.decision]) client.scriptJudgment(decision, { cause: "agent_definition", evidence: "the body said to keep v1" });

  commitTriage(resolved.db, at, [], await attributeObjections(resolved.db, { ...resolved.deps, attributionClient: client }, resolved.sessionId, () => at));
  commitTriage(unresolved.db, at, [], await attributeObjections(unresolved.db, { ...noRetrospectiveCalls, attributionClient: client }, unresolved.sessionId, () => at));

  expect(attributed(resolved.db, resolved.task.id)).toEqual([expect.objectContaining({ cause: "agent_definition", evidence: "the body said to keep v1", wrong_memory_entries: null })]);
  expect(attributed(unresolved.db, unresolved.task.id)).toEqual([
    expect.objectContaining({
      cause: "uncertain",
      evidence: expect.stringContaining("agent_definition attribution rejected"),
      wrong_memory_entries: null,
      rejected_judgment: { cause: "agent_definition", evidence: "the body said to keep v1", wrong_memory_entries: null },
    }),
  ]);
});

it("agent_definition / workspace_document だけの異議群の commit では修理子だけが立ち、RCA も candidate の起草も無い", async () => {
  const b = await definitionBoard();
  const second = logDecision(b.db, b.task, "followed the README's deploy steps", "deckhand", at, "worker");
  raiseObjection(b.db, second, "the README is stale", at);
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause: "agent_definition", evidence: "the body said to keep v1" });
  client.scriptJudgment(second, { cause: "workspace_document", evidence: "the decision log cites README's deploy steps" });
  const drafter = new FakeBehaviorDraftClient();
  const deps = { ...b.deps, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") };

  commitTriage(b.db, at, [], await attributeObjections(b.db, deps, b.sessionId, () => at));
  refireRetrospectiveCalls(b.db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(attributed(b.db, b.task.id).map((p) => p.cause)).toEqual(["agent_definition", "workspace_document"]);
  expect(listChildren(b.db, b.task.id).map((c) => c.title)).toEqual(["repair: t"]);
  expect(drafter.calls).toEqual([]);
});

it("第2回の入力にも当時版と workspace の指示が組まれる(ADR 0326)", async () => {
  const b = await definitionBoard({ harness: "codex" });
  const instructions = "\n\n## Workspace instructions (AGENTS.md)\n\nKeep the fixtures.\n";
  recordPrompt(b.recordDir, b.task.id, b.spawned, DECKHAND_RECORD, "", "codex", instructions);
  const client = new FakeAttributionClient();
  const deps = { ...b.deps, attributionClient: client };
  commitTriage(b.db, at, [], await attributeObjections(b.db, deps, b.sessionId, () => at));
  for (const r of listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca ("))) settleReview(b.db, r, "auditor", at);

  refireRetrospectiveCalls(b.db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(client.calls.map((c) => [c.input.rca_findings !== undefined, c.input.agent_definition, c.input.workspace_instructions])).toEqual([
    [false, DECKHAND_THEN, instructions],
    [true, DECKHAND_THEN, instructions],
  ]);
});

it.each(["agent_definition", "workspace_document"] as const)("第2回: 初回 uncertain の異議群が %s と判定されると after_rca にそのまま載る", async (cause) => {
  const b = await definitionBoard();
  const client = new FakeAttributionClient();
  const deps = { ...b.deps, attributionClient: client };
  commitTriage(b.db, at, [], await attributeObjections(b.db, deps, b.sessionId, () => at));
  client.scriptJudgment(b.decision, { cause, evidence: "the RCA traced it" });
  for (const r of listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca ("))) settleReview(b.db, r, "auditor", at);

  refireRetrospectiveCalls(b.db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  expect(attributed(b.db, b.task.id).map((p) => [p.round, p.cause])).toEqual([
    ["initial", "uncertain"],
    ["after_rca", cause],
  ]);
});

// 従った skill の文面と scope(ADR 0325 / #2691)—— ドメイン層。異議の判事は帰責のたびに transcript をその時点まで読んで投影する

/** skill を呼ぶ session の盤面: `skills` の spawn 記録で spawn し、`entry` の行を書く。`transcript` は記録の器にその session の stream を書く。 */
async function skillBoard({
  skills = WORKER_SPAWNED.skills,
  entry,
  harness = WORKER_SPAWNED.harness,
}: { skills?: typeof WORKER_SPAWNED.skills; entry?: (b: ReturnType<typeof memoryBoard>) => number; harness?: typeof WORKER_SPAWNED.harness } = {}) {
  const recordDir = await tempDir("tidepool-records-");
  const b = memoryBoard();
  const spawned = appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { ...WORKER_SPAWNED, skills, harness } });
  const decision = entry?.(b) ?? b.decide("ran make deploy");
  const transcript = (lines: string[]) => writeFileSync(join(recordDir, `${b.task.id}.${spawned}.stream.jsonl`), lines.join("\n"));
  const unreadable = () => mkdirSync(join(recordDir, `${b.task.id}.${spawned}.stream.jsonl`)); // 読むと EISDIR
  const deps = { ...noRetrospectiveCalls, recordDir };
  const judged = async () => {
    const client = new FakeAttributionClient();
    await attributeObjections(b.db, { ...deps, attributionClient: client }, b.objectTo(decision), () => at);
    return client.calls.map((c) => c.input);
  };
  return { ...b, recordDir, spawned, decision, transcript, unreadable, deps, judged };
}

it("走行中の session の判断への異議でも、判断より前に従った skill が名前・位置・本文つきで届き、判断より後の呼び出しと書きかけの末尾の行は届かない(ADR 0325 決定3・5)", async () => {
  const b = await skillBoard();
  b.transcript([
    skillsInit(["deploy", "lint"]),
    ...skillCall(1, "deploy", "Run make deploy."),
    ...toolCall(2, "mcp__tidepool__log_decision", b.decision),
    ...skillCall(3, "lint", "Run make lint."),
    '{"type":"assistant","uuid":"a4","message":{"content":[{"type":"tool_u',
  ]);

  expect((await b.judged()).map((i) => followedRows(i.skills_followed))).toEqual([[{ name: "deploy", position: 0, text: "Run make deploy." }]]);
});

it("判断の位置が置けない session では、session の skill の呼び出しが全部 position null(位置不明)で届く(ADR 0325 決定3)", async () => {
  const b = await skillBoard();
  b.transcript([skillsInit(["deploy", "lint"]), ...skillCall(1, "deploy", "Run make deploy."), ...skillCall(2, "lint", "Run make lint.")]);

  expect((await b.judged()).map((i) => followedRows(i.skills_followed))).toEqual([
    [
      { name: "deploy", position: null, text: "Run make deploy." },
      { name: "lint", position: null, text: "Run make lint." },
    ],
  ]);
});

it("完了の行への異議には session の呼び出しが全部、記憶の書き込みの行への異議にはその書き込みより前の呼び出しが届く(ADR 0325 決定3)", async () => {
  const completion = await skillBoard({ entry: (b) => appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "worker", at, payload: { kind: "completion_reported", completion_report: "shipped", tree_context: null } }) });
  const write = await skillBoard({ entry: (b) => appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "worker", at, payload: { kind: "memory_written", line: "wrote nothing", created: [], invalidated: [] } }) });
  for (const b of [completion, write]) {
    b.transcript([skillsInit(["deploy", "lint"]), ...skillCall(1, "deploy", "Run make deploy."), ...toolCall(2, "mcp__tidepool__record_knowledge", b.decision), ...skillCall(3, "lint", "Run make lint.")]);
  }

  expect((await completion.judged()).map((i) => i.skills_followed?.map((s) => [s.name, s.position]))).toEqual([[["deploy", 0], ["lint", 2]]]);
  expect((await write.judged()).map((i) => i.skills_followed?.map((s) => [s.name, s.position]))).toEqual([[["deploy", 0]]]);
});

it.each<[string, string[], object]>([
  ["有限の許可", ["deploy", "dataviz"], { workspace: ["deploy"], host: ["dataviz"] }],
  ["*", ["deploy", "lint", "dataviz", "debug"], { workspace: ["deploy"], host: ["dataviz", "debug"] }],
  ["どちらの列にも無い名前を含む", ["deploy", "ext"], { workspace: ["deploy"], host: [] }],
])("skills は worker が見た集合と許可した集合(%s)の共通部分を、spawn 記録の workspace / host の2列で分ける(ADR 0335 決定3)", async (_shape, permitted, skills) => {
  const b = await skillBoard({ skills: { workspace: ["deploy", "lint"], host: ["dataviz", "debug"], permitted } });
  b.transcript([skillsInit(["deploy", "dataviz", "debug", "ext"])]);

  expect((await b.judged()).map((i) => i.skills)).toEqual([skills]);
});

/** 読むと EISDIR の transcript から入力を組めなかった失敗の reason(ADR 0336 決定4)。 */
const UNBUILT_EISDIR = expect.stringMatching(/^Input could not be built: .*EISDIR/);

it("transcript の読み出しが ENOENT 以外で落ちても commit の帰責は投げず、round initial の失敗 event を残す(ADR 0168 決定1)", async () => {
  const b = await skillBoard();
  b.unreadable();
  const client = new FakeAttributionClient();

  await expect(attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.objectTo(b.decision), () => at)).resolves.toEqual(new Map());

  expect(client.calls).toEqual([]);
  expect(listEvents(b.db, b.task.id).flatMap((e) => (e.payload.kind === "objection_attribution_failed" ? [[e.payload.round, e.payload.reason]] : []))).toEqual([
    ["initial", UNBUILT_EISDIR],
  ]);
});

/** 撃ち直しの sweep を +0h / +1h / +2h / +3h で撃つ。 */
const sweepHours = async (db: Db, deps: RetrospectiveCallDeps) => {
  for (const hour of [0, 1, 2, 3]) {
    refireRetrospectiveCalls(db, deps, () => new Date(at.getTime() + hour * HOUR));
    await new Promise((resolve) => setImmediate(resolve));
  }
};

it("第2回の入力の transcript が ENOENT 以外で読めないと、判事を撃たず Input could not be built の失敗 event を1時間おきに3回残し、打ち切りの行に出る(ADR 0336 決定1・4)", async () => {
  const b = await skillBoard();
  const client = new FakeAttributionClient();
  const deps = { ...b.deps, attributionClient: client };
  commitTriage(b.db, at, [], await attributeObjections(b.db, deps, b.objectTo(b.decision), () => at));
  b.unreadable();
  for (const r of listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca ("))) settleReview(b.db, r, "auditor", at);

  await sweepHours(b.db, deps);

  expect(client.calls).toHaveLength(1); // 初回だけ
  const bundle = listEvents(b.db, b.task.id).find((e) => e.kind === "objection_raised")!.id; // 異議群の名前は最初の異議
  const failed = listEvents(b.db, b.task.id).flatMap((e) => (e.payload.kind === "objection_attribution_failed" ? [[e.payload.round, e.payload.reason]] : []));
  expect(failed).toEqual(Array(3).fill(["after_rca", UNBUILT_EISDIR]));
  expect(listHaltedRefires(b.db)).toEqual([
    expect.objectContaining({ refire: "second_round", target: bundle, last_failure: { reason: UNBUILT_EISDIR, at: new Date(at.getTime() + 2 * HOUR).toISOString() } }),
  ]);
});

it("異議の帰責からの起草の入力の transcript が ENOENT 以外で読めないと、起草 client を撃たず Input could not be built の失敗 event を1時間おきに3回残し、打ち切りの行に出る(ADR 0336 決定1・4)", async () => {
  const b = await skillBoard();
  const client = new FakeAttributionClient();
  client.scriptJudgment(b.decision, { cause: "preference", evidence: "taste" });
  commitTriage(b.db, at, [], await attributeObjections(b.db, { ...b.deps, attributionClient: client }, b.objectTo(b.decision), () => at));
  const [judged] = listEvents(b.db, b.task.id).filter((e) => e.kind === "objection_attributed");
  b.unreadable();
  const drafter = new FakeBehaviorDraftClient();

  await sweepHours(b.db, { ...b.deps, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") });

  expect(drafter.calls).toEqual([]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.kind === "memory_draft_failed").map((e) => e.payload)).toEqual(
    Array(3).fill({ kind: "memory_draft_failed", log_entry_id: b.decision, round: "initial", attribution_event_id: judged!.id, reason: UNBUILT_EISDIR }),
  );
  expect(listHaltedRefires(b.db)).toEqual([
    expect.objectContaining({ refire: "draft", target: judged!.id, last_failure: { reason: UNBUILT_EISDIR, at: new Date(at.getTime() + 2 * HOUR).toISOString() } }),
  ]);
});

it("Codex の session への異議でも skills は非 null で spawn 記録の2列に分かれ、従った skill の本文は worker が SKILL.md を読んだ行の出力(ADR 0337 決定4)", async () => {
  const deploy = "/w/.agents/skills/deploy/SKILL.md";
  const b = await skillBoard({
    harness: "codex",
    skills: { workspace: ["deploy"], host: ["skill-creator"], permitted: ["deploy", "skill-creator"], paths: { deploy, "skill-creator": "/c/skills/.system/skill-creator/SKILL.md" } },
    entry: (b) => appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "worker", at, payload: { kind: "completion_reported", completion_report: "shipped", tree_context: null } }),
  });
  b.transcript([
    JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: `/bin/bash -lc 'cat ${deploy}'`, aggregated_output: "Run make deploy.", exit_code: 0, status: "completed" } }),
  ]);

  expect((await b.judged()).map((i) => [i.skills, followedRows(i.skills_followed)])).toEqual([
    [{ workspace: ["deploy"], host: ["skill-creator"] }, [{ name: "deploy", position: 0, text: "Run make deploy." }]],
  ]);
});

it("transcript の無い session への異議は skills と skills_followed が null のまま撃たれる(ADR 0325 決定2・5 / ADR 0166 決定2)", async () => {
  const b = await skillBoard();

  expect((await b.judged()).map((i) => [i.skills, i.skills_followed])).toEqual([[null, null]]);
});

it("第2回の帰責と Behavior candidate の起草の入力も、初回と同じ skill の欄を持つ(ADR 0325 決定3)", async () => {
  const b = await skillBoard({ skills: { workspace: [], host: ["deploy"], permitted: ["deploy"] } });
  b.transcript([skillsInit(["deploy"]), ...skillCall(1, "deploy", "Run make deploy."), ...toolCall(2, "mcp__tidepool__log_decision", b.decision)]);
  const client = new FakeAttributionClient();
  const drafter = new FakeBehaviorDraftClient();
  const deps = { ...b.deps, attributionClient: client, behaviorDraftClient: drafter, workspace: declared("charts") };
  commitTriage(b.db, at, [], await attributeObjections(b.db, deps, b.objectTo(b.decision), () => at));
  client.scriptJudgment(b.decision, { cause: "capability", evidence: "misread the deploy skill" });
  for (const r of listChildren(b.db, b.task.id).filter((c) => c.title.startsWith("rca ("))) settleReview(b.db, r, "auditor", at);

  refireRetrospectiveCalls(b.db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));
  refireRetrospectiveCalls(b.db, deps, () => at);
  await new Promise((resolve) => setImmediate(resolve));

  const fields = { skills: { workspace: [], host: ["deploy"] }, skills_followed: [{ name: "deploy", position: 0, text: "Run make deploy." }] };
  expect([...client.calls, ...drafter.calls].map((c) => [c.input.rca_findings !== undefined, { skills: c.input.skills, skills_followed: followedRows(c.input.skills_followed) }])).toEqual([
    [false, fields],
    [true, fields],
    [true, fields],
  ]);
});
