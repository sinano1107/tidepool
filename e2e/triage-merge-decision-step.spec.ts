import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { listBoard, recordPrOpened, registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { fakeHead } from "../tests/fakes.js";
import { completedWork, git, HOUR, logLine, registerQuestion, registerWork, settleReviews, type Tidepool } from "../tests/harness.js";
import { expect, objectInConversation, test } from "./fixtures.js";

/** 着地 question を盤面の DB へ直に立てる — `registerLocalMergeQuestion` と同じ形
 *  (`pending_local_merge_task_id` を持つ question)。着地の門そのものは vitest 側
 *  (層1/層2)が覆っているので、この spec の主題は画面だけ。 */
function landQuestion(t: Tidepool, taskId: string, title: string) {
  return registerQuestion(t, {
    title,
    purpose: "the completed task branch awaits a merge decision",
    completion_criteria: "a human decides whether to land the completed task branch",
    question: [{ title, options: ["merge", "hold"], recommendation: "merge" }],
    question_kind: { kind: "local_merge", task_id: taskId, tip: null },
  });
}

test("一本道は5段で、着地 question は質問ステップではなく merge 判断ステップに出る(ADR 0092 決定4)", async ({
  boot,
  page,
}) => {
  const t = await boot();
  const work = await registerWork(t, "the branch that waits to land");
  landQuestion(t, work.id, "land completed task: the branch that waits to land");
  registerQuestion(t, {
    title: "which way?",
    purpose: "an agent escalated a decision",
    completion_criteria: "the answer is recorded",
    question: [{ title: "which way?", options: ["left", "right"], recommendation: "left" }],
  });

  await page.goto(t.baseUrl);

  await expect(page.getByText("1 / 5 — questions")).toBeVisible();
  await expect(page.getByText("which way?").first()).toBeVisible();
  await expect(page.getByText("land completed task:")).toHaveCount(0);

  await page.getByRole("button", { name: /^Conversations/ }).click();
  await expect(page.getByText("2 / 5 — conversations")).toBeVisible();

  await page.getByRole("button", { name: "Merge decisions" }).click();
  await expect(page.getByText("3 / 5 — merge decisions")).toBeVisible();
  await expect(page.getByText("land completed task:").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /^merge/ })).toBeVisible();

  await page.getByRole("button", { name: "Queue check" }).click();
  await expect(page.getByText("4 / 5 — queue")).toBeVisible();

  await page.getByRole("button", { name: "Wrap up" }).click();
  await expect(page.getByText("5 / 5 — commit")).toBeVisible();
});

test("会話で異議を打ったタスクの着地 question は、件数と理由の1行になり merge ボタンが出ない(ADR 0092 決定5)", async ({
  boot,
  page,
}) => {
  const t = await boot();
  const work = await registerWork(t, "the objected branch");
  await t.clock.advance(HOUR);
  logLine(t, work.id, "異議を打たれる判断");
  landQuestion(t, work.id, "land completed task: the objected branch");

  await page.goto(t.baseUrl);
  await expect(page.getByText("2 / 5 — conversations")).toBeVisible();

  // 異議はこの面に来るまでに打たれる — 凍結した snapshot ではなく、merge 判断に
  // 入る瞬間の盤面が回答可否を答えなければ、押せば 409 になる merge ボタンが出る
  await objectInConversation(page, page.getByRole("button", { name: "the objected branch" }), "異議を打たれる判断", "この判断のまま着地させたくない");

  await page.getByRole("button", { name: "Merge decisions" }).click();

  await expect(page.getByText("1 landing question not yet answerable — objections not handed over to repair yet")).toBeVisible();
  await expect(page.getByRole("button", { name: /^merge/ })).toHaveCount(0);
  // 答えられなくても、題が見え、会話は開ける(#5678)
  await expect(page.getByText("land completed task: the objected branch")).toBeVisible();
  await page.getByRole("button", { name: "会話を開く" }).click();
  await expect(page.getByTestId("conversation").getByText("異議を打たれる判断")).toBeVisible();
});

