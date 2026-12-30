import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { json, type Request, Router } from "express";
import { z } from "zod";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { floorResponse, type ResponseSurface } from "./response-budget.js";
import { sendJson } from "./send-json.js";

/** issue #1075: 登録の入口で inputSchema を strict にし、未知の引数を tool error にする。
 *  schema の無い verb も空の strict object を持つ。共有 schema は `.strict()` の複製なので変わらない。
 *  shortcut: top-level のキーだけ —— 入れ子の object(decompose の children など)は strict にしない。
 *  入れ子のキーの綴り違いが観測されたら shape を辿って strict にする */
function rejectUnknownArguments(server: McpServer): McpServer {
  const register = server.registerTool.bind(server) as (...args: any[]) => any;
  server.registerTool = ((name: string, config: { inputSchema?: z.ZodObject | z.ZodRawShape }, cb: unknown) => {
    const schema = config.inputSchema;
    // 何でも受けると書いた schema(looseObject)はそのまま —— 引数の検査を verb の中でする `complete_task` の呼び出し(ADR 0551 決定3)
    const loose = schema instanceof z.ZodObject && schema.def.catchall instanceof z.ZodUnknown;
    const inputSchema = loose ? schema : schema instanceof z.ZodObject ? schema.strict() : z.strictObject(schema ?? {});
    return register(name, { ...config, inputSchema }, cb);
  }) as McpServer["registerTool"];
  return server;
}

/** ADR 0195 決定5: 全 verb の応答を出口の床に掛ける。verb の名前を知っているのは登録の層だけなので、ここで callback を包む。 */
function floorEveryResponse(
  server: McpServer,
  context: { db: Db; clock: Clock; surface: ResponseSurface; taskId?: string | null },
): McpServer {
  const register = server.registerTool.bind(server) as (...args: any[]) => any;
  server.registerTool = ((name: string, config: unknown, cb: (...args: any[]) => any) =>
    register(name, config, async (...args: any[]) =>
      floorResponse(await cb(...args), { ...context, verb: name, at: context.clock.now() }),
    )) as McpServer["registerTool"];
  return server;
}

/** ADR 0467 決定4: Claude はこの印の付いた tool を遅らせない —— 記述が呼ぶ前に全文で worker の model に届く。 */
function loadEveryToolUpfront(server: McpServer): McpServer {
  const register = server.registerTool.bind(server) as (...args: any[]) => any;
  server.registerTool = ((name: string, config: object, cb: unknown) =>
    register(name, { ...config, _meta: { "anthropic/alwaysLoad": true } }, cb)) as McpServer["registerTool"];
  return server;
}

/** 全 verb の包みを同じ順で掛ける口(stateless な MCP の2面が使う)。 */
export function wrapEveryVerb(
  server: McpServer,
  context: { db: Db; clock: Clock; surface: ResponseSurface; taskId?: string | null },
): McpServer {
  const wrapped = floorEveryResponse(rejectUnknownArguments(server), context);
  // ADR 0467 決定2・退けた形: management MCP には付けない —— 盤面は人間の client を持たず、付ければ使わない会話にも毎回記述が載る
  return context.surface === "worker" ? loadEveryToolUpfront(wrapped) : wrapped;
}

/** 要求の本文の上限。express の既定の 100 KB は、worker が script を引数に書くだけで超える。引数は model が1回の出力で書くので数 MB には届かず、
 *  8 MB はその全部を通しながら、壊れた client の本文が盤面の memory を食うのを止める。`/mcp` に並ぶ router は先のものが後のものの本文も
 *  読むので、値を router ごとに変えても効かない。 */
const BODY_LIMIT = "8mb";

/** The shared per-request Streamable HTTP lifecycle for stateless MCP servers, taking POSTs at `path`.
 *  `buildServer` returning a string refuses the request (initialize included) with that message. */
export function createStatelessMcpRouter(buildServer: (req: Request) => McpServer | string, path = "/"): Router {
  const router = Router();
  router.use(json({ limit: BODY_LIMIT }));
  router.post(path, async (req, res) => {
    const server = buildServer(req);
    if (typeof server === "string") {
      // 403 にしない: Claude CLI は 403 を受けた server 名を `~/.claude/mcp-needs-auth-cache.json` に記録し、以後その名前の
      // server を繋ぎに行かず `needs-auth` と報告する(実測 2026-10-31、macOS、CLI 2.1.314 / 2.1.286)—— 古い probe 1回で
      // 同じホストの `tidepool` を使う worker が全部繋がらなくなる。404 / 400 / 401 は `failed` で記録は残らなかった
      sendJson(res.status(404), { jsonrpc: "2.0", error: { code: -32000, message: server }, id: null });
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    // issue #1075: arguments の省略は空の引数 —— strict の空 object を持つ verb が省略で拒否しないように
    for (const message of [req.body].flat())
      if (message?.method === "tools/call" && message.params) message.params.arguments ??= {};
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  return router;
}
