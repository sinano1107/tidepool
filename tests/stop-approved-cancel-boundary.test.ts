import { afterEach, expect, it, vi } from "vitest";
import { getTask, pickupTask, registerTask } from "../src/tasks.js";
import {
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  checkoutTaskBranch,
  commitWork,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HUMAN_WEBUI,
  humanDecomposeTaskViaWebui,
  makeWorkspace,
  managementMcpClient,
  questions,
  registerWork,
  sessionId,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());
const MIN = 60 * 1000;

it("HTTP cancel maps a running descendant's refusal to kind, id and title", async () => {
  t = await bootTidepool();
  const root = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  const [child] = humanDecomposeTaskViaWebui(t.db, root, { reason: "split", children: [{ title: "running child", purpose: "p", completion_criteria: "c" }] }, t.clock.now());
  pickupTask(t.db, child!, "deckhand", t.clock.now());
  const response = await api(t.baseUrl, "POST", `/api/tasks/${root.id}/cancel`, {});
  expect(response.status).toBe(400);
  expect(response.json).toMatchObject({ kind: "running_task", task_id: child!.id, title: child!.title, error: expect.stringContaining("cancel again with approval") });
});

it("an HTTP-approved cancel closes the worker door immediately and picks up the next task only after reclaim", async () => {
  t = await bootTidepool({ watchdog: { timeLimits: {}, grace: MIN } });
  const task = await registerWork(t, "running root");
  t.containers.hold(task.id);
  const next = await registerWork(t, "next");
  const response = await api(t.baseUrl, "POST", `/api/tasks/${task.id}/cancel`, { stop_approval: task.id, reason: "work no longer needed" });
  expect(response.status).toBe(200);
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toMatchObject({ taskId: task.id, humanStop: { reason: "work no longer needed" } });
  const late = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);
  expect(late.isError).toBe(true);
  expect(JSON.stringify(late)).toMatch(/session.*over/i);
  await t.clock.advance(MIN);
  expect(t.worker.started.map((x) => x.id)).toEqual([task.id]);
  t.containers.fireEmpty(String(sessionId(t.db, task.id)));
  await new Promise((resolve) => setImmediate(resolve));
  expect(t.worker.started.map((x) => x.id)).toEqual([task.id, next.id]);
});

it("management cancel names the running task and accepts its pinned approval through the same tool", async () => {
  t = await bootTidepool({ watchdog: { timeLimits: {}, grace: MIN } });
  const task = await registerWork(t, "running root");
  const client = await managementMcpClient(t.baseUrl);
  try {
    const refusal = await client.callTool({ name: "cancel_task", arguments: { task_id: task.id } });
    expect(refusal.isError).toBe(true);
    expect(JSON.stringify(refusal)).toContain(task.id);
    expect(JSON.stringify(refusal)).toContain("stop_approval");
    const cancelled = await client.callTool({ name: "cancel_task", arguments: { task_id: task.id, stop_approval: task.id, reason: "no longer needed" } });
    expect(cancelled.isError).not.toBe(true);
    expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toMatchObject({ taskId: task.id, humanStop: { reason: "no longer needed" } });
  } finally {
    await client.close();
  }
});

