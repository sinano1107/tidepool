import { afterEach, expect, it, vi } from "vitest";
import { GITHUB_BODY_MAX } from "../src/github-body.js";
import { getTask, recordTaskLog } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { api, attachChild, bootTidepool, callAsTask, checkoutOf, commitWork, completeIntegrationReviews, completeIntegrationReviewViaMcp, completeViaMcp, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeLandingWorkspace, makeWorkspace, nextPoll, questions, registerWork, repairFiling, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const ICONS = { "fake-worker": "🦀", fugu: "🐡" };

async function boot(workspace: WorkspaceConfig): Promise<void> {
  t = await bootTidepool({ workspace, registryCandidates: { assignees: ["fake-worker"], builtIns: [], workspaces: [workspace.name], icons: ICONS } });
}

/** 根を完了させる。返すのは根と、盤面が立てた統合レビューの id。 */
async function completeRoot(): Promise<{ root: any; reviewId: string }> {
  const root = await registerWork(t, "fix login");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, root.id), "login.txt", "fixed\n");
  await completeViaMcp(t, root.id);
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.type === "review" && task.parent_id === root.id);
  return { root, reviewId: review.id };
}

/** 根を完了させ、統合レビューを「指摘なし」で閉じて PR を開かせる。 */
async function landRoot(): Promise<any> {
  const { root, reviewId } = await completeRoot();
  await completeIntegrationReviews(t, root.id);
  return { ...(await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json, reviewId };
}

const commentEvents = async (rootId: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${rootId}/events`)).json
    .filter((event: any) => event.kind === "pr_comment_posted" || event.kind === "pr_comment_failed")
    .map((event: any) => event.payload);

const commentsOf = (from = 0) => t.github.issueComments.slice(from).map(({ ref, body }) => ({ ref, body }));

/** 統合レビューが指摘を修理子1つに分解し、修理子が commit して完了する —— PR の作成の前に根のブランチへ入る。返すのは修理子の id。 */
async function reviewSplitsRepair(reviewId: string): Promise<string> {
  const decomposed = await callAsTask(t, reviewId, "decompose", repairFiling({ title: "add the null check" }));
  expect(decomposed.isError ?? false, JSON.stringify(decomposed.content)).toBe(false);
  await t.clock.advance(HOUR);
  const repair = t.worker.started.at(-1)!;
  expect(repair.parent_id).toBe(reviewId);
  commitWork(checkoutOf(t.db, repair.id), "null-check.txt", "checked\n");
  const completed = await completeViaMcp(t, repair.id);
  expect(completed.isError ?? false, JSON.stringify(completed.content)).toBe(false);
  return repair.id;
}

/** 根に付けた修理子を拾い、commit して完了させる —— 根のブランチへ merge back され、収束が走る。 */
async function completeRepair(rootId: string): Promise<string> {
  const repair = attachChild(t, rootId, "repair the login fix");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "repaired\n");
  const result = await completeViaMcp(t, repair.id);
  expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
  return repair.id;
}

/** setup のみ: task の作業記録に指摘を1件残す(字数の上限は掛からない)。 */
const leaveFinding = (id: string, finding: string) =>
  recordTaskLog(t.db, getTask(t.db, id)!, { findings: [{ finding, handling: "left", reason: "cosmetic" }] }, "fake-worker", t.clock.now(), "worker");

const repairSection = (id: string, title = "repair the login fix") =>
  `# ${title} (task ${id})\n\n## Conclusion\n\ndone as specified\n\n## Checked\n\n- checked against the completion criteria (confidence: high)`;
/** レビューが渡した指摘への答え —— 修理と見届けの両方が書く(ADR 0551 決定4・6)。 */
const GIVEN_ANSWERED = "- the given findings\n  - Handling: fixed\n  - Reason: they are repaired";
/** `split` は修理を立てた review: 初回の指摘も載る(spec #5662「人間の完了と PR」)。 */
const reviewSection = (id: string, { split = false } = {}) =>
  `# review: fix login (task ${id})\n\n## Conclusion\n\nthe deliverable meets its completion criteria\n\n## Checked\n\n- read the diff against the criteria (confidence: high)` +
  (split ? `\n\n## Findings\n\n- a gap\n  - Handling: repair\n${GIVEN_ANSWERED}` : "");

// #4152 / ADR 0453 決定7: PR が開いた後に根のブランチへ入った修理子の作業記録を、収束が PR の宣言の repo へ1つのコメントで足す
it("PR が開いた後に merge back された修理子は、その作業記録から組んだ文と帰属の段落を載せたコメント1つになって PR に届く", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-repair");
  await boot(workspace);
  const root = await landRoot();
  const before = t.github.issueComments.length;

  const repairId = await completeRepair(root.id);

  expect(commentsOf(before)).toEqual([
    { ref: { path: workspace.path, number: root.pr_number }, body: `${repairSection(repairId)}\n\n🦀 fake-worker · task ${repairId} · tidepool` },
  ]);
});

// #4152 / ADR 0092・ADR 0455 決定6: 着地は統合レビューを待つので、その findings は PR より先に揃う —— PR が開いた収束で載り、次の収束では重ねない
it("根の統合レビューの findings は PR が開いた収束でコメントになり、次の収束は何も載せない", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-review");
  await boot(workspace);

  const root = await landRoot();
  await nextPoll(t);

  expect(commentsOf()).toEqual([
    { ref: { path: workspace.path, number: root.pr_number }, body: `${reviewSection(root.reviewId)}\n\n🐡 fugu · task ${root.reviewId} · tidepool` },
  ]);
});

