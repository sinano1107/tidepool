import { afterEach, expect, it, vi } from "vitest";
import { type IssueVersion, issueVersionOf } from "../src/issue-trust.js";
import { cancelTaskDirectly, registerTask } from "../src/tasks.js";
import { FakeDraftClient } from "./fakes.js";
import {
  api,
  bootTidepool,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  makeIssueWorkspace,
  managementMcpClient,
  mcpClient,
  questions,
  queueWork,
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
const V1_APPROVED = issueVersionOf({ ...strangersIssue, editor: null, lastEditedAt: null });
const approvedTask = (number: number, version: IssueVersion = V1_APPROVED) =>
  registerTask(t.db, { type: "work", workspace: "tidepool", github_issue_number: number, issue_repo: issueRepo, issue_approval: { version, title: V1.title } }, t.clock.now(), ...HUMAN_WEBUI);

async function registerIssue(number: number) {
  const res = await api(t.baseUrl, "POST", "/api/tasks", { type: "work", github_issue_number: number, workspace: "tidepool" });
  expect(res.status).toBe(201);
  return res.json;
}

const openVersionQuestions = async () => (await questions(t)).filter((q: any) => q.status === "todo" && q.title.startsWith("issue version awaits approval"));

/** 扉の登録は後ろの pickup を即座に撃つ —— 別の task に枠を持たせて、版を書き換えてから枠を空ける。 */
async function holdTheSlot() {
  const busy = queueWork(t, "busy");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((started) => started.id)).toEqual([busy.id]);
  return async () => {
    const client = await mcpClient(t.mcpBaseUrl, busy.id);
    await client.callTool({ name: "escalate", arguments: { context: "need a decision", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] } });
    await client.close();
  };
}

