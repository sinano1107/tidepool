import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { BoardCallUsageError, listBoardCalls } from "../src/board-call-usage.js";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { quarantineContainment } from "../src/containment.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents, listEventsOfKinds } from "../src/events.js";
import { GhProcessError } from "../src/github.js";
import {
  cancelThroughHumanDoor,
  completeThroughHumanDoor,
  decomposeThroughHumanDoor,
  editThroughHumanDoor,
  quarantineChecks,
  registerThroughHumanDoor,
  submitAnswer,
} from "../src/human-verbs.js";
import { conflictedPrRoute, createLanding, type LandingDeps, registerPrPromotionFailureQuestion, taskIdsAwaitingLanding } from "../src/landing.js";
import { quarantineAgent } from "../src/quarantine.js";
import {
  approvalAnnotation,
  cancelTaskDirectly,
  derivedWorkspace,
  fillEmptyWorkspace,
  getTask,
  listBoard,
  listChildren,
  pickupTask,
  presentTask,
  QuestionClosedError,
  type RegisterTaskInput,
  recordPrOpened,
  registerFailureQuestion,
  registerResolver,
  registerTask,
  settleQuestionAsObserved,
  type Task,
} from "../src/tasks.js";
import { sessionInTeardown } from "../src/teardown.js";
import { commitTriage, raiseObjection, startTriage } from "../src/triage.js";
import type { StopSession } from "../src/watchdog.js";
import { quarantineWorkspace, stampTaskRecord, UnknownWorkspaceError, type WorkspaceConfig } from "../src/workspace.js";
import { afterCiRead, awaitWindow, BOARD_CALL_USAGE, boardCallStream, FakeClock, FakeDraftClient, FakeGitHubClient, fakeHead, heldInPrepareMerge, holdAfterMerge, unusedLanding } from "./fakes.js";
import { answerQuestionViaWebui, blockingRootTree, completeOnTaskBranch, decomposeTaskViaWorker, defaultingTo, failEventInsert, git, HUMAN_WEBUI, HUMAN_WORK_COMPLETION, humanDecomposeTaskViaWebui, initWorkspaceCheckout, queuedForAutoMerge, recordTaskBranchCreated, } from "./harness.js";

const NOW = new Date("2026-08-06T00:00:00.000Z");
/** 回答の検査が書く記録の時刻 —— 盤面のほかの記録と同じ NOW。 */
const boardClock = new FakeClock();
await boardClock.advance(NOW.getTime());

let db: Db;
// merge 回答は積み残しを workspace の git で読む —— 読めない path は比べられず拒まれる(ADR 0242 決定3)ので、本物の checkout
let PRODUCT: WorkspaceConfig;
beforeAll(async () => {
  const path = await mkdtemp(join(tmpdir(), "tidepool-human-verbs-product-"));
  PRODUCT = await initWorkspaceCheckout(path, "product");
  return () => rm(path, { recursive: true, force: true });
});
afterEach(() => {
  db?.close();
  vi.restoreAllMocks();
});

function onlyQuestion(db: Db): Task {
  const questions = listBoard(db).filter((task) => task.type === "question");
  if (questions.length !== 1) {
    throw new Error(`expected one question, found ${questions.length}`);
  }
  const question = getTask(db, questions[0]!.id);
  if (!question) throw new Error("question disappeared from the board");
  return question;
}

it("人間の登録 door は通常タスクを登録して返す", async () => {
  db = openDb(":memory:");

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {} },
    {
      type: "work",
      title: "ship the feature",
      purpose: "deliver the requested change",
      completion_criteria: "the change is available",
    },
    () => NOW,
    "webui",
  );

  expect(result).toMatchObject({
    ok: true,
    task: {
      type: "work",
      title: "ship the feature",
      status: "todo",
    },
  });
});

it.each(["memory_repair", "routing_repair"] as const)("人間の登録 door は %s を root としても子としても type で拒み、何も登録しない —— 立てるのは異議の束ねだけ(ADR 0272 決定2 / ADR 0279 決定4)", async (type) => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);

  for (const parent_id of [undefined, parent.id]) {
    const result = await registerThroughHumanDoor(
      { db, pollNow: () => {} },
      { type, title: "repair memory", purpose: "p", completion_criteria: "c", parent_id, decompose_reason: "split" },
      () => NOW,
      "webui",
    );
    expect(result).toEqual({ ok: false, failure: { kind: "invalid", error: "a human can register only work, review or interview tasks" } });
  }
  expect(listBoard(db).map((task) => task.id)).toEqual([parent.id]);
});

it("人間の登録 door は未知の assignee を GateFailure として返す", async () => {
  db = openDb(":memory:");

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {}, agentRegistered: (name) => name === "deckhand" },
    {
      type: "work",
      title: "delegate the work",
      purpose: "use the right specialist",
      completion_criteria: "the specialist finishes",
      assignee: "not-a-real-agent",
    },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: { kind: "invalid", error: "unknown agent: not-a-real-agent" },
  });
  expect(listBoard(db)).toEqual([]);
});

// ADR 0228 決定1: 組み込みは review 専用。判定は名前ではなく解決の結果を見る —— shadow している間、
// その名前は registry の普通の agent で work も受ける。人間の登録・子の登録・Edit は同じ1つの門を通る。
const BUILT_IN_FUGU = { agentRegistered: () => true, resolvesToBuiltIn: (name: string): boolean => name === "fugu" };
const SHADOWED_FUGU = { agentRegistered: () => true, resolvesToBuiltIn: () => false };
const BUILT_IN_REFUSAL = "agent fugu is the built-in agent, which runs only reviews, Interviews, memory repairs and routing repairs";

function registerFor(lookup: typeof BUILT_IN_FUGU, type: "work" | "review", parentId?: string) {
  return registerThroughHumanDoor(
    { db, pollNow: () => {}, ...lookup },
    { type, title: "t", purpose: "p", completion_criteria: "c", assignee: "fugu", parent_id: parentId, decompose_reason: "split" },
    () => NOW,
    "webui",
  );
}

it("人間の登録 door は組み込みに解決される assignee の work を拒み、review は通す", async () => {
  db = openDb(":memory:");

  expect(await registerFor(BUILT_IN_FUGU, "work")).toEqual({ ok: false, failure: { kind: "invalid", error: BUILT_IN_REFUSAL } });
  expect(listBoard(db)).toEqual([]);
  expect(await registerFor(BUILT_IN_FUGU, "review")).toMatchObject({ ok: true });
});

it("人間の子の登録は組み込みに解決される assignee を拒む", async () => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);

  expect(await registerFor(BUILT_IN_FUGU, "work", parent.id)).toEqual({ ok: false, failure: { kind: "invalid", error: BUILT_IN_REFUSAL } });
});

it("人間の Edit は work の assignee を組み込みに解決される名前へ付け替えるのを拒み、review の付け替えは通す", () => {
  db = openDb(":memory:");
  const work = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const review = registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const edit = (task: Task) => editThroughHumanDoor({ db, pollNow: () => {}, ...BUILT_IN_FUGU }, task.id, { assignee: "fugu" }, () => NOW, "webui");

  expect(edit(work)).toEqual({ ok: false, failure: { kind: "domain_error", error: BUILT_IN_REFUSAL } });
  expect(edit(review)).toMatchObject({ ok: true, value: { assignee: "fugu" } });
});

it("shadow している間は、その名前の work の登録・子の登録・Edit が通る", async () => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);

  expect(await registerFor(SHADOWED_FUGU, "work")).toMatchObject({ ok: true, task: { assignee: "fugu" } });
  expect(await registerFor(SHADOWED_FUGU, "work", parent.id)).toMatchObject({ ok: true, task: { assignee: "fugu" } });
  expect(
    editThroughHumanDoor({ db, pollNow: () => {}, ...SHADOWED_FUGU }, parent.id, { assignee: "fugu" }, () => NOW, "webui"),
  ).toMatchObject({ ok: true, value: { assignee: "fugu" } });
});

it("人間の登録 door は未知の workspace を GateFailure として返す", async () => {
  db = openDb(":memory:");

  const result = await registerThroughHumanDoor(
    {
      db,
      pollNow: () => {},
      resolveWorkspace: defaultingTo({ name: "product", path: "/workspaces/product" }),
    },
    {
      type: "work",
      title: "ship the feature",
      purpose: "deliver the requested change",
      completion_criteria: "the change is available",
      workspace: "not-a-real-workspace",
    },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: { kind: "invalid", error: "unknown workspace: not-a-real-workspace" },
  });
  expect(listBoard(db)).toEqual([]);
});

it("人間の登録 door は workspace を assignee より先に検査する", async () => {
  db = openDb(":memory:");

  const result = await registerThroughHumanDoor(
    {
      db,
      pollNow: () => {},
      agentRegistered: () => false,
      resolveWorkspace: (name) => {
        throw new UnknownWorkspaceError(name ?? "default");
      },
    },
    {
      type: "work",
      title: "invalid registration",
      purpose: "preserve gate ordering",
      completion_criteria: "the first failure is unchanged",
      workspace: "unknown-workspace",
      assignee: "unknown-agent",
    },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: { kind: "invalid", error: "unknown workspace: unknown-workspace" },
  });
});

it("人間の登録 door は issue-backed task の生存を確認してから登録する", async () => {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(189, {
    title: "extract the registration gate",
    body: "keep behavior unchanged",
    comments: [],
  });

  const result = await registerThroughHumanDoor(
    {
      db,
      pollNow: () => {},
      github,
      workspace: { name: "tidepool", path: "/workspaces/tidepool", repo: "acme/tidepool" },
    },
    { type: "work", github_issue_number: 189, workspace: "tidepool" },
    () => NOW,
    "webui",
  );

  expect({ result, issueFetches: github.issueFetches }).toMatchObject({
    result: { ok: true, task: { github_issue_number: 189, workspace: "tidepool" } },
    issueFetches: [{ path: "/workspaces/tidepool", number: 189 }],
  });
});

it("人間の登録 door は外部検査後の時刻で task を登録する", async () => {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(189, { title: "issue", body: "body", comments: [] });
  const afterInspection = new Date(NOW.getTime() + 60_000);
  let currentNow = NOW;
  const getIssue = github.getIssue.bind(github);
  github.getIssue = async (ref) => {
    currentNow = afterInspection;
    return getIssue(ref);
  };

  const result = await registerThroughHumanDoor(
    {
      db,
      pollNow: () => {},
      github,
      workspace: { name: "tidepool", path: "/workspaces/tidepool", repo: "acme/tidepool" },
    },
    { type: "work", github_issue_number: 189, workspace: "tidepool" },
    () => currentNow,
    "webui",
  );

  expect(result).toMatchObject({
    ok: true,
    task: { created_at: afterInspection.toISOString() },
  });
});

