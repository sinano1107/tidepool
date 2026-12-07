import { afterEach, expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import type { Db } from "../src/db.js";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, listEvents, type TaskScopedPayload } from "../src/events.js";
import type { AuthorityProfile } from "../src/registry.js";
import { assigneeNeedsApproval, editTask, getTask, humanDecomposeTask, listChildren, pickupTask, type RegisterTaskInput, registerTask, returnToQueue, reviewedTaskExecutor } from "../src/tasks.js";
import { registerRcaReview } from "../src/triage.js";
import { answerQuestionViaWebui, api, bootTidepool, bundledObjection, HOUR, HUMAN_WEBUI, markPickedUp, mcpClient, type Tidepool, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** 人間の扉を通さない登録。扉の登録は pickup の契機(ADR 0119 決定2)なので、レビュー対象を
 *  slot に入れずに review だけを先頭へ動かすテストはこちらで行を置く。 */
const seed = (input: RegisterTaskInput) => registerTask(t.db, input, t.clock.now(), ...HUMAN_WEBUI);

const PERMISSIVE_AUTHORITY: AuthorityProfile = {
  name: "permissive",
  outward_ceiling: "read",
  guidance: "",
};

function resolveAuthority(assignee: string | null): AuthorityProfile | undefined {
  if (assignee === "reef-crab") return PERMISSIVE_AUTHORITY;
  return undefined;
}

it("review タスクは実行 assignee 自身の authority profile がどれだけ緩くても、常に読み取り専用の reviewer profile で decompose が検査される(ADR 0013): task 型が profile を上書きする", async () => {
  t = await bootTidepool({ resolveAuthority });
  const review = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "review",
      title: "review the widget",
      purpose: "purpose",
      completion_criteria: "criteria",
      assignee: "reef-crab",
    })
  ).json;
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await t.clock.advance(HOUR); // review picked up

  const client = await mcpClient(t.mcpBaseUrl, review.id);
  const res: any = await client.callTool({
    name: "decompose",
    arguments: {
      reason: "found an issue that needs a fix in prod",
      children: [
        {
          title: "patch prod directly",
          purpose: "p",
          completion_criteria: "c",
          assignee: "other-agent",
        },
      ],
    },
  });
  await client.close();
  expect(res.isError ?? false).toBe(false);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  // reef-crab's own profile is unrestricted — if it applied, this child would
  // register directly. The reviewer profile applies instead (task type
  // overrides authority), so it converts to an approval question.
  expect(board.find((x: any) => x.title === "patch prod directly")).toBeUndefined();
  const question = board.find((x: any) => x.type === "question" && x.parent_id === review.id);
  expect(question).toBeDefined();
});

it("review タスクの分解子を、レビュー対象タスクの assignee と同じ宛先にする割当は、reviewer profile の assignable_to(空)に関わらず常に許可される(ADR 0013: 修理の宛先はレビュー対象の実行者)", async () => {
  t = await bootTidepool();
  const reviewed = seed({ type: "work", title: "wire the moisture sensor", purpose: "purpose", completion_criteria: "criteria", assignee: "reef-crab" });
  markPickedUp(t.db, reviewed.id, t.clock.now(), "reef-crab");
  const review = seed({
    type: "review",
    title: "RCA for the sensor task",
    purpose: "purpose",
    completion_criteria: "criteria",
    parent_id: reviewed.id,
    assignee: "auditor",
  });
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await t.clock.advance(HOUR); // review picked up

  const client = await mcpClient(t.mcpBaseUrl, review.id);
  const res: any = await client.callTool({
    name: "decompose",
    arguments: {
      reason: "found a root cause that needs a fix",
      children: [
        {
          title: "fix the root cause",
          purpose: "p",
          completion_criteria: "c",
          assignee: "reef-crab",
        },
      ],
    },
  });
  await client.close();
  expect(res.isError ?? false).toBe(false);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const repair = board.find((x: any) => x.title === "fix the root cause");
  expect(repair).toBeDefined();
  expect(repair.type).toBe("work");
  expect(repair.assignee).toBe("reef-crab");
  expect(board.filter((x: any) => x.type === "question")).toEqual([]);
});

