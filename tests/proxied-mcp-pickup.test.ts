import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import type { ProxiedEndpoint } from "../src/proxied-mcp.js";
import { api, bootTidepool, callAsTask, HOUR, queueWork, servedQuarantineQuestion, type Tidepool } from "./harness.js";

// 代理サーバが pickup を外すこと(ADR 0327 決定7)の盤面境界: 未設定・故障・単一 tenant の行の理由と、question の開閉。
// 付与から導く停止と故障の読み分けは proxied-mcp-domain.test.ts、扉の面と転送は proxied-mcp.test.ts が言う。

let t: Tidepool;
let upstream: Server | undefined;
const closeUpstream = async () => {
  upstream?.closeAllConnections();
  await new Promise((resolve) => (upstream ? upstream.close(resolve) : resolve(undefined)));
  upstream = undefined;
};
afterEach(async () => {
  await t?.stop();
  await closeUpstream();
});

/** 偽の上流。`tools` は `tools/list` が今返す名前で、テストが書き換える。`port` を渡せば、落とした上流を同じ URL に戻す。 */
async function startUpstream(tools: string[], port = 0): Promise<ProxiedEndpoint> {
  upstream = createServer(async (req, res) => {
    if (req.method !== "POST") return void res.writeHead(405).end();
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) return void res.writeHead(202).end();
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-blender", version: "1" } }
      : { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })) };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((resolve) => upstream!.listen(port, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/blender` };
}

/** `modeler` と `painter` が blender の `render` を付与され、`deckhand` は何も付与されていない盤面。返す registry の `merged` は remote にある付与で、
 *  盤面は registry の検査が fetch するまで読まない。 */
async function boot(endpoints: Record<string, ProxiedEndpoint>, { shared = true } = {}) {
  const registry = { merged: { modeler: ["render"], painter: ["render"], deckhand: [] } as Record<string, string[]>, reachable: true, checks: 0 };
  let fetched = registry.merged;
  t = await bootTidepool({
    agentAdmin: { list: () => Object.entries(fetched).map(([name, tools]) => ({ name, mcp: tools.length > 0 ? { blender: tools } : {} }) as unknown as AgentView) },
    registryAvailability: async () => {
      registry.checks++;
      if (!registry.reachable) return { available: false, reason: "origin is unreachable" };
      fetched = registry.merged;
      return { available: true };
    },
    proxiedServers: () => ({ blender: { operator: "self", shared, tools: { render: "read" } } }),
    proxiedEndpoints: () => endpoints,
  });
  return registry;
}
const row = async (id: string) => {
  const { status, waiting_on } = (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.find((task: { id: string }) => task.id === id);
  return { status, waiting_on };
};
const started = () => t.worker.started.map(({ id }) => id);
const openFaults = async () =>
  (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: { type: string; status: string; question_quarantine_kind: string | null }) => task.question_quarantine_kind !== null && task.status === "todo");
/** 走っている session を、review を足さずに終える。 */
const endSession = (id: string) => callAsTask(t, id, "escalate", { context: "c", questions: [{ title: "q", options: ["a", "b"], recommendation: "a" }] });
const faultQuestion = () =>
  vi.waitFor(async () => {
    const question = await servedQuarantineQuestion(t, "proxiedServer", "blender");
    expect(question).toBeDefined();
    return question;
  });
const answer = (id: string) => api(t.baseUrl, "POST", `/api/tasks/${id}/answer`, { answers: ["check again now"] });

it("この盤面に URL の無いサーバを付与された agent の行は、サーバ名つきで skipped になり question は立たない。URL を置けば次の poll で走る", async () => {
  const endpoints: Record<string, ProxiedEndpoint> = {};
  await boot(endpoints);
  const [waits, other] = [queueWork(t, "render", undefined, "modeler"), queueWork(t, "swab", undefined, "deckhand")];
  expect(await row(waits.id)).toEqual({ status: "skipped", waiting_on: [{ kind: "mcp_server", reason: "not_configured", server: "blender" }] });

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(started()).toEqual([other.id]));
  expect(await openFaults()).toEqual([]);

  endpoints.blender = await startUpstream(["render"]);
  expect((await row(waits.id)).status).toBe("todo");
  await endSession(other.id);
  await vi.waitFor(() => expect(started()).toEqual([other.id, waits.id]));
});

const faulted = (question_id: string) => ({ status: "skipped", waiting_on: [{ kind: "question", question_id, quarantine: "proxiedServer", server: "blender" }] });

it("上流が落ちると、同じサーバを付与された agent の行が全部外れ、サーバの question は1つだけ立つ。落ちたままの回答は拒まれ、上流を戻して答えると走る", async () => {
  const endpoint = await startUpstream(["render"]);
  await closeUpstream();
  await boot({ blender: endpoint });
  const [modeler, painter, other] = [queueWork(t, "render", undefined, "modeler"), queueWork(t, "paint", undefined, "painter"), queueWork(t, "swab", undefined, "deckhand")];

  await t.clock.advance(HOUR);
  const question = await faultQuestion();
  await vi.waitFor(() => expect(started()).toEqual([other.id]));
  expect(question.title).toContain("blender");
  expect(await openFaults()).toHaveLength(1);
  for (const { id } of [modeler, painter]) expect(await row(id)).toEqual(faulted(question.id));

  const refused = await answer(question.id);
  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("blender");
  await endSession(other.id);

  await startUpstream(["render"], Number(new URL(endpoint.url).port));
  expect((await answer(question.id)).status).toBe(200);
  await vi.waitFor(() => expect(started()).toEqual([other.id, modeler.id]));
  expect(await openFaults()).toEqual([]);
});

it("付与した tool が上流の tools/list から消えると同じ故障になり、戻れば次の poll が question を閉じて走る", async () => {
  const tools = ["look"];
  await boot({ blender: await startUpstream(tools) });
  const task = queueWork(t, "render", undefined, "modeler");

  await t.clock.advance(HOUR);
  const question = await faultQuestion();
  expect(question.purpose).toContain("render");
  expect(await row(task.id)).toEqual(faulted(question.id));

  tools.push("render");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(started()).toEqual([task.id]));
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json).toMatchObject({ status: "done", settled_by_observation: "quarantine_released" });
});

it("単一 tenant のサーバを付与された2つの task は同時に走らず、2つ目は持っている task を理由に skipped になり、1つ目が終わると走る", async () => {
  await boot({ blender: await startUpstream(["render"]) }, { shared: false });
  const [first, second] = [queueWork(t, "render", undefined, "modeler"), queueWork(t, "paint", undefined, "painter")];
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(started()).toEqual([first.id]));

  expect(await row(second.id)).toEqual({ status: "skipped", waiting_on: [{ kind: "mcp_server", reason: "in_use", server: "blender", task_id: first.id }] });
  await endSession(first.id);
  await vi.waitFor(() => expect(started()).toEqual([first.id, second.id]));
});

const WITHOUT_RENDER = { modeler: ["look"], painter: ["look"], deckhand: [] };

it("無い tool の付与を registry から外して答えると、盤面は registry を fetch してから検査し、受理して走る。fetch できなければ拒む", async () => {
  const registry = await boot({ blender: await startUpstream(["look"]) });
  const task = queueWork(t, "render", undefined, "modeler");
  await t.clock.advance(HOUR);
  const question = await faultQuestion();

  registry.merged = WITHOUT_RENDER;
  registry.reachable = false;
  const refused = await answer(question.id);
  expect({ status: refused.status, error: refused.json.error }).toEqual({ status: 409, error: "origin is unreachable" });

  registry.reachable = true;
  expect((await answer(question.id)).status).toBe(200);
  await vi.waitFor(() => expect(started()).toEqual([task.id]));
});

it("待つ行が代理サーバに外された行だけでも、poll は registry を1回 fetch し、直った付与で question を閉じて走る", async () => {
  const registry = await boot({ blender: await startUpstream(["look"]) });
  const task = queueWork(t, "render", undefined, "modeler");
  await t.clock.advance(HOUR);
  const question = await faultQuestion();

  registry.merged = WITHOUT_RENDER;
  registry.checks = 0;
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(started()).toEqual([task.id]));
  expect(registry.checks).toBe(1);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json).toMatchObject({ status: "done", settled_by_observation: "quarantine_released" });
});

it("poll の fetch で URL の無いサーバを付与された agent の行は、その poll でも走らない", async () => {
  const registry = await boot({});
  registry.merged = { modeler: [], painter: [], deckhand: ["render"] };
  const [waits, other] = [queueWork(t, "swab", undefined, "deckhand"), queueWork(t, "render", undefined, "modeler")];

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(started()).toEqual([other.id]));
  expect(await row(waits.id)).toEqual({ status: "skipped", waiting_on: [{ kind: "mcp_server", reason: "not_configured", server: "blender" }] });
});
