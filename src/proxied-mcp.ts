import { existsSync, readFileSync, statSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { BoardHomePlaces } from "./board-home.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { readRelaySecret } from "./host-relay.js";
import { type AuthorityProfile, ownEntry, type ProxiedServerDefinition, UNCLASSIFIED_TOOL } from "./registry.js";
import { effectiveAuthority, roleOfTask, withinCeiling } from "./role.js";
import type { Task } from "./tasks.js";

/** 代理 MCP(GLOSSARY.md「代理 MCP」、ADR 0327): 盤面が自分の資格情報で上流の HTTP の MCP に繋ぎ、付与された tool だけを worker に見せる。
 *  worker の側の扉は mcp.ts の `createProxiedMcpRouter`。 */

/** この盤面での上流の在り処。`token` は `Authorization: Bearer` で上流にだけ送る —— worker の env・設定・sandbox には渡さない(ADR 0327 決定1)。 */
export interface ProxiedEndpoint {
  url: string;
  token?: string;
}

/** Mac の host relay(port は scripts/host-relay-install.sh の PORT)。 */
const MAC_RELAY_ORIGIN = "http://host.lima.internal:4591";

/** `名前: 値` の行だけの YAML。file が無ければ空。値は資格情報でありうるので、読めない理由に中身を写さない。 */
function readNamedValues(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  try {
    return z.record(z.string(), z.string()).parse(parseYaml(readFileSync(file, "utf8")) ?? {});
  } catch {
    throw new Error(`${file} must be readable and hold one \`name: value\` line per server`);
  }
}

/** 名前 → 上流を盤面の家から読む(ADR 0327 決定4)。呼ぶたびに読み直すので、置いた設定は再起動なしで効く。設定が壊れていれば log に理由を
 *  書き、どの代理サーバも使わない —— 代理の設定で盤面は止めない。`relayPort` は VM の中の host relay の port。 */
export function readProxiedEndpoints(
  { proxiedMcpFile, proxiedMcpTokensFile, hostRelaySecretFile }: Pick<BoardHomePlaces, "proxiedMcpFile" | "proxiedMcpTokensFile" | "hostRelaySecretFile">,
  relayPort: number,
): Record<string, ProxiedEndpoint> {
  try {
    const urls = readNamedValues(proxiedMcpFile);
    if (existsSync(proxiedMcpTokensFile) && (statSync(proxiedMcpTokensFile).mode & 0o077) !== 0) throw new Error(`${proxiedMcpTokensFile} must be mode 600`);
    const tokens = readNamedValues(proxiedMcpTokensFile);
    const relays = [MAC_RELAY_ORIGIN, `http://127.0.0.1:${relayPort}`];
    return Object.fromEntries(
      Object.entries(urls).map(([name, url]) => {
        const parsed = URL.canParse(url) ? new URL(url) : undefined;
        if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new Error(`${proxiedMcpFile}: the value of "${name}" is not an http(s) URL`);
        const token = ownEntry(tokens, name) ?? (relays.includes(parsed.origin) && existsSync(hostRelaySecretFile) ? readRelaySecret(hostRelaySecretFile) : undefined);
        return [name, { url, ...(token !== undefined && { token }) }];
      }),
    );
  } catch (err) {
    console.error(`the board runs without its proxied MCP servers: ${(err as Error).message}`);
    return {};
  }
}

/** 面を決める材料: agent 定義の付与、その task を走らせる agent の profile、registry の定義、この盤面の上流。 */
export interface ProxiedMcpInputs {
  requested: Readonly<Record<string, readonly string[]>> | undefined;
  profile: AuthorityProfile | undefined;
  servers: Readonly<Record<string, ProxiedServerDefinition>>;
  endpoints: Readonly<Record<string, ProxiedEndpoint>>;
}

/** 面に出る代理サーバ1つと、その tool。 */
export interface ProxiedGrant {
  server: string;
  tools: string[];
}

/** その task の面に出る代理サーバと tool(ADR 0450 決定4・5): 付与 ∩ 外向きの上限 ∩ 役の上限。代理の扉の床と両 Harness の spawn が同じこれを読む。
 *  上流に無い tool の付与は見ない(#2715)。 */
export function proxiedMcpSurface(db: Db, task: Task, { requested, profile, servers, endpoints }: ProxiedMcpInputs): ProxiedGrant[] {
  const ceiling = effectiveAuthority(profile, roleOfTask(db, task)).proxied_mcp_ceiling;
  return Object.entries(requested ?? {}).flatMap(([server, granted]) => {
    const definition = ownEntry(servers, server);
    // ADR 0327 決定7: URL の無いサーバはこの盤面に「無い」。#2715 が pickup の除外にするまでは、面に出さずに走る
    if (!definition || !Object.hasOwn(endpoints, server)) return [];
    // ADR 0327 決定3: 第三者のサーバは workspace の受容も要る。受容の欄は #2713 —— 書ける場所が無い間は、どの workspace も受容していない
    if (definition.operator === "third_party") return [];
    const tools = [...new Set(granted)].filter((tool) => withinCeiling(ownEntry(definition.tools, tool) ?? UNCLASSIFIED_TOOL, ceiling));
    return tools.length > 0 ? [{ server, tools }] : [];
  });
}

/** worker の設定に書く代理の URL —— 扉は Worker MCP と同じ listener の `/mcp/<server>`。帰属は Worker MCP と同じ `?task=`(合札に替わるときは
 *  両方が替わる、ADR 0439 決定7)。 */
export const proxiedMcpUrl = (mcpUrl: string, server: string, taskId: string): string => `${mcpUrl}/${server}?task=${taskId}`;

/** setTimeout が取れる最大。上限は置かない(#2712 の relay と同じ)—— 止めるのは worker の側の切断(`signal`)で、session の時間制限が底になる。 */
const NO_TIMEOUT_MS = 2 ** 31 - 1;

/** 上流に1回繋いで `use` を走らせる。schema は緩く読む —— SDK の schema は知らない欄を落とす。
 *  shortcut: 呼び出しごとに繋ぎ直すので、`Mcp-Session-Id` に状態を持つ上流では呼び出しを跨いだ状態が残らない。要る上流が現れたら接続を task の間持つ。 */
async function withUpstream<T>({ url, token }: ProxiedEndpoint, use: (client: Client) => Promise<T>, signal: AbortSignal): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } } });
  const client = new Client({ name: "tidepool", version: "0.0.0" });
  try {
    await client.connect(transport, { signal, timeout: NO_TIMEOUT_MS });
    return await use(client);
  } finally {
    // 応答を待たせない。上流が session を持たなければ何も送らない
    void transport.terminateSession().catch(() => {}).finally(() => client.close());
  }
}

