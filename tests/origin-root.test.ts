import { afterEach, expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { listEvents } from "../src/events.js";
import {
  cancelTaskDirectly,
  completeTask,
  escalateTask,
  getTask,
  getTextAuthor,
  listChildren,
  logDecision,
  nextSlotTask,
  parentOrOrigin,
  pickupTask,
  placedRoots,
  placeInAnotherWorkspace,
  presentTask,
  registerFailureQuestion,
  registerTask,
  type Task,
} from "../src/tasks.js";
import { resolveTaskBranchLineage } from "../src/workspace.js";
import {
  addTaskChange,
  api,
  bootTidepool,
  checkoutOf,
  completeIntegrationReviews,
  defaultingTo,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  makeIssueWorkspace,
  makeLandingWorkspace,
  makeWorkspace,
  managementMcpClient,
  mcpClient,
  rewriteTreeContext,
  runNow,
  STORED_TREE_CONTEXT_RENDERED,
  seedTaskBranch,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });
let db: Db;
let t: Tidepool | undefined;
afterEach(async () => {
  db?.close();
  await t?.stop();
  t = undefined;
});

const at = new Date(0);

function work(title: string): Task {
  return registerTask(db, { type: "work", title, purpose: `purpose of ${title}`, completion_criteria: `${title} is done`, workspace: "reef" }, at, ...HUMAN_WEBUI);
}

/** 付帯子の review(人間が登録するには親が走っている必要がある)。 */
function attachedReview(title: string): Task {
  const reviewed = pickupTask(db, work(`reviewed by ${title}`), "fake-worker", at)!;
  return registerTask(db, { type: "review", title, purpose: `purpose of ${title}`, completion_criteria: `${title} is done`, parent_id: reviewed.id }, at, ...HUMAN_WEBUI);
}

const ROOT = { title: "edit the registry", purpose: "add the new agent", completion_criteria: "the agent is registered", workspace: "registry" };
const place = (originTask: Task, root = ROOT) => placeInAnotherWorkspace(db, originTask, { reason: "the registry lives elsewhere", root }, at, "webui");

it("人間の「別の workspace に置く」は分解元の判断を残し、親も分解の判断も持たない根を指定の workspace に登録する(ADR 0384 決定3)", () => {
  db = openDb(":memory:");
  const originTask = work("plan the feature");

  const root = place(originTask);

  const decision = listEvents(db, originTask.id).find((event) => event.payload.kind === "decision_logged")!;
  expect(decision).toMatchObject({ actor_id: HUMAN_ACTOR_ID, payload: { line: "the registry lives elsewhere" } });
  expect(getTask(db, root.id)).toMatchObject({
    type: "work", title: "edit the registry", workspace: "registry",
    parent_id: null, based_on_decision: null, origin_task_id: originTask.id, origin_decision: decision.id,
  });
});

it("走っている分解元からは置けず、判断も根も残さない(人間の分解と同じ門)", () => {
  db = openDb(":memory:");
  const running = pickupTask(db, work("plan the feature"), "fake-worker", at)!;

  expect(() => place(running)).toThrow(DomainError);
  expect(listEvents(db, running.id).filter((event) => event.payload.kind === "decision_logged")).toEqual([]);
  expect(placedRoots(db, running.id)).toEqual([]);
});

it.each([
  ["計画の work", () => work("plan the feature")],
  ["付帯子の review", () => attachedReview("review the shipped work")],
])("%s を分解元に持つ根は、文脈の親が分解元で、文面の書き手が分解元の判断の書き手(ADR 0384 決定4・5)", (_kind, makeOrigin) => {
  db = openDb(":memory:");
  const originTask = makeOrigin();
  // agent の分解(#3423)が残す形: 判断は agent が書き、根は承認した人間が登録する
  const decision = logDecision(db, originTask, "the registry lives elsewhere", "tako", at, "worker");
  const root = registerTask(db, { type: "work", ...ROOT, origin_task_id: originTask.id, origin_decision: decision }, at, ...HUMAN_WEBUI);

  expect(parentOrOrigin(getTask(db, root.id)!)).toEqual({ taskId: originTask.id, decision });
  expect(getTextAuthor(db, root.id)).toBe("tako");
});

const escalate = (task: Task) =>
  escalateTask(db, task, { context: "which way?", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] }, HUMAN_ACTOR_ID, at, "webui");

// ADR 0458 決定7: held は計画の work を分解元に持つ根にも子と同じに届く(ADR 0384 決定4 の写し)
it.each([
  ["一般の question", escalate],
  ["failure question", (task: Task) => registerFailureQuestion(db, task, "the worker died", "the worker died", at)],
])("計画の work の %s は、それを分解元に持つ根とその子孫を held にし、slot に入れない", (_kind, ask) => {
  db = openDb(":memory:");
  const originTask = work("plan the feature");
  const [root, leaf] = [place(originTask), place(originTask)];
  const [grandchild] = humanDecomposeTaskViaWebui(db, root, { reason: "split", children: [{ title: "half", purpose: "p", completion_criteria: "c" }] }, at);
  expect(presentTask(db, grandchild!).status).toBe("todo");

  ask(getTask(db, originTask.id)!);

  expect(presentTask(db, leaf).status).toBe("held");
  expect(presentTask(db, grandchild!).status).toBe("held");
  expect(nextSlotTask(db)).toBeUndefined();
});

