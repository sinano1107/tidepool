import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { recordKnowledge } from "../src/memory.js";
import type { ServerOptions } from "../src/server.js";
import { buildServerOptions } from "../src/server-options.js";
import { composition } from "./board-composition.js";
import { fixtureMemoryWrites } from "./declared.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  injectRoutingMaterial,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  questions,
  registerWork,
  routingMaterialViaWebui,
  servedQuarantineQuestion,
  sessionId,
  startFirstMetaReviewViaWebui,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";
import { breakRegistry, makeRegistry } from "./registry-fixture.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** agent の verb の型の無い throw の回収(ADR 0442)のサーバ境界。registry の読みは合成 root が組んだ本物で、止まりを誰が立てるかを言う。
 *  1つの session の回収が1回であることは tests/run-verb.test.ts が言う。 */
let t: Tidepool;
afterEach(async () => {
  hook.record = undefined;
  await t?.stop();
});

// 実の stack では狙って起こせない記録の transaction の失敗だけを投げる口 —— 既定は素通し
const hook = vi.hoisted(() => ({ record: undefined as Error | undefined }));
vi.mock("../src/tasks.js", async (importOriginal) => {
  const tasks = await importOriginal<typeof import("../src/tasks.js")>();
  const logDecision = ((...args: Parameters<typeof tasks.logDecision>) => {
    if (hook.record) throw hook.record;
    return tasks.logDecision(...args);
  }) as typeof tasks.logDecision;
  const escalateTask = ((...args: Parameters<typeof tasks.escalateTask>) => {
    if (hook.record) throw hook.record;
    return tasks.escalateTask(...args);
  }) as typeof tasks.escalateTask;
  return { ...tasks, logDecision, escalateTask };
});

/** 合成 root の読み口で registry を読む盤面。`spoil` は registry を壊し、直す手を返す。 */
async function registryBoard() {
  const sandbox = await makeWorkspace("sandbox");
  const registryDir = await makeRegistry({ "workspaces.yaml": `sandbox:\n  path: ${JSON.stringify(sandbox.path)}\n` });
  // 読み口は盤面の DB を要り、DB は起動した盤面が持つ —— 呼ばれたときに引く
  let composed: ServerOptions;
  const verbs = () => composed.verbRegistryReads!;
  t = await bootTidepool({
    workspace: sandbox,
    resolveWorkspace: (name) => composed.resolveWorkspace!(name),
    agentAdmin: { list: () => composed.agentAdmin!.list!() },
    verbRegistryReads: {
      resolveWorkspace: (name) => verbs().resolveWorkspace!(name),
      resolveAuthority: (assignee, type) => verbs().resolveAuthority!(assignee, type),
      agentRegistered: (name) => verbs().agentRegistered!(name),
      resolvesToBuiltIn: (name) => verbs().resolvesToBuiltIn!(name),
      isProtectedWorkspace: (name) => verbs().isProtectedWorkspace!(name),
      listAgents: () => verbs().listAgents!(),
      agentAdmin: { list: () => verbs().agentAdmin!.list!() },
    },
  });
  composed = await buildServerOptions({ ...composition(), clock: t.clock, registryDir, workspaceName: "sandbox", defaultAgentName: "deckhand" }, t.db);
  return { spoil: () => breakRegistry(registryDir) };
}

/** 後始末を回収済み観測の後ろに止めた、slot に入った task。 */
function held(id: string) {
  t.containers.hold(id);
  return { id, session: String(sessionId(t.db, id)) };
}

async function workInSlot() {
  const work = await registerWork(t, "split the work");
  await t.clock.advance(HOUR);
  return held(work.id);
}

const KNOWLEDGE = {
  scope: "sandbox",
  path: "build",
  title: "Tests need Node 22",
  text: "Tests need Node 22.",
  source: { commit: "0a46a46" },
  author: { activity: "worker_verb" as const, name: "deckhand" },
};

async function metaReviewInSlot(subject: "memory" | "routing") {
  if (subject === "routing") await routingMaterialViaWebui(t);
  else recordKnowledge(t.db, fixtureMemoryWrites(t.declarations), KNOWLEDGE, "worker", t.clock.now());
  await startFirstMetaReviewViaWebui(t, subject);
  await t.clock.advance(HOUR);
  return held((await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.meta_review_subject === subject).id);
}

const failureQuestions = async (taskId: string) => (await questions(t)).filter((question) => question.parent_id === taskId && question.question_cancel_option === "abandon");
const registryStop = () => servedQuarantineQuestion(t, "registryUnreadable", null);