it("assignee 未設定の完了タスクを review すると、記録された executor だけが roster と decompose の両方で直接の修理先になる(ADR 0054 / issue #217)", async () => {
  t = await bootTidepool({
    listAgents: () => [
      { name: "fake-worker", description: "The recorded executor" },
      { name: "someone-else", description: "Another agent" },
    ],
  });
  const reviewed = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: "wire the default sensor",
      purpose: "purpose",
      completion_criteria: "criteria",
    })
  ).json;
  await t.clock.advance(HOUR); // reviewed task picked up as fake-worker
  const workClient = await mcpClient(t.mcpBaseUrl, reviewed.id);
  await workClient.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await workClient.close();

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "review" && task.parent_id === reviewed.id,
  );
  await t.clock.advance(HOUR); // review picked up

  const reviewClient = await mcpClient(t.mcpBaseUrl, review.id);
  const rosterResult: any = await reviewClient.callTool({ name: "list_agents", arguments: {} });
  const roster = JSON.parse(rosterResult.content[0].text).agents;
  // ADR 0468 決定3: review の分解は修理子1つ —— 他の agent 宛ての承認 question を却下してから、Executor 宛てに立て直す
  const decompose = (client: typeof reviewClient, title: string, assignee: string) =>
    client.callTool({ name: "decompose", arguments: { reason: "repair the finding", children: [{ title, purpose: "p", completion_criteria: "c", assignee }] } });
  await decompose(reviewClient, "repair by another agent", "someone-else");
  await reviewClient.close();
  const approval = listChildren(t.db, review.id).find((task) => task.type === "question")!;
  answerQuestionViaWebui(t.db, approval, ["reject"], t.clock.now(), { comment: "the executor repairs it" });
  await t.clock.advance(HOUR); // review picked up again
  const againClient = await mcpClient(t.mcpBaseUrl, review.id);
  await decompose(againClient, "repair by the executor", "fake-worker");
  await againClient.close();

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect({
    executorStatus: roster.find((agent: any) => agent.name === "fake-worker")?.status,
    otherStatus: roster.find((agent: any) => agent.name === "someone-else")?.status,
    executorRepairRegistered: board.some((task: any) => task.title === "repair by the executor"),
    otherRepairRegistered: board.some((task: any) => task.title === "repair by another agent"),
    approvalQuestionRegistered: board.some(
      (task: any) => task.type === "question" && task.parent_id === review.id,
    ),
  }).toEqual({
    executorStatus: "direct",
    otherStatus: "needs_approval",
    executorRepairRegistered: true,
    otherRepairRegistered: false,
    approvalQuestionRegistered: true,
  });
});

it("pickup 後の被レビュー task の assignee は空に戻せず、Executor は pickup が書いた worker のまま(ADR 0292 決定1 / ADR 0054 / issue #217)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-01-01T00:00:00Z");
  const work = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  returnToQueue(db, pickupTask(db, work, "first-worker", at, { assignee: "first-worker" })!, { kind: "cap_interrupted" }, at);
  const review = registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c", parent_id: work.id }, at, ...HUMAN_WEBUI);

  expect(() => editTask(db, getTask(db, work.id)!, { assignee: "" }, at, "webui")).toThrow(DomainError);
  expect(reviewedTaskExecutor(db, review)).toBe("first-worker");
});

it("completion_reported も pickup も無い被レビュー task では Executor が引けず、免除は成立しない(ADR 0054 / issue #217)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-01-01T00:00:00Z");
  const work = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  // 人間名義の review 子は実行前の親に付けられない(ADR 0292 決定2)—— 盤面名義(異議由来の auditor RCA の形)で置く
  const review = registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c", parent_id: work.id }, at, BOARD_ACTOR_ID, "board");

  expect(reviewedTaskExecutor(db, review)).toBeUndefined();
  expect(assigneeNeedsApproval(db, review, "fake-worker", { assignable_to: [] })).toBe(true);
});

it("列を書かない review type の被レビュー task は、completion_reported が無ければ最後の pickup の worker が Executor(ADR 0054 / ADR 0233 決定3)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-01-01T00:00:00Z");
  const reviewed = registerTask(db, { type: "review", title: "rv", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  pickupTask(db, reviewed, "worker-x", at);
  const review = registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c", parent_id: reviewed.id }, at, ...HUMAN_WEBUI);

  expect(getTask(db, reviewed.id)!.assignee).toBeNull();
  expect(reviewedTaskExecutor(db, review)).toBe("worker-x");
});