it("人間の登録 door は一時的な issue 取得失敗を retryable な GateFailure として返す", async () => {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssueFailure(new Error("network is down"));

  const result = await registerThroughHumanDoor(
    {
      db,
      pollNow: () => {},
      github,
      workspace: { name: "tidepool", path: "/workspaces/tidepool", repo: "acme/tidepool" },
    },
    { type: "work", github_issue_number: 189, workspace: "tidepool" },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: { kind: "issue_unavailable", error: "could not fetch the referenced issue" },
  });
  expect(listBoard(db)).toEqual([]);
});

it("人間の登録 door は LLM 検査の不合格をサジェスト付き GateFailure として返す", async () => {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(189, {
    title: "ambiguous note",
    body: "do something",
    comments: [],
  });
  const draftClient = new FakeDraftClient();
  draftClient.scriptInspection({
    ok: false,
    missing: "completion criteria cannot be derived",
    suggested_comment: "## Completion criteria\n- the registration gate is shared",
  });

  const result = await registerThroughHumanDoor(
    {
      db,
      pollNow: () => {},
      github,
      draftClient,
      workspace: { name: "tidepool", path: "/workspaces/tidepool", repo: "acme/tidepool" },
    },
    { type: "work", github_issue_number: 189, workspace: "tidepool" },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: {
      kind: "issue_rejected",
      error: "the referenced issue fails the registration gate",
      missing: "completion criteria cannot be derived",
      suggested_comment: "## Completion criteria\n- the registration gate is shared",
    },
  });
  expect(listBoard(db)).toEqual([]);
});

it("人間の登録 door は envelope の完全な LLM 診断をログに残し、切り詰めて返す(issue #306)", async () => {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(189, { title: "issue", body: "body", comments: [] });
  const fullError = `Failed to authenticate: ${"x".repeat(220)}`;
  const draftClient = new ClaudeDraftClient({
    now: () => new Date(),
    db,
    exec: async () => boardCallStream({ is_error: true, result: fullError }),
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  const result = await registerThroughHumanDoor(
    {
      db,
      pollNow: () => {},
      github,
      draftClient,
      workspace: { name: "tidepool", path: "/workspaces/tidepool", repo: "acme/tidepool" },
    },
    { type: "work", github_issue_number: 189, workspace: "tidepool" },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: {
      kind: "inspection_unavailable",
      error: `${fullError.slice(0, 200)}… See server logs for full details.`,
    },
  });
  expect(warn).toHaveBeenCalledWith("[issue inspection] LLM inspection failed", fullError);
  expect(listBoard(db)).toEqual([]);
});

it("人間の登録 door は exec が投げた完全な LLM 診断もログに残し、切り詰めて返す(issue #306)", async () => {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(189, { title: "issue", body: "body", comments: [] });
  const fullError = "Failed to authenticate: OAuth session expired and could not be refreshed";
  const draftClient = new ClaudeDraftClient({ now: () => new Date(), db, exec: async () => { throw new Error(fullError); } });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {}, github, draftClient, workspace: { name: "tidepool", path: "/workspaces/tidepool", repo: "acme/tidepool" } },
    { type: "work", github_issue_number: 189, workspace: "tidepool" },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: { kind: "inspection_unavailable", error: `${fullError} See server logs for full details.` },
  });
  expect(warn).toHaveBeenCalledWith("[issue inspection] LLM inspection failed", fullError);
});

/** issue 189 を検査して登録する人間の登録 door(`draftClient` が検査の Board call)。 */
async function registerIssueThroughDoor(draftClient: FakeDraftClient) {
  db = openDb(":memory:");
  const github = new FakeGitHubClient();
  github.scriptIssue(189, { title: "issue", body: "body", comments: [] });
  return registerThroughHumanDoor(
    { db, pollNow: () => {}, github, draftClient, workspace: { name: "tidepool", path: "/workspaces/tidepool", repo: "acme/tidepool" } },
    { type: "work", github_issue_number: 189, workspace: "tidepool" },
    () => NOW,
    "webui",
  );
}

it("人間の登録 door の issue 検査は、撃った行で issue_inspection の行を1つ残す(ADR 0299 決定1)", async () => {
  const draftClient = new FakeDraftClient();

  expect(await registerIssueThroughDoor(draftClient)).toMatchObject({ ok: true });

  expect(listBoardCalls(db)).toEqual([
    { use: "issue_inspection", ...draftClient.setting, fragments: null, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, createdAt: NOW.toISOString() },
  ]);
});

it("usage を報告して失敗した issue 検査も issue_inspection の行を残し、登録は今どおり inspection_unavailable で返る(ADR 0299 決定3)", async () => {
  const draftClient = new FakeDraftClient();
  draftClient.scriptInspectionFailure(new BoardCallUsageError("answer did not match the schema", draftClient.setting, BOARD_CALL_USAGE));
  vi.spyOn(console, "warn").mockImplementation(() => {});

  const result = await registerIssueThroughDoor(draftClient);

  expect(result).toEqual({
    ok: false,
    failure: { kind: "inspection_unavailable", error: "answer did not match the schema See server logs for full details." },
  });
  expect(listBoardCalls(db)).toEqual([
    { use: "issue_inspection", ...draftClient.setting, fragments: null, model_swaps: [], refusals: [], usage: BOARD_CALL_USAGE, createdAt: NOW.toISOString() },
  ]);
});

it("人間の登録 door は work child を人間 decompose として登録する", async () => {
  db = openDb(":memory:");
  const parent = registerTask(
    db,
    {
      type: "work",
      title: "parent work",
      purpose: "deliver the whole change",
      completion_criteria: "all slices are integrated",
    },
    NOW,
    ...HUMAN_WEBUI,
  );

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {} },
    {
      type: "work",
      title: "child work",
      purpose: "extract the registration gate",
      completion_criteria: "the shared door is covered",
      parent_id: parent.id,
      decompose_reason: "split out the shared application seam",
    },
    () => NOW,
    "webui",
  );

  expect(result).toMatchObject({
    ok: true,
    task: {
      title: "child work",
      parent_id: parent.id,
      based_on_decision: expect.any(Number),
    },
  });
  expect(listBoard(db).find((task) => task.id === parent.id)?.status).toBe("blocked");
});

it("人間の登録 door は存在しない decompose 親を not_found として返す", async () => {
  db = openDb(":memory:");

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {} },
    {
      type: "work",
      title: "orphan child",
      purpose: "split the work",
      completion_criteria: "the slice is complete",
      parent_id: "no-such-task",
      decompose_reason: "split the missing parent",
    },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: { kind: "not_found", error: "parent task not found" },
  });
});

it("人間の登録 door は decompose reason を parent の存在より先に検査する", async () => {
  db = openDb(":memory:");

  const result = await registerThroughHumanDoor(
    { db, pollNow: () => {} },
    {
      type: "work",
      title: "orphan child",
      purpose: "split the work",
      completion_criteria: "the slice is complete",
      parent_id: "no-such-task",
    },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({
    ok: false,
    failure: { kind: "invalid", error: "a decomposition requires a reason" },
  });
});

it.each([
  { fixed: "pickup", workspace: "tidepool", child: true },
  { fixed: "branch", workspace: "tidepool", child: true },
  { fixed: "none", workspace: "tidepool", child: false },
  { fixed: "pickup", workspace: "registry", child: false },
  { fixed: "branch", workspace: "registry", child: false },
  { fixed: "pickup", workspace: "tidepool", child: false, historicalParentWorkspace: "registry" },
])("registers an issue-backed task into the tree only when $fixed fixes a matching workspace ($workspace, historical parent workspace $historicalParentWorkspace)", async ({ fixed, workspace, child, historicalParentWorkspace }) => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, NOW, ...HUMAN_WEBUI);
  const parent = registerTask(db, { type: "work", title: "part of the plan", purpose: "p", completion_criteria: "c", parent_id: root.id }, NOW, ...HUMAN_WEBUI);
  if (historicalParentWorkspace) fillEmptyWorkspace(db, parent.id, historicalParentWorkspace);
  if (fixed === "pickup") pickupTask(db, root, "deckhand", NOW);
  if (fixed === "branch") recordTaskBranchCreated(db, root.id, undefined, "tidepool");
  const issue = { type: "work" as const, parent_id: parent.id, decompose_reason: "split the issue-backed task", github_issue_number: 189, workspace };
  const deps = { db, pollNow: () => {} };

  const result = await registerThroughHumanDoor(deps, issue, () => NOW, "webui");

  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.failure.error);
  const task = getTask(db, result.task.id)!;
  const decision = listEvents(db, parent.id).find(({ kind }) => kind === "decision_logged")!;
  expect(decision.payload).toMatchObject({ line: "split the issue-backed task" });
  expect(task).toMatchObject({
    github_issue_number: 189,
    title: "#189",
    parent_id: child ? parent.id : null,
    based_on_decision: child ? decision.id : null,
    origin_task_id: child ? null : parent.id,
    origin_decision: child ? null : decision.id,
    workspace: child ? null : workspace,
  });
  expect(derivedWorkspace(db, task)).toBe(workspace);
  expect(await registerThroughHumanDoor(deps, { type: "work", github_issue_number: 189, workspace }, () => NOW, "webui"))
    .toMatchObject({ ok: false, failure: { kind: "invalid", error: expect.stringContaining("already referenced") } });
});

it.each(["reef", "registry"])("requires a human decomposition reason when placing an issue from a parent into %s", async (workspace) => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "reef" }, NOW, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, root.id, undefined, "reef");
  const issue = { type: "work" as const, parent_id: root.id, github_issue_number: 189, workspace };
  const deps = { db, pollNow: () => {} };

  expect(await registerThroughHumanDoor(deps, issue, () => NOW, "webui"))
    .toEqual({ ok: false, failure: { kind: "invalid", error: "a decomposition requires a reason" } });
  expect(listEvents(db, root.id).some(({ kind }) => kind === "decision_logged")).toBe(false);
  expect(await registerThroughHumanDoor(deps, { ...issue, parent_id: undefined }, () => NOW, "webui"))
    .toMatchObject({ ok: true, task: { type: "work", parent_id: null, github_issue_number: 189 } });
});