const toolsPage = z.looseObject({ tools: z.array(z.looseObject({ name: z.string() })), nextCursor: z.string().optional() });

/** 上流の `tools/list` を最後の頁まで。 */
export function listUpstreamTools(endpoint: ProxiedEndpoint, signal: AbortSignal): Promise<Tool[]> {
  return withUpstream(
    endpoint,
    async (client) => {
      const tools: unknown[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.request({ method: "tools/list", params: { ...(cursor !== undefined && { cursor }) } }, toolsPage, { signal, timeout: NO_TIMEOUT_MS });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools as Tool[];
    },
    signal,
  );
}

/** 照合の済んだ呼び出し1回: 記録の行を書いてから上流へ転送し、応答を行に足して返す(ADR 0327 決定5)。外への書き込みの記録なので、盤面の状態の変化の
 *  transaction には入れない(ADR 0405 決定3(a))。応答の無い失敗は domain error で投げる。 */
export async function callUpstreamTool(
  db: Db,
  call: { taskId: string; sessionId: number; server: string; tool: string; args: Record<string, unknown> },
  endpoint: ProxiedEndpoint,
  at: Date,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { lastInsertRowid: id } = db
    .prepare("INSERT INTO proxied_mcp_calls (task_id, session_id, server, tool, arguments, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(call.taskId, call.sessionId, call.server, call.tool, JSON.stringify(call.args), at.toISOString());
  try {
    const response = await withUpstream(
      endpoint,
      (client) => client.request({ method: "tools/call", params: { name: call.tool, arguments: call.args } }, z.looseObject({}), { signal, timeout: NO_TIMEOUT_MS }),
      signal,
    );
    db.prepare("UPDATE proxied_mcp_calls SET response = ? WHERE id = ?").run(JSON.stringify(response), id);
    return response as CallToolResult;
  } catch (err) {
    const { message } = err as Error;
    db.prepare("UPDATE proxied_mcp_calls SET failure = ? WHERE id = ? AND response IS NULL").run(message, id);
    // 上流の故障は worker に直せないが、session を回収する盤面の故障でもない(ADR 0442 決定3)—— 資源の停止にするのは #2715
    throw new DomainError(`the MCP server ${JSON.stringify(call.server)} did not answer: ${message}`);
  }
}

/** task の代理の呼び出しの記録を呼んだ順に。`spawn_id` はその session の `worker_spawned` の event id —— session に spawn は1回なので行には書かず
 *  導く(ADR 0439 決定8)。`response` も `failure` も null の行は、応答を受け取る前に盤面が止まったか、まだ待っている。 */
export function proxiedMcpCalls(db: Db, taskId: string) {
  const rows = db
    .prepare(
      `SELECT id, task_id, session_id,
         (SELECT MIN(e.id) FROM events e WHERE e.task_id = c.task_id AND e.kind = 'worker_spawned' AND e.id > c.session_id) AS spawn_id,
         server, tool, arguments, response, failure, created_at
       FROM proxied_mcp_calls c WHERE task_id = ? ORDER BY id`,
    )
    .all(taskId) as Array<{
      id: number;
      task_id: string;
      session_id: number;
      spawn_id: number | null;
      server: string;
      tool: string;
      arguments: string;
      response: string | null;
      failure: string | null;
      created_at: string;
    }>;
  return rows.map((row) => ({
    ...row,
    arguments: JSON.parse(row.arguments) as Record<string, unknown>,
    response: row.response === null ? null : (JSON.parse(row.response) as Record<string, unknown>),
  }));
}