const PERMISSIVE_AUDITOR_AUTHORITY: AuthorityProfile = {
  name: "permissive-auditor",
  outward_ceiling: "read",
  guidance: "",
  // no assignable_to — unrestricted, were it ever consulted
};

it("review タスクの分解子を、レビュー対象タスクの assignee と異なる宛先にする割当は、review 自身の assignee(auditor)が resolveAuthority で無制限の authority を持っていても承認 question に変換される(exemption はレビュー対象の実行者だけに限定され、review の役の上限が executor の profile の assignable_to を空にする)", async () => {
  t = await bootTidepool({
    resolveAuthority: (assignee) => (assignee === "auditor" ? PERMISSIVE_AUDITOR_AUTHORITY : undefined),
  });
  const reviewed = seed({ type: "work", title: "wire the moisture sensor 2", purpose: "purpose", completion_criteria: "criteria", assignee: "reef-crab" });
  markPickedUp(t.db, reviewed.id, t.clock.now(), "reef-crab");
  const review = seed({
    type: "review",
    title: "RCA for the sensor task 2",
    purpose: "purpose",
    completion_criteria: "criteria",
    parent_id: reviewed.id,
    assignee: "auditor",
  });
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await t.clock.advance(HOUR); // review picked up

  const client = await mcpClient(t.mcpBaseUrl, review.id);
  const res: any = await client.callTool({
    name: "decompose",
    arguments: {
      reason: "found a root cause that needs a fix, but hands it elsewhere",
      children: [
        {
          title: "fix handed to someone else",
          purpose: "p",
          completion_criteria: "c",
          assignee: "someone-else",
        },
      ],
    },
  });
  await client.close();
  expect(res.isError ?? false).toBe(false);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.find((x: any) => x.title === "fix handed to someone else")).toBeUndefined();
  const question = board.find((x: any) => x.type === "question" && x.parent_id === review.id);
  expect(question).toBeDefined();
});

it("assignee の無い被レビュータスクの Executor は、最後の pickup ではなく最新の completion_reported の worker になる(ADR 0054 / ADR 0466 決定5 / issue #1137)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-01-01T00:00:00Z");
  const work = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  const write = (actorId: string, payload: TaskScopedPayload) =>
    appendEvent(db, { taskId: work.id, actorId, origin: "board", at, payload });
  write("worker-a", { kind: "task_picked_up" });
  write("worker-b", { kind: "completion_reported", completion_report: null, tree_context: null });
  write("worker-c", { kind: "task_picked_up" });
  const review = registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c", parent_id: work.id }, at, ...HUMAN_WEBUI);

  expect(work.assignee).toBeNull();
  expect(reviewedTaskExecutor(db, review)).toBe("worker-b");
});

it("完了の門を通した盤面の task_completed は実行の事実ではなく、Executor は最新の completion_reported の worker —— rework の後は後の session の worker(ADR 0466 決定5)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-01-01T00:00:00Z");
  const work = registerTask(db, { type: "work", title: "w", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  const write = (actorId: string, payload: TaskScopedPayload) => appendEvent(db, { taskId: work.id, actorId, origin: actorId === BOARD_ACTOR_ID ? "board" : "worker", at, payload });
  const review = () => registerTask(db, { type: "review", title: "r", purpose: "p", completion_criteria: "c", parent_id: work.id }, at, ...HUMAN_WEBUI);
  write("worker-a", { kind: "task_picked_up" });
  write("worker-a", { kind: "completion_reported", completion_report: "first", tree_context: null });
  write(BOARD_ACTOR_ID, { kind: "task_completed" });
  expect(reviewedTaskExecutor(db, review())).toBe("worker-a");

  write("worker-b", { kind: "task_picked_up" });
  write("worker-b", { kind: "completion_reported", completion_report: "second", tree_context: null });
  expect(reviewedTaskExecutor(db, review())).toBe("worker-b");
});

/** #2374 の盤面: 一度も pickup されていない親への auditor RCA と、その spawn の id。
 *  ADR 0437 決定2 以降、commit は人間の decompose への異議から RCA を立てないので、既にある RCA を setup で置く。 */
