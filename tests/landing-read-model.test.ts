import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { lastPushedHead } from "../src/landing.js";
import { recordPrNumber } from "../src/tasks.js";
import {
  api,
  attachChild,
  bootTidepool,
  checkoutOf,
  commitWork,
  completedWork,
  completeIntegrationReviews,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeWorkspace,
  questions,
  queuedForAutoMerge,
  registerQuestion,
  registerWork,
  type Tidepool,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;

afterEach(async () => {
  await t?.stop();
});

/** 着地 question が立つところまで進めた purely-local な盤面。 */
async function landedQuestion(): Promise<any> {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  return task;
}

it("読み口は着地 question に回答可否を添え、一般 question は landing を持たない", async () => {
  const task = await landedQuestion();
  registerQuestion(t, {
    title: "which way?",
    purpose: "a human decides the direction",
    completion_criteria: "the answer is recorded",
    question: [{ title: "which way?", options: ["left", "right"], recommendation: "left" }],
  });

  const rows = await questions(t);

  expect(rows.find((q: any) => q.question_pending_local_merge_task_id === task.id).landing).not.toBe(null);
  expect(rows.find((q: any) => q.question_items[0].title === "which way?").landing).toBe(null);
});

it("単体ビューの読み口は一覧と同じ landing を返す(ADR 0190)", async () => {
  const task = await landedQuestion();
  attachChild(t, task.id, "repair: ship the feature", "human");
  registerQuestion(t, {
    title: "which way?",
    purpose: "a human decides the direction",
    completion_criteria: "the answer is recorded",
    question: [{ title: "which way?", options: ["left", "right"], recommendation: "left" }],
  });

  const rows = await questions(t);

  for (const row of rows) {
    expect((await api(t.baseUrl, "GET", `/api/tasks/${row.id}`)).json.landing).toEqual(row.landing);
  }
  expect(rows.map((q: any) => q.landing)).toEqual(expect.arrayContaining([{ blocked_by: "attached_children" }, null]));
});

it("done の work の行は、一覧と単体ビューで着地の状態を運ぶ(ADR 0265 決定7 / ADR 0190)", async () => {
  t = await bootTidepool();
  const queued = queuedForAutoMerge(t.db, t.clock.now(), "tako");

  const rows = (await api(t.baseUrl, "GET", "/api/tasks")).json;

  expect(rows.find((row: any) => row.id === queued.id).landing_state).toBe("auto_merge_queue");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${queued.id}`)).json.landing_state).toBe("auto_merge_queue");
});

it("PR が動いていない理由を、一覧と単体ビューの根の行が運ぶ(#4924)", async () => {
  t = await bootTidepool();
  const queued = queuedForAutoMerge(t.db, t.clock.now(), "tako");
  appendEvent(t.db, {
    taskId: queued.id, at: t.clock.now(), actorId: BOARD_ACTOR_ID, origin: "board",
    payload: { kind: "ci_protected_branch_checked", pr_number: 7, head: lastPushedHead(t.db, queued.id)!, base: "b".repeat(40), result: "cancelled" },
  });
  const wait = { ci_protected_branch_wait: { base: "b".repeat(40), result: "cancelled" } };

  const rows = (await api(t.baseUrl, "GET", "/api/tasks")).json;

  expect(rows.find((row: any) => row.id === queued.id).landing_wait).toEqual(wait);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${queued.id}`)).json.landing_wait).toEqual(wait);
});

it("削除の扉が着地を終えた done の work の行は、着地の状態 workspace_deleted と PR の番号を運ぶ(ADR 0421 決定2)", async () => {
  t = await bootTidepool();
  const at = t.clock.now();
  const ended = completedWork(t.db, at, "tako", undefined, "lagoon");
  recordPrNumber(t.db, ended.id, 3);
  appendEvent(t.db, { taskId: ended.id, at, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "landing_ended_workspace_deleted", workspace: "lagoon" } });

  const rows = (await api(t.baseUrl, "GET", "/api/tasks")).json;

  expect(rows.find((row: any) => row.id === ended.id)).toMatchObject({ landing_state: "workspace_deleted", pr_number: 3 });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${ended.id}`)).json.landing_state).toBe("workspace_deleted");
});
