import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { appendEvent } from "../src/events.js";
import { type ProxiedEndpoint, READ_NEXT_TOOL } from "../src/proxied-mcp.js";
import type { AuthorityProfile } from "../src/registry.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { api, type BootOptions, bootTidepool, callAsTask, HOUR, makeWorkspace, queueWork, servedQuarantineQuestion, type Tidepool, WORKER_SPAWNED } from "./harness.js";

// 代理 MCP の盤面境界(ADR 0327): 代理の扉の面・拒否・転送・記録。どの tool が開くかの交わりは proxied-mcp-domain.test.ts、
// 両 Harness の宣言は claude-worker.test.ts / codex-worker.test.ts が言う。

let t: Tidepool;
let upstream: Server | undefined;
afterEach(async () => {
  await t?.stop();
  upstream?.closeAllConnections();
  await new Promise((resolve) => (upstream ? upstream.close(resolve) : resolve(undefined)));
  upstream = undefined;
});

const TOOLS = ["look", "render"].map((name) => ({ name, description: `${name} the scene`, inputSchema: { type: "object", properties: { frame: { type: "number" } } } }));
const OUTPUT_SCHEMA = { type: "object", properties: { samples: { type: "number" } }, required: ["samples"] };
const RESULT = { content: [{ type: "text", text: "frame 3 — 描画した" }], structuredContent: { samples: 128 }, vendor_note: "kept" };

/** 偽の上流の HTTP の MCP。JSON-RPC を手で返す —— 盤面が受けた message と header をそのまま見るため。tools/list は1頁に1本ずつ、
 *  `outputSchema` を宣言して返す。 */
