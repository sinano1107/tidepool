import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { createBehaviorCandidate } from "../src/memory.js";
import { completeTask, listBoard, listChildren, placeInAnotherWorkspace, type RegisterTaskInput, registerFailureQuestion, registerTask } from "../src/tasks.js";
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
  HUMAN_WEBUI,
  interviewExaminee,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  POSED_HEAD,
  queueChild,
  recordTaskBranchCreated,
  registerWork,
  startFirstMetaReviewViaWebui,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";
import { recordPrOpenedOutsideConvergence } from "./landing-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// 管理MCP の各口は、対応する HTTP の口と同じ欄を同じ値で持ち、差は口が返さないと宣言した欄だけである(ADR 0525 決定1、issue #1179・#1304):
// `list_board` は `GET /api/tasks` と、`get_task` は `GET /api/tasks/:id` と比べる。どの行にどの欄が付くかは domain 層のテスト
// (human-reads.test.ts)が、値は各関数のテストが言う。各テストの値の assert は、fixture が狙ったケースになっていることの確認である。

let t: Tidepool;
afterEach(() => t?.stop());

/** 口の届け方の差(ADR 0525): issue の live 展開が HTTP の行に足す欄と、管理MCP の event と続きの印。 */
const DELIVERY = ["issue_live_state", "issue_texts", "issue_reference", "events", "next"];

/** 同じ行の2つの読みの、片方の口だけが返す欄。両方が返す欄は同じ値である。 */
function onlyOn({ http, mcp }: { http: any; mcp: any }) {
  const missingFrom = (other: any, row: any) => Object.keys(row).filter((field) => !(field in other) && !DELIVERY.includes(field)).sort();
  const shared = (row: any) => Object.fromEntries(Object.entries(row).filter(([field]) => field in http && field in mcp));
  expect(shared(mcp)).toEqual(shared(http));
  return { http: missingFrom(mcp, http), mcp: missingFrom(http, mcp) };
}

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

/** question の行は、一覧ではどちらの口も同じ欄を、単体では HTTP だけが停止と置いた根と GitHub の verb で書いたものを足して返す。 */
function expectSameQuestionRow({ httpRow, httpSingle, mcpRow, mcpSingle }: Awaited<ReturnType<typeof readFourWays>>) {
  expect(onlyOn({ http: httpRow, mcp: mcpRow })).toEqual({ http: [], mcp: [] });
  expect(onlyOn({ http: httpSingle, mcp: mcpSingle })).toEqual({ http: ["github_writes", "human_stops", "placed_roots"], mcp: [] });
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

  expectSameQuestionRow(read);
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

  expectSameQuestionRow(read);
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

  expectSameQuestionRow(read);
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

  expectSameQuestionRow(read);
  for (const view of [read.mcpRow, read.mcpSingle]) expect(view).toMatchObject({ approval: null, moved: [] });
});

it("受験者の failure question は list_board と get_task で HTTP と同じ only_this_target と cancel_may_end_interview を持つ", async () => {
  t = await bootTidepool();
  const examinee = interviewExaminee(t.db, t.clock.now());
  registerFailureQuestion(t.db, examinee, "worker timed out", "The worker exceeded its time limit.", t.clock.now());
  const question = listChildren(t.db, examinee.id)[0]!;

  const read = await readFourWays(t, question.id);

  expectSameQuestionRow(read);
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
  expectSameQuestionRow(read);
  expect(read.mcpRow.recipient.candidates).toEqual(["navigator", "human"]);
  expect(Object.keys(read.mcpRow.option_descriptions)).toEqual(["Don't register this child"]);

  t.db.pragma("query_only = OFF");
  const admin = await managementMcpClient(t.baseUrl);
  const answer = (task_id: string, name: string): Promise<any> => admin.callTool({ name: "answer_question", arguments: { task_id, answers: [name] } });
  try {
    expect((await answer(first!.id, "ghost")).isError).toBe(true);
    expect((await answer(first!.id, "fugu")).isError).toBe(true);
    expect((await answer(first!.id, "navigator")).isError ?? false).toBe(false);
    expect((await answer(second!.id, "Don't register this child")).isError ?? false).toBe(false);
  } finally {
    await admin.close();
  }
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json as any[];
  expect(board.filter((x) => x.parent_id === parent.id && x.type === "work").map(({ title, assignee }) => [title, assignee])).toEqual([["one", "navigator"]]);
});

