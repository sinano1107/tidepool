import { afterEach, expect, it, vi } from "vitest";
import type { IssueVersion } from "../src/issue-trust.js";
import { registerTask } from "../src/tasks.js";
import { FakeDraftClient } from "./fakes.js";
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
  seedTaskBranch,
  type Tidepool,
} from "./harness.js";

/** 登録はタイトルと本文の版への承認で、承認の後の信頼できない編集は spawn を止めて1枚の question になる(ADR 0451 決定6、#4087)。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const V1 = { title: "ログイン画面のバグ", body: "再現手順: ...", comments: [] };
/** 信頼できない書き手(read だけの login)が自分で立てた issue —— 登録で人間が承認するまで、その版は信頼されない。 */
const strangersIssue = { ...V1, author: "stranger", roles: { stranger: "read", owner: "admin" } };

let issueRepo: string;
let workspace: Awaited<ReturnType<typeof makeIssueWorkspace>>["workspace"];
async function boot(draftClient?: FakeDraftClient) {
  ({ workspace, issue_repo: issueRepo } = await makeIssueWorkspace("tidepool"));
  t = await bootTidepool({ workspace, draftClient });
}

/** 登録の扉が strangersIssue の V1(改題も編集も無い)を読んで承認した task —— 扉の登録は後ろの pickup を即座に撃つので、版を書き換えてから
 *  pickup させるテストは domain の登録を使う。扉が印を書くことは登録のテストが見る。 */
const V1_APPROVED: IssueVersion = { title: null, body: { by: "stranger", at: null } };
const approvedTask = (number: number, version: IssueVersion | undefined = V1_APPROVED) =>
  registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: number, issue_repo: issueRepo, issue_version: version }, t.clock.now(), ...HUMAN_WEBUI);

async function registerIssue(number: number) {
  const res = await api(t.baseUrl, "POST", "/api/tasks", { type: "work", github_issue_number: number, workspace: "tidepool" });
  expect(res.status).toBe(201);
  return res.json;
}

const openVersionQuestions = async () => (await questions(t)).filter((q: any) => q.status === "todo" && q.title.startsWith("issue version awaits approval"));

it("登録した V1 → write 権限の人間が V2 へ編集 → 信頼できない書き手が本文とタイトルを V1 の文字へ戻すと、pickup は spawn せず question を1枚だけ立てる", async () => {
  await boot();
  const task = approvedTask(49);
  t.github.scriptIssue(49, {
    ...strangersIssue, title: "人間が直した題", body: "人間が直した本文",
    titleRenamed: { by: "owner", at: "2026-12-02T00:00:00Z" }, editor: "owner", lastEditedAt: "2026-12-02T00:00:00Z",
  });
  t.github.scriptIssue(49, {
    ...strangersIssue,
    titleRenamed: { by: "stranger", at: "2026-12-03T00:00:00Z" }, editor: "stranger", lastEditedAt: "2026-12-03T00:00:00Z",
  });

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  const open = await openVersionQuestions();
  expect(open).toHaveLength(1);
  expect(open[0].parent_id).toBe(task.id);
  expect(open[0].question_items[0].options).toEqual(["proceed with this version", "cancel"]);
});

it("信頼できない書き手の issue の登録は、応答でその書き手を名指し、その版を承認するので、その版のままの pickup は spawn する", async () => {
  await boot();
  t.github.scriptIssue(49, { ...strangersIssue, editor: "stranger", lastEditedAt: "2026-12-01T00:00:00Z" });

  const task = await registerIssue(49);
  expect(task.notice).toBe(
    "registering this issue approves its title (written by stranger) and body (edited by stranger) as they are now, though the board does not trust their writer",
  );

  await t.clock.advance(HOUR);
  expect(t.worker.started.map((started) => started.id)).toEqual([task.id]);
  expect(await openVersionQuestions()).toEqual([]);
});

// 登録の門の検査と承認の印は同じ1回の読み —— 人間は門が検査した版を承認し、検査の最中に付いた編集は承認しない
it("登録の門の検査の最中に信頼できない書き手が本文を編集しても、承認は検査した版にだけ掛かり、pickup は止まる", async () => {
  class EditingDuringInspection extends FakeDraftClient {
    override async inspectIssue(issue: Parameters<FakeDraftClient["inspectIssue"]>[0]) {
      t.github.scriptIssue(49, { ...strangersIssue, body: "検査の後に書き換えた", editor: "stranger", lastEditedAt: "2026-12-02T00:00:00Z" });
      return super.inspectIssue(issue);
    }
  }
  const draftClient = new EditingDuringInspection();
  await boot(draftClient);
  t.github.scriptIssue(49, strangersIssue);

  await registerIssue(49);
  expect(draftClient.inspected.map(({ body }) => body)).toEqual(["再現手順: ..."]);

  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);
  expect(await openVersionQuestions()).toHaveLength(1);
});

it("信頼できる書き手だけの issue の登録は、書き手を名指さない", async () => {
  await boot();
  t.github.scriptIssue(49, V1);

  expect((await registerIssue(49)).notice).toBeUndefined();
});