it("扉で登録した V1 を、信頼できない書き手がタイトルも本文も V1 の文字のまま編集し直すと、pickup は spawn せず question を1枚だけ立てる", async () => {
  await boot();
  const release = await holdTheSlot();
  t.github.scriptIssue(49, strangersIssue);
  const task = await registerIssue(49);
  // 盤面が読むのは今の版だけ —— V1 → 信頼できる人間の V2 → V1 の文字への書き戻しの印の比べは domain 層の釘(tests/issue-trust.test.ts)
  t.github.scriptIssue(49, {
    ...strangersIssue,
    titleRenamed: { by: "stranger", at: "2026-12-03T00:00:00Z" }, editor: "stranger", lastEditedAt: "2026-12-03T00:00:00Z",
  });

  await release();
  await t.clock.advance(HOUR);

  expect(t.worker.started).toHaveLength(1);
  const open = await openVersionQuestions();
  expect(open).toHaveLength(1);
  expect(open[0].parent_id).toBe(task.id);
  expect(open[0].question_items[0].options).toEqual(["proceed with this version", "fix the issue and reread", "cancel"]);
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

// ADR 0451 決定6: 登録の門の検査と承認の印は同じ1回の読み。
it("登録の門の検査の最中に信頼できない書き手が本文を編集しても、承認は検査した版にだけ掛かり、pickup は止まる", async () => {
  const editedAt = "2026-12-02T00:00:00Z";
  class EditingDuringInspection extends FakeDraftClient {
    override async inspectIssue(issue: Parameters<FakeDraftClient["inspectIssue"]>[0]) {
      t.github.scriptIssue(49, strangerEdit("検査の間に書き換えた", editedAt));
      return super.inspectIssue(issue);
    }
  }
  const draftClient = new EditingDuringInspection();
  await boot(draftClient);
  t.github.scriptIssue(49, strangerEdit(V1.body, editedAt));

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
const issueBodyOf = async (taskId: string) => {
  const { json } = await api(t.baseUrl, "GET", `/api/tasks/${taskId}`);
  return json.issue_texts.find(({ part }: { part: string }) => part === "body").text;
};

it("hash を持たない旧い承認で登録された issue は、pickup で承認 question を立てる", async () => {
  await boot();
  t.github.scriptIssue(49, strangersIssue);
  const task = approvedTask(49, { title: null, body: { by: "stranger", at: null } });

  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  expect((await openVersionQuestions()).map((q: any) => q.parent_id)).toEqual([task.id]);
});

it("spawn が版の承認 question を立てたら、issue の詳細はキャッシュの旧い本文を出さない", async () => {
  await boot();
  await t.clock.advance(HOUR - 1_000);
  t.github.scriptIssue(49, strangersIssue);
  const task = approvedTask(49);
  expect(await issueBodyOf(task.id)).toBe(V1.body);
  t.github.scriptIssue(49, strangerEdit("承認 question の本文", "2026-12-02T00:00:00Z"));

  await t.clock.advance(1_000);

  expect((await openVersionQuestions()).map((q: any) => q.parent_id)).toEqual([task.id]);
  expect(await issueBodyOf(task.id)).toBe("承認 question の本文");
});

it("管理 MCP の issue 登録は、同じ issue を別の checkout から見る task の詳細も新しくする", async () => {
  ({ workspace, issue_repo: issueRepo } = await makeIssueWorkspace("tidepool"));
  const other = { ...(await makeIssueWorkspace("observer")).workspace, repo: workspace.repo };
  t = await bootTidepool({ workspace, resolveWorkspace: (name) => name === other.name ? other : workspace });
  const previous = registerTask(t.db, { type: "work", workspace: other.name, assignee: "human", github_issue_number: 49, issue_repo: issueRepo }, t.clock.now(), ...HUMAN_WEBUI);
  t.github.scriptIssue(49, strangersIssue);
  expect(await issueBodyOf(previous.id)).toBe(V1.body);
  t.github.scriptIssue(49, strangerEdit("登録の門が読んだ本文", "2026-12-02T00:00:00Z"));
  const client = await managementMcpClient(t.baseUrl);
  try {
    const result = await client.callTool({ name: "register_task", arguments: { type: "work", github_issue_number: 49, workspace: "tidepool" } });
    expect(result.isError ?? false).toBe(false);
  } finally {
    await client.close();
  }

  expect(await issueBodyOf(previous.id)).toBe("登録の門が読んだ本文");
});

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

it("親の文面を読む子が信頼できない編集を見つけると、question は親に1枚だけ立ち、子はどれも spawn せず、キューで親の issue の版の承認待ちと名指して held に見える", async () => {
  const { parent, children } = await parentWithChildren();
  t.github.scriptIssue(49, strangerEdit("書き換えた本文", "2026-12-02T00:00:00Z"));

  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(t.worker.started).toEqual([]);
  const open = await openVersionQuestions();
  expect(open.map((q: any) => q.parent_id)).toEqual([parent.id]);
  const queue = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks;
  for (const child of children) {
    expect(queue.find((row: any) => row.id === child.id)).toMatchObject({ status: "held", awaiting_issue_version: { task_id: parent.id, question_id: open[0].id } });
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

it("「この版で進める」は question が見せた版だけを承認する —— 開いている間の編集は次の pickup をまた止め、承認した版なら spawn し、その後の信頼できない編集はまた止める", async () => {
  await boot();
  t.github.scriptIssue(49, strangerEdit("V2", "2026-12-02T00:00:00Z"));
  const task = approvedTask(49);
  await t.clock.advance(HOUR);
  const [shownV2] = await openVersionQuestions();

  // ADR 0451 決定6: 進める答えは V2 への承認。#4200: 同じ秒でも文が変われば別の版になる。
  t.github.scriptIssue(49, strangerEdit("V3", "2026-12-02T00:00:00Z"));
  await answer(shownV2.id, "proceed with this version");
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);
  const [shownV3] = await openVersionQuestions();
  expect(shownV3.id).not.toBe(shownV2.id);

  await answer(shownV3.id, "proceed with this version");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((started) => started.id)).toEqual([task.id]);

  t.github.scriptIssue(49, strangerEdit("V4", "2026-12-04T00:00:00Z"));
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "escalate", arguments: { context: "need a decision", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] } });
  await client.close();
  const escalation = (await questions(t)).find((q: any) => q.parent_id === task.id && q.status === "todo");
  await answer(escalation.id, "a");
  await t.clock.advance(HOUR);

  expect(t.worker.started).toHaveLength(1);
  expect(await openVersionQuestions()).toHaveLength(1);
});

// ADR 0451 決定6: 親の文面を読む子は親の1枚の question を待つ —— 分解して子を待つ親(保存された status は todo)に立つ
it("分解して子を待つ親の issue を、走っている間に信頼できない書き手が編集すると、親の session はそのまま終わり、子の pickup は spawn せず question が親に1枚立つ", async () => {
  await boot();
  t.github.scriptIssue(49, strangersIssue);
  const parent = approvedTask(49);
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((started) => started.id)).toEqual([parent.id]);

  t.github.scriptIssue(49, strangerEdit("走っている間に書き換えた", "2026-12-02T00:00:00Z"));
  await t.clock.advance(HOUR);
  expect(await statusOf(parent.id)).toBe("in_progress");
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  const decomposed: any = await client.callTool({
    name: "decompose",
    arguments: { reason: "split the work", children: [{ title: "half", purpose: "do half", completion_criteria: "done" }] },
  });
  await client.close();
  expect(decomposed.isError ?? false).toBe(false);
  await t.clock.advance(HOUR);

  expect(t.worker.started).toHaveLength(1);
  expect((await openVersionQuestions()).map((q: any) => q.parent_id)).toEqual([parent.id]);
});

// ADR 0451 決定6: 人間が分解で足す issue つきの子も、直接でも risk の承認 question 経由でも、登録の扉の読みの版を承認する
it.each([false, true])("issue つきの子の登録(risk_flag %s)は詳細を新しくし、その版のままなら pickup で spawn する", async (risk_flag) => {
  await boot();
  t.github.scriptIssue(49, strangersIssue);
  const previous = approvedTask(49);
  cancelTaskDirectly(t.db, previous, null, t.clock.now(), {}, "webui");
  expect(await issueBodyOf(previous.id)).toBe(V1.body);
  t.github.scriptIssue(49, strangerEdit("子の登録で読んだ本文", "2026-12-02T00:00:00Z"));
  const root = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, t.clock.now(), ...HUMAN_WEBUI);
  seedTaskBranch(t.db, workspace, root.id);

  const res = await api(t.baseUrl, "POST", "/api/tasks", { type: "work", parent_id: root.id, decompose_reason: "split off the issue", github_issue_number: 49, workspace: "tidepool", risk_flag });
  expect(res.status).toBe(201);
  expect(await issueBodyOf(previous.id)).toBe("子の登録で読んだ本文");
  if (risk_flag) {
    expect(res.json.type).toBe("question");
    expect((await answer(res.json.id, "approve")).status).toBe(200);
  }
  await t.clock.advance(HOUR);

  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.type === "work" && task.parent_id === root.id);
  expect(t.worker.started.map((started) => started.id)).toEqual([child.id]);
  expect(await openVersionQuestions()).toEqual([]);
});

it("risk の承認 question が開いている間に同じ秒で本文が変われば、承認で登録した子はその版の承認を待つ", async () => {
  await boot();
  const editedAt = "2026-12-02T00:00:00Z";
  t.github.scriptIssue(49, strangerEdit("承認要求時の本文", editedAt));
  const root = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "tidepool" }, t.clock.now(), ...HUMAN_WEBUI);
  seedTaskBranch(t.db, workspace, root.id);
  const request = await api(t.baseUrl, "POST", "/api/tasks", { type: "work", parent_id: root.id, decompose_reason: "split off the issue", github_issue_number: 49, workspace: "tidepool", risk_flag: true });
  expect(request.json.type).toBe("question");

  t.github.scriptIssue(49, strangerEdit("承認前に変わった本文", editedAt));
  expect((await answer(request.json.id, "approve")).status).toBe(200);
  await t.clock.advance(HOUR);

  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.type === "work" && task.parent_id === root.id);
  expect(t.worker.started).toEqual([]);
  expect((await openVersionQuestions()).map((q: any) => q.parent_id)).toEqual([child.id]);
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