it.each(["approve", "reject"])("reserves a risky issue-backed child until the answer (%s)", async (answer) => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "reef" }, NOW, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, root.id, undefined, "reef");
  const issue = {
    type: "work" as const, parent_id: root.id, decompose_reason: "separate the risky change",
    github_issue_number: 189, workspace: "reef", risk_flag: true,
  };
  const deps = { db, pollNow: () => {} };
  const register = () => registerThroughHumanDoor(deps, issue, () => NOW, "webui");

  const result = await register();

  expect(result).toMatchObject({ ok: true, task: { type: "question", parent_id: root.id } });
  const approval = onlyQuestion(db);
  expect(approvalAnnotation(db, approval)).toEqual({ raises_parent_risk: true });
  expect(listChildren(db, root.id).map(({ type }) => type)).toEqual(["question"]);
  expect(getTask(db, root.id)?.risk_flag).toBe(0);
  expect(await register()).toMatchObject({ ok: false, failure: { kind: "invalid", error: expect.stringContaining("already referenced") } });

  answerQuestionViaWebui(db, approval, [answer], NOW, { comment: "risk reviewed" });

  const child = listChildren(db, root.id).find((task) => task.type === "work");
  if (answer === "reject") {
    expect(child).toBeUndefined();
    expect(getTask(db, root.id)?.risk_flag).toBe(0);
    expect(await register()).toMatchObject({ ok: true, task: { type: "question" } });
    return;
  }
  expect(child).toMatchObject({
    type: "work", github_issue_number: 189, title: "#189", parent_id: root.id,
    workspace: null, origin_task_id: null, based_on_decision: approval.based_on_decision, risk_flag: 1,
  });
  expect(derivedWorkspace(db, child!)).toBe("reef");
  expect(getTask(db, root.id)?.risk_flag).toBe(1);
  expect(listEvents(db, root.id).filter(({ kind }) => kind === "risk_flag_raised"))
    .toMatchObject([{ payload: { origin_question_id: approval.id } }]);
});

// ADR 0459 決定1: 一般則 —— issue の子もレビューを通り抜けて、レビュー対象の work を実行した人間を写す
it("defaults an issue-backed repair under a human completion review to the human", async () => {
  db = openDb(":memory:");
  const root = registerTask(db, {
    type: "work", title: "human work", purpose: "p", completion_criteria: "c", assignee: "human", workspace: "reef",
  }, NOW, ...HUMAN_WEBUI);
  recordTaskBranchCreated(db, root.id, undefined, "reef");
  completeOnTaskBranch(db, root, "human", NOW, HUMAN_WORK_COMPLETION, "webui");
  const [review] = listChildren(db, root.id);
  const deps = { db, pollNow: () => {} };

  const matching = await registerThroughHumanDoor(deps, {
    type: "work", parent_id: review!.id, decompose_reason: "repair the original work",
    github_issue_number: 189, workspace: "reef",
  }, () => NOW, "webui");
  const separate = await registerThroughHumanDoor(deps, {
    type: "work", parent_id: review!.id, decompose_reason: "fix the registry separately",
    github_issue_number: 189, workspace: "registry", risk_flag: true,
  }, () => NOW, "webui");

  expect(matching).toMatchObject({ ok: true, task: { type: "work", parent_id: review!.id, raw_assignee: "human" } });
  expect(separate).toMatchObject({
    ok: true, task: { type: "work", parent_id: null, origin_task_id: review!.id, raw_assignee: null, risk_flag: 1 },
  });
  expect(getTask(db, review!.id)?.risk_flag).toBe(0);
});

// ADR 0384 決定1・3: 子は workspace を入力に持たない —— 親と同じ名前でも拒み、別の workspace に置くなら親の「別の workspace に置く」を使う
it("人間の分解と人間の登録 door は、親と同じ名前でも分解の子の workspace を拒み、子を登録しない", async () => {
  db = openDb(":memory:");
  const parent = registerTask(
    db,
    { type: "work", title: "parent work", purpose: "deliver the whole change", completion_criteria: "all slices are integrated", workspace: "reef" },
    NOW,
    ...HUMAN_WEBUI,
  );
  const child = { title: "child work", purpose: "one slice", completion_criteria: "the slice is done", workspace: "reef" };

  const decomposed = decomposeThroughHumanDoor({ db, pollNow: () => {} }, parent.id, { reason: "split", children: [child] }, () => NOW, "webui");
  const registered = await registerThroughHumanDoor(
    { db, pollNow: () => {} },
    { type: "work", ...child, parent_id: parent.id, decompose_reason: "split" },
    () => NOW,
    "webui",
  );

  expect({ decomposed, registered }).toEqual({
    decomposed: { ok: false, failure: { kind: "domain_error", error: expect.stringMatching(/use "place in another workspace" on the parent/) } },
    registered: { ok: false, failure: { kind: "invalid", error: expect.stringMatching(/use "place in another workspace" on the parent/) } },
  });
  expect(listBoard(db).filter((task) => task.parent_id === parent.id)).toEqual([]);
});

// workspace を変えられない task(子・issue-backed)には、registry の検査より先に domain の拒否を返す —— 名前を直しても通らないので
it("人間の Edit door は、子の workspace を registry に無い名前へ変える Edit にも、unknown workspace でなく子の拒否を返す", () => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c", workspace: "reef" }, NOW, ...HUMAN_WEBUI);
  const child = registerTask(db, { type: "work", title: "child", purpose: "p", completion_criteria: "c", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);

  const result = editThroughHumanDoor(
    { db, pollNow: () => {}, resolveWorkspace: defaultingTo({ name: "reef", path: "/workspaces/reef" }) },
    child.id,
    { workspace: "not-a-real-workspace" },
    () => NOW,
    "webui",
  );

  expect(result).toEqual({ ok: false, failure: { kind: "domain_error", error: expect.stringMatching(/use "place in another workspace" on the parent/) } });
});

