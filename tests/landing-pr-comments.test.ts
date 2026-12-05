import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceConfig } from "../src/workspace.js";
import {
  api,
  attachChild,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeLandingWorkspace,
  makeWorkspace,
  nextPoll,
  registerWork,
  type Tidepool,
} from "./harness.js";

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

const repairSection = (id: string, title = "repair the login fix") =>
  `# ${title} (task ${id})\n\n## Completion report\n\ndone as specified\n\n## Verification\n\nchecked against the completion criteria`;
const reviewSection = (id: string) => `# review: fix login (task ${id})\n\n## Completion report\n\nthe deliverable meets its completion criteria`;

// #4152 / ADR 0453 決定7: PR が開いた後に根のブランチへ入った修理子の完了報告と木の文脈を、収束が PR の宣言の repo へ1つのコメントで足す
it("PR が開いた後に merge back された修理子は、その完了報告と木の文脈と帰属の段落を載せたコメント1つになって PR に届く", async () => {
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
  const decomposed = await callAsTask(t, reviewId, "decompose", {
    reason: "the null check is missing",
    children: [{ title: "add the null check", purpose: "fix the finding", completion_criteria: "the null check exists" }],
  });
  expect(decomposed.isError ?? false, JSON.stringify(decomposed.content)).toBe(false);
  await t.clock.advance(HOUR);
  const repair = t.worker.started.at(-1)!;
  expect(repair.parent_id).toBe(reviewId);
  commitWork(checkoutOf(t.db, repair.id), "null-check.txt", "checked\n");
  const completed = await completeViaMcp(t, repair.id);
  expect(completed.isError ?? false, JSON.stringify(completed.content)).toBe(false);
  expect(t.github.requests).toEqual([]);

  await completeIntegrationReviews(t, root.id);

  const prNumber = (await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.pr_number;
  expect(commentsOf()).toEqual([
    {
      ref: { path: workspace.path, number: prNumber },
      body:
        `${repairSection(repair.id, "add the null check")}\n\n${reviewSection(reviewId)}\n\n` +
        `🦀 fake-worker · task ${repair.id} · tidepool\n\n🐡 fugu · task ${reviewId} · tidepool`,
    },
  ]);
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

// ADR 0451 決定2: gh の出力から id を読めなくてもコメントは GitHub に載った —— 載せた記録を id 無しで刻み、次の収束で重ねない
it("コメントの id を gh の出力から読めなくても載せた記録を id 無しで刻み、次の収束は同じ task を載せ直さない", async () => {
  const { workspace } = await makeLandingWorkspace("pr-comment-unread-id");
  await boot(workspace);
  t.github.scriptUnreadWriteOutput();

  const root = await landRoot();
  await nextPoll(t);

  expect(t.github.issueComments).toHaveLength(1);
  expect(await commentEvents(root.id)).toEqual([{ kind: "pr_comment_posted", pr_number: root.pr_number, task_ids: [root.reviewId], comment_id: null }]);
});