async function startUpstream(response: object = RESULT) {
  const received: Array<{ method: string; params: any; authorization: string | undefined }> = [];
  let [hanging, hidden] = [false, false];
  upstream = createServer(async (req, res) => {
    if (req.method !== "POST") return void res.writeHead(405).end();
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    const { id, method, params } = JSON.parse(body);
    received.push({ method, params, authorization: req.headers.authorization });
    if (id === undefined) return void res.writeHead(202).end();
    if (hanging && method === "tools/call") return;
    const page = Number(params?.cursor ?? 0);
    const result =
      method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-blender", version: "1" } }
      : method === "tools/list" && hidden ? { tools: [] }
      : method === "tools/list" ? { tools: [{ ...TOOLS[page], outputSchema: OUTPUT_SCHEMA }], ...(page + 1 < TOOLS.length && { nextCursor: String(page + 1) }) }
      : response;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/blender`, received, calls: () => received.filter(({ method }) => method === "tools/call"), hangCalls: () => void (hanging = true), hideTools: () => void (hidden = true) };
}

const WIDE: AuthorityProfile = { name: "wide", guidance: "", assignable_to: [], merge: "escalate", outward_ceiling: "workspace_or_host_write" };

/** 既定 agent が2本の tool のうち `render` だけを付与された盤面で、work を1つ走らせる。 */
async function runningTask(endpoint: ProxiedEndpoint, { operator = "self", ...board }: { operator?: "self" | "third_party" } & Pick<BootOptions, "resolveWorkspace"> = {}) {
  t = await bootTidepool({
    ...board,
    resolveAuthority: () => WIDE,
    agentAdmin: { list: () => [{ name: "fake-worker", mcp: { blender: ["render"] } } as unknown as AgentView] },
    verbRegistryReads: {
      resolveAuthority: () => WIDE,
      proxiedServers: () => ({ blender: { operator, shared: false, tools: { look: "read", render: "read" } } }),
    },
    proxiedEndpoints: () => ({ blender: endpoint }),
  });
  const task = queueWork(t, "render the reef");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map(({ id }) => id)).toContain(task.id);
  return task;
}

async function proxiedClient(taskId: string, server = "blender"): Promise<Client> {
  const client = new Client({ name: "worker", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${t.mcpBaseUrl}/mcp/${server}?task=${taskId}`)));
  return client;
}
const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;
const recorded = async (taskId: string) => (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/proxied-calls`)).json;

it("代理の tools/list は付与した tool だけを outputSchema を除く上流の定義のまま返して続きを読む盤面の tool を足し、付与の無い tool の呼び出しは上流に届かず、付与した tool の呼び出しは上流に届いて応答が返る", async () => {
  const fake = await startUpstream();
  const task = await runningTask({ url: fake.url, token: "upstream-secret" });
  const client = await proxiedClient(task.id);

  expect((await client.listTools()).tools).toEqual([TOOLS[1], READ_NEXT_TOOL]);

  const refused = await client.callTool({ name: "look", arguments: {} });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain("look");
  expect(fake.calls()).toEqual([]);

  expect(await client.callTool({ name: "render", arguments: { frame: 3 } })).toEqual(RESULT);
  expect(fake.calls().map(({ params }) => params)).toEqual([{ name: "render", arguments: { frame: 3 } }]);
  expect(new Set(fake.received.map(({ authorization }) => authorization))).toEqual(new Set(["Bearer upstream-secret"]));
  await client.close();
});

it("転送した呼び出しは1回1行で、task・spawn・server・tool・引数・応答の全文を持つ", async () => {
  const fake = await startUpstream();
  const task = await runningTask({ url: fake.url });
  const spawn = appendEvent(t.db, { taskId: task.id, actorId: "fake-worker", origin: "board", payload: WORKER_SPAWNED, at: t.clock.now() });
  const client = await proxiedClient(task.id);
  await client.listTools();
  await client.callTool({ name: "look", arguments: {} });
  await client.callTool({ name: "render", arguments: { frame: 3 } });
  await client.callTool({ name: "render", arguments: { frame: 4 } });
  await client.close();

  const row = { task_id: task.id, spawn_id: spawn, server: "blender", tool: "render", response: RESULT, failure: null };
  expect(await recorded(task.id)).toEqual([expect.objectContaining({ ...row, arguments: { frame: 3 } }), expect.objectContaining({ ...row, arguments: { frame: 4 } })]);
});

// 切り方と、読める応答の範囲は proxied-mcp-domain.test.ts が言う。先に tools/list を読む —— SDK の client はそこで覚えた outputSchema で応答を検査する
it("tools を列挙した client が outputSchema を宣言した tool を呼んでも予算を超えた応答は届き、残りは同じ扉の tidepool_read_next に next を渡して読め、上流は呼び直さず、記録は全文の1行のまま", async () => {
  const response = { content: [{ type: "text", text: "x".repeat(30_000) }, { type: "text", text: "y".repeat(15_000) }], structuredContent: { samples: 128 } };
  const fake = await startUpstream(response);
  const task = await runningTask({ url: fake.url });
  const client = await proxiedClient(task.id);
  await client.listTools();
  const readNext = (next: unknown) => client.callTool({ name: READ_NEXT_TOOL.name, arguments: { next } });
  const first = JSON.parse(textOf(await client.callTool({ name: "render", arguments: {} })));
  const rest = JSON.parse(textOf(await readNext(first.next)));
  const refused = await readNext("garbage");
  await client.close();

  expect(JSON.stringify(rest)).toContain("y".repeat(15_000));
  expect(rest).not.toHaveProperty("next");
  expect(refused.isError).toBe(true);
  expect(fake.calls()).toHaveLength(1);
  expect((await recorded(task.id)).map((row: { response: unknown }) => row.response)).toEqual([response]);
});

it("100 KB を大きく超える引数も、そのまま上流に届き、全文が記録される", async () => {
  const fake = await startUpstream();
  const task = await runningTask({ url: fake.url });
  const client = await proxiedClient(task.id);
  const args = { script: "描画".repeat(500_000) };
  expect(await client.callTool({ name: "render", arguments: args })).toEqual(RESULT);
  await client.close();

  expect(fake.calls().map(({ params }) => params.arguments)).toEqual([args]);
  expect((await recorded(task.id)).map((row: { arguments: unknown }) => row.arguments)).toEqual([args]);
});

it("届かない上流の呼び出しは理由つきの tool の失敗になり、応答の無い行とサーバの故障の question が残り、session は続く", async () => {
  const task = await runningTask({ url: "http://127.0.0.1:1/blender" });
  const client = await proxiedClient(task.id);
  const failed = await client.callTool({ name: "render", arguments: {} });
  expect(failed.isError).toBe(true);
  expect(textOf(failed)).toContain('"blender"');
  await client.close();

  expect(await recorded(task.id)).toEqual([expect.objectContaining({ tool: "render", response: null, failure: expect.any(String) })]);
  expect(await servedQuarantineQuestion(t, "proxiedServer", "blender")).toBeDefined();
  expect((await callAsTask(t, task.id, "get_current_task", {})).isError).not.toBe(true);
});

it("届かない上流は、worker の tools/list が失敗したときもサーバの故障の question になる", async () => {
  const task = await runningTask({ url: "http://127.0.0.1:1/blender" });
  const client = await proxiedClient(task.id);
  await expect(client.listTools()).rejects.toThrow("fetch failed");
  await client.close();
  expect(await servedQuarantineQuestion(t, "proxiedServer", "blender")).toBeDefined();
});

it("worker が切った呼び出しの失敗では、上流を検査しない", async () => {
  const fake = await startUpstream();
  const task = await runningTask({ url: fake.url });
  fake.hangCalls();
  const client = await proxiedClient(task.id);
  void client.callTool({ name: "render", arguments: {} }).catch(() => {});
  await vi.waitFor(() => expect(fake.calls()).toHaveLength(1));
  // 検査すれば故障になる上流にしてから切る
  fake.hideTools();
  await client.close();
  await vi.waitFor(async () => expect(await recorded(task.id)).toEqual([expect.objectContaining({ response: null, failure: expect.any(String) })]));

  // 検査が走っていれば、後から始めたこの往復より先に終わっている
  const next = await proxiedClient(task.id);
  expect((await next.listTools()).tools).toEqual([READ_NEXT_TOOL]);
  await next.close();
  expect(await servedQuarantineQuestion(t, "proxiedServer", "blender")).toBeUndefined();
});

it("今の session のものでない呼び出し・付与の無いサーバ・終わった session の呼び出しは、面が空で、上流に届かない", async () => {
  const fake = await startUpstream();
  const task = await runningTask({ url: fake.url });
  const refusal = async (taskId: string, server?: string) => {
    const client = await proxiedClient(taskId, server);
    expect((await client.listTools()).tools).toEqual([]);
    const refused = await client.callTool({ name: "render", arguments: {} });
    await client.close();
    expect(refused.isError).toBe(true);
    return textOf(refused);
  };
  expect(await refusal("another-task")).toContain("not attributed to the current slot task");
  expect(await refusal(task.id, "other")).toContain('"other"');

  t.containers.hold(task.id);
  await callAsTask(t, task.id, "escalate", { context: "c", questions: [{ title: "q", options: ["a", "b"], recommendation: "a" }] });
  expect(await refusal(task.id)).toContain("this session is over");
  expect(fake.received).toEqual([]);
});

it("第三者のサーバの tool は受容した workspace の session で呼べ、走行中に受容を外すと次の tools/list と tools/call から閉じる(ADR 0327 決定3)", async () => {
  const fake = await startUpstream();
  let workspace: WorkspaceConfig = { ...(await makeWorkspace("lagoon")), accepted_third_party_servers: ["blender"] };
  const task = await runningTask({ url: fake.url }, { operator: "third_party", resolveWorkspace: () => workspace });
  const client = await proxiedClient(task.id);
  expect((await client.listTools()).tools).toEqual([TOOLS[1], READ_NEXT_TOOL]);
  expect(await client.callTool({ name: "render", arguments: {} })).toEqual(RESULT);

  workspace = { ...workspace, accepted_third_party_servers: undefined };
  const refused = await client.callTool({ name: "render", arguments: {} });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain("is not granted to this session");
  expect((await client.listTools()).tools).toEqual([]);
  expect(fake.calls()).toHaveLength(1);
  await client.close();
});

it("無い task の代理の呼び出しの記録は 404", async () => {
  t = await bootTidepool();
  expect((await api(t.baseUrl, "GET", "/api/tasks/none/proxied-calls")).status).toBe(404);
});