it.each([
  ["付帯子の review", (review: Task) => review],
  ["付帯子の review の下の work", (review: Task) => humanDecomposeTaskViaWebui(db, review, { reason: "repair", children: [{ title: "fix", purpose: "p", completion_criteria: "c" }] }, at)[0]!],
])("%s の question は、それを分解元に持つ根を held にしない(ADR 0384 決定5)", (_kind, originOf) => {
  db = openDb(":memory:");
  const originTask = originOf(attachedReview("review the shipped work"));
  const root = place(originTask);

  escalate(getTask(db, originTask.id)!);

  expect(presentTask(db, root).status).toBe("todo");
});

it("付帯子の review の分解元は根を待たず、分解元の cancel は根に届かない(ADR 0384 決定5)", () => {
  db = openDb(":memory:");
  const review = attachedReview("review the shipped work");
  const root = place(review);
  expect(presentTask(db, review).status).toBe("todo");

  cancelTaskDirectly(db, getTask(db, review.id)!, null, at, {}, "webui");
  expect(getTask(db, root.id)!.status).toBe("todo");
});

it("置いた根の系譜は分解元のタスクブランチを読まず、自分の workspace の保護ブランチ(ADR 0384 決定4)", async () => {
  db = openDb(":memory:");
  const reef = await makeWorkspace("reef");
  const originTask = work("plan the feature");
  seedTaskBranch(db, reef, originTask.id);
  // 同じ workspace に置く —— 系譜が分解元を読めば task/<分解元> になる
  const root = place(originTask, { ...ROOT, workspace: "reef" });
  const child = registerTask(db, { type: "work", title: "child", purpose: "p", completion_criteria: "c", parent_id: originTask.id }, at, ...HUMAN_WEBUI);

  expect(resolveTaskBranchLineage(db, reef, getTask(db, child.id)!, () => at).branch).toBe(`task/${originTask.id}`);
  expect(resolveTaskBranchLineage(db, reef, getTask(db, root.id)!, () => at).branch).toBeUndefined();
});

it("置いた根の完了は根自身に完了時レビューを付け、分解元には付けない(ADR 0384 決定4)", () => {
  db = openDb(":memory:");
  const originTask = work("plan the feature");
  const root = pickupTask(db, place(originTask), "fake-worker", at)!;

  completeTask(db, root, WORK_COMPLETION, "fake-worker", at, "worker");

  expect(listChildren(db, root.id).map((task) => task.type)).toEqual(["review"]);
  expect(listChildren(db, originTask.id)).toEqual([]);
});

async function context(taskId: string) {
  const client = await mcpClient(t!.mcpBaseUrl, taskId);
  try {
    const result: any = await client.callTool({ name: "get_current_task", arguments: {} });
    expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
    return JSON.parse(result.content[0].text);
  } finally {
    await client.close();
  }
}

/** 分解元を置く workspace `origin-a` と根を置く `root-b` の盤面(既定は origin-a)。 */
// ADR 0430 決定2: 分解元の issue は記録の repo を宣言する workspace でだけ読む
let originRepo: string | undefined;
async function twoWorkspaces() {
  const { workspace: a, issue_repo } = await makeIssueWorkspace("origin-a");
  originRepo = issue_repo;
  const b = await makeWorkspace("root-b");
  t = await bootTidepool({ workspace: a, resolveWorkspace: defaultingTo(a, b) });
  return t;
}

it("issue つきの計画の work から置いた根は、自分の pickup で分解元の issue を展開して凍結し、get_current_task の parent に分解元を受ける(ADR 0321 / ADR 0384 決定4)", async () => {
  const t = await twoWorkspaces();
  t.github.scriptIssue(49, { title: "plan at pickup", body: "the plan", comments: [] });
  const originTask = registerTask(t.db, { type: "work", workspace: "origin-a", github_issue_number: 49, assignee: HUMAN_ACTOR_ID, issue_repo: originRepo }, t.clock.now(), ...HUMAN_WEBUI);
  const root = placeInAnotherWorkspace(t.db, originTask, { reason: "the registry lives elsewhere", root: { ...ROOT, workspace: "root-b" } }, t.clock.now(), "webui");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((task) => task.id)).toEqual([root.id]);
  t.github.scriptIssue(49, { title: "edited plan", body: "a different plan", comments: [] });

  const { parent } = await context(root.id);
  expect(parent).toMatchObject({
    id: originTask.id, title: "plan at pickup", purpose: "## body (written by maintainer)\n\nthe plan", issue: { number: 49, state: "open" }, tree_context: null,
    history: [{ decision: "the registry lives elsewhere", children: [] }],
  });
});

