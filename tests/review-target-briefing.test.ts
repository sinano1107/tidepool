import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { completeTask, getTask, listChildren, logDecision, registerTask, type Task } from "../src/tasks.js";
import {
  api,
  bootTidepool,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  makeIssueWorkspace,
  mcpClient,
  questions,
  runNow,
  seedTaskBranch,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

/** 統合レビューを挟む読み手の親の文面に、レビュー対象の頼まれたことが別の欄で載る(ADR 0458 決定1〜5)。文面は scheduler の
 *  pickup の中の閉包が作るので、get_current_task の境界で見る。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let t: Tidepool;
afterEach(() => t?.stop());

const ISSUE = { title: "fix the login form", body: "the login form drops the password field", comments: [] };
const ABOUT = "What the task under the integration reviews above you was asked to do: the scope your repair, or your review, is held to.";
const REPAIR = { title: "restore the password field", purpose: "put the field back", completion_criteria: "the field is back" };

async function context(taskId: string) {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
    return JSON.parse(result.content[0].text);
  } finally {
    await client.close();
  }
}

/** 完了で立った統合レビュー —— 完了の直後に review の子はそれだけ。 */
const integrationReviewOf = (taskId: string) => listChildren(t.db, taskId).find((child) => child.type === "review")!;
const repairUnder = (review: Task, children: Array<typeof REPAIR & { review_flag?: boolean }> = [REPAIR]) =>
  humanDecomposeTaskViaWebui(t.db, review, { reason: "the review found a gap", children }, t.clock.now());

/** 完了した W と、その統合レビュー R1。`issueBacked` なら W は #49 を参照する。 */
async function reviewedTask(issueBacked = true) {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  t.github.scriptIssue(49, ISSUE);
  const w = registerTask(
    t.db,
    issueBacked
      ? { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo }
      : { type: "work", workspace: "tidepool", title: "tidy the form", purpose: "keep the login form tidy", completion_criteria: "the form is tidy" },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  seedTaskBranch(t.db, workspace, w.id);
  completeTask(t.db, getTask(t.db, w.id)!, WORK_COMPLETION, "deckhand", t.clock.now(), "worker");
  return { w, r1: integrationReviewOf(w.id) };
}

it("修理子の親の文面は review のまま、レビュー対象の issue を信頼の判定を通した展開で reviewed_task_request に受ける", async () => {
  const { w, r1 } = await reviewedTask();
  const [f1] = repairUnder(r1);
  await runNow(t, f1!.id);

  const { parent } = await context(f1!.id);

  expect(parent).toMatchObject({ id: r1.id, title: r1.title, purpose: r1.purpose, completion_criteria: r1.completion_criteria });
  expect(parent).not.toHaveProperty("issue");
  expect(parent.reviewed_task_request).toEqual({
    about: ABOUT, id: w.id, title: ISSUE.title, purpose: `## body (written by maintainer)\n\n${ISSUE.body}`,
    completion_criteria: "See the issue content above for completion criteria.", issue: { number: 49, state: "open" },
  });
});

it("レビュー対象が issue を参照しなければ、対象の title / purpose / 完了基準が同じ欄に載る", async () => {
  const { w, r1 } = await reviewedTask(false);
  const [f1] = repairUnder(r1);
  await runNow(t, f1!.id);

  expect((await context(f1!.id)).parent.reviewed_task_request).toEqual({
    about: ABOUT, id: w.id, title: "tidy the form", purpose: "keep the login form tidy", completion_criteria: "the form is tidy",
  });
});

// ADR 0458 決定3: 修理の work に統合レビュー R2 が立つと(risk flag でも review flag でも同じ)、R2 とその修理子 F2 も統合レビューの段だけを上へたどって W に着く
it.each(["R2", "F2"] as const)("修理の work の統合レビュー(%s の側)にも元の W の issue が届く", async (reader) => {
  const { w, r1 } = await reviewedTask();
  const [f1] = repairUnder(r1, [{ ...REPAIR, review_flag: true }]);
  completeTask(t.db, getTask(t.db, f1!.id)!, WORK_COMPLETION, "deckhand", t.clock.now(), "worker");
  const r2 = integrationReviewOf(f1!.id);
  const readerTask = reader === "R2" ? r2 : repairUnder(r2)[0]!;
  await runNow(t, readerTask.id);

  const { parent } = await context(readerTask.id);

  expect(parent.id).toBe(reader === "R2" ? f1!.id : r2.id);
  expect(parent.reviewed_task_request).toMatchObject({ id: w.id, title: ISSUE.title, issue: { number: 49, state: "open" } });
});

// ADR 0458 決定1: 統合レビューの段だけを数える —— RCA の子と分解の孫には足さない
it.each(["統合レビューの下の RCA 子", "修理子の分解の子"] as const)("%s の親の文面には reviewed_task_request が無い", async (reader) => {
  const { r1 } = await reviewedTask();
  const readerTask = reader === "統合レビューの下の RCA 子"
    ? registerTask(t.db, {
      type: "review", title: "rca", purpose: "explain", completion_criteria: "explained", parent_id: r1.id,
      opened_on_event_ids: [logDecision(t.db, r1, "judged the form", "auditor", t.clock.now(), "worker")],
    }, t.clock.now(), BOARD_ACTOR_ID, "board")
    : humanDecomposeTaskViaWebui(t.db, repairUnder(r1)[0]!, { reason: "split", children: [{ title: "half", purpose: "p", completion_criteria: "c" }] }, t.clock.now())[0]!;
  await runNow(t, readerTask.id);

  expect((await context(readerTask.id)).parent).not.toHaveProperty("reviewed_task_request");
});

const strangerEdit = { ...ISSUE, body: "知らない人の本文", editor: "stranger", lastEditedAt: "2026-12-02T00:00:00Z", roles: { stranger: "read" } };

// ADR 0458 決定5・6: 決着した W にも子として1枚だけ立ち、W の status は変わらない
it("決着した W の未承認の版は、修理子を pickup で止めて W の子に question を1枚だけ立て、進めると答えると修理子が走り W は done のまま", async () => {
  const { w, r1 } = await reviewedTask();
  const [first, second] = repairUnder(r1, [REPAIR, { ...REPAIR, title: "restore the label" }]);
  t.github.scriptIssue(49, strangerEdit);

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  const open = (await questions(t)).filter((q: any) => q.status === "todo");
  expect(open.map((q: any) => q.parent_id)).toEqual([w.id]);
  expect(open[0].question_items[0].options).toEqual(["proceed with this version", "fix the issue and reread"]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${w.id}`)).json.status).toBe("done");

  expect((await api(t.baseUrl, "POST", `/api/tasks/${open[0].id}/answer`, { answers: ["proceed with this version"] })).status).toBe(200);
  await t.clock.advance(HOUR);

  expect(t.worker.started.map(({ id }) => id)).toEqual([first!.id]);
  expect(second).toBeDefined();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${w.id}`)).json.status).toBe("done");
});