const VERBS: Array<[string, () => Promise<{ id: string; session: string }>, (taskId: string) => Record<string, unknown>]> = [
  ["decompose", workInSlot, () => ({ reason: "split", children: [{ title: "c", purpose: "p", completion_criteria: "c", assignee: "deckhand" }] })],
  ["list_agents", workInSlot, () => ({})],
  ["complete_task", workInSlot, () => ({ completion_report: "done", tree_context: { verification: "ran" } })],
  ["complete_routing_review", () => metaReviewInSlot("routing"), (id) => ({ judgments: injectRoutingMaterial(t.db, id, t.worker.id, t.clock.now(), []) })],
  ["propose_memory_change", () => metaReviewInSlot("memory"), () => ({
    op: "consolidate",
    replaces: [1],
    based_on_decision: 1,
    rationale: "r",
    text: { scope: "sandbox", path: "build", title: "t", text: "x", addressee: null },
  })],
];

// ADR 0442 決定1・2・5: verb の時点で立つのは failure question だけ。registry の止まりは、同じ壊れを見た後始末が立てる
it.each(VERBS)("registry を読めない %s は止まりを立てずに回収され、止まりは回収から始まった後始末が立てる", async (verb, pickUp, args) => {
  const { spoil } = await registryBoard();
  const { id, session } = await pickUp();
  const input = args(id);
  spoil();

  const res = await callAsTask(t, id, verb, input);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toMatch(/^this session is over/);
  const [failure, ...more] = await failureQuestions(id);
  expect(more).toEqual([]);
  expect(failure.title.startsWith(`${verb} failed: `)).toBe(true);
  expect(failure.purpose).toContain("the board could not read the registry");
  expect(failure.purpose).not.toMatch(/stopped|escalate/);
  expect(t.containers.forceReclaims).toEqual([session]);
  expect(await registryStop()).toBeUndefined();

  t.containers.fireEmpty(session);
  await vi.waitFor(async () => expect(await registryStop()).toBeDefined());
  expect(await failureQuestions(id)).toHaveLength(1);
});

it("verb の時点だけ registry を読めず後始末では読めれば、立つのは failure question 1枚だけで、枠は空く", async () => {
  const { spoil } = await registryBoard();
  const { id, session } = await workInSlot();
  const repair = spoil();
  await callAsTask(t, id, "list_agents", {});
  repair();

  t.containers.fireEmpty(session);
  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined());

  const [failure, ...more] = await questions(t);
  expect(more).toEqual([]);
  expect(failure.title).toBe("list_agents failed: split the work");
});

// ADR 0442 決定1: 門が検査した場所を渡された後始末でも、覚えた repo の確かめは止まりを立てる読みを通る
it("完了した後に registry が読めなくなると、complete_task から始まった後始末が止まりを立てる", async () => {
  const { spoil } = await registryBoard();
  const { id, session } = await workInSlot();
  commitWork(checkoutOf(t.db, id), "work.txt", "work\n");
  const res = await callAsTask(t, id, "complete_task", WORK_COMPLETION);
  expect(res.isError).not.toBe(true);
  spoil();

  t.containers.fireEmpty(session);
  await vi.waitFor(async () => expect(await registryStop()).toBeDefined());
  expect((await questions(t)).map((question) => question.question_quarantine_kind)).toEqual(["registryUnreadable"]);
});

// 道具の一覧も verb の側の読み —— 面の材料を読めなくても止まりを立てず、一覧は返る
it("registry を読めない tools/list は止まりを立てない", async () => {
  const { spoil } = await registryBoard();
  const { id } = await workInSlot();
  spoil();
  const client = await mcpClient(t.mcpBaseUrl, id);
  try {
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("complete_task");
  } finally {
    await client.close();
  }
  expect(await registryStop()).toBeUndefined();
});

const constraint = new Database.SqliteError("UNIQUE constraint failed: events.id", "SQLITE_CONSTRAINT_UNIQUE");
const busy = new Database.SqliteError("database is locked", "SQLITE_BUSY");
const decision = { line: "kept it simple" };
const escalation = { context: "c", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] };
it.each([
  ["log_decision", "CONSTRAINT", decision, constraint],
  ["log_decision", "BUSY", decision, busy],
  ["escalate", "CONSTRAINT", escalation, constraint],
  ["escalate", "BUSY", escalation, busy],
] as const)("%s の記録の %s は protocol error でなく、その失敗の文を載せた failure question と回収になる(ADR 0442 決定3)", async (verb, _code, args, cause) => {
  await registryBoard();
  const { id, session } = await workInSlot();
  hook.record = cause;

  const res = await callAsTask(t, id, verb, args);

  expect(res.content[0].text).toMatch(/^this session is over/);
  const [failure, ...more] = await failureQuestions(id);
  expect(more).toEqual([]);
  expect(failure.title).toBe(`${verb} failed: split the work`);
  expect(failure.purpose).toContain(cause.message);
  expect(t.containers.forceReclaims).toEqual([session]);
});

// ADR 0442 決定1: 人間の要求の読みは今どおり読み込みの1点が止まりを立てる
it("registry を読めない management MCP の list_agents は registryUnreadable を立てる", async () => {
  const { spoil } = await registryBoard();
  spoil();
  const client = await managementMcpClient(t.baseUrl);
  await client.callTool({ name: "list_agents", arguments: {} }).catch(() => {});
  await client.close();

  expect(await registryStop()).toBeDefined();
});