it("PR promotion の retry が失敗したら question を未決着のまま残す", async () => {
  db = openDb(":memory:");
  const completedTask = registerTask(
    db,
    {
      type: "work",
      title: "ship the feature",
      purpose: "deliver the requested change",
      completion_criteria: "the change is available as a PR",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  registerPrPromotionFailureQuestion(db, completedTask, "token expired", NOW);
  const question = onlyQuestion(db);
  let error: unknown;

  try {
    await submitAnswer(
      {
        db,
        pollNow: () => {},
        landing: {
          ...unusedLanding,
          async converge() {
            return [{ taskId: completedTask.id, verdict: { kind: "failed", reason: "promotion_failed", error: "retry failed" } }];
          },
        },
      },
      question,
      ["retry"],
      undefined,
      () => NOW,
      "webui",
    );
  } catch (caught) {
    error = caught;
  }

  const unchanged = onlyQuestion(db);
  expect({ error: String(error), status: unchanged.status, answer: unchanged.question_answer }).toEqual({
    error: "Error: retry failed",
    status: "todo",
    answer: null,
  });
});

// ADR 0288 決定1・4: retry の収束を待つ間に、走っていた収束の回が着地させて question を観測で閉じる
it("PR 昇格の retry の収束の await の間に観測で閉じた question は、回答を残さず観測で閉じた印を返す", async () => {
  db = openDb(":memory:");
  const completedTask = registerTask(db, { type: "work", title: "ship", purpose: "deliver", completion_criteria: "a PR" }, NOW, ...HUMAN_WEBUI);
  registerPrPromotionFailureQuestion(db, completedTask, "token expired", NOW);
  const question = onlyQuestion(db);
  const gate = awaitWindow();
  const landing = {
    ...unusedLanding,
    async converge() {
      await gate.hold();
      return [{ taskId: completedTask.id, verdict: { kind: "landed" as const, form: "pull_request_opened" as const, prNumber: 7 } }];
    },
  };
  const first = submitAnswer({ db, pollNow: () => {}, landing }, question, ["retry"], undefined, () => NOW, "webui");
  await gate.entered;
  settleQuestionAsObserved(db, question.id, { kind: "pr_promotion_observed" }, NOW);
  gate.open();

  await expect(first).resolves.toMatchObject({ status: "done", settled_by_observation: "pr_promotion_observed" });
  expect(listEvents(db, question.id).map((event) => event.kind)).not.toContain("question_answered");
});

it("PR promotion の abandon を decision log に残す", async () => {
  db = openDb(":memory:");
  const completedTask = registerTask(
    db,
    {
      type: "work",
      title: "ship the feature",
      purpose: "deliver the requested change",
      completion_criteria: "the change is available as a PR",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  registerPrPromotionFailureQuestion(db, completedTask, "token expired", NOW);
  const question = onlyQuestion(db);

  const answered = await submitAnswer(
    { db, pollNow: () => {}, landing: unusedLanding },
    question,
    ["abandon promotion"],
    undefined,
    () => NOW,
    "webui",
  );
  const decision = listEvents(db, question.id).find((event) => event.kind === "decision_logged");

  expect({ status: answered.status, decision: decision?.payload }).toEqual({
    status: "done",
    decision: {
      kind: "decision_logged",
      line: `PR promotion abandoned for task ${completedTask.id} — this content stays on its task branch; a change from the content this question asked about asks again`,
    },
  });
});

it("PR promotion の abandon は判断ログが書けなければ回答ごと巻き戻る(ADR 0405 決定2)", async () => {
  db = openDb(":memory:");
  const completedTask = registerTask(
    db,
    { type: "work", title: "ship the feature", purpose: "deliver the requested change", completion_criteria: "the change is available as a PR" },
    NOW,
    ...HUMAN_WEBUI,
  );
  registerPrPromotionFailureQuestion(db, completedTask, "token expired", NOW);
  const question = onlyQuestion(db);
  failEventInsert(db, "decision_logged");

  await expect(
    submitAnswer({ db, pollNow: () => {}, landing: unusedLanding }, question, ["abandon promotion"], undefined, () => NOW, "webui"),
  ).rejects.toThrow("decision_logged write failed");

  expect({
    status: getTask(db, question.id)?.status,
    declined: listEvents(db, completedTask.id).some((event) => event.kind === "landing_declined"),
  }).toEqual({ status: "todo", declined: false });
});

it("merge 回答は question の workspace で live CI を確認してから実 merge する", async () => {
  db = openDb(":memory:");
  const work = registerTask(
    db,
    {
      type: "work",
      title: "ship the feature",
      purpose: "deliver the requested change",
      completion_criteria: "the change is merged",
      workspace: "product",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  stampTaskRecord(db, work.id, PRODUCT);
  const head = git(PRODUCT.path, "rev-parse", "HEAD");
  recordPrOpened(db, work, 42, head, NOW, { merge: "escalate" }, undefined);
  const question = onlyQuestion(db);
  const github = new FakeGitHubClient();
  github.scriptHead(42, head);
  const afterCi = new Date(NOW.getTime() + 60_000);
  let currentNow = NOW;
  const callOrder: string[] = [];
  const readPullRequest = github.readPullRequest.bind(github);
  const prepareMerge = github.prepareMerge.bind(github);
  github.readPullRequest = async (ref) => {
    callOrder.push("live CI");
    currentNow = afterCi;
    return readPullRequest(ref);
  };
  github.prepareMerge = async (ref) => {
    const merge = await prepareMerge(ref);
    return (head) => {
      callOrder.push("merge");
      return merge(head);
    };
  };

  const answered = await submitAnswer(
    {
      db,
      pollNow: () => {},
      github,
      resolveWorkspace: (name) => (name === PRODUCT.name ? PRODUCT : { name: name!, path: `/workspaces/${name}` }),
      landing: unusedLanding,
    },
    question,
    ["merge"],
    undefined,
    () => currentNow,
    "webui",
  );

  expect({
    ciChecks: github.ciChecks,
    merged: github.merged,
    callOrder,
    status: answered.status,
    answerCreatedAt: listEvents(db, question.id).find((event) => event.kind === "question_answered")
      ?.created_at,
    questionMerged: listEvents(db, question.id).filter((event) => event.kind === "pr_merged"),
    mergedEvent: listEvents(db, work.id).find((event) => event.kind === "pr_merged")?.payload,
    mergedBy: listEvents(db, work.id).find((event) => event.kind === "pr_merged")?.actor_id,
  }).toEqual({
    ciChecks: [{ path: PRODUCT.path, number: 42 }],
    merged: [{ path: PRODUCT.path, number: 42 }],
    callOrder: ["live CI", "merge"],
    status: "done",
    answerCreatedAt: afterCi.toISOString(),
    questionMerged: [],
    // ADR 0500 決定5: 盤面の merge の決着は、merge した head(CI を読んだ head)を持つ
    mergedEvent: { kind: "pr_merged", pr_number: 42, head },
    mergedBy: "human",
  });
});

// ADR 0265 決定1: merge の回答の question_answered と根の pr_merged は1つのトランザクション
it("根の pr_merged の書き込みが失敗した merge 回答は、question_answered も残さず question は開いたまま", async () => {
  const github = new FakeGitHubClient();
  const { work, answerAt } = openMergeQuestion(github);
  db.exec(
    "CREATE TRIGGER fail_merged BEFORE INSERT ON events WHEN NEW.kind = 'pr_merged' BEGIN SELECT RAISE(ABORT, 'merged write failed'); END",
  );

  await expect(answerAt(0)).rejects.toThrow("merged write failed");
  expect({
    status: onlyQuestion(db).status,
    answered: listEvents(db, onlyQuestion(db).id).filter((event) => event.kind === "question_answered"),
    rootMerged: listEvents(db, work.id).filter((event) => event.kind === "pr_merged"),
  }).toEqual({ status: "todo", answered: [], rootMerged: [] });
});

// PR #42 を開いた escalate の work の merge question に、PR を開いてから minutesSincePrOpened 分後に「merge」と答える
function answerMerge(github: FakeGitHubClient, minutesSincePrOpened: number, head?: string) {
  return openMergeQuestion(github, head).answerAt(minutesSincePrOpened);
}

/** PR #42 を開いた escalate の work と、その merge question に PR を開いてから何分後かに「merge」と答える手。`head` は盤面が PR を開いたときに
 *  push した sha —— GitHub が報告する head と一致すれば盤面の push した head と読まれる(ADR 0387 決定1)。 */
function openMergeQuestion(github: FakeGitHubClient, head = git(PRODUCT.path, "rev-parse", "HEAD")) {
  db = openDb(":memory:");
  const work = registerTask(
    db,
    {
      type: "work",
      title: "ship the feature",
      purpose: "deliver the requested change",
      completion_criteria: "the change is merged",
      workspace: "product",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  stampTaskRecord(db, work.id, PRODUCT);
  github.scriptHead(42, head);
  recordPrOpened(db, work, 42, head, NOW, { merge: "escalate" }, undefined);
  const answerAt = (minutesSincePrOpened: number) =>
    submitAnswer(
      {
        db,
        pollNow: () => {},
        github,
        resolveWorkspace: (name) => (name === PRODUCT.name ? PRODUCT : { name: name!, path: `/workspaces/${name}` }),
        landing: unusedLanding,
      },
      onlyQuestion(db),
      ["merge"],
      undefined,
      () => new Date(NOW.getTime() + minutesSincePrOpened * 60_000),
      "webui",
    );
  return { work, answerAt };
}

// ADR 0227 決定2・3: check 未報告の PR への「merge」回答は、盤面がその head を知ってから5分の猶予の間だけ拒まれる
function answerMergeOnUnreportedCi(minutesSincePrOpened: number) {
  const github = new FakeGitHubClient();
  github.scriptCiStatus("unreported");
  return { github, answer: answerMerge(github, minutesSincePrOpened) };
}

it("check 未報告の PR への merge 回答は、PR を開いてから5分の猶予の内なら拒否され question は開いたまま", async () => {
  const { github, answer } = answerMergeOnUnreportedCi(4);

  await expect(answer).rejects.toThrow(
    new DomainError(
      "CI checks on PR #42 have not reported yet — answer again once they report, or 5 minutes after the board first saw its current head",
    ),
  );
  expect(github.merged).toEqual([]);
  expect(onlyQuestion(db).status).toBe("todo");
});

it("猶予の5分を過ぎても check 未報告の PR への merge 回答は、merge まで進む", async () => {
  const { github, answer } = answerMergeOnUnreportedCi(5);

  await expect(answer).resolves.toMatchObject({ status: "done" });
  expect(github.merged).toEqual([{ path: PRODUCT.path, number: 42 }]);
});

// ADR 0231 決定4: escalate の PR はキューの行を持たない —— 盤面の外の head を回答が先に読めば、起点は回答が刻む
it("盤面の外の head が check 未報告なら、merge 回答は拒否の前に観測を1件だけ刻み、初めて読んでから5分後の回答は通る", async () => {
  const github = new FakeGitHubClient();
  github.scriptCiStatus("unreported");
  const { work, answerAt } = openMergeQuestion(github);
  const outsideHead = git(PRODUCT.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Outside commit");
  github.scriptHead(42, outsideHead);
  const observed = () =>
    listEvents(db, work.id)
      .filter((e) => e.kind === "pr_head_observed")
      .map(({ actor_id, origin, payload }) => ({ actor_id, origin, payload }));

  // PR を開いてから6分 —— PR を開いた head の猶予は過ぎているが、この head は初めて読まれる。盤面の記録に無い head は question が
  // 問うていないので、最初の回答は question を立て直して拒まれ、以後の回答は立て直した question に答える(ADR 0394 決定3)
  await expect(answerAt(6)).rejects.toThrow("holds commits not in the board's push record");
  await expect(answerAt(6)).rejects.toThrow("have not reported yet");
  await expect(answerAt(10)).rejects.toThrow("have not reported yet");
  expect(observed()).toEqual([
    { actor_id: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_head_observed", pr_number: 42, sha: outsideHead } },
  ]);
  expect(github.merged).toEqual([]);

  await expect(answerAt(11)).resolves.toMatchObject({ status: "done" });
  expect(github.mergedHeads).toEqual([outsideHead]);
  expect(observed()).toHaveLength(1);
});

it("merge 回答は CI を読んだ head に固定して merge する", async () => {
  const github = new FakeGitHubClient();
  const head = git(PRODUCT.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Checked commit");

  await expect(answerMerge(github, 0, head)).resolves.toMatchObject({ status: "done" });
  expect(github.mergedHeads).toEqual([head]);
});

// ADR 0231 決定1: 回答を受理してから merge するまでに着いた push は、検査なしに入らない
it("CI を読んだ後に head が動いた PR への merge 回答は失敗し、merge されず question は開いたまま残る", async () => {
  const github = new FakeGitHubClient();
  const head = git(PRODUCT.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Checked commit");
  afterCiRead(github, () => github.scriptHead(42, "pushed-after-ci-read"));

  const error = await answerMerge(github, 0, head).catch((err: unknown) => err);
  expect(error).toBeInstanceOf(DomainError);
  expect((error as Error).message).toContain("Head branch was modified");
  expect(github.merged).toEqual([]);
  expect(onlyQuestion(db).status).toBe("todo");
  expect(listEventsOfKinds(db, ["pr_merged"])).toEqual([]);
});

// ADR 0103 決定4 / ADR 0231 決定1: 失敗の文面で分けず、どの merge の失敗も DomainError に包んで question を開いたまま返す
it("PR への merge 回答で merge が別の理由で失敗しても DomainError になり、question は todo のまま残る", async () => {
  const github = new FakeGitHubClient();
  github.scriptMergeFailure(42, new GhProcessError("Pull request is not mergeable: merge conflict"));

  const error = await answerMerge(github, 0).catch((err: unknown) => err);
  expect(error).toBeInstanceOf(DomainError);
  expect((error as Error).message).toContain("Pull request is not mergeable: merge conflict");
  expect(github.merged).toEqual([]);
  expect(onlyQuestion(db).status).toBe("todo");
  expect(listEventsOfKinds(db, ["pr_merged"])).toEqual([]);
});

it("workspace quarantine の回答は tree が clean と確認できなければ DomainError になり、question は todo のまま残る", async () => {
  db = openDb(":memory:");
  quarantineWorkspace(db, "product", new Error("tree rule failed"), NOW);
  const question = onlyQuestion(db);
  let error: unknown;

  try {
    await submitAnswer(
      {
        db,
        pollNow: () => {},
        quarantineChecks: quarantineChecks({ quarantineResolvers: {},
          db, clock: boardClock,
          resolveWorkspace: (name) => ({ name: name!, path: "/workspace/does-not-exist" }),
        }),
        landing: unusedLanding,
      },
      question,
      ["repaired by hand"],
      undefined,
      () => NOW,
      "webui",
    );
  } catch (caught) {
    error = caught;
  }

  expect({ error, status: onlyQuestion(db).status }).toEqual({
    error: expect.any(DomainError),
    status: "todo",
  });
});

it("agent quarantine の回答は解除検査が拒むと DomainError になり、question は todo のまま残る", async () => {
  db = openDb(":memory:");
  registerTask(
    db,
    {
      type: "work",
      title: "pending specialist work",
      purpose: "use the specialist",
      completion_criteria: "the specialist finishes",
      assignee: "specialist",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  quarantineAgent(db, "specialist", new Error("agent disappeared"), NOW);
  const question = onlyQuestion(db);
  let error: unknown;

  try {
    await submitAnswer(
      {
        db,
        pollNow: () => {},
        quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, agentRegistered: () => false }),
        landing: unusedLanding,
      },
      question,
      ["repaired by hand"],
      undefined,
      () => NOW,
      "webui",
    );
  } catch (caught) {
    error = caught;
  }

  expect({ error, status: onlyQuestion(db).status }).toEqual({
    error: expect.any(DomainError),
    status: "todo",
  });
});

it("組み込みに解決される名前は agent quarantine の解除で registry に「戻った」に数えず、work が残る限り解除しない(ADR 0228 決定4)", async () => {
  db = openDb(":memory:");
  registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c", assignee: "fugu" }, NOW, ...HUMAN_WEBUI);

  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, ...BUILT_IN_FUGU }).agent!("fugu", undefined, "webui")).rejects.toThrow(
    "agent fugu is not back in the registry and still has unsettled tasks assigned",
  );
  await expect(quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, ...SHADOWED_FUGU }).agent!("fugu", undefined, "webui")).resolves.toBeUndefined();
});

// issue #1745: 組み込みを work として解決すると定義の不成立になるので、組み込みの判定を先に置く
it("組み込みに解決される名前は、定義の解決が通らないと答えられても、組み込み宛ての review だけが残るなら agent quarantine を解除する(ADR 0228 決定4)", async () => {
  db = openDb(":memory:");
  registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c", assignee: "fugu" }, NOW, ...HUMAN_WEBUI);

  await expect(
    quarantineChecks({ quarantineResolvers: {}, db, clock: boardClock, ...BUILT_IN_FUGU, agentDefinitionFailure: () => "the built-in agent runs only reviews, Interviews, memory repairs and routing repairs" }).agent!("fugu", undefined, "webui"),
  ).resolves.toBeUndefined();
});

// issue #1745 / ADR 0217・0224・0228 決定4: エントリがあっても pickup の解決に通らない定義は「戻った」に数えない
it("エントリはあるが定義が成立しない名前の agent quarantine の回答は、依存が残る限り定義の不成立と理由を名指して拒み、依存を付け替えれば受理する", async () => {
  db = openDb(":memory:");
  const work = registerTask(
    db,
    { type: "work", title: "w", purpose: "p", completion_criteria: "c", assignee: "specialist" },
    NOW,
    ...HUMAN_WEBUI,
  );
  quarantineAgent(db, "specialist", new Error('unknown tier "x"'), NOW);
  const answer = () =>
    submitAnswer(
      {
        db,
        pollNow: () => {},
        quarantineChecks: quarantineChecks({ quarantineResolvers: {},
          db, clock: boardClock,
          agentRegistered: () => true,
          agentDefinitionFailure: () => 'unknown tier "x"',
        }),
        landing: unusedLanding,
      },
      onlyQuestion(db),
      ["repaired by hand"],
      undefined,
      () => NOW,
      "webui",
    );

  await expect(answer()).rejects.toThrow(
    new DomainError(`agent specialist's definition still does not hold (unknown tier "x") and still has unsettled tasks assigned`),
  );
  expect(onlyQuestion(db).status).toBe("todo");
  editThroughHumanDoor({ db, pollNow: () => {} }, work.id, { assignee: "tako" }, () => NOW, "webui");
  await expect(answer()).resolves.toMatchObject({ status: "done" });
});

/** 盤面の PR の決着の記録すべて —— どの id に刻まれたかと一緒に。 */
const prOutcomes = () =>
  listEventsOfKinds(db, ["pr_merged", "pr_merge_observed", "pr_close_observed"]).map(({ task_id, payload }) => ({ task_id, payload }));

// ADR 0229 決定4: 回答受理直前のバックストップは閉じた PR も観測する —— 回答の値に依らず、決定としては記録しない
it.each([
  ["閉じられた", "merge", "pr_close_observed"],
  ["閉じられた", "hold", "pr_close_observed"],
  ["merge された", "merge", "pr_merge_observed"],
  ["merge された", "hold", "pr_merge_observed"],
] as const)("盤面の外で%s PR の merge question に「%s」と答えると、merge せず回答なしで閉じ、%s を根に刻む", async (_, answer, observedKind) => {
  db = openDb(":memory:");
  const work = registerTask(
    db,
    { type: "work", title: "ship", purpose: "deliver the change", completion_criteria: "merged" },
    NOW,
    ...HUMAN_WEBUI,
  );
  stampTaskRecord(db, work.id, PRODUCT);
  recordPrOpened(db, work, 42, fakeHead(42), NOW, { merge: "escalate" }, undefined);
  const question = onlyQuestion(db);
  const github = new FakeGitHubClient();
  if (observedKind === "pr_close_observed") github.scriptClosedOutside(42);
  else github.scriptMergedOutside(42);

  const answered = await submitAnswer(
    {
      db,
      pollNow: () => {},
      github,
      workspace: PRODUCT,
      landing: createLanding({ defaultAgentName: "tako", db, clock: new FakeClock(), workspace: PRODUCT, github }),
    },
    question,
    [answer],
    undefined,
    () => NOW,
    "webui",
  );

  expect({
    status: answered.status,
    merged: github.merged,
    kinds: listEvents(db, question.id).map((event) => event.kind),
    observed: prOutcomes(),
  }).toEqual({
    status: "done",
    merged: [],
    kinds: expect.not.arrayContaining(["question_answered"]),
    observed: [{ task_id: work.id, payload: observedKind === "pr_close_observed" ? { kind: observedKind, pr_number: 42 } : { kind: observedKind, pr_number: 42, head: expect.any(String) } }],
  });
});

// ADR 0265 決定5(#1820): 盤面が merge 回答の merge の後・記録の前に落ちた —— 回答の記録は無いので question は観測の経路で閉じる
it.each(["merge", "hold"])("盤面の名義で merge 済みの PR の merge question に「%s」と答えると、merge せず回答なしで閉じ、pr_merged を根に刻む", async (value) => {
  const github = new FakeGitHubClient();
  github.scriptMergedByBoard(42);
  const { work, question, answer } = escalatedMergeQuestionWith(github);

  const answered = await answer(value);

  expect({
    status: answered.status,
    merged: github.merged,
    kinds: listEvents(db, question.id).map((event) => event.kind),
    observed: prOutcomes(),
  }).toEqual({
    status: "done",
    merged: [],
    kinds: expect.not.arrayContaining(["question_answered"]),
    observed: [{ task_id: work.id, payload: { kind: "pr_merged", pr_number: 42, head: expect.any(String) } }],
  });
});

/** escalate の PR #42 の merge question と、本物の Landing を通して `answer` と答える手。 */
function escalatedMergeQuestionWith(
  github: FakeGitHubClient, landingDeps: Partial<LandingDeps> = {},
  content: Partial<RegisterTaskInput> = { title: "ship", purpose: "deliver the change", completion_criteria: "merged" },
) {
  db = openDb(":memory:");
  const work = registerTask(
    db,
    { type: "work", ...content },
    NOW,
    ...HUMAN_WEBUI,
  );
  stampTaskRecord(db, work.id, PRODUCT);
  const head = git(PRODUCT.path, "rev-parse", "HEAD");
  github.scriptHead(42, head);
  recordPrOpened(db, work, 42, head, NOW, { merge: "escalate" }, undefined);
  const question = onlyQuestion(db);
  const landing = createLanding({ defaultAgentName: "tako", db, clock: new FakeClock(), workspace: PRODUCT, github, ...landingDeps });
  const answer = (value: string) =>
    submitAnswer({ db, pollNow: () => {}, github, workspace: PRODUCT, landing }, getTask(db, question.id)!, [value], undefined, () => NOW, "webui");
  return { work, question, landing, answer };
}

// ADR 0462 決定4: merge commit の文は github-client.test.ts が持つ
it("merge question への「merge」は、question でなく根の issue の番号を merge に渡す", async () => {
  const github = new FakeGitHubClient();
  const prepareMerge = vi.spyOn(github, "prepareMerge");
  const { answer } = escalatedMergeQuestionWith(github, {}, { workspace: PRODUCT.name, github_issue_number: 49 });

  await answer("merge");

  expect(github.merged).toHaveLength(1);
  expect(prepareMerge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ number: 42, issueNumber: 49 }));
});

// ADR 0079 決定3 / ADR 0229 決定4: バックストップが握りつぶしてよいのは読みの失敗だけ —— 決着の書き込みの失敗は回答を失敗させる
it.each(["merge", "hold"])("盤面の外で merge された PR の観測の書き込みが失敗したら、「%s」の回答は拒まれ question は開いたまま残る", async (value) => {
  const github = new FakeGitHubClient();
  github.scriptMergedOutside(42);
  const { question, answer } = escalatedMergeQuestionWith(github);
  db.exec(
    "CREATE TRIGGER fail_observed BEFORE INSERT ON events WHEN NEW.kind = 'pr_merge_observed' BEGIN SELECT RAISE(ABORT, 'observed write failed'); END",
  );

  await expect(answer(value)).rejects.toThrow("observed write failed");
  expect({
    status: getTask(db, question.id)?.status,
    kinds: listEvents(db, question.id).map((event) => event.kind),
  }).toEqual({ status: "todo", kinds: expect.not.arrayContaining(["question_answered"]) });
});

// ADR 0265 決定4(#2037): バックストップが PR を読めなければ、merge 済みの PR への「hold」を決定として残さない
it.each([
  ["PR の状態が読めない", "gh: network unreachable", (github: FakeGitHubClient) => {
    github.scriptStateReadFailure(42, new Error("gh: network unreachable"));
    return escalatedMergeQuestionWith(github);
  }],
  ["workspace が引けない", "workspace gone", (github: FakeGitHubClient) =>
    escalatedMergeQuestionWith(github, {
      resolveWorkspace: () => {
        throw new Error("workspace gone");
      },
    })],
] as const)("%s merge question への「merge」も「hold」も拒まれ、question は開いたまま残る", async (_, reason, setup) => {
  const github = new FakeGitHubClient();
  github.scriptMergedOutside(42);
  const { work, question, answer } = setup(github);
  const refusal = new DomainError(`PR #42's state could not be read (${reason}), so the answer was not accepted`);

  await expect(answer("hold")).rejects.toThrow(refusal);
  await expect(answer("merge")).rejects.toThrow(refusal);
  expect({
    status: getTask(db, question.id)?.status,
    kinds: listEvents(db, question.id).map((event) => event.kind),
    rootKinds: listEvents(db, work.id).map((event) => event.kind),
  }).toEqual({
    status: "todo",
    kinds: expect.not.arrayContaining(["question_answered"]),
    rootKinds: expect.not.arrayContaining(["pr_merged", "pr_merge_observed"]),
  });
});

it("PR の読みが戻れば回答は通り、盤面の外で merge 済みなら観測で決着する", async () => {
  const github = new FakeGitHubClient();
  github.scriptMergedOutside(42);
  vi.spyOn(github, "getPullRequestState").mockRejectedValueOnce(new Error("gh: network unreachable"));
  const { work, question, answer } = escalatedMergeQuestionWith(github);

  await expect(answer("hold")).rejects.toThrow(DomainError);
  await expect(answer("hold")).resolves.toMatchObject({ status: "done" });
  // ADR 0265 決定1: 観測は根に刻み、question には回答が残らない
  expect(listEvents(db, work.id).map((event) => event.kind)).toContain("pr_merge_observed");
  expect(listEvents(db, question.id).map((event) => event.kind)).not.toContain("question_answered");
});

// 「観測しなかった」のうち「該当しない」(GitHub 未設定・workspace 未設定)は、今日どおり回答を通す。
// 純ローカルの workspace(repo なし)は pr_merge question を作らず local_merge で着地するので、この経路に来ない
it.each([
  ["GitHub 未設定", { github: undefined }],
  ["workspace 未設定", { workspace: undefined, resolveWorkspace: undefined }],
] as const)("%s の merge question への「hold」は、今日どおり回答として記録される", async (_, landingDeps) => {
  const { question, answer } = escalatedMergeQuestionWith(new FakeGitHubClient(), landingDeps);

  await expect(answer("hold")).resolves.toMatchObject({ status: "done" });
  expect(listEvents(db, question.id).map((event) => event.kind)).toContain("question_answered");
});

/** escalate の PR #42 の merge question と、それに本物の Landing を通して「merge」と答える手(ADR 0236)。 */
function escalatedMergeQuestion() {
  const github = new FakeGitHubClient();
  const { work, question, landing, answer } = escalatedMergeQuestionWith(github);
  return { work, question, github, landing, answer: (value = "merge") => answer(value) };
}

/** 上の question に「merge」と答え、GitHub が merge を受け付けた後、応答が盤面に返る前で止める。 */
async function mergeAnswerInFlight() {
  const { work, question, github, landing, answer } = escalatedMergeQuestion();
  let mergeCalls = 0;
  const prepareMerge = github.prepareMerge.bind(github);
  github.prepareMerge = async (ref) => {
    const merge = await prepareMerge(ref);
    return (head) => {
      mergeCalls++;
      return merge(head);
    };
  };
  const gate = awaitWindow();
  holdAfterMerge(github, gate.hold);
  const first = answer();
  await gate.entered;
  return { work, question, landing, answer, first, open: gate.open, mergeCalls: () => mergeCalls };
}

it("merge 回答の merge の await 中に遅い走査が割り込んでも、決着の event は根に刻んだ盤面の merge の pr_merged の1件だけ残る", async () => {
  const { work, landing, first, open } = await mergeAnswerInFlight();

  await landing.tick("outside_merge");
  open();

  await expect(first).resolves.toMatchObject({ status: "done" });
  expect(prOutcomes()).toEqual([{ task_id: work.id, payload: { kind: "pr_merged", pr_number: 42, head: expect.any(String) } }]);
});

it("merge 回答が merge 中の PR への2つ目の merge 回答は拒まれ、question は開いたまま残り、merge は1回しか呼ばれない", async () => {
  const { work, question, answer, first, open, mergeCalls } = await mergeAnswerInFlight();

  await expect(answer()).rejects.toThrow(
    new DomainError("PR #42 is being merged or pushed to by the board right now — answer again in a moment"),
  );
  expect(getTask(db, question.id)?.status).toBe("todo");
  expect(prOutcomes()).toEqual([]);
  open();

  await expect(first).resolves.toMatchObject({ status: "done" });
  expect(mergeCalls()).toBe(1);
  expect(prOutcomes()).toEqual([{ task_id: work.id, payload: { kind: "pr_merged", pr_number: 42, head: expect.any(String) } }]);
});

// ADR 0288 決定2(印の後): 進行中の merge は止められないので、hold を受けると merge した回答が残せなくなる
it("merge 回答が merge 中の PR の merge question への「hold」は拒まれ、question は開いたまま残り、merge した回答と pr_merged が残る", async () => {
  const { work, question, answer, first, open } = await mergeAnswerInFlight();

  await expect(answer("hold")).rejects.toThrow(
    new DomainError("PR #42 is being merged or pushed to by the board right now — answer again in a moment"),
  );
  expect(getTask(db, question.id)?.status).toBe("todo");
  open();

  await expect(first).resolves.toMatchObject({ status: "done" });
  expect(listEvents(db, question.id).filter((event) => event.kind === "question_answered").map((event) => event.payload)).toEqual([
    expect.objectContaining({ answers: [expect.objectContaining({ answer: "merge" })] }),
  ]);
  expect(prOutcomes()).toEqual([{ task_id: work.id, payload: { kind: "pr_merged", pr_number: 42, head: expect.any(String) } }]);
});

/** 上の question に「merge」と答え、印を取る前の PR の読み取りの応答が盤面に返る前で止める(ADR 0288 決定2 の印の前)。 */
async function mergeAnswerBeforeMark() {
  const { work, question, github, landing, answer } = escalatedMergeQuestion();
  const gate = awaitWindow();
  afterCiRead(github, gate.hold);
  const first = answer();
  await gate.entered;
  return { work, question, github, landing, answer, first, open: gate.open };
}

it.each([
  ["異議", "1 objection(s) to this work are not handed over to repair yet; hand them over in the conversation, or the board does it 30 minutes after the last one"],
  ["付帯子", "1 attached child task(s) unsettled"],
])("merge 回答の PR の読み取りの await 中に%sが出たら、merge せず question は開いたままで印を放す", async (block, reason) => {
  const { work, question, github, answer, first, open } = await mergeAnswerBeforeMark();
  if (block === "異議") {
    const entry = appendEvent(db, {
      taskId: work.id, actorId: "worker", origin: "worker",
      payload: { kind: "decision_logged", line: "ship this implementation" }, at: NOW,
    });
    raiseObjection(db, entry, "repair the edge case first", NOW);
  } else {
    registerTask(db, { type: "work", parent_id: work.id, title: "repair", purpose: "repair the edge case", completion_criteria: "repaired" }, NOW, ...HUMAN_WEBUI);
  }
  open();

  const refusal = new DomainError(`cannot merge yet: ${reason}`);
  await expect(first).rejects.toThrow(refusal);
  expect(github.merged).toEqual([]);
  expect(getTask(db, question.id)?.status).toBe("todo");
  expect(listEvents(db, work.id).map((event) => event.kind)).not.toContain("pr_merged");
  await expect(answer("hold")).resolves.toMatchObject({ status: "done" });
});

// ADR 0330 決定1・4: 印は待ちの前に取り、着地の門は prepare の待ちの後の、gh を撃つ同期区間で読み直す
it.each([
  ["異議", "1 objection(s) to this work are not handed over to repair yet; hand them over in the conversation, or the board does it 30 minutes after the last one"],
  ["付帯子", "1 attached child task(s) unsettled"],
])("merge 回答の merge の準備(token と gh の版)の await 中に%sが出たら、merge せず question は開いたままで印を放す", async (block, reason) => {
  const { work, question, github, landing, answer } = escalatedMergeQuestion();
  const gate = heldInPrepareMerge(github);
  const first = answer();
  await gate.entered;
  if (block === "異議") {
    const entry = appendEvent(db, {
      taskId: work.id, actorId: "worker", origin: "worker",
      payload: { kind: "decision_logged", line: "ship this implementation" }, at: NOW,
    });
    raiseObjection(db, entry, "repair the edge case first", NOW);
  } else {
    registerTask(db, { type: "work", parent_id: work.id, title: "repair", purpose: "repair the edge case", completion_criteria: "repaired" }, NOW, ...HUMAN_WEBUI);
  }
  gate.open();

  await expect(first).rejects.toThrow(new DomainError(`cannot merge yet: ${reason}`));
  expect(github.merged).toEqual([]);
  expect(getTask(db, question.id)?.status).toBe("todo");
  expect(listEvents(db, work.id).map((event) => event.kind)).not.toContain("pr_merged");
  const release = landing.takeInFlightMark(work.id);
  expect(release).not.toBeNull();
  release!();
  await expect(answer("hold")).resolves.toMatchObject({ status: "done" });
});

// ADR 0394 決定2 / ADR 0288 決定2: 印は待ちの前に取る —— 準備を待つ間も他の執行・回答は印に当たる
it("merge 回答は merge の準備(token と gh の版)を待つ間も印を持ち、待ちが明けると merge する", async () => {
  const { work, github, landing, answer } = escalatedMergeQuestion();
  const gate = heldInPrepareMerge(github);
  const first = answer();
  await gate.entered;

  expect(landing.takeInFlightMark(work.id)).toBeNull();
  gate.open();

  await expect(first).resolves.toMatchObject({ status: "done" });
  expect(github.merged).toEqual([{ path: PRODUCT.path, number: 42 }]);
});

it("merge 回答の PR の読み取りの await の間に「hold」が通った merge question への merge 回答は、merge せずに拒まれる", async () => {
  const { work, question, github, landing, answer, first, open } = await mergeAnswerBeforeMark();

  await answer("hold");
  open();

  await expect(first).rejects.toThrow(new QuestionClosedError());
  expect(github.merged).toEqual([]);
  // 止まった回答は印を放している —— 次の執行が印を取れる
  expect(landing.takeInFlightMark(work.id)).not.toBeNull();
  expect(listEvents(db, question.id).filter((event) => event.kind === "question_answered").map((event) => event.payload)).toEqual([
    expect.objectContaining({ answers: [expect.objectContaining({ answer: "hold" })] }),
  ]);
  expect(listEvents(db, work.id).map((event) => event.kind)).not.toContain("pr_merged");
});

it("merge 回答の PR の読み取りの await の間に走査が観測で閉じた merge question への merge 回答は、merge せずに観測で閉じた印を返す", async () => {
  const { work, question, github, first, open } = await mergeAnswerBeforeMark();

  settleQuestionAsObserved(db, question.id, { kind: "pr_merge_observed", pr_number: 42, head: "0".repeat(40) }, NOW, work.id);
  open();

  await expect(first).resolves.toMatchObject({ status: "done", settled_by_observation: "pr_merge_observed" });
  expect(github.merged).toEqual([]);
  expect(listEvents(db, question.id).map((event) => event.kind)).not.toContain("question_answered");
});

/** 最初の確かめ(`getPullRequestState` の1回目)が OPEN を読んだ直後に PR を動かす —— 回答の CI つきの読みは動いた後の PR を読む。 */
function afterFirstStateRead(github: FakeGitHubClient, change: () => void): void {
  const read = github.getPullRequestState.bind(github);
  vi.spyOn(github, "getPullRequestState").mockImplementationOnce(async (ref) => {
    const state = await read(ref);
    change();
    return state;
  });
}

const OUTSIDE_OUTCOMES = [
  ["閉じられた", "pr_close_observed", (github: FakeGitHubClient) => github.scriptClosedOutside(42)],
  ["外で merge された", "pr_merge_observed", (github: FakeGitHubClient) => github.scriptMergedOutside(42)],
  ["盤面の名義で merge された", "pr_merged", (github: FakeGitHubClient) => github.scriptMergedByBoard(42)],
] as const;

const outcomeOf = (kind: (typeof OUTSIDE_OUTCOMES)[number][1]) =>
  kind === "pr_close_observed" ? { kind, pr_number: 42 } : { kind, pr_number: 42, head: expect.any(String) };

// ADR 0229 決定4 / ADR 0265 決定5: 最初の確かめの後に決着した PR も、CI の色に依らず同じ形で決着させる
it.each(OUTSIDE_OUTCOMES.flatMap(([what, kind, settle]) => (["success", "failure"] as const).map((ci) => [what, ci, kind, settle] as const)))(
  "merge 回答の最初の確かめの後に%s PR は、CI が %s でも、merge を撃たずに question を回答なしで閉じ、%s を根に1件だけ刻む",
  async (_, ci, kind, settle) => {
    const { work, question, github, answer } = escalatedMergeQuestion();
    github.scriptCiStatus(ci);
    afterFirstStateRead(github, () => settle(github));
    const prepareMerge = vi.spyOn(github, "prepareMerge");

    await expect(answer()).resolves.toMatchObject({ status: "done", settled_by_observation: kind });

    expect(prepareMerge).not.toHaveBeenCalled();
    expect(listEvents(db, question.id).map((event) => event.kind)).not.toContain("question_answered");
    expect(prOutcomes()).toEqual([{ task_id: work.id, payload: outcomeOf(kind) }]);
  },
);

// ADR 0236 決定3
it("merge 回答が閉じた PR を読む間に別の経路が根の印を取れば、観測を書かずに拒み、question は開いたまま残る", async () => {
  const { work, question, github, landing, answer } = escalatedMergeQuestion();
  afterFirstStateRead(github, () => github.scriptClosedOutside(42));
  afterCiRead(github, () => void landing.takeInFlightMark(work.id));

  await expect(answer()).rejects.toThrow(new DomainError("PR #42 is being merged or pushed to by the board right now — answer again in a moment"));
  expect(getTask(db, question.id)?.status).toBe("todo");
  expect(prOutcomes()).toEqual([]);
});

// ADR 0288 決定4
it("merge 回答が閉じた PR を読む間に「hold」が question を閉じれば、観測を書かずに拒む", async () => {
  const { question, github, answer } = escalatedMergeQuestion();
  afterFirstStateRead(github, () => github.scriptClosedOutside(42));
  const gate = awaitWindow();
  afterCiRead(github, gate.hold);
  const first = answer();
  await gate.entered;
  // 閉じたままなら「hold」の最初の確かめが観測で閉じる
  github.scriptReopened(42);
  await answer("hold");
  gate.open();

  await expect(first).rejects.toThrow(new QuestionClosedError());
  expect(prOutcomes()).toEqual([]);
  expect(listEvents(db, question.id).filter((event) => event.kind === "question_answered")).toHaveLength(1);
});

/** merge の準備が済んだ直後に PR を動かす —— GitHub は続く merge を断る。 */
function afterMergePrepared(github: FakeGitHubClient, change: () => void): void {
  const prepare = github.prepareMerge.bind(github);
  vi.spyOn(github, "prepareMerge").mockImplementationOnce(async (ref) => {
    const merge = await prepare(ref);
    change();
    return merge;
  });
}

// ADR 0229 決定2・4: 読んでから merge するまでに決着した PR は、merge の失敗の後の読み直しで決着させる
it.each(OUTSIDE_OUTCOMES)("merge 回答の merge の準備が済んだ後に%s PR は、merge の失敗の後に読み直して question を回答なしで閉じ、%s を根に1件だけ刻む", async (_, kind, settle) => {
  const { work, question, github, landing, answer } = escalatedMergeQuestion();
  afterMergePrepared(github, () => settle(github));

  await expect(answer()).resolves.toMatchObject({ status: "done", settled_by_observation: kind });

  expect(github.merged).toEqual([]);
  expect(listEvents(db, question.id).map((event) => event.kind)).not.toContain("question_answered");
  expect(prOutcomes()).toEqual([{ task_id: work.id, payload: outcomeOf(kind) }]);
  expect(landing.isMarked(work.id)).toBe(false);
});

it("merge 回答の merge の失敗の後の読み直しが失敗すれば、merge の失敗の理由で拒み、question は開いたまま残る", async () => {
  const { question, github, answer } = escalatedMergeQuestion();
  afterMergePrepared(github, () => {
    github.scriptClosedOutside(42);
    github.scriptStateReadFailure(42, new Error("gh: network unreachable"));
  });

  await expect(answer()).rejects.toThrow(`merging PR #42 failed: PR #42 is closed.${conflictedPrRoute(42, PRODUCT, undefined)}`);
  expect(getTask(db, question.id)?.status).toBe("todo");
  expect(prOutcomes()).toEqual([]);
});

it("merge 回答の merge が失敗したら印は放され、次の merge 回答は merge まで進む", async () => {
  const { work, github, answer } = escalatedMergeQuestion();
  const prepareMerge = github.prepareMerge.bind(github);
  // 最初の merge だけ失敗させ、次からは本物に戻す
  github.prepareMerge = async () => {
    github.prepareMerge = prepareMerge;
    return async () => {
      throw new Error("Pull request is not mergeable: merge conflict");
    };
  };

  // spec #3273 text A6: 失敗の文の後ろに conflict の道を足す —— 道の全文は landing-2.test.ts が持つ
  await expect(answer()).rejects.toThrow(`merging PR #42 failed: Pull request is not mergeable: merge conflict.${conflictedPrRoute(42, PRODUCT, undefined)}`);
  await expect(answer()).resolves.toMatchObject({ status: "done" });
  expect(github.merged).toEqual([{ path: PRODUCT.path, number: 42 }]);
  expect(prOutcomes()).toEqual([{ task_id: work.id, payload: { kind: "pr_merged", pr_number: 42, head: expect.any(String) } }]);
});

it("GitHub の無い盤面の agent quarantine の解除検査は、無人 merge キューの PR を観測せずに拒む", async () => {
  db = openDb(":memory:");
  const queued = queuedForAutoMerge(db, NOW, "specialist");
  const clock = boardClock;

  await expect(
    quarantineChecks({ quarantineResolvers: {},
      db, clock,
      agentRegistered: () => false,
      landing: createLanding({ defaultAgentName: "tako", db, clock, workspace: PRODUCT, github: null }),
    }).agent!("specialist", undefined, "webui"),
  ).rejects.toThrow(DomainError);
  expect(listEvents(db, queued.id).filter((event) => event.kind === "pr_merge_observed")).toEqual([]);
});

it("agent quarantine の解除検査は、盤面の外で merge 済みのキューの PR を盤面の名義で観測してキューから外し、そのうえで通す", async () => {
  db = openDb(":memory:");
  const queued = queuedForAutoMerge(db, NOW, "specialist");
  stampTaskRecord(db, queued.id, PRODUCT);
  const github = new FakeGitHubClient();
  github.scriptMergedOutside(7);
  const clock = boardClock;

  await quarantineChecks({ quarantineResolvers: {},
    db, clock,
    agentRegistered: () => false,
    landing: createLanding({ defaultAgentName: "tako", db, clock, workspace: PRODUCT, github }),
  }).agent!("specialist", undefined, "webui");

  expect({
    awaiting: taskIdsAwaitingLanding(db, undefined, "specialist"),
    observed: listEvents(db, queued.id).filter((event) => event.kind === "pr_merge_observed"),
  }).toEqual({
    awaiting: [],
    observed: [
      expect.objectContaining({
        actor_id: BOARD_ACTOR_ID,
        origin: "board",
        payload: { kind: "pr_merge_observed", pr_number: 7, head: expect.any(String) },
      }),
    ],
  });
});

it("containment quarantine の回答は host 能力の再検査が通るまで拒否する", async () => {
  db = openDb(":memory:");
  quarantineContainment(db, "sandbox unavailable", NOW);
  const question = onlyQuestion(db);
  let error: unknown;

  try {
    await submitAnswer(
      {
        db,
        pollNow: () => {},
        quarantineChecks: quarantineChecks({ quarantineResolvers: {},
          db, clock: boardClock,
          containment: async () => ({ available: false, reason: "sandbox remains unavailable" }),
        }),
        landing: unusedLanding,
      },
      question,
      ["repaired by hand"],
      undefined,
      () => NOW,
      "webui",
    );
  } catch (caught) {
    error = caught;
  }

  expect({ error: String(error), status: onlyQuestion(db).status }).toEqual({
    error: "Error: worker containment is still not established: sandbox remains unavailable",
    status: "todo",
  });
});

it("triage 中の回答は親の先頭復帰を staging し immediate poll を保留する", async () => {
  db = openDb(":memory:");
  registerTask(
    db,
    {
      type: "work",
      title: "other work",
      purpose: "keep the current queue head",
      completion_criteria: "the other work is done",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  const parent = registerTask(
    db,
    {
      type: "work",
      title: "parent work",
      purpose: "choose a direction",
      completion_criteria: "the chosen direction is implemented",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  const question = registerTask(
    db,
    {
      type: "question",
      title: "which way?",
      purpose: "two viable directions remain",
      completion_criteria: "a human answer is recorded",
      parent_id: parent.id,
      question: [{ title: "which way?", options: ["left", "right"], recommendation: "left" }],
    },
    NOW,
    "worker",
    "webui",
  );
  startTriage(db, new Date(NOW.getTime() - 60_000));
  let polls = 0;

  const answered = await submitAnswer(
    { db, pollNow: () => polls++, landing: unusedLanding },
    question,
    ["left"],
    undefined,
    () => NOW,
    "webui",
  );
  const beforeCommit = listBoard(db).map((task) => task.title);
  commitTriage(db, NOW);
  const afterCommit = listBoard(db).map((task) => task.title);

  expect({ status: answered.status, beforeCommit, afterCommit, polls }).toEqual({
    status: "done",
    beforeCommit: ["other work", "parent work", "which way?"],
    afterCommit: ["parent work", "other work", "which way?"],
    polls: 0,
  });
});

it("回答で親が unblock したら queue head の再評価を即時通知する", async () => {
  db = openDb(":memory:");
  const parent = registerTask(
    db,
    {
      type: "work",
      title: "parent work",
      purpose: "choose a direction",
      completion_criteria: "the chosen direction is implemented",
    },
    NOW,
    ...HUMAN_WEBUI,
  );
  const question = registerTask(
    db,
    {
      type: "question",
      title: "which way?",
      purpose: "two viable directions remain",
      completion_criteria: "a human answer is recorded",
      parent_id: parent.id,
      question: [{ title: "which way?", options: ["left", "right"], recommendation: "left" }],
    },
    NOW,
    "worker",
    "webui",
  );
  let polls = 0;

  const answered = await submitAnswer(
    { db, pollNow: () => polls++, landing: unusedLanding },
    question,
    ["left"],
    undefined,
    () => NOW,
    "webui",
  );

  expect({ status: answered.status, polls }).toEqual({ status: "done", polls: 1 });
});

it.each([
  { answer: "approve", comment: undefined },
  { answer: "reject", comment: "not this child" },
])("承認 question への回答($answer)で held が外れた兄弟は todo に戻り、親が blocked のままでも即時 poll が撃たれる", async ({ answer, comment }) => {
  db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [sibling] = decomposeTaskViaWorker(
    db,
    parent,
    {
      reason: "split",
      children: [
        { title: "plain child", purpose: "p", completion_criteria: "c" },
        { title: "risky child", purpose: "p", completion_criteria: "c", risk_flag: true },
      ],
    },
    "tako",
    NOW,
  );
  const before = presentTask(db, sibling!).status;
  let polls = 0;

  await submitAnswer({ db, pollNow: () => polls++, landing: unusedLanding }, onlyQuestion(db), [answer], comment, () => NOW, "webui");

  expect({ before, after: presentTask(db, sibling!).status, polls }).toEqual({ before: "held", after: "todo", polls: 1 });
});

function registerHumanTask(db: Db): Task {
  return registerTask(
    db,
    {
      type: "work",
      title: "sign the contract",
      purpose: "only a human can sign",
      completion_criteria: "the contract is signed",
      assignee: HUMAN_ACTOR_ID,
    },
    NOW,
    ...HUMAN_WEBUI,
  );
}

function completeHumanTask(db: Db, taskId: string, outcome: string, pollNow: () => void = () => {}) {
  return completeThroughHumanDoor(
    { db, pollNow },
    taskId,
    { conclusion: outcome },
    () => NOW,
    "webui",
  );
}

function completedEvents(db: Db, taskId: string) {
  return listEvents(db, taskId).filter((event) => event.kind === "task_completed");
}

it("人間の完了の扉は cancelled の task を拒否し、status も event も変えない", async () => {
  db = openDb(":memory:");
  const task = registerHumanTask(db);
  cancelTaskDirectly(db, task, null, NOW, {}, "webui");

  const result = await completeHumanTask(db, task.id, "signed");

  expect({
    kind: result.ok ? "ok" : result.failure.kind,
    status: getTask(db, task.id)?.status,
    completed: completedEvents(db, task.id).length,
  }).toEqual({ kind: "domain_error", status: "cancelled", completed: 0 });
});

it("人間の完了の扉は done の task の再完了を拒否し、結論を上書きしない", async () => {
  db = openDb(":memory:");
  const task = registerHumanTask(db);
  await completeHumanTask(db, task.id, "signed");

  const result = await completeHumanTask(db, task.id, "signed again");

  expect({
    kind: result.ok ? "ok" : result.failure.kind,
    conclusions: listEvents(db, task.id).flatMap(({ payload }) => (payload.kind === "completion_reported" ? [payload.completion?.conclusion] : [])),
    completed: completedEvents(db, task.id).length,
  }).toEqual({ kind: "domain_error", conclusions: ["signed"], completed: 1 });
});

it("人間の完了の扉は todo の人間担当 task を完了できる", async () => {
  db = openDb(":memory:");
  const task = registerHumanTask(db);

  const result = await completeHumanTask(db, task.id, "signed");

  expect({ ok: result.ok, status: getTask(db, task.id)?.status }).toEqual({ ok: true, status: "done" });
});

function cancelHumanTask(db: Db, taskId: string, pollNow: () => void) {
  return cancelThroughHumanDoor({ db, pollNow }, taskId, undefined, () => NOW, "webui");
}

it("人間の完了の扉は親の無い人間担当 task の完了でも即時 poll を1回撃つ", async () => {
  db = openDb(":memory:");
  const task = registerHumanTask(db);
  let polls = 0;

  await completeHumanTask(db, task.id, "signed", () => polls++);

  expect(polls).toBe(1);
});

it.each<[string, (db: Db) => Task]>([
  ["親の無い task", registerHumanTask],
  [
    "未完の兄弟が残る子",
    (db) => {
      const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
      const [child] = humanDecomposeTaskViaWebui(db, parent, {
        reason: "split",
        children: [
          { title: "a", purpose: "p", completion_criteria: "c" },
          { title: "b", purpose: "p", completion_criteria: "c" },
        ],
      }, NOW);
      return child!;
    },
  ],
])("人間の cancel の扉は親が unblock しない cancel(%s)でも即時 poll を1回撃つ", async (_kind, setup) => {
  db = openDb(":memory:");
  const target = setup(db);
  let polls = 0;

  await cancelHumanTask(db, target.id, () => polls++);

  expect(polls).toBe(1);
});

it("人間の完了の扉と cancel の扉は拒否された呼び出しで poll を撃たない", async () => {
  db = openDb(":memory:");
  const task = registerHumanTask(db);
  cancelTaskDirectly(db, task, null, NOW, {}, "webui");
  let polls = 0;

  const results = [
    await completeHumanTask(db, task.id, "x", () => polls++),
    await cancelHumanTask(db, task.id, () => polls++),
    await cancelHumanTask(db, "no-such-task", () => polls++),
  ];

  expect({ ok: results.map((r) => r.ok), polls }).toEqual({ ok: [false, false, false], polls: 0 });
});

/** `parent` を1つに分解し、その子をタスクブランチに成果を持つ done の work にする。 */
function doneChildOf(parent: Task, title: string): Task {
  const [child] = decomposeTaskViaWorker(db, parent, { reason: "split", children: [{ title, purpose: "p", completion_criteria: "c" }] }, "deckhand", NOW);
  recordTaskBranchCreated(db, child!.id);
  return completeOnTaskBranch(db, child!, "deckhand", NOW);
}

it("人間の cancel の扉は、捨てる done の work を cancel の前に読んで結果に載せる(ADR 0525 決定6)", async () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "ship", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const part = doneChildOf(root, "part");

  const result = await cancelHumanTask(db, root.id, () => {});

  expect(result).toMatchObject({ ok: true, value: { task: { id: root.id, status: "cancelled" }, discarded: [{ id: part.id, title: "part" }] } });
});

it("人間の cancel の扉は、盤面の外で閉じた PR の根に塞がれた盤面名義の付帯子が捨てる done の work も、cancel の門と同じ述語で読む", async () => {
  const tree = await blockingRootTree("cancel-discards-closed-root");
  db = tree.db;
  const rca = tree.repairs.find(({ title }) => title.startsWith("rca"))!;
  const fix = doneChildOf(rca, "fix");

  const result = await cancelThroughHumanDoor({ db, pollNow: () => {}, workspace: tree.workspace }, rca.id, undefined, () => NOW, "webui");

  expect(result).toMatchObject({ ok: true, value: { task: { id: rca.id, status: "cancelled" }, discarded: [{ id: fix.id, title: "fix" }] } });
});


/** 書く先の持ち主 `owner` の merge back の解き手を登録して拾う(走っている解き手)。 */
function runningResolverUnder(owner: Task): Task {
  const mark = { target: `task/${owner.id}`, counterpart: `refs/heads/task/${owner.id}-carried` };
  return pickupTask(db, registerResolver(db, owner, { mark, conflicted: ["a.txt"], prNumber: null }, NOW)!, "deckhand", NOW)!;
}

/** 止める口の偽物: 止めた task を記録し、記録の手を撃つ。 */
function recordingStop(): { stopped: string[]; stopSession: StopSession } {
  const stopped: string[] = [];
  return { stopped, stopSession: (taskId, recordStop) => (stopped.push(taskId), recordStop(), undefined) };
}

const boardCancel = (taskId: string) => listEvents(db, taskId).filter(({ kind }) => kind === "task_cancelled").map(({ actor_id }) => actor_id);

// ADR 0492 決定8 / ADR 0304 決定1: 書く先の持ち主の cancel で解き手は一緒に倒れる —— 走っていれば盤面が承認なしに同じ行為で session を終わらせ、
// cancel は盤面の名義
it("書く先の持ち主の直接 cancel は、走っている解き手の session を承認なしに止めて盤面の名義で cancel し、後始末に入れる", async () => {
  db = openDb(":memory:");
  const owner = registerTask(db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const resolver = runningResolverUnder(owner);
  const { stopped, stopSession } = recordingStop();

  const result = await cancelThroughHumanDoor({ db, pollNow: () => {}, stopSession }, owner.id, undefined, () => NOW, "webui");

  expect(result.ok).toBe(true);
  expect(stopped).toEqual([resolver.id]);
  expect(getTask(db, resolver.id)!.status).toBe("cancelled");
  expect(sessionInTeardown(db)?.taskId).toBe(resolver.id);
  expect(boardCancel(resolver.id)).toEqual([BOARD_ACTOR_ID]);
});

// ADR 0492 決定8: 持ち主を倒すのが回答でも同じ —— 同じ判断の兄弟の failure question の abandon が持ち主を範囲に入れる
it("同じ判断の兄弟の failure question への abandon は、範囲に入った持ち主の走っている解き手の session を止めて盤面の名義で cancel する", async () => {
  db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "root", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const [owner, sibling] = humanDecomposeTaskViaWebui(db, root, { reason: "split", children: [{ title: "owner", purpose: "p", completion_criteria: "c" }, { title: "sibling", purpose: "p", completion_criteria: "c" }] }, NOW);
  const resolver = runningResolverUnder(owner!);
  registerFailureQuestion(db, getTask(db, sibling!.id)!, "failed", "the sibling failed", NOW);
  const { stopped, stopSession } = recordingStop();

  await submitAnswer({ db, pollNow: () => {}, landing: unusedLanding, stopSession }, onlyQuestion(db), ["abandon"], undefined, () => NOW, "webui");

  expect(stopped).toEqual([resolver.id]);
  expect([owner!, sibling!, resolver].map(({ id }) => getTask(db, id)!.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(boardCancel(resolver.id)).toEqual([BOARD_ACTOR_ID]);
  expect(sessionInTeardown(db)?.taskId).toBe(resolver.id);
});

// ADR 0492 決定7 / ADR 0304 決定1: 人間担当への付け替えは走っている解き手の session を止めて盤面の名義で cancel し、収束を突く
it("書く先の持ち主の人間担当への付け替えは、走っている解き手の session を止めて盤面の名義で cancel し、収束を突く", () => {
  db = openDb(":memory:");
  const owner = registerTask(db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, NOW, ...HUMAN_WEBUI);
  const resolver = runningResolverUnder(owner);
  const { stopped, stopSession } = recordingStop();
  const polls: string[] = [];

  const result = editThroughHumanDoor({ db, pollNow: () => polls.push("poll"), stopSession }, owner.id, { assignee: HUMAN_ACTOR_ID }, () => NOW, "webui");

  expect(result.ok).toBe(true);
  expect(stopped).toEqual([resolver.id]);
  expect(getTask(db, owner.id)!.assignee).toBe(HUMAN_ACTOR_ID);
  expect(sessionInTeardown(db)?.taskId).toBe(resolver.id);
  expect(listEvents(db, resolver.id).find(({ kind }) => kind === "task_cancelled")).toMatchObject({ actor_id: BOARD_ACTOR_ID, payload: { resolver_owner_reassigned: owner.id } });
  expect(polls).toEqual(["poll"]);
});