/** strangersIssue の本文を信頼できない書き手がもう一度編集した版。 */
const strangerEdit = (body: string, at: string) => ({ ...strangersIssue, body, editor: "stranger", lastEditedAt: at });
const statusOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}`)).json.status;
const answer = (questionId: string, choice: string) => api(t.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers: [choice] });

/** 承認済みの issue つきの親と、親の文面を pickup で読む2つの子。 */
async function parentWithChildren() {
  await boot();
  t.github.scriptIssue(49, strangersIssue);
  const parent = approvedTask(49);
  seedTaskBranch(t.db, workspace, parent.id);
  const children = humanDecomposeTaskViaWebui(t.db, parent, {
    reason: "split the work",
    children: [
      { title: "first half", purpose: "do the first half", completion_criteria: "done" },
      { title: "second half", purpose: "do the second half", completion_criteria: "done" },
    ],
  }, t.clock.now());
  return { parent, children };
}

it("親の文面を読む子が信頼できない編集を見つけると、question は親に1枚だけ立ち、子はどれも spawn せず、キューで親の issue の版の承認待ちと名指して skipped に見える", async () => {
  const { parent, children } = await parentWithChildren();
  t.github.scriptIssue(49, strangerEdit("書き換えた本文", "2026-12-02T00:00:00Z"));

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  const open = await openVersionQuestions();
  expect(open.map((q: any) => q.parent_id)).toEqual([parent.id]);
  const queue = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks;
  for (const child of children) {
    expect(queue.find((row: any) => row.id === child.id)).toMatchObject({ status: "skipped", awaiting_issue_version: { task_id: parent.id, question_id: open[0].id } });
  }
});

it("cancel の答えは親の木を倒す", async () => {
  const { parent, children } = await parentWithChildren();
  t.github.scriptIssue(49, strangerEdit("書き換えた本文", "2026-12-02T00:00:00Z"));
  await t.clock.advance(HOUR);
  const [question] = await openVersionQuestions();

  expect((await answer(question.id, "cancel")).status).toBe(200);

  expect(await Promise.all([parent, ...children].map((task) => statusOf(task.id)))).toEqual(["cancelled", "cancelled", "cancelled"]);
});

it("「この版で進める」は question が見せた版だけを承認する —— 開いている間の編集は次の pickup をまた止め、承認した版なら spawn し、走っている session は後の編集で止まらず、その後の信頼できない編集はまた止める", async () => {
  await boot();
  t.github.scriptIssue(49, strangerEdit("V2", "2026-12-02T00:00:00Z"));
  const task = approvedTask(49);
  await t.clock.advance(HOUR);
  const [shownV2] = await openVersionQuestions();

  // question が開いている間の編集 —— 進める答えは見せた V2 にだけ掛かる
  t.github.scriptIssue(49, strangerEdit("V3", "2026-12-03T00:00:00Z"));
  await answer(shownV2.id, "proceed with this version");
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);
  const [shownV3] = await openVersionQuestions();
  expect(shownV3.purpose).toContain("V3");

  await answer(shownV3.id, "proceed with this version");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((started) => started.id)).toEqual([task.id]);

  // 走っている session は信頼できる版を spawn で受け取っている —— 後の編集で止めない
  t.github.scriptIssue(49, strangerEdit("V4", "2026-12-04T00:00:00Z"));
  await t.clock.advance(HOUR);
  expect(await statusOf(task.id)).toBe("in_progress");
  expect(await openVersionQuestions()).toEqual([]);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "escalate", arguments: { context: "need a decision", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] } });
  await client.close();
  const escalation = (await questions(t)).find((q: any) => q.parent_id === task.id && q.status === "todo");
  await answer(escalation.id, "a");
  await t.clock.advance(HOUR);

  expect(t.worker.started).toHaveLength(1);
  expect((await openVersionQuestions()).map((q: any) => q.purpose)).toEqual([expect.stringContaining("V4")]);
});

// ADR 0451 決定6: 人間が分解で足す issue つきの子も、直接でも risk の承認 question 経由でも、登録の扉の読みの版を承認する
it.each([false, true])("人間が分解で足す信頼できない書き手の issue つきの子(risk_flag %s)は、その版のままなら pickup で spawn する", async (risk_flag) => {
  await boot();
  t.github.scriptIssue(49, strangersIssue);
  const root = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, t.clock.now(), ...HUMAN_WEBUI);
  seedTaskBranch(t.db, workspace, root.id);

  const res = await api(t.baseUrl, "POST", "/api/tasks", { type: "work", parent_id: root.id, decompose_reason: "split off the issue", github_issue_number: 49, workspace: "tidepool", risk_flag });
  expect(res.status).toBe(201);
  if (risk_flag) {
    expect(res.json.type).toBe("question");
    expect((await answer(res.json.id, "approve")).status).toBe(200);
  }
  await t.clock.advance(HOUR);

  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.type === "work" && task.parent_id === root.id);
  expect(t.worker.started.map((started) => started.id)).toEqual([child.id]);
  expect(await openVersionQuestions()).toEqual([]);
});

// ADR 0451 決定8: 止めた版は「承認待ち」—— 省いたコメントの「届いていない」とは別の印
it("task 詳細は、この規則で止めたタイトルか本文を承認待ちと示し、省いたコメントの「届いていない」と分ける", async () => {
  await boot();
  t.github.scriptIssue(49, { ...strangerEdit("書き換えた本文", "2026-12-02T00:00:00Z"), comments: [{ body: "知らない人の補足", author: "stranger" }] });
  const task = approvedTask(49);

  const detail = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;

  expect(detail.issue_texts.map(({ part, delivered, awaiting_approval }: any) => ({ part, delivered, awaiting_approval }))).toEqual([
    { part: "title", delivered: true, awaiting_approval: false },
    { part: "body", delivered: true, awaiting_approval: true },
    { part: "comment", delivered: false, awaiting_approval: false },
  ]);
});