it("work の分解元から置いた根は、分解元が完了して書いた木の文脈を保存した欄名で描いて parent に受ける(ADR 0384 決定4 / ADR 0453 決定4)", async () => {
  const t = await twoWorkspaces();
  const originTask = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "origin-a", assignee: HUMAN_ACTOR_ID }, t.clock.now(), ...HUMAN_WEBUI);
  const root = placeInAnotherWorkspace(t.db, originTask, { reason: "the registry lives elsewhere", root: { ...ROOT, workspace: "root-b" } }, t.clock.now(), "webui");
  completeTask(t.db, getTask(t.db, originTask.id)!, WORK_COMPLETION, HUMAN_ACTOR_ID, t.clock.now(), "webui");
  rewriteTreeContext(t.db, originTask.id);
  await runNow(t, root.id);
  expect(t.worker.started.map((task) => task.id)).toEqual([root.id]);

  const { parent } = await context(root.id);
  expect(parent).toMatchObject({ id: originTask.id, title: "plan", tree_context: STORED_TREE_CONTEXT_RENDERED });
});

it("付帯子の review から置いた根も、分解元の文面・history を parent に受け、work でない分解元の木の文脈は null(ADR 0384 決定5 / ADR 0453 決定2)", async () => {
  const t = await twoWorkspaces();
  const done = registerTask(t.db, { type: "work", title: "shipped work", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  pickupTask(t.db, done, "fake-worker", t.clock.now());
  t.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(done.id);
  const review = registerTask(t.db, { type: "review", title: "review the shipped work", purpose: "find what is missing", completion_criteria: "reviewed", parent_id: done.id }, t.clock.now(), ...HUMAN_WEBUI);
  const root = placeInAnotherWorkspace(t.db, review, { reason: "the fix belongs to the registry", root: { ...ROOT, workspace: "root-b" } }, t.clock.now(), "webui");
  await runNow(t, root.id);
  expect(t.worker.started.map((task) => task.id)).toEqual([root.id]);

  const { parent } = await context(root.id);
  expect(parent).toMatchObject({
    id: review.id, title: "review the shipped work", purpose: "find what is missing", completion_criteria: "reviewed", tree_context: null,
    history: [{ decision: "the fix belongs to the registry", children: [] }],
  });
});

// 着地の根を引く述語(landing.ts の landingRootOf)は export されていないので、着地は盤面を通して言う
it("置いた根は自分の workspace の保護ブランチから切られ、自分の workspace に着地する(ADR 0384 決定3・4)", async () => {
  const a = await makeWorkspace("origin-a");
  const { workspace: b } = await makeLandingWorkspace("root-b");
  t = await bootTidepool({ workspace: a, resolveWorkspace: defaultingTo(a, b) });
  const originTask = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "origin-a", assignee: HUMAN_ACTOR_ID }, t.clock.now(), ...HUMAN_WEBUI);
  const root = placeInAnotherWorkspace(t.db, originTask, { reason: "the registry lives elsewhere", root: { ...ROOT, workspace: "root-b" } }, t.clock.now(), "webui");
  await t.clock.advance(HOUR);

  addTaskChange(checkoutOf(t.db, root.id), root.id);
  const client = await mcpClient(t.mcpBaseUrl, root.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, root.id);

  expect(t.github.requests).toMatchObject([{ path: b.path, branch: `task/${root.id}`, base: "main" }]);
});

it("REST の「別の workspace に置く」は根の id を 201 で返し、無い分解元は 404、拒否は 400 に写す", async () => {
  const t = await twoWorkspaces();
  const originTask = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, t.clock.now(), ...HUMAN_WEBUI);
  const body = { reason: "the registry lives elsewhere", ...ROOT, workspace: "root-b" };

  const placed = await api(t.baseUrl, "POST", `/api/tasks/${originTask.id}/place`, body);
  expect(placed.status).toBe(201);
  expect(placed.json.id).toEqual(expect.any(String));
  expect((await api(t.baseUrl, "POST", "/api/tasks/no-such-task/place", body)).status).toBe(404);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${originTask.id}/place`, { ...body, workspace: "nowhere" })).status).toBe(400);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${originTask.id}/place`, { ...body, parent_id: originTask.id })).status).toBe(400);
});

it("管理 MCP の place_task は根の id を返し、拒否は tool error に写す", async () => {
  const t = await twoWorkspaces();
  const originTask = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", assignee: HUMAN_ACTOR_ID }, t.clock.now(), ...HUMAN_WEBUI);
  const client = await managementMcpClient(t.baseUrl);
  try {
    const call = (args: object): Promise<any> => client.callTool({ name: "place_task", arguments: { task_id: originTask.id, reason: "the registry lives elsewhere", ...ROOT, workspace: "root-b", ...args } });
    expect(JSON.parse((await call({})).content[0].text)).toMatchObject({ id: expect.any(String) });
    const refused = await call({ workspace: "nowhere" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe("unknown workspace: nowhere");
  } finally {
    await client.close();
  }
});
