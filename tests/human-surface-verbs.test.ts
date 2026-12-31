import { afterEach, expect, it, vi } from "vitest";
import {
  api,
  attachChild,
  bootTidepool,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  completeViaMcp,
  defaultingTo,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeWorkspace,
  managementMcpClient,
  questions,
  queueWork,
  registerWork,
  type Tidepool,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

type HumanSurface = "webui" | "mcp";

const pools: Tidepool[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.stop()));
});

function toolPayload(result: any): any {
  return JSON.parse(result.content[0].text);
}

async function settleFrom(
  surface: HumanSurface,
  pool: Tidepool,
  taskId: string,
  verb: "cancel" | "complete",
) {
  if (surface === "webui") {
    const result = await api(pool.baseUrl, "POST", `/api/tasks/${taskId}/${verb}`, verb === "complete" ? { conclusion: "done" } : {});
    return result.status === 200
      ? { ok: true as const, task: result.json }
      : { ok: false as const, error: result.json.error };
  }
  const client = await managementMcpClient(pool.baseUrl);
  try {
    const result: any = await client.callTool({
      name: `${verb}_task`,
      arguments: { task_id: taskId, ...(verb === "complete" && { conclusion: "done" }) },
    });
    return result.isError
      ? { ok: false as const, error: result.content[0].text }
      : { ok: true as const, task: toolPayload(result) };
  } finally {
    await client.close();
  }
}

async function editFrom(
  surface: HumanSurface,
  pool: Tidepool,
  taskId: string,
  input: Record<string, unknown>,
) {
  if (surface === "webui") {
    const result = await api(pool.baseUrl, "PATCH", `/api/tasks/${taskId}`, input);
    return result.status === 200
      ? { ok: true as const, task: result.json }
      : { ok: false as const, error: result.json.error };
  }
  const client = await managementMcpClient(pool.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "edit_task",
      arguments: { task_id: taskId, ...input },
    });
    return result.isError
      ? { ok: false as const, error: result.content[0].text }
      : { ok: true as const, task: toolPayload(result) };
  } finally {
    await client.close();
  }
}

async function decomposeFrom(
  surface: HumanSurface,
  pool: Tidepool,
  parentId: string,
  reason: string,
  child: {
    title: string;
    purpose: string;
    completion_criteria: string;
    assignee?: string;
  },
) {
  if (surface === "webui") {
    const result = await api(pool.baseUrl, "POST", "/api/tasks", {
      type: "work",
      parent_id: parentId,
      decompose_reason: reason,
      ...child,
    });
    return result.status === 201
      ? { ok: true as const, task: result.json }
      : { ok: false as const, error: result.json.error };
  }
  const client = await managementMcpClient(pool.baseUrl);
  try {
    const result: any = await client.callTool({
      name: "decompose_task",
      arguments: { task_id: parentId, reason, children: [child] },
    });
    if (result.isError) return { ok: false as const, error: result.content[0].text };
    const [childId] = toolPayload(result).child_ids;
    return {
      ok: true as const,
      task: (await api(pool.baseUrl, "GET", `/api/tasks/${childId}`)).json,
    };
  } finally {
    await client.close();
  }
}

type SettlementVerb = "cancel" | "complete";

const settlementSpecs = {
  cancel: {
    terminalStatus: "cancelled",
    rejectedError: expect.stringMatching(/^cannot cancel while ".+" \(([^)]+)\) is running;.*cancel again with approval \(stop_approval: \1\) to stop this task$/),
    eventKind: "task_cancelled_directly",
  },
  complete: {
    terminalStatus: "done",
    rejectedError:
      "only a human-assignee task can be completed here — agents complete via MCP's complete_task",
    eventKind: "task_completed",
  },
} as const;