// #4152 / ADR 0455 決定6: 統合レビューが分解した修理子は、根の完了の後・PR の作成の前に根のブランチへ入る —— PR が開いた収束で、統合レビューと完了の順に1つのコメントに
it("根の完了から PR の作成までに入った統合レビューの修理子は、PR が開いた収束で統合レビューと完了の順に1つのコメントに載る", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-before-pr");
  await boot(workspace);
  const { root, reviewId } = await completeRoot();
  const repairId = await reviewSplitsRepair(reviewId);
  expect(t.github.requests).toEqual([]);

  await completeIntegrationReviews(t, root.id);

  const prNumber = (await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.pr_number;
  expect(commentsOf()).toEqual([
    {
      ref: { path: workspace.path, number: prNumber },
      body:
        `${repairSection(repairId, "add the null check")}\n\n## Findings\n\n${GIVEN_ANSWERED}\n\n🦀 fake-worker · task ${repairId} · tidepool\n\n` +
        `${reviewSection(reviewId, { split: true })}\n\n🐡 fugu · task ${reviewId} · tidepool`,
    },
  ]);
});

// spec #4144: 1つにまとめると GitHub の上限で切れるなら task ごとのコメントに分ける —— 切れるのは長い task 自身だけで印はその task を名指し、
// 後に完了した統合レビューの findings は欠けずに届き、どのコメントも GitHub が受けた後に記録される
it("まとめると上限を超えるなら task ごとのコメントに分け、長い修理子だけを切って統合レビューの findings はそのまま届け、コメントごとに記録する", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-split");
  await boot(workspace);
  const { root, reviewId } = await completeRoot();
  const repairId = await reviewSplitsRepair(reviewId);
  leaveFinding(repairId, "x".repeat(GITHUB_BODY_MAX));

  await completeIntegrationReviews(t, root.id);

  const prNumber = (await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.pr_number;
  const [repairComment, reviewComment, ...rest] = commentsOf();
  expect(rest).toEqual([]);
  expect(repairComment!.body.length).toBeLessThanOrEqual(GITHUB_BODY_MAX);
  expect(repairComment!.body).toContain(`The full text is in board task ${repairId}.`);
  expect(repairComment!.body.endsWith(`🦀 fake-worker · task ${repairId} · tidepool`)).toBe(true);
  expect(reviewComment).toEqual({ ref: { path: workspace.path, number: prNumber }, body: `${reviewSection(reviewId, { split: true })}\n\n🐡 fugu · task ${reviewId} · tidepool` });
  expect(await commentEvents(root.id)).toEqual([
    { kind: "pr_comment_posted", pr_number: prNumber, task_ids: [repairId], comment_id: expect.any(Number) },
    { kind: "pr_comment_posted", pr_number: prNumber, task_ids: [reviewId], comment_id: expect.any(Number) },
  ]);
});

