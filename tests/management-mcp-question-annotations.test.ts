import { afterEach, expect, it, vi } from "vitest";
import { createBehaviorCandidate } from "../src/memory.js";
import { listChildren, registerFailureQuestion } from "../src/tasks.js";
import { fixtureMemoryWrites } from "./declared.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  interviewExaminee,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  registerWork,
  startFirstMetaReviewViaWebui,
  type Tidepool,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// 管理MCP の各口は、対応する HTTP の口と同じ注釈を持つ(issue #1179・#1304): `list_board` は `GET /api/tasks` と、
// `get_task` は `GET /api/tasks/:id` と同じ8つ(landing・approval・moved・blocking・needs_comment・free_text・only_this_target・cancel_may_end_interview)。注釈の値そのものは HTTP 側のテスト
// (#757・ADR 0162 決定6・ADR 0092 決定4・ADR 0179 決定4・#1309)と domain 層のテスト(ADR 0456 決定2)が言うので、ここは HTTP の同じ行との一致だけを言う。
// 各テストの値の assert は、fixture が狙ったケース(承認・移動・着地・通常)になっていることの確認である。

let t: Tidepool;
afterEach(() => t?.stop());

const ANNOTATIONS = ["landing", "approval", "moved", "blocking", "needs_comment", "free_text", "only_this_target", "cancel_may_end_interview", "option_descriptions", "recipient"] as const;

/** 同じ task を HTTP の一覧・単体ビューと管理MCP の list_board・get_task から読む。
 *  MCP の読取は DB を変えない — 共有 connection を read-only にしてから読む。 */
async function readFourWays(t: Tidepool, taskId: string) {
  const httpRow = ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).find((x) => x.id === taskId);
  const httpSingle = (await api(t.baseUrl, "GET", `/api/tasks/${taskId}`)).json;
  const client = await managementMcpClient(t.baseUrl);
  try {
    t.db.pragma("query_only = ON");
    const board: any = await client.callTool({ name: "list_board", arguments: {} });
    const single: any = await client.callTool({ name: "get_task", arguments: { task_id: taskId } });
    expect(board.isError ?? false).toBe(false);
    expect(single.isError ?? false).toBe(false);
    const mcpRow = (JSON.parse(board.content[0].text).tasks as any[]).find((x) => x.id === taskId);
    return { httpRow, httpSingle, mcpRow, mcpSingle: JSON.parse(single.content[0].text) };
  } finally {
    await client.close();
  }
}

/** 一覧の口どうし・単体の口どうしで、8つの注釈が同じ値。 */
function expectSameAnnotations(read: Awaited<ReturnType<typeof readFourWays>>) {
  for (const key of ANNOTATIONS) {
    expect(read.mcpRow).toHaveProperty(key);
    expect(read.mcpRow[key]).toEqual(read.httpRow[key]);
    expect(read.mcpSingle).toHaveProperty(key);
    expect(read.mcpSingle[key]).toEqual(read.httpSingle[key]);
  }
}

it("承認 question(risk ありの子 × risk なしの親)は list_board と get_task で HTTP と同じ approval と blocking を持つ", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR);
  const worker = await mcpClient(t.mcpBaseUrl, parent.id);
  const decomposed: any = await worker.callTool({
    name: "decompose",
    arguments: {
      reason: "some children need sign-off",
      children: [{ title: "migrate the prod table", purpose: "p", completion_criteria: "c", risk_flag: true }],
    },
  });
  await worker.close();
  expect(decomposed.isError ?? false).toBe(false);
  const question = ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).find(
    (x) => x.type === "question" && x.question_pending_child?.title === "migrate the prod table",
  );

  const read = await readFourWays(t, question.id);

  expectSameAnnotations(read);
  expect(read.mcpRow.approval).toEqual({ raises_parent_risk: true });
  expect(read.mcpSingle.blocking).toBe(parent.id);
});

it("pin した entry を移した memory の提案 question は list_board と get_task で HTTP と同じ moved を持つ", async () => {
  t = await bootTidepool();
  const candidate = createBehaviorCandidate(
    t.db,
    fixtureMemoryWrites(t.declarations),
    {
      scope: null,
      path: "habits/commits",
      title: "Keep migrations in their own commit",
      text: "Keep migrations in their own commit, always.",
      addressee: "deckhand",
      source: { commit: "0a46a46" },
      author: { activity: "rca", name: "auditor" },
    },
    "worker",
    t.clock.now(),
  ).entry_id;
  await startFirstMetaReviewViaWebui(t, "memory");
  await t.clock.advance(HOUR);
  const review = ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).find((x) => x.meta_review_subject === "memory");
  const worker = await mcpClient(t.mcpBaseUrl, review.id);
  const proposed: any = await worker.callTool({
    name: "propose_memory_change",
    arguments: { op: "approve", candidate_id: candidate, rationale: "Three RCAs asked for the same split." },
  });
  await worker.close();
  const questionId = JSON.parse(proposed.content[0].text).question_id as string;
  await api(t.baseUrl, "POST", `/api/settings/memory/entries/${candidate}/move`, { workspace: null, path: "habits/moved" });

  const read = await readFourWays(t, questionId);

  expectSameAnnotations(read);
  expect(read.mcpRow.moved).toHaveLength(1);
});