it("question でない行は、一覧では HTTP が着地の状態と PR が動いていない理由を、管理MCP が捨てる成果を返し、単体では HTTP だけが着地・停止・置いた根・Interview の欄を、どちらの口も塞ぐ根の理由を返す —— 無い task はどちらの口も断る", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("reef") });
  const now = t.clock.now();
  const work = (title: string, more: Partial<RegisterTaskInput> = {}) =>
    registerTask(t.db, { type: "work", title, purpose: "p", completion_criteria: "c", ...more }, now, ...HUMAN_WEBUI);
  const landed = work("ship");
  // 自分の子を待つ子: 盤面には blocked と見え、保存された status は todo
  const waiting = work("repair", { parent_id: landed.id });
  queueChild(t, "part of the repair", waiting.id);
  recordPrOpenedOutsideConvergence(t.db, completeTask(t.db, landed, WORK_COMPLETION, "deckhand", now, "worker"), 1, now);
  appendEvent(t.db, { taskId: landed.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "landing_ended_pr_left", question_ids: [] }, at: now });
  const byHand = work("by hand", { assignee: HUMAN_ACTOR_ID });
  recordTaskBranchCreated(t.db, byHand.id);
  const planned = work("plan");
  placeInAnotherWorkspace(t.db, planned, { reason: "the registry lives elsewhere", root: { title: "elsewhere", purpose: "p", completion_criteria: "c", workspace: "atoll" } }, now, "webui");
  appendEvent(t.db, { taskId: planned.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "session_stopped_by_human", reason: "wrong direction" }, at: now });
  interviewExaminee(t.db, now);
  const interview = listBoard(t.db).find((task) => task.type === "interview")!;
  const issueBacked = registerTask(t.db, { type: "work", workspace: "reef", github_issue_number: 49 }, now, ...HUMAN_WEBUI);

  const read = async (task: { id: string }) => {
    const { httpRow, httpSingle, mcpRow, mcpSingle } = await readFourWays(t, task.id);
    expect(onlyOn({ http: httpRow, mcp: mcpRow })).toEqual({ http: ["landing_state", "landing_wait"], mcp: ["discards", "falling_roots"] });
    const single = onlyOn({ http: httpSingle, mcp: mcpSingle });
    expect(single.mcp).toEqual([]);
    return { httpSingle, mcpSingle, onlyHttp: single.http };
  };
  const always = ["github_writes", "human_stops", "landing_state", "landing_wait", "placed_roots", "yet_to_land"];

  expect(await read(landed)).toMatchObject({ onlyHttp: always, httpSingle: { landing_state: "pr_left" } });
  const blocked = { status: "blocked", waiting_on: [{ kind: "root", reason: "landing_ended", task_id: landed.id, pr_number: 1 }] };
  expect(await read(waiting)).toMatchObject({ onlyHttp: always, httpSingle: blocked, mcpSingle: blocked });
  expect(await read(byHand)).toMatchObject({ onlyHttp: always, httpSingle: { workbench: null } });
  expect(await read(planned)).toMatchObject({ onlyHttp: always, httpSingle: { human_stops: [{ reason: "wrong direction" }], placed_roots: [{ title: "elsewhere", status: "todo" }] } });
  expect(await read(interview)).toMatchObject({ onlyHttp: ["github_writes", "human_stops", "interview_room", "landing_state", "landing_wait", "placed_roots", "posed_head", "yet_to_land"], httpSingle: { interview_room: null, posed_head: POSED_HEAD } });
  expect(await read(issueBacked)).toMatchObject({ onlyHttp: always, httpSingle: { issue_live_state: "unreadable" } });

  expect(await api(t.baseUrl, "GET", "/api/tasks/no-such-task")).toMatchObject({ status: 404, json: { error: "task not found" } });
  const client = await managementMcpClient(t.baseUrl);
  try {
    expect(await client.callTool({ name: "get_task", arguments: { task_id: "no-such-task" } })).toMatchObject({ isError: true, content: [{ text: "task not found" }] });
  } finally {
    await client.close();
  }
});