it("取りやめた task は、作業記録を残していてもどのコメントにも載らない", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-cancelled");
  await boot(workspace);
  const root = await landRoot();
  const cancelled = attachChild(t, root.id, "try another fix");
  leaveFinding(cancelled.id, "the other fix does not hold");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${cancelled.id}/cancel`, {})).status).toBe(200);
  const before = t.github.issueComments.length;

  const repairId = await completeRepair(root.id);

  expect(commentsOf(before)).toEqual([
    { ref: { path: workspace.path, number: root.pr_number }, body: `${repairSection(repairId)}\n\n🦀 fake-worker · task ${repairId} · tidepool` },
  ]);
  expect(t.github.issueComments.some(({ body }) => body.includes(cancelled.id))).toBe(false);
});

// #4152: 載せるのは done の work と統合レビューだけ —— 人間が根に付けた review は、PR が開いた後に完了してもどのコメントにも載らない
it("PR が開いた後に完了した統合レビューでない review は、後の修理子のコメントにも載らない", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-plain-review");
  await boot(workspace);
  const root = await landRoot();
  const review = attachChild(t, root.id, "look at the login fix again", undefined, "review");
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  const reviewed = await completeIntegrationReviewViaMcp(t, review.id);
  expect(reviewed.isError ?? false, JSON.stringify(reviewed.content)).toBe(false);
  const before = t.github.issueComments.length;

  const repairId = await completeRepair(root.id);

  expect(commentsOf(before)).toEqual([
    { ref: { path: workspace.path, number: root.pr_number }, body: `${repairSection(repairId)}\n\n🦀 fake-worker · task ${repairId} · tidepool` },
  ]);
  expect(t.github.issueComments.some(({ body }) => body.includes(review.id))).toBe(false);
});

// #4152: 載らなかったコメントは理由つきで根に刻み、着地の verdict は変えず(昇格の失敗 question を立てない)、次の収束が撃ち直す。
// 理由も集合も同じ失敗は回ごとに重ねて刻まない
it("GitHub がコメントを拒めば理由を根に1回だけ刻んで PR の着地は止めず、拒まなくなった次の収束で同じ task を載せる", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-retry");
  await boot(workspace);
  t.github.scriptCommentFailure(new Error("HTTP 403: Resource not accessible by integration"));

  const root = await landRoot();
  await nextPoll(t);

  expect(root.pr_number).not.toBeNull();
  expect(commentsOf()).toEqual([]);
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.type === "question" && task.status === "todo")).toEqual([]);
  expect(await commentEvents(root.id)).toEqual([
    { kind: "pr_comment_failed", pr_number: root.pr_number, task_ids: [root.reviewId], reason: "HTTP 403: Resource not accessible by integration" },
  ]);

  t.github.scriptCommentFailure(null);
  await nextPoll(t);

  await vi.waitFor(() => expect(commentsOf()).toEqual([
    { ref: { path: workspace.path, number: root.pr_number }, body: `${reviewSection(root.reviewId)}\n\n🐡 fugu · task ${root.reviewId} · tidepool` },
  ]));
});

// ADR 0289: purely-local の workspace の根はローカルに着地する —— PR が無く、コメントも無い
it("ローカルに着地する根には、統合レビューの後も修理子の後もコメントを載せない", async () => {
  const workspace = await makeWorkspace("pr-comment-local");
  await boot(workspace);
  const root = await landRoot();
  expect(root.pr_number).toBeNull();

  await completeRepair(root.id);

  expect(t.github.issueComments).toEqual([]);
  expect(await commentEvents(root.id)).toEqual([]);
});

// GitHubClient.addIssueComment の契約: `UnreadCommentIdError` は gh の出力から id を読めなかっただけで、コメントは GitHub に載った —— 載せた記録を id 無しで刻み、次の収束で重ねない
it("コメントの id を gh の出力から読めなくても載せた記録を id 無しで刻み、次の収束は同じ task を載せ直さない", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-unread-id");
  await boot(workspace);
  t.github.scriptUnreadWriteOutput();

  const root = await landRoot();
  await nextPoll(t);

  expect(t.github.issueComments).toHaveLength(1);
  expect(await commentEvents(root.id)).toEqual([{ kind: "pr_comment_posted", pr_number: root.pr_number, task_ids: [root.reviewId], comment_id: null }]);
});

// ADR 0466 決定5・9: 完了の門が止めた完了を盤面が通しても、コメントの帰属は完了を出した worker(実行の事実)で、assignee や既定 agent を読み替えない。
// 報告の後に盤面が戻した指示の file の節もコメントに届く
it("revert and continue で盤面が完了を通した修理子のコメントは、assignee でも既定 agent でもなく完了を出した worker を名指し、戻した指示の file の節を持つ", async () => {
  const { workspace, publish } = await makeLandingWorkspace("pr-comment-approved-stop");
  publish("CLAUDE.md", "Follow the house rules.\n", "add the house rules");
  git(workspace.path, "pull", "--ff-only", "origin", "main");
  await boot(workspace);
  const root = await landRoot();
  const before = t.github.issueComments.length;
  // 完了を出すのは fugu(既定 agent の fake-worker とは別)
  const repair = attachChild(t, root.id, "repair the login fix", "fugu");
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, repair.id), "CLAUDE.md", "Write short sentences.\n");
  const completed = await completeViaMcp(t, repair.id);
  expect(completed.isError ?? false, JSON.stringify(completed.content)).toBe(false);
  // setup のみ: 列を完了を出した worker と別の名前にする —— 消した規則(盤面の完了を assignee に読み替える)なら kani を名指す
  t.db.prepare("UPDATE tasks SET assignee = 'kani' WHERE id = ?").run(repair.id);
  const stop = (await questions(t)).find((q: any) => q.parent_id === repair.id && q.status === "todo");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: ["revert and continue"] });

  expect(answered.status, JSON.stringify(answered.json)).toBe(200);
  await vi.waitFor(() => expect(commentsOf(before)).toHaveLength(1));
  const { body } = commentsOf(before)[0]!;
  const reverted = (await api(t.baseUrl, "GET", `/api/tasks/${repair.id}/events`)).json.find((e: any) => e.kind === "instruction_reverted");
  expect(body).toContain("## Instruction files reverted by the board");
  expect(body).toContain(`Commit ${reverted.payload.commit}`);
  expect(body.endsWith(`🐡 fugu · task ${repair.id} · tidepool`)).toBe(true);
});