async function exerciseSettlement(surface: HumanSurface, verb: SettlementVerb) {
  const spec = settlementSpecs[verb];
  const queuePool = await bootTidepool();
  pools.push(queuePool);
  const parent = queueWork(queuePool, `${surface} ${verb} parent`);
  const child = (
    await api(queuePool.baseUrl, "POST", "/api/tasks", {
      type: "work",
      title: `${surface} human ${verb}`,
      purpose: "finish the human-only step",
      completion_criteria: "the step is settled",
      assignee: "human",
      parent_id: parent.id,
      decompose_reason: "split the human-only step",
    })
  ).json;
  await queuePool.clock.advance(HOUR);

  const settled = await settleFrom(surface, queuePool, child.id, verb);
  const runningParent = (await api(queuePool.baseUrl, "GET", `/api/tasks/${parent.id}`)).json;
  const rejected = await settleFrom(surface, queuePool, parent.id, verb);
  const childEvents = (
    await api(queuePool.baseUrl, "GET", `/api/tasks/${child.id}/events`)
  ).json;

  const workspace = await makeWorkspace(`${surface}-${verb}-landing`);
  const landingPool = await bootTidepool({ workspace });
  pools.push(landingPool);
  const root = await registerWork(landingPool, `${surface} ${verb} landing root`);
  await landingPool.clock.advance(HOUR);
  commitWork(checkoutOf(landingPool.db, root.id), `${surface}-${verb}.txt`, "finished\n");
  const attached = attachChild(landingPool, root.id, `${surface} attached child`, "human");
  await completeViaMcp(landingPool, root.id);
  await completeIntegrationReviews(landingPool, root.id);
  expect(await questions(landingPool)).toEqual([]);

  await settleFrom(surface, landingPool, attached.id, verb);
  const landing = await questions(landingPool);

  return {
    settled: settled.ok && settled.task.status,
    parent_status: runningParent.status,
    picked_up_parent: queuePool.worker.started.map((task: any) => task.id).includes(parent.id),
    domain_error: rejected.ok ? null : rejected.error,
    origin: childEvents.find((event: any) => event.kind === spec.eventKind)?.origin,
    ancestor_landed: landing.some(
      (question: any) => question.question_pending_local_merge_task_id === root.id,
    ),
  };
}

it("cancel は WebUI と管理MCPで同じ検証・親queue・祖先の着地を撃つ収束の契機を通り、経路を記録する", async () => {
  for (const surface of ["webui", "mcp"] as const) {
    expect(await exerciseSettlement(surface, "cancel")).toEqual({
      settled: settlementSpecs.cancel.terminalStatus,
      parent_status: "in_progress",
      picked_up_parent: true,
      domain_error: settlementSpecs.cancel.rejectedError,
      origin: surface,
      ancestor_landed: true,
    });
  }
});

async function moveFrom(surface: HumanSurface, pool: Tidepool, taskId: string, after: string | null) {
  if (surface === "webui") {
    const { status, json } = await api(pool.baseUrl, "POST", `/api/tasks/${taskId}/move`, { after });
    return status === 200 ? { poll_fired: json.poll_fired } : { status, error: json.error };
  }
  const client = await managementMcpClient(pool.baseUrl);
  try {
    const result: any = await client.callTool({ name: "move_task", arguments: { task_id: taskId, after } });
    return result.isError ? { error: result.content[0].text } : { poll_fired: toolPayload(result).poll_fired };
  } finally {
    await client.close();
  }
}

it("並べ替えは WebUI と管理MCPで同じ扉を通り、経路を記録し、知らない task と知らない after を同じ文で断って何も動かさない", async () => {
  for (const surface of ["webui", "mcp"] as const) {
    const pool = await bootTidepool();
    pools.push(pool);
    const [a, b] = [queueWork(pool, "a"), queueWork(pool, "b")];
    const order = async () => (await api(pool.baseUrl, "GET", "/api/queue")).json.tasks.map(({ id }: any) => id);
    const moves = async () => (await api(pool.baseUrl, "GET", `/api/tasks/${b.id}/events`)).json.filter(({ kind }: any) => kind === "task_moved");
    const refusal = (error: string) => (surface === "webui" ? { status: 404, error } : { error });

    expect(await moveFrom(surface, pool, "no-such-task", null)).toEqual(refusal("task not found"));
    expect(await moveFrom(surface, pool, b.id, "no-such-task")).toEqual(refusal("after task not found"));
    expect(await order()).toEqual([a.id, b.id]);
    expect(await moves()).toEqual([]);

    expect(await moveFrom(surface, pool, b.id, null)).toEqual({ poll_fired: false });
    expect(await order()).toEqual([b.id, a.id]);
    expect(await moves()).toEqual([expect.objectContaining({ actor_id: "human", origin: surface, payload: { kind: "task_moved", after: null } })]);
  }
});

