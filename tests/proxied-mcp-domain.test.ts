import { writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { agentsGrantedServers, callUpstreamTool, listUpstreamTools, type ProxiedEndpoint, type ProxiedMcpInputs, proxiedMcpCalls, proxiedMcpSurface, proxiedServerFault, proxiedServerStops, readProxiedEndpoints, readRestOfResponse, upstreamToolLists } from "../src/proxied-mcp.js";
import type { AuthorityProfile } from "../src/registry.js";
import { pickupTask, registerTask } from "../src/tasks.js";
import { FakeClock } from "./fakes.js";
import { HUMAN_WEBUI, RESPONSE_BUDGET_BYTES } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// 代理 MCP の計算と上流とのやり取り: 面(付与 ∩ 上限)、付与から導く停止、盤面の家の設定の読み、上流の失敗の読み分け。役ごとの上限の値は role.test.ts、
// 付与の文法は registry.test.ts、配線と届いた転送は proxied-mcp.test.ts が言う。
const WIDE: AuthorityProfile = { name: "wide", guidance: "", assignable_to: [], merge: "escalate", outward_ceiling: "workspace_or_host_write" };
const CLASSES = { look: "read", note: "external_append", edit: "external_write", save: "workspace_or_host_write" } as const;
const THIRD_PARTY: ProxiedMcpInputs["servers"] = { blender: { operator: "third_party", shared: true, tools: CLASSES } };

function surface(type: "work" | "review", inputs: Partial<ProxiedMcpInputs> = {}) {
  const db = openDb(":memory:");
  const task = registerTask(db, { type, title: "t", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);
  return proxiedMcpSurface(db, task, {
    requested: { blender: ["look", "note", "edit", "save"] },
    profile: WIDE,
    servers: { blender: { operator: "self", shared: false, tools: CLASSES } },
    endpoints: { blender: { url: "http://127.0.0.1:1/blender" } },
    workspace: undefined,
    ...inputs,
  });
}

it("面に出るのは、付与のうち分類が外向きの上限と役の上限の両方に収まる tool だけ(ADR 0450 決定4・5)", () => {
  expect(surface("work")).toEqual([{ server: "blender", tools: ["look", "note", "edit", "save"] }]);
  expect(surface("work", { requested: { blender: ["note"] } })).toEqual([{ server: "blender", tools: ["note"] }]);
  expect(surface("work", { profile: { ...WIDE, outward_ceiling: "external_write" } })).toEqual([{ server: "blender", tools: ["look", "note", "edit"] }]);
  expect(surface("review")).toEqual([{ server: "blender", tools: ["look", "note"] }]);
});

it("定義に無い tool の付与は、分類を省いた tool と同じく最も強い分類で扱う", () => {
  const requested = { blender: ["look", "unlisted"] };
  expect(surface("work", { requested })).toEqual([{ server: "blender", tools: ["look", "unlisted"] }]);
  expect(surface("review", { requested })).toEqual([{ server: "blender", tools: ["look"] }]);
});

it.each<[string, Partial<ProxiedMcpInputs>]>([
  ["付与の無い agent", { requested: undefined }],
  ["この盤面に URL の無いサーバ", { endpoints: {} }],
  ["registry に定義の無いサーバ", { servers: {} }],
  ["上限に収まる tool が1本も無いサーバ", { requested: { blender: ["save"] }, profile: { ...WIDE, outward_ceiling: "read" } }],
  ["workspace の解けない task の、第三者のサーバ", { servers: THIRD_PARTY, workspace: undefined }],
  ["受容の欄の無い workspace の、第三者のサーバ", { servers: THIRD_PARTY, workspace: {} }],
  ["別のサーバだけを受容した workspace の、第三者のサーバ", { servers: THIRD_PARTY, workspace: { accepted_third_party_servers: ["context7"] } }],
])("%sは面に出ない", (_, inputs) => {
  expect(surface("work", inputs)).toEqual([]);
});

it("第三者のサーバは workspace が受容すれば面に出て、review では役の上限が今までどおり効く(ADR 0327 決定3)", () => {
  const accepted = { servers: THIRD_PARTY, workspace: { accepted_third_party_servers: ["blender"] } };
  expect(surface("work", accepted)).toEqual([{ server: "blender", tools: ["look", "note", "edit", "save"] }]);
  expect(surface("review", accepted)).toEqual([{ server: "blender", tools: ["look", "note"] }]);
});

async function home(files: { urls?: string; tokens?: string; mode?: number; relaySecret?: string }) {
  const dir = await tempDir("tidepool-proxied-");
  const places = { proxiedMcpFile: join(dir, "urls"), proxiedMcpTokensFile: join(dir, "tokens"), hostRelaySecretFile: join(dir, "relay") };
  if (files.urls !== undefined) writeFileSync(places.proxiedMcpFile, files.urls);
  if (files.tokens !== undefined) writeFileSync(places.proxiedMcpTokensFile, files.tokens, { mode: files.mode ?? 0o600 });
  if (files.relaySecret !== undefined) writeFileSync(places.hostRelaySecretFile, files.relaySecret, { mode: 0o600 });
  return places;
}

it("名前 → URL を家の設定から、資格情報を token の file から読み、host relay の URL には盤面の共有 secret を付ける", async () => {
  const places = await home({
    urls: [
      "docs: https://docs.example/mcp",
      "open: https://open.example/mcp",
      "blender: http://host.lima.internal:4591/blender",
      "context7: http://127.0.0.1:4600/context7",
      "other: http://127.0.0.1:4592/other",
    ].join("\n"),
    tokens: "docs: docs-token\n",
    relaySecret: "relay-secret\n",
  });
  expect(readProxiedEndpoints(places, 4600)).toEqual({
    docs: { url: "https://docs.example/mcp", token: "docs-token" },
    open: { url: "https://open.example/mcp" },
    blender: { url: "http://host.lima.internal:4591/blender", token: "relay-secret" },
    context7: { url: "http://127.0.0.1:4600/context7", token: "relay-secret" },
    other: { url: "http://127.0.0.1:4592/other" },
  });
});

it("secret の無い host relay の URL は、この盤面に未設定のサーバとして読む(ADR 0327 決定7)", async () => {
  const places = await home({ urls: "blender: http://host.lima.internal:4591/blender\nopen: https://open.example/mcp\n" });
  expect(readProxiedEndpoints(places, 4600)).toEqual({ open: { url: "https://open.example/mcp" } });
});

it("設定の無い家は、どのサーバの URL も持たない", async () => {
  expect(readProxiedEndpoints(await home({}), 4592)).toEqual({});
});

it.each([
  ["他人が読める token の file", { urls: "docs: https://docs.example/mcp\n", tokens: "docs: SECRET\n", mode: 0o644 }, "mode 600"],
  ["YAML として読めない token の file", { urls: "docs: https://docs.example/mcp\n", tokens: "docs: [SECRET\n" }, "tokens"],
  ["URL でない値", { urls: "docs: docs.example\n" }, "docs"],
  ["HTTP でない URL", { urls: "docs: file:///etc/passwd\n" }, "docs"],
])("%sがあれば、理由を盤面の log に書いてどの代理サーバも使わない(token は log に出さない)", async (_, files, reason) => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(readProxiedEndpoints(await home(files), 4592)).toEqual({});
  const logged = error.mock.calls.flat().join(" ");
  expect(logged).toContain(reason);
  expect(logged).not.toContain("SECRET");
  error.mockRestore();
});

let upstream: Server | undefined;
afterEach(async () => {
  upstream?.closeAllConnections();
  await new Promise((resolve) => (upstream ? upstream.close(resolve) : resolve(undefined)));
  upstream = undefined;
});

const RESULT = { content: [{ type: "text", text: "done" }] };
/** SSE の header を送り、`text` を流したまま開けておく。 */
function stream(res: ServerResponse, text = ": waiting\n\n") {
  res.writeHead(200, { "content-type": "text/event-stream" }).write(text);
  return res;
}
const drop = (res: ServerResponse) => void setTimeout(() => res.destroy(), 20);
const event = (id: unknown, reply: object) => `data: ${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n\n`;
const PRIMING = "id: 7\nretry: 10\ndata:\n\n";

/** 初期化だけ済ませ、その後の要求への応答は `answer` が、GET への応答は `onGet` が、通知への応答は `onNotification` が決める上流。 */
async function upstreamThat(
  answer: (res: ServerResponse, id: unknown, authorization: string | undefined) => void,
  onGet: (res: ServerResponse, lastEventId: string | undefined) => void = (res) => res.writeHead(405).end(),
  onNotification: (res: ServerResponse) => void = (res) => res.writeHead(202).end(),
) {
  upstream = createServer(async (req, res) => {
    if (req.method !== "POST") return onGet(res, req.headers["last-event-id"] as string | undefined);
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) return onNotification(res);
    if (method !== "initialize") return answer(res, id, req.headers.authorization);
    const result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((resolve) => upstream!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/blender`;
}

/** 呼び出し1回と、その記録の行。 */
function calling(url: string, token?: string) {
  const db = openDb(":memory:");
  const { id: taskId } = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);
  const call = () => callUpstreamTool(db, { taskId, sessionId: 1, server: "blender", tool: "render", args: {} }, { url, token }, new FakeClock(), new AbortController().signal);
  return { db, taskId, call, row: () => proxiedMcpCalls(db, taskId)[0]! };
}
const listing = (url: string, token?: string) => listUpstreamTools({ url, token }, new AbortController().signal);
/** `agent` に blender の `tools` を付与した盤面の、blender の故障の理由。 */
const faultOf = (endpoints: Record<string, ProxiedEndpoint>, grants: Record<string, string[]>) =>
  proxiedServerFault(
    {
      agentAdmin: { list: () => Object.entries(grants).map(([name, tools]) => ({ name, mcp: { blender: tools } })) },
      proxiedServers: () => ({ blender: { operator: "self", shared: true, tools: {} } }),
      proxiedEndpoints: () => endpoints,
    },
    "blender",
  );

it("故障の理由は、上流が並べない tool を付与した agent ごとに全部名指す。全部並んでいれば故障は無い", async () => {
  const url = await upstreamThat((res, id) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "look" }] } })));
  const fault = await faultOf({ blender: { url } }, { modeler: ["look", "render"], painter: ["paint"], deckhand: ["look"] });
  for (const named of ["render", "modeler", "paint", "painter"]) expect(fault).toContain(named);
  expect(fault).not.toContain("deckhand");
  expect(await faultOf({ blender: { url } }, { deckhand: ["look"] })).toBeUndefined();
});

/** `modeler` と `painter` に blender を付与した盤面の、代理サーバの停止。`modeler` の task が走っていて、blender を持っている。 */
function stops({ shared = false, endpoints = { blender: { url: "http://127.0.0.1:1/blender" } } as Record<string, ProxiedEndpoint> } = {}) {
  const db = openDb(":memory:");
  const running = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", assignee: "modeler" }, new Date(0), ...HUMAN_WEBUI);
  pickupTask(db, running, "modeler", new Date(0));
  const granted = ["modeler", "painter"].map((name) => ({ name, mcp: { blender: ["render"] } }));
  const found = proxiedServerStops(
    db,
    {
      agentAdmin: { list: () => [...granted, { name: "deckhand" }] },
      proxiedServers: () => ({ blender: { operator: "self", shared, tools: {} } }),
      proxiedEndpoints: () => endpoints,
    },
    {},
  );
  return { found, running: running.id };
}
/** blender を付与された agent の全部を、`by` の理由で外す停止。 */
const stopsGranted = (by: object) => ["modeler", "painter"].map((name) => ({ scope: "agent", name, by: { kind: "mcp_server", server: "blender", ...by } }));

it("この盤面に URL の無いサーバは、付与された agent を未設定の理由で外す", () => {
  expect(stops({ endpoints: {} }).found).toEqual(stopsGranted({ reason: "not_configured" }));
});

it("単一 tenant のサーバは、走っている task が持っていれば、付与された agent をその task を理由に外す", () => {
  const { found, running } = stops();
  expect(found).toEqual(stopsGranted({ reason: "in_use", task_id: running }));
});

it("shared のサーバは、走っている task が持っていても、どの agent も外さない", () => {
  expect(stops({ shared: true }).found).toEqual([]);
});

it("故障したサーバの停止は、そのサーバを付与された agent の名前へ写る(直接 cancel の門が読む)", () => {
  const granted: { name: string; mcp?: Record<string, string[]> }[] = [{ name: "modeler", mcp: { blender: ["look"] } }, { name: "reader", mcp: { docs: ["search"] } }, { name: "deckhand" }];
  const agents = agentsGrantedServers({
    agentAdmin: { list: () => granted },
    proxiedServers: () => ({ blender: { operator: "self", shared: true, tools: {} }, docs: { operator: "self", shared: true, tools: {} } }),
  });
  expect(agents(["blender"])).toEqual(["modeler"]);
});

it("URL の無いサーバと、誰にも付与していないサーバには、故障が無い", async () => {
  expect(await faultOf({}, { modeler: ["render"] })).toBeUndefined();
  expect(await faultOf({ blender: { url: "http://127.0.0.1:1/blender" } }, {})).toBeUndefined();
});

const errorOf = (promise: Promise<unknown>) => promise.then(() => undefined, (err: unknown) => err as Error);

/** 失敗した呼び出しの、worker に返る文と記録の文。 */
async function failedCall(url: string, token?: string) {
  const { call, row } = calling(url, token);
  const err = await errorOf(call());
  expect(err).toBeInstanceOf(DomainError);
  expect(row().response).toBeNull();
  return { message: err!.message, failure: row().failure };
}

it.each<[string, (res: ServerResponse) => void]>([
  ["切れた", (res) => drop(stream(res))],
  ["応答の途中で切れた", (res) => drop(stream(res, 'data: {"jsonrpc":"2.0",'))],
  ["応答の無いまま閉じた", (res) => void setTimeout(() => stream(res).end(), 20)],
  ["本文の無い 202 で終わった", (res) => void res.writeHead(202).end()],
  ["event id を渡して切れ、再開を断った", (res) => drop(stream(res, PRIMING))],
])("応答の stream が%s上流は、呼び出しも tools/list もすぐ失敗し、行に理由が残る", async (_, answer) => {
  const url = await upstreamThat(answer);
  const { message, failure } = await failedCall(url);
  expect(failure).toContain("the response stream ended before a reply");
  expect(message).toContain(failure);
  await expect(listing(url)).rejects.toThrow("the response stream ended before a reply");
});

it("event id のある stream は再開し、応答が届けば成功し、応答の無いまま終われば失敗する", async () => {
  let id: unknown;
  let replies = true;
  const url = await upstreamThat(
    (res, requestId) => {
      id = requestId;
      stream(res, PRIMING).end();
    },
    (res, lastEventId) => void (lastEventId === "7" ? stream(res).end(replies ? event(id, { result: RESULT }) : "") : res.writeHead(405).end()),
  );
  expect(await calling(url).call()).toEqual(RESULT);
  replies = false;
  expect((await failedCall(url)).failure).toContain("the response stream ended before a reply");
});

it.each<[string, (res: ServerResponse) => void]>([
  ["断る", (res) => void res.writeHead(500).end()],
  ["切る", (res) => drop(stream(res))],
])("初期化の後の任意の GET を%s上流でも、待たせた呼び出しは応答を返す", async (_, onGet) => {
  const url = await upstreamThat((res, id) => {
    stream(res);
    setTimeout(() => res.end(event(id, { result: RESULT })), 200);
  }, onGet);
  const { call, row } = calling(url);
  expect(await call()).toEqual(RESULT);
  expect(row()).toMatchObject({ response: RESULT, failure: null });
});

it("初期化の応答の後で止まる上流も、呼び手の signal が終わらせる", async () => {
  const caller = new AbortController();
  const url = await upstreamThat(() => {}, undefined, () => caller.abort(new Error("the caller left")));
  await expect(listUpstreamTools({ url }, caller.signal)).rejects.toThrow("the caller left");
});

it("上流が答えた error は、答えが無かったとは言わずに中身を伝える", async () => {
  const url = await upstreamThat((res, id) => void stream(res).end(event(id, { error: { code: -32602, message: "frame must be a number" } })));
  const { message, failure } = await failedCall(url);
  expect(failure).toContain("frame must be a number");
  expect(message).toContain('"blender" failed: ');
  expect(message).toContain("frame must be a number");
  expect(message).not.toMatch(/did not answer|before a reply/);
});

it("届かない上流の失敗は、接続できない理由を言う", async () => {
  const url = await upstreamThat(() => {});
  await new Promise((resolve) => upstream!.close(resolve));
  upstream = undefined;
  const { message, failure } = await failedCall(url);
  expect(message).toContain("ECONNREFUSED");
  expect(failure).toContain("ECONNREFUSED");
});

it.each([
  ["上流が写し返した", "upstream-secret"],
  ["header に書けない", "upstream-secret\nsecond-line"],
])("%s資格情報は、失敗の文に出ない", async (_, token) => {
  const url = await upstreamThat((res, _id, authorization) => void res.writeHead(403).end(`bad header: ${authorization}`));
  const { message, failure } = await failedCall(url, token);
  for (const text of [message, failure, (await errorOf(listing(url, token)))!.message]) {
    expect(text).toContain("[credential]");
    expect(text).not.toContain("upstream-secret");
  }
});

// ADR 0442 決定3: DomainError でない throw は runner が session を回収する
it("上流が答えた後の、応答の記録の失敗は、上流の失敗にしない", async () => {
  const { db, call, row } = calling(await upstreamThat((res, id) => void stream(res).end(event(id, { result: RESULT }))));
  db.exec("CREATE TRIGGER response_unwritable BEFORE UPDATE OF response ON proxied_mcp_calls BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  const err = await errorOf(call());
  expect(err).not.toBeInstanceOf(DomainError);
  expect(err!.message).toBe("disk full");
  expect(row()).toMatchObject({ response: null, failure: null });
});

/** `result` を返す上流を1回呼び、続きを最後まで読んだ、worker に届く応答の列。`blocks` は、切れた item を繋いだ全部の item。 */
async function readThrough(result: object) {
  const called = calling(await upstreamThat((res, id) => void stream(res).end(event(id, { result }))));
  const grant = { server: "blender", tools: ["render"] };
  const responses = [await called.call()];
  const payloads = [];
  const blocks: Array<Record<string, string>> = [];
  for (;;) {
    const payload = JSON.parse((responses.at(-1)!.content[0] as { text: string }).text);
    const continued = payload.partial !== undefined && payload.partial.id === payloads.at(-1)?.partial?.id;
    payloads.push(payload);
    if (continued) blocks.at(-1)![payload.partial.field] += payload.blocks[0][payload.partial.field];
    else blocks.push(...payload.blocks);
    if (payload.next === undefined) return { ...called, grant, responses, payloads, blocks };
    responses.push(readRestOfResponse(called.db, called.taskId, grant, payload.next));
  }
}

it("予算を超える応答は、予算以内の切れに目印と next を付けて届き、続きを読むと text も他の block も欄も上流の順に逐語で揃い、記録には全文がある(ADR 0327 決定5 / ADR 0195)", async () => {
  const text = '描画 "ok"\n'.repeat(8_000);
  const image = (data: string) => ({ type: "image", data: data.repeat(50_000), mimeType: "image/png" });
  // 短い欄ばかりで、欄ごとには切れない object
  const structuredContent = { samples: Array.from({ length: 20_000 }, (_, i) => i) };
  const content = [{ type: "text", text: "Front view:" }, image("F"), { type: "text", text: "Side view:" }, image("S"), { type: "text", text }];
  const result = { content, structuredContent, isError: true };
  const { responses, payloads, blocks, row } = await readThrough(result);

  expect(responses.length).toBeGreaterThan(3);
  for (const response of responses) {
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    expect(response.content).toHaveLength(1);
  }
  for (const payload of payloads) {
    expect(payload.notice).toContain("tidepool_read_next");
    expect(payload.isError).toBe(true);
  }
  expect(blocks).toEqual([
    { text: "Front view:" },
    { json: JSON.stringify(image("F")) },
    { text: "Side view:" },
    { json: JSON.stringify(image("S")) },
    { text },
    { fields: JSON.stringify({ structuredContent }) },
  ]);
  expect(row().response).toEqual(result);
});

// ADR 0442 決定3: DomainError でない throw は session を回収するので、上流の壊れた応答で投げない
it("予算を超える応答の object でない block は、その位置に JSON の文で届く", async () => {
  const text = "x".repeat(50_000);
  const { blocks } = await readThrough({ content: [null, "loose", 7, { type: "text", text }] });
  expect(blocks).toEqual([{ json: "null" }, { json: '"loose"' }, { json: "7" }, { text }]);
});

it("予算ちょうどの応答は上流のまま届き、1バイト超えると切られる", async () => {
  const ofBytes = (bytes: number) => {
    const empty = { content: [{ type: "text", text: "" }] };
    return { content: [{ type: "text", text: "x".repeat(bytes - Buffer.byteLength(JSON.stringify(empty))) }] };
  };
  let result: object;
  const { call } = calling(await upstreamThat((res, id) => void stream(res).end(event(id, { result }))));
  result = ofBytes(RESPONSE_BUDGET_BYTES);
  expect(await call()).toEqual(result);
  result = ofBytes(RESPONSE_BUDGET_BYTES + 1);
  expect(JSON.parse(((await call()).content[0] as { text: string }).text)).toHaveProperty("next");
});

it("続きは、呼んだ task・サーバの、いまも付与されている tool の応答だけを読む", async () => {
  const { db, taskId, grant, payloads } = await readThrough({ content: [{ type: "text", text: "x".repeat(50_000) }] });
  const { next } = payloads[0];
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(next, "base64url").toString()), args: { call: {} } })).toString("base64url");
  expect(() => readRestOfResponse(db, taskId, grant, next)).not.toThrow();
  for (const read of [
    () => readRestOfResponse(db, "another-task", grant, next),
    () => readRestOfResponse(db, taskId, { ...grant, server: "docs" }, next),
    () => readRestOfResponse(db, taskId, { ...grant, tools: ["look"] }, next),
    () => readRestOfResponse(db, taskId, grant, forged),
    () => readRestOfResponse(db, taskId, grant, "garbage"),
    () => readRestOfResponse(db, taskId, grant, undefined),
  ])
    expect(read).toThrow(DomainError);
});

it("spawn の記録に残す上流の tools/list は、サーバごとに、付与に無い tool も含む全文か、読めなかった理由で、付与が無ければ null", async () => {
  const tools = [{ name: "render", inputSchema: { type: "object" }, outputSchema: { type: "object" }, vendor_note: "kept" }, { name: "ungranted", inputSchema: { type: "object" } }];
  const url = await upstreamThat((res, id) => void stream(res).end(event(id, { result: { tools } })));
  const grants = [{ server: "blender", tools: ["render"] }, { server: "docs", tools: ["lookup"] }];
  const lists = await upstreamToolLists(grants, { blender: { url }, docs: { url: "http://127.0.0.1:1/docs" } });

  expect(Object.keys(lists!)).toEqual(["blender", "docs"]);
  expect(JSON.parse((lists!.blender as { tools: string }).tools)).toEqual(tools);
  expect(lists!.docs).toEqual({ failure: expect.stringContaining("fetch failed") });
  expect(await upstreamToolLists([], {})).toBeNull();
});

it("答えない上流は、spawn を待たせ続けず、上限で読めなかったと記録する", async () => {
  const url = await upstreamThat((res) => void stream(res));
  expect(await upstreamToolLists([{ server: "blender", tools: ["render"] }], { blender: { url } }, 50)).toEqual({ blender: { failure: expect.stringContaining("timeout") } });
});