it("approval cannot commit a cancellation when the live slot does not own the running task", async () => {
  t = await bootTidepool({ watchdog: { timeLimits: {}, grace: MIN } });
  const task = registerTask(t.db, { type: "work", title: "stale running record", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  pickupTask(t.db, task, "deckhand", t.clock.now());
  const response = await api(t.baseUrl, "POST", `/api/tasks/${task.id}/cancel`, { stop_approval: task.id });
  expect(response.status).toBe(400);
  expect(response.json.error).toContain("nothing running");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

it("HTTP and management cancel reject blank reasons and blank stop approvals", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "running root");
  const client = await managementMcpClient(t.baseUrl);
  try {
    for (const input of [{ reason: " \n " }, { stop_approval: " \n " }]) {
      expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/cancel`, input)).status).toBe(400);
      expect((await client.callTool({ name: "cancel_task", arguments: { task_id: task.id, ...input } })).isError).toBe(true);
    }
  } finally {
    await client.close();
  }
});

/** 書く先の持ち主(human が登録した未 pickup の work)の子が持ち主のブランチと conflict して完了し、収束が立てた merge back の解き手が走っている盤面。 */
async function runningMergeBackResolver(name: string) {
  const workspace = await makeWorkspace(name);
  t = await bootTidepool({ workspace, watchdog: { timeLimits: {}, grace: MIN } });
  const now = t.clock.now();
  const owner = registerTask(t.db, { type: "work", title: "owner", purpose: "p", completion_criteria: "c" }, now, ...HUMAN_WEBUI);
  checkoutTaskBranch(t.db, workspace, owner.id);
  commitWork(workspace.path, "feature.txt", "from the owner\n");
  git(workspace.path, "checkout", "--quiet", "main");
  const [child] = humanDecomposeTaskViaWebui(t.db, getTask(t.db, owner.id)!, { reason: "split", children: [{ title: "child", purpose: "p", completion_criteria: "c" }] }, now);
  git(workspace.path, "branch", `task/${child!.id}`, "main");
  await api(t.baseUrl, "POST", `/api/tasks/${child!.id}/move`, { after: null });
  await vi.waitFor(async () => expect(await statusOf(child!.id)).toBe("in_progress"), { timeout: 10_000 });
  commitWork(checkoutOf(t.db, child!.id), "feature.txt", "from the child\n");
  expect((await completeViaMcp(t, child!.id)).isError).not.toBe(true);
  await vi.waitFor(async () => expect(await Promise.all((await resolversOf(owner.id)).map(statusOf))).toEqual(["in_progress"]), { timeout: 10_000 });
  const [resolver] = await resolversOf(owner.id);
  return { owner, child: child!, resolver: resolver! };
}

const statusOf = async (taskId: string) => (await api(t.baseUrl, "GET", `/api/tasks/${taskId}`)).json.status;

/** 持ち主の子のうち、登録の event が解き手の印を持つものの id。 */
async function resolversOf(ownerId: string): Promise<string[]> {
  const children = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.parent_id === ownerId);
  const marked = await Promise.all(
    children.map(async ({ id }: { id: string }) => ((await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json.find((event: any) => event.kind === "task_registered")?.payload.resolver ? id : undefined)),
  );
  return marked.filter((id): id is string => id !== undefined);
}

/** 止めた解き手の session が回収され、後始末が終わるまで進める。 */
async function reclaimStoppedResolver(resolverId: string) {
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toMatchObject({ taskId: resolverId });
  await t.clock.advance(MIN);
  await vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: 10_000 });
}

// ADR 0492 決定8 / ADR 0304 決定1: 書く先の持ち主の cancel で解き手は一緒に倒れ、走っていれば盤面が同じ行為でその session を終わらせる —— 停止の承認は
// 要らず、作業台は開かない
it("cancelling the write target's owner ends its running merge-back resolver's session in the same act, without approval, and opens no workbench", async () => {
  const { owner, resolver } = await runningMergeBackResolver("owner-cancel-ends-resolver");

  const response = await api(t.baseUrl, "POST", `/api/tasks/${owner.id}/cancel`, {});

  expect(response.status).toBe(200);
  expect(await statusOf(resolver)).toBe("cancelled");
  await reclaimStoppedResolver(resolver);
  // 盤面の一覧は cancelled を出さない —— 新しい解き手も立っていない
  expect(await resolversOf(owner.id)).toEqual([]);
  // 開いているのは、止めた解き手の進行中の merge の取り置きの question だけ(ADR 0481 決定5)—— 作業台の question は立たない
  expect((await questions(t)).filter((q) => q.status === "todo").map((q) => q.question_kept_pickup !== null)).toEqual([true]);
});

// ADR 0492 決定7 / ADR 0304 決定1: 解き手が走っている間に書く先の持ち主を人間担当に付け替えると、盤面が同じ行為でその session を終わらせて cancel し、
// 後始末の後の収束が作業台と question を立てる
it("reassigning the write target's owner to a human ends its running merge-back resolver's session, and convergence then opens the workbench question", async () => {
  const { owner, child, resolver } = await runningMergeBackResolver("owner-reassigned-ends-resolver");

  const response = await api(t.baseUrl, "PATCH", `/api/tasks/${owner.id}`, { assignee: "human" });

  expect(response.status).toBe(200);
  expect(await statusOf(resolver)).toBe("cancelled");
  await reclaimStoppedResolver(resolver);
  await vi.waitFor(async () =>
    expect((await questions(t)).filter((q) => q.status === "todo" && q.question_merge_back_target !== null).map((q) => [q.question_merge_back_target, q.question_merge_back_carried])).toEqual([
      [`task/${owner.id}`, `task/${child.id}`],
    ]),
    { timeout: 10_000 },
  );
});