function auditorRcaUnderUnexecutedParent(db: Db, at: Date) {
  const parent = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  humanDecomposeTask(db, parent, { reason: "split the work", children: [{ title: "child", purpose: "p", completion_criteria: "c" }] }, at, "webui", {});
  const objection = bundledObjection(db, parent.id, listEvents(db, parent.id).find((event) => event.kind === "decision_logged")!.id, at);
  registerRcaReview(db, parent.id, { title: "rca (auditor): t", purpose: "review the decision", opened_on_event_ids: [objection] }, at);
  const rca = listChildren(db, parent.id).find((child) => child.title.startsWith("rca (auditor)"))!;
  const spawned = appendEvent(db, { taskId: rca.id, actorId: "fugu", origin: "board", at, payload: WORKER_SPAWNED });
  return { parent: getTask(db, parent.id)!, rca, spawned };
}

it("実行前の親の下の RCA の Executor は、spawn の後に親が埋めつきで pickup されても「まだ居ない」のままで免除は成立せず、再 spawn は撮り直す(ADR 0295 決定1・2 / #2374)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-21T00:00:00Z");
  const { parent, rca, spawned } = auditorRcaUnderUnexecutedParent(db, at);

  pickupTask(db, parent, "tako", at, { assignee: "tako" });

  expect(getTask(db, parent.id)!.assignee).toBe("tako");
  expect(reviewedTaskExecutor(db, rca, spawned)).toBeUndefined();
  expect(reviewedTaskExecutor(db, rca)).toBeUndefined();
  // ADR 0459 決定4: Executor の免除は成立しないが、親を pickup した tako は系譜の担い手(時点を切らない読み)なので名前の一致で免除される
  expect(assigneeNeedsApproval(db, rca, "tako", { assignable_to: [] })).toBe(false);
  appendEvent(db, { taskId: rca.id, actorId: "fugu", origin: "board", at, payload: WORKER_SPAWNED });
  expect(reviewedTaskExecutor(db, rca)).toBe("tako");
});

it("一度も pickup されていない親の assignee を Edit しても、RCA の Executor は動かない —— 列は実行の事実ではない(ADR 0295 決定1 / ADR 0233 決定5)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-21T00:00:00Z");
  const { parent, rca } = auditorRcaUnderUnexecutedParent(db, at);

  editTask(db, parent, { assignee: "tako" }, at, "webui");

  expect(getTask(db, parent.id)!.assignee).toBe("tako");
  expect(reviewedTaskExecutor(db, rca)).toBeUndefined();
  expect(assigneeNeedsApproval(db, rca, "tako", { assignable_to: [] })).toBe(true);
});

it("review type の親が RCA の spawn の後に別の worker で再 pickup されても、その RCA の Executor は spawn までの pickup の worker のまま(ADR 0295 決定2 / #2373)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-21T00:00:00Z");
  const reviewed = registerTask(db, { type: "review", title: "rv", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  const picked = pickupTask(db, reviewed, "worker-a", at)!;
  const rca = registerTask(db, { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: reviewed.id }, at, BOARD_ACTOR_ID, "board");
  const spawned = appendEvent(db, { taskId: rca.id, actorId: "fugu", origin: "board", at, payload: WORKER_SPAWNED });

  returnToQueue(db, picked, { kind: "cap_interrupted" }, at);
  pickupTask(db, getTask(db, reviewed.id)!, "worker-b", at);

  expect(reviewedTaskExecutor(db, rca, spawned)).toBe("worker-a");
  expect(reviewedTaskExecutor(db, rca)).toBe("worker-a");
});

it("assignee を明示しただけで一度も pickup されていない親の下の review の Executor は「まだ居ない」で、免除は成立しない —— 列は実行の事実ではない(ADR 0295 決定1)", () => {
  const db = openDb(":memory:");
  const at = new Date("2026-10-21T00:00:00Z");
  const parent = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", assignee: "tako" }, at, ...HUMAN_WEBUI);
  const review = registerTask(db, { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: parent.id }, at, BOARD_ACTOR_ID, "board");
  const spawned = appendEvent(db, { taskId: review.id, actorId: "fugu", origin: "board", at, payload: WORKER_SPAWNED });

  expect(reviewedTaskExecutor(db, review, spawned)).toBeUndefined();
  expect(assigneeNeedsApproval(db, review, "tako", { assignable_to: [] })).toBe(true);
});
