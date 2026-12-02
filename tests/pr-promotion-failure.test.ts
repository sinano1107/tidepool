import { afterEach, expect, it, vi } from "vitest";
import { registerPrPromotionFailureQuestion } from "../src/landing.js";
import { getTask } from "../src/tasks.js";
import {
  addTaskChange,
  api,
  attachChild,
  bootTidepool,
  checkoutOf,
  completeIntegrationReviews,
  FULL_HANDOFF,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeLandingWorkspace,
  mcpClient,
  registerWork,
  type Tidepool,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

it("a failed PR promotion leaves the work done and asks Tidepool whether to retry or abandon promotion", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  t.github.scriptFailure(new Error("token expired"));
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const completed: any = await client.callTool({
    name: "complete_task",
    arguments: { handoff: FULL_HANDOFF },
  });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  expect(completed.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const question = board.find((x: any) => x.type === "question");
  expect(question).toMatchObject({
    assignee: "human",
    raw_assignee: null,
    question_items: [
      {
        options: ["retry", "abandon promotion"],
        recommendation: "retry",
      },
    ],
  });
});

it("human retry maps failure to a visible error, then lands while excluding the answered question and retiring siblings", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  t.github.scriptFailure(new Error("token expired"));
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: { handoff: FULL_HANDOFF } });
  await client.close();
  await completeIntegrationReviews(t, task.id);
  const first = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.question_pending_pr_promotion_task_id === task.id,
  );
  const repair = attachChild(t, task.id, "check the failed promotion", "human");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/complete`, {});
  const promotionFailures = async () =>
    (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
      (candidate: any) => candidate.question_pending_pr_promotion_task_id === task.id,
    );
  // 失敗 question が開いている根を、収束は撃たない(ADR 0240 決定2 / ADR 0241)—— 積み上がった形は直接作る
  expect(await promotionFailures()).toHaveLength(1);
  registerPrPromotionFailureQuestion(t.db, getTask(t.db, task.id)!, "token expired", t.clock.now());
  const failures = await promotionFailures();
  expect(failures).toHaveLength(2);
  const sibling = failures.find((candidate: any) => candidate.id !== first.id);

  const failed = await api(t.baseUrl, "POST", `/api/tasks/${first.id}/answer`, {
    answers: ["retry"],
  });
  expect(failed).toMatchObject({ status: 409, json: { error: "token expired" } });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${first.id}`)).json).toMatchObject({
    status: "todo",
    question_answer: null,
  });
  t.github.scriptFailure(null);

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${first.id}/answer`, {
    answers: ["retry"],
  });

  expect(answered.status).toBe(200);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${first.id}`)).json).toMatchObject({
    status: "done",
    question_answer: ["retry"],
    settled_by_observation: null,
  });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${sibling.id}`)).json).toMatchObject({
    status: "done",
    question_answer: null,
    settled_by_observation: "pr_promotion_observed",
  });
  expect(
    (await api(t.baseUrl, "GET", `/api/tasks/${sibling.id}/events`)).json,
  ).toContainEqual(expect.objectContaining({ payload: { kind: "pr_promotion_observed" } }));
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.pr_number).toBe(1);
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json).toContainEqual(
    expect.objectContaining({ question_pending_merge_pr: 1 }),
  );
});

it("abandoning PR promotion settles the failure question without changing completed work", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  t.github.scriptFailure(new Error("token expired"));
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: { handoff: FULL_HANDOFF } });
  await client.close();
  await completeIntegrationReviews(t, task.id);
  const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.type === "question",
  );

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["abandon promotion"],
  });

  expect(answered.status).toBe(200);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json).toMatchObject({
    status: "done",
    question_answer: ["abandon promotion"],
  });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json).toMatchObject({
    status: "done",
    pr_number: null,
  });
  expect(t.github.requests).toHaveLength(1);
  // the give-up itself is a recorded decision (issue #66): the completed task
  // carries work that never reached a PR, and the log is the only trace why
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}/events`)).json;
  const decision = events.find((e: any) => e.kind === "decision_logged");
  expect(decision.payload.line).toContain(task.id);
});

it("a settled failure question cannot be re-answered into a retry", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  t.github.scriptFailure(new Error("token expired"));
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: { handoff: FULL_HANDOFF } });
  await client.close();
  await completeIntegrationReviews(t, task.id);
  const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.type === "question",
  );
  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["abandon promotion"],
  });
  t.github.scriptFailure(null);

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["retry"],
  });

  // the abandon decision is final: the late retry must be rejected before its
  // side effect, not after — no PR gets created, no merge question appears
  expect(answered.status).toBe(409);
  expect(t.github.requests).toHaveLength(1);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.pr_number).toBeNull();
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json).not.toContainEqual(
    expect.objectContaining({ question_pending_merge_pr: 1 }),
  );
});

it("a typo'd answer is rejected outright instead of silently settling the question as an implicit abandon", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  t.github.scriptFailure(new Error("token expired"));
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: { handoff: FULL_HANDOFF } });
  await client.close();
  await completeIntegrationReviews(t, task.id);
  const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.type === "question",
  );

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["retyr"],
  });

  // before issue #105 this typo fell through to no-op (neither "retry" nor
  // "abandon promotion" matched) and still settled the question — an
  // implicit abandon with no recorded decision. It must be rejected instead,
  // leaving the question open to answer correctly.
  expect(answered.status).toBe(409);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json).toMatchObject({
    status: "todo",
    question_answer: null,
  });
});

it("a malformed POST (answer count mismatch) to an open promotion-failure question is rejected before any retry (issue #111)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  t.github.scriptFailure(new Error("token expired"));
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: { handoff: FULL_HANDOFF } });
  await client.close();
  await completeIntegrationReviews(t, task.id);
  const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.type === "question",
  );
  t.github.scriptFailure(null);

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["retry", "x"],
  });

  // before issue #111 this ran the real promotion retry before
  // answerQuestion's own length validation ever threw — leaving a real PR
  // (and a real merge question) with nothing recorded on the board
  expect(answered.status).toBe(409);
  expect(t.github.requests).toHaveLength(1);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json).toMatchObject({
    status: "todo",
    question_answer: null,
  });
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json).not.toContainEqual(
    expect.objectContaining({ question_pending_merge_pr: 1 }),
  );
});