it("着地 question は list_board と get_task で HTTP と同じ landing を持つ", async () => {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "feature.txt", "finished\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  const question = ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).find(
    (x) => x.type === "question" && x.question_pending_local_merge_task_id === task.id,
  );

  const read = await readFourWays(t, question.id);

  expectSameAnnotations(read);
  expect(read.mcpRow.landing).toEqual({ blocked_by: null });
});

it("通常の escalate question は list_board と get_task で approval: null・moved: [] を持つ", async () => {
  t = await bootTidepool();
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR);
  const worker = await mcpClient(t.mcpBaseUrl, parent.id);
  const escalated: any = await worker.callTool({
    name: "escalate",
    arguments: {
      context: "ordinary escalation",
      questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }],
    },
  });
  await worker.close();
  expect(escalated.isError ?? false).toBe(false);
  const question = ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).find(
    (x) => x.type === "question" && x.parent_id === parent.id,
  );

  const read = await readFourWays(t, question.id);

  expectSameAnnotations(read);
  for (const view of [read.mcpRow, read.mcpSingle]) expect(view).toMatchObject({ approval: null, moved: [] });
});

it("受験者の failure question は list_board と get_task で HTTP と同じ only_this_target と cancel_may_end_interview を持つ", async () => {
  t = await bootTidepool();
  const examinee = interviewExaminee(t.db, t.clock.now());
  registerFailureQuestion(t.db, examinee, "worker timed out", "The worker exceeded its time limit.", t.clock.now());
  const question = listChildren(t.db, examinee.id)[0]!;

  const read = await readFourWays(t, question.id);

  expectSameAnnotations(read);
  expect(read.mcpRow).toMatchObject({ only_this_target: true, cancel_may_end_interview: true });
});

// ADR 0459 決定5・8 / #4300: 候補と説明の値は domain 層(recipient-question.test.ts)が言う —— ここは4つの読みに載ることと、answer_question の写像だけ
it("宛先の question は list_board と get_task で HTTP と同じ候補と選択肢の説明を持ち、管理MCP の answer_question は今の候補と「登録しない」を受け、候補の外を tool error で拒む", async () => {
  // 既定 agent が registry から消えている。fugu は組み込みに解決される —— 分解の子に写す担い手が門を通らない
  t = await bootTidepool({
    agentRegistered: (name) => name === "navigator" || name === "fugu",
    resolvesToBuiltIn: (name) => name === "fugu",
    registryCandidates: { assignees: ["navigator", "fugu", "human"], builtIns: ["fugu"], workspaces: [], icons: {} },
  });
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR);
  const worker = await mcpClient(t.mcpBaseUrl, parent.id);
  await worker.callTool({
    name: "decompose",
    arguments: { reason: "split", children: ["one", "two"].map((title) => ({ title, purpose: "p", completion_criteria: "c" })) },
  });
  await worker.close();
  const [first, second] = listChildren(t.db, parent.id);

  const read = await readFourWays(t, first!.id);
  expectSameAnnotations(read);
  expect(read.mcpRow.recipient.candidates).toEqual(["navigator", "human"]);
  expect(Object.keys(read.mcpRow.option_descriptions)).toEqual(["Don't register this child"]);

  t.db.pragma("query_only = OFF");
  const admin = await managementMcpClient(t.baseUrl);
  const answer = (task_id: string, name: string): Promise<any> => admin.callTool({ name: "answer_question", arguments: { task_id, answers: [name] } });
  try {
    expect((await answer(first!.id, "ghost")).isError).toBe(true);
    expect((await answer(first!.id, "fugu")).content[0].text).toContain("built-in agent");
    expect((await answer(first!.id, "navigator")).isError ?? false).toBe(false);
    expect((await answer(second!.id, "Don't register this child")).isError ?? false).toBe(false);
  } finally {
    await admin.close();
  }
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json as any[];
  expect(board.filter((x) => x.parent_id === parent.id && x.type === "work").map(({ title, assignee }) => [title, assignee])).toEqual([["one", "navigator"]]);
});

it("question でないタスクは list_board にも get_task にも8つの注釈のキーを持たない", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "plain work");

  const read = await readFourWays(t, task.id);

  for (const key of ANNOTATIONS) {
    expect(read.mcpRow).not.toHaveProperty(key);
    expect(read.mcpSingle).not.toHaveProperty(key);
  }
});