async function exerciseEdit(surface: HumanSurface) {
  const pool = await bootTidepool({
    agentRegistered: (name) => name === "known-agent",
    workspace: { name: "known-workspace", path: "/workspaces/known" },
    resolveWorkspace: defaultingTo({ name: "known-workspace", path: "/workspaces/known" }),
  });
  pools.push(pool);
  const task = await registerWork(pool, `${surface} editable task`, undefined, "human");
  const edited = await editFrom(surface, pool, task.id, { title: `${surface} edited task` });
  const unknownAssignee = await editFrom(surface, pool, task.id, { assignee: "unknown-agent" });
  const unknownWorkspace = await editFrom(surface, pool, task.id, {
    workspace: "unknown-workspace",
  });
  await api(pool.baseUrl, "POST", `/api/tasks/${task.id}/complete`, { conclusion: "done" });
  const settled = await editFrom(surface, pool, task.id, { title: "too late" });
  const events = (await api(pool.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json;

  return {
    edited: edited.ok && edited.task.title,
    unknown_assignee: unknownAssignee.ok ? null : unknownAssignee.error,
    unknown_workspace: unknownWorkspace.ok ? null : unknownWorkspace.error,
    domain_error: settled.ok ? null : settled.error,
    origin: events.find((event: any) => event.kind === "task_edited")?.origin,
  };
}

it("edit は WebUI と管理MCPで同じ assignee・workspace・domain 検証を通り、経路を記録する", async () => {
  for (const surface of ["webui", "mcp"] as const) {
    expect(await exerciseEdit(surface)).toEqual({
      edited: `${surface} edited task`,
      unknown_assignee: "unknown agent: unknown-agent",
      unknown_workspace: "unknown workspace: unknown-workspace",
      domain_error: "a settled task cannot be edited",
      origin: surface,
    });
  }
});

it("complete は WebUI と管理MCPで同じ human gate・親queue・祖先の着地を撃つ収束の契機を通り、経路を記録する", async () => {
  for (const surface of ["webui", "mcp"] as const) {
    expect(await exerciseSettlement(surface, "complete")).toEqual({
      settled: settlementSpecs.complete.terminalStatus,
      parent_status: "in_progress",
      picked_up_parent: true,
      domain_error: settlementSpecs.complete.rejectedError,
      origin: surface,
      ancestor_landed: true,
    });
  }
});

async function exerciseDecompose(surface: HumanSurface) {
  const pool = await bootTidepool({ agentRegistered: (name) => name === "known-agent" });
  pools.push(pool);
  const parent = await registerWork(pool, `${surface} decomposable task`, undefined, "human");
  const child = {
    title: `${surface} child`,
    purpose: "do one independently tracked part",
    completion_criteria: "the part is complete",
  };
  const unknownAssignee = await decomposeFrom(surface, pool, parent.id, "split the work", {
    ...child,
    assignee: "unknown-agent",
  });
  const emptyAssignee = await decomposeFrom(surface, pool, parent.id, "split the work", {
    ...child,
    assignee: "",
  });
  const missingReason = await decomposeFrom(surface, pool, parent.id, "", child);
  const registered = await decomposeFrom(surface, pool, parent.id, "split the work", {
    ...child,
    assignee: "known-agent",
  });
  const events = registered.ok
    ? (await api(pool.baseUrl, "GET", `/api/tasks/${registered.task.id}/events`)).json
    : [];

  return {
    child_registered: registered.ok && registered.task.parent_id === parent.id,
    unknown_assignee: unknownAssignee.ok ? null : unknownAssignee.error,
    empty_assignee: emptyAssignee.ok ? null : emptyAssignee.error,
    domain_error: missingReason.ok ? null : missingReason.error,
    origin: events.find((event: any) => event.kind === "task_registered")?.origin,
  };
}

// 子の workspace は ADR 0384 決定1 で入力から消えた —— 拒否は扉(tests/human-verbs.test.ts)と管理MCPの schema(tests/management-mcp.test.ts)が持つ
it("人間 decompose は WebUI と管理MCPで同じ assignee・分解制約を通り、経路を記録する", async () => {
  for (const surface of ["webui", "mcp"] as const) {
    expect(await exerciseDecompose(surface)).toEqual({
      child_registered: true,
      unknown_assignee: "unknown agent: unknown-agent",
      empty_assignee: "unknown agent: ",
      domain_error: "a decomposition requires a reason",
      origin: surface,
    });
  }
});