test("merge 判断のカードから開いた会話で異議を打って閉じると、段を移らなくてもカードは答えられない行になる(ADR 0092 決定5)", async ({ boot, page }) => {
  const t = await boot();
  const work = await registerWork(t, "the objected branch");
  await t.clock.advance(HOUR);
  logLine(t, work.id, "異議を打たれる判断");
  const question = landQuestion(t, work.id, "land completed task: the objected branch");

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Merge decisions" }).click();
  const card = page.getByTestId(`question-card-${question.id}`);
  await objectInConversation(page, card.getByRole("button", { name: "会話を開く" }), "異議を打たれる判断", "この判断のまま着地させたくない");

  await expect(page.getByText("1 landing question not yet answerable — objections not handed over to repair yet")).toBeVisible();
  await expect(page.getByRole("button", { name: /^merge/ })).toHaveCount(0);
});

// 注釈の導きは vitest の domain 層が言い、ここは欄から画面への配線だけ(ADR 0107)
test("人間の merge の回答を待つ conflict の注釈が付いた question は、着地できる数に入り、答えれば盤面が解くと言う(#5007)", async ({ boot, page }) => {
  const t = await boot();
  const at = t.clock.now();
  const root = completedWork(t.db, at, "tako");
  recordPrOpened(t.db, root, 7, fakeHead(7), at, { merge: "escalate" }, undefined);
  appendEvent(t.db, { taskId: root.id, at, actorId: BOARD_ACTOR_ID, origin: "board", payload: { kind: "pr_conflict_left", pr_number: 7, head: fakeHead(7) } });
  // 完了時レビューが残る間は門が閉じ、答えられない
  settleReviews(t.db, at);

  await page.goto(t.baseUrl);
  await expect(page.getByText("2 / 5 — conversations")).toBeVisible();
  await page.getByRole("button", { name: "Merge decisions" }).click();

  await expect(page.getByText("1 branch ready to land.")).toBeVisible();
  await expect(page.getByText(/^this PR conflicts with the protected branch — answer merge/)).toBeVisible();
  await expect(page.getByText(/merge is refused until/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^merge/ })).toBeVisible();
});

/** 盤面の DB へ直に登録した根 —— `registerWork` の口は poll を撃ち、拾いがタスクブランチを切る。 */
const rootOf = (t: Tidepool, title: string) =>
  registerTask(t.db, { type: "work", title, purpose: "p", completion_criteria: "c" }, t.clock.now(), BOARD_ACTOR_ID, "board");

/** `root` に PR を開き、その merge question の id を返す。盤面が push した記録の head は checkout に無いので、根のブランチがあれば積み残しと読む。 */
function leftBehindPr(t: Tidepool, workspace: WorkspaceConfig, root: Task, prNumber: number) {
  recordPrOpened(t.db, root, prNumber, fakeHead(prNumber), t.clock.now(), { merge: "escalate" }, undefined);
  git(workspace.path, "branch", `task/${root.id}`);
  return listBoard(t.db).find((row) => row.question_pending_merge_pr === prNumber)!.id;
}

test("積み残しのある着地 question はカードが残って hold と答えられ、ready to land に数えず、merge が拒まれる理由を添える", async ({ boot, workspace, page }) => {
  const place = await workspace("left-behind");
  const t = await boot({ workspace: place });
  landQuestion(t, rootOf(t, "the branch that is ready").id, "land completed task: the branch that is ready");
  const lacking = leftBehindPr(t, place, rootOf(t, "the PR that lacks a repair"), 7);
  const both = rootOf(t, "the PR that also waits for main");
  const lackingAndWaiting = leftBehindPr(t, place, both, 8);
  appendEvent(t.db, {
    taskId: both.id, at: t.clock.now(), actorId: BOARD_ACTOR_ID, origin: "board",
    payload: { kind: "ci_protected_branch_checked", pr_number: 8, head: fakeHead(8), base: "b".repeat(40), result: "failure" },
  });

  await page.goto(t.baseUrl);
  await page.getByRole("button", { name: "Merge decisions" }).click();

  await expect(page.getByText("1 branch ready to land.")).toBeVisible();
  const missing = "some finished work is missing from what would merge — merge is refused until it is there";
  await expect(page.getByTestId(`landing-wait-${lacking}`)).toHaveText(missing);
  await expect(page.getByTestId(`landing-wait-${lackingAndWaiting}`)).toHaveText(
    `this PR waits for the protected branch, whose CI is red — merge is refused until the PR's own CI is green · ${missing}`,
  );

  const card = page.getByTestId(`question-card-${lacking}`);
  await card.getByRole("button", { name: /^hold/ }).click();
  await card.getByRole("button", { name: "Submit" }).click();
  await expect(card.getByRole("button", { name: "Submit" })).toHaveCount(0);
  await expect(card.getByRole("alert")).toHaveCount(0);
});
