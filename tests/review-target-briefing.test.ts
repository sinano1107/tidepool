import { afterEach, expect, it, vi } from "vitest";
import { completeTask, getTask, listChildren, registerTask, type Task } from "../src/tasks.js";
import {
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

/** 統合レビューを挟む読み手の親の文面に、レビュー対象の頼まれたことが別の欄で載り、レビュー対象の未承認の版は読み手を pickup で止める
 *  (ADR 0458 決定2・4・5)。文面と門は scheduler の pickup の中の閉包なので get_current_task と盤面の境界で見る —— どの task が
 *  どの対象に着くかは domain の釘(tests/review-target.test.ts)、question の答えの組と held は tests/issue-version-waiting.test.ts。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let t: Tidepool;
afterEach(() => t?.stop());

const ISSUE = { title: "fix the login form", body: "the login form drops the password field", comments: [] };
const ABOUT = "What the task the integration reviews above you are reviewing was asked to do: the scope your repair, or your review, is held to.";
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

const reviewsOf = (taskId: string) => listChildren(t.db, taskId).filter((child) => child.type === "review");
const repairUnder = (review: Task) => humanDecomposeTaskViaWebui(t.db, review, { reason: "the review found a gap", children: [REPAIR] }, t.clock.now())[0]!;

/** 完了した W と、完了で立った統合レビュー(`review_by` の reviewer ごとに1本)。`issueBacked` なら W は #49 を参照する。 */
async function reviewedTask({ issueBacked = true, review_by }: { issueBacked?: boolean; review_by?: string[] } = {}) {
  const { workspace, issue_repo } = await makeIssueWorkspace("tidepool");
  t = await bootTidepool({ workspace });
  t.github.scriptIssue(49, ISSUE);
  const w = registerTask(
    t.db,
    issueBacked
      ? { type: "work", workspace: "tidepool", github_issue_number: 49, issue_repo, review_by }
      : { type: "work", workspace: "tidepool", title: "tidy the form", purpose: "keep the login form tidy", completion_criteria: "the form is tidy" },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  seedTaskBranch(t.db, workspace, w.id);
  completeTask(t.db, getTask(t.db, w.id)!, WORK_COMPLETION, "deckhand", t.clock.now(), "worker");
  return { w, reviews: reviewsOf(w.id) };
}

it("修理子の親の文面は review のまま、レビュー対象の issue を信頼の判定を通した展開で reviewed_task_request に受ける", async () => {
  const { w, reviews: [r1] } = await reviewedTask();
  const f1 = repairUnder(r1!);
  await runNow(t, f1.id);

  const { parent } = await context(f1.id);

  expect(parent).toMatchObject({ id: r1!.id, title: r1!.title, purpose: r1!.purpose, completion_criteria: r1!.completion_criteria });
  expect(parent).not.toHaveProperty("issue");
  expect(parent.reviewed_task_request).toEqual({
    about: ABOUT, id: w.id, title: ISSUE.title, purpose: `## body (written by maintainer)\n\n${ISSUE.body}`,
    completion_criteria: "See the issue content above for completion criteria.", issue: { number: 49, state: "open" },
  });
});

it("レビュー対象が issue を参照しなければ、対象の title / purpose / 完了基準が同じ欄に載る", async () => {
  const { w, reviews: [r1] } = await reviewedTask({ issueBacked: false });
  const f1 = repairUnder(r1!);
  await runNow(t, f1.id);

  expect((await context(f1.id)).parent.reviewed_task_request).toEqual({
    about: ABOUT, id: w.id, title: "tidy the form", purpose: "keep the login form tidy", completion_criteria: "the form is tidy",
  });
});

// ADR 0458 決定5: 決着した W の未承認の版は読み手の pickup で止まり、question は W に1枚 —— reviewer が2人でも
it("決着した W の未承認の版は、W の2つの統合レビューのどちらも spawn させず、W の子に question を1枚だけ立てる", async () => {
  const { w, reviews } = await reviewedTask({ review_by: ["fugu", "fake-worker"] });
  expect(reviews).toHaveLength(2);
  t.github.scriptIssue(49, { ...ISSUE, body: "知らない人の本文", editor: "stranger", lastEditedAt: "2026-12-02T00:00:00Z", roles: { stranger: "read" } });

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  expect((await questions(t)).filter((q: any) => q.status === "todo").map((q: any) => q.parent_id)).toEqual([w.id]);
});
