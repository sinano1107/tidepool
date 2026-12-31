import { existsSync, readFileSync, statSync } from "node:fs";
import { ReadableStream } from "node:stream/web";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, ErrorCode, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { BoardHomePlaces } from "./board-home.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { readRelaySecret } from "./host-relay.js";
import { openQuarantineQuestion, openQuarantineQuestions, registerQuarantine } from "./quarantine.js";
import { type AuthorityProfile, ownEntry, type ProxiedServerDefinition, UNCLASSIFIED_TOOL } from "./registry.js";
import { packItems, RESPONSE_BUDGET_BYTES, type ReadPosition, readNext } from "./response-budget.js";
import { effectiveAuthority, roleOfTask, withinCeiling } from "./role.js";
import { type ResourceStopDefaults, runningTaskIds, settleQuestionAsObserved, stopsHolding, type Task, type TaskStop } from "./tasks.js";
import { tryReadAsync } from "./unattended-failure.js";
import type { WaitedProxiedServer, WaitedQuestion } from "./wire-contract.js";
import type { WorkspaceConfig } from "./workspace.js";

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
      Object.entries(urls).flatMap(([name, url]) => {
        const parsed = URL.canParse(url) ? new URL(url) : undefined;
        if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new Error(`${proxiedMcpFile}: the value of "${name}" is not an http(s) URL`);
        const behindRelay = relays.includes(parsed.origin);
        const token = ownEntry(tokens, name) ?? (behindRelay && existsSync(hostRelaySecretFile) ? readRelaySecret(hostRelaySecretFile) : undefined);
        // ADR 0327 決定7: relay は secret の無い接続を必ず断るので、secret が無ければ故障でなく未設定
        if (behindRelay && token === undefined) return [];
        return [[name, { url, ...(token !== undefined && { token }) }]];
      }),
    );
  } catch (err) {
    console.error(`the board runs without its proxied MCP servers: ${(err as Error).message}`);
    return {};
  }
}

/** 面を決める材料: agent 定義の付与、その task を走らせる agent の profile、registry の定義、この盤面の上流、task の workspace の宣言(解けなければ
 *  undefined)。 */
export interface ProxiedMcpInputs {
  requested: Readonly<Record<string, readonly string[]>> | undefined;
  profile: AuthorityProfile | undefined;
  servers: Readonly<Record<string, ProxiedServerDefinition>>;
  endpoints: Readonly<Record<string, ProxiedEndpoint>>;
  workspace: Pick<WorkspaceConfig, "accepted_third_party_servers"> | undefined;
}

/** 面に出る代理サーバ1つと、その tool。 */
export interface ProxiedGrant {
  server: string;
  tools: string[];
}

/** その task の面に出る代理サーバと tool(ADR 0450 決定4・5): 付与 ∩ 外向きの上限 ∩ 役の上限。第三者のサーバは workspace の受容も要る。代理の扉の床と両 Harness の spawn が同じこれを読む。
 *  上流に無い tool の付与は見ない —— サーバの故障として pickup が止める(`proxiedServerFault`)。 */
export function proxiedMcpSurface(db: Db, task: Task, { requested, profile, servers, endpoints, workspace }: ProxiedMcpInputs): ProxiedGrant[] {
  const ceiling = effectiveAuthority(profile, roleOfTask(db, task)).proxied_mcp_ceiling;
  return Object.entries(requested ?? {}).flatMap(([server, granted]) => {
    const definition = ownEntry(servers, server);
    // ADR 0327 決定7: URL の無いサーバはこの盤面に「無い」。pickup が行を外すので、ここに届くのは走り出した後に設定が消えたときだけ
    if (!definition || !Object.hasOwn(endpoints, server)) return [];
    // ADR 0327 決定3: 第三者のサーバへの持ち出しは、workspace が受容したときだけ
    if (definition.operator === "third_party" && !workspace?.accepted_third_party_servers?.includes(server)) return [];
    const tools = [...new Set(granted)].filter((tool) => withinCeiling(ownEntry(definition.tools, tool) ?? UNCLASSIFIED_TOOL, ceiling));
    return tools.length > 0 ? [{ server, tools }] : [];
  });
}

/** 付与・定義・上流の読み口。呼ぶたびに読み直す。Absent → registry の無い盤面で、代理サーバは無い。 */
export interface ProxiedServerReads {
  agentAdmin?: { list?: () => readonly { name: string; mcp?: Readonly<Record<string, readonly string[]>> }[] };
  proxiedServers?: () => Record<string, ProxiedServerDefinition>;
  proxiedEndpoints?: () => Record<string, ProxiedEndpoint>;
}

/** agent の付与を (agent, サーバ) ごとに。定義の無いサーバの付与は agent の Quarantine が持つ(ADR 0327 決定7)ので載せない。 */
function proxiedGrants({ agentAdmin, proxiedServers }: ProxiedServerReads) {
  const definitions = proxiedServers?.() ?? {};
  if (Object.keys(definitions).length === 0) return [];
  return (agentAdmin?.list?.() ?? []).flatMap(({ name: agent, mcp }) =>
    Object.entries(mcp ?? {}).flatMap(([server, tools]) => {
      const definition = ownEntry(definitions, server);
      return definition ? [{ agent, server, tools, definition }] : [];
    }),
  );
}

/** 代理サーバが外す agent の停止(ADR 0327 決定7)を理由つきで。pickup の述語と待っている相手の一覧が、`quarantineStops` と並べて同じこれを読む。
 *  面(`proxiedMcpSurface`)でなく付与で外す —— 外れるのは「付与された agent の行」。 */
export function proxiedServerStops(db: Db, reads: ProxiedServerReads, defaults: ResourceStopDefaults): TaskStop<WaitedProxiedServer | WaitedQuestion>[] {
  const grants = proxiedGrants(reads);
  if (grants.length === 0) return [];
  const endpoints = reads.proxiedEndpoints?.() ?? {};
  const questions = openQuarantineQuestions(db, "proxiedServer");
  // 走っている task が持つサーバも、行を外すのと同じ照合(`stopsHolding`)で引く
  const byAgent = grants.map(({ agent, server }) => ({ scope: "agent" as const, name: agent, by: { server } }));
  const holders = new Map(runningTaskIds(db).flatMap((id) => stopsHolding(db, id, byAgent, defaults).map(({ server }) => [server, id] as const)));
  return grants.flatMap(({ agent, server, definition }) => {
    const stop = (by: WaitedProxiedServer | WaitedQuestion) => ({ scope: "agent" as const, name: agent, by });
    if (!Object.hasOwn(endpoints, server)) return [stop({ kind: "mcp_server", reason: "not_configured", server })];
    const question_id = questions.get(server);
    const holder = definition.shared ? undefined : holders.get(server);
    return [
      ...(question_id === undefined ? [] : [stop({ kind: "question", question_id, quarantine: "proxiedServer", server })]),
      ...(holder === undefined ? [] : [stop({ kind: "mcp_server", reason: "in_use", server, task_id: holder })]),
    ];
  });
}

/** 故障の検査1回が上流を待つ上限。pickup と人間の回答がこれを待つ。 */
const FAULT_CHECK_TIMEOUT_MS = 10_000;

/** 設定済みの代理サーバの故障の理由 —— 届かないか、どれかの agent に付与した tool を上流が並べない(ADR 0327 決定7)。無ければ undefined。故障はサーバの
 *  軸なので、付与は全 agent の分を見る。URL の無いサーバと誰にも付与していないサーバに故障は無い。 */
export async function proxiedServerFault(reads: ProxiedServerReads, server: string): Promise<string | undefined> {
  const endpoint = ownEntry(reads.proxiedEndpoints?.() ?? {}, server);
  const grants = proxiedGrants(reads).filter((grant) => grant.server === server);
  if (!endpoint || grants.length === 0) return undefined;
  const read = await tryReadAsync("proxiedTools", () => listUpstreamTools(endpoint, AbortSignal.timeout(FAULT_CHECK_TIMEOUT_MS)));
  if (!read.ok) return `the board cannot read the tools of the MCP server ${JSON.stringify(server)}: ${failureText(read.reason)}`;
  const listed = new Set(read.value.map(({ name }) => name));
  const missing = grants.flatMap(({ agent, tools }) => tools.filter((tool) => !listed.has(tool)).map((tool) => `${JSON.stringify(tool)} (granted to agent ${agent})`));
  return missing.length === 0 ? undefined : `the MCP server ${JSON.stringify(server)} does not offer ${missing.join(", ")}`;
}

/** サーバを検査し、故障なら確認型 question を立てる(サーバごとに1枚)。故障していたかを返す。 */
export async function stopFaultyProxiedServer(db: Db, reads: ProxiedServerReads, server: string, now: () => Date): Promise<boolean> {
  const fault = await proxiedServerFault(reads, server);
  if (fault !== undefined) registerQuarantine(db, "proxiedServer", server, fault, now());
  return fault !== undefined;
}

/** `agent` に付与したサーバを全部検査する。1つでも故障していたかを返す。 */
export async function stopFaultyServersOf(db: Db, reads: ProxiedServerReads, agent: string, now: () => Date): Promise<boolean> {
  const servers = proxiedGrants(reads).flatMap((grant) => (grant.agent === agent ? [grant.server] : []));
  return (await Promise.all(servers.map((server) => stopFaultyProxiedServer(db, reads, server, now)))).includes(true);
}

/** 故障の question が開いているサーバを検査し直し、戻っていれば回答なしで決着させる(ADR 0327 決定7)。 */
export async function releaseRecoveredProxiedServers(db: Db, reads: ProxiedServerReads, now: () => Date): Promise<void> {
  await Promise.all(
    [...openQuarantineQuestions(db, "proxiedServer").keys()].map(async (server) => {
      if ((await proxiedServerFault(reads, server!)) !== undefined) return;
      // 検査を待つ間に、人間の回答が閉じていることがある
      const open = openQuarantineQuestion(db, "proxiedServer", server);
      if (open) settleQuestionAsObserved(db, open.id, { kind: "quarantine_released", quarantine: "proxiedServer", value: server }, now());
    }),
  );
}

/** 代理サーバの名前 → それを付与された agent の名前(直接 cancel の門が読む)。 */
export const agentsGrantedServers = (reads: ProxiedServerReads) => (servers: string[]): string[] =>
  proxiedGrants(reads).flatMap(({ agent, server }) => (servers.includes(server) ? [agent] : []));

/** worker の設定に書く代理の URL —— 扉は Worker MCP と同じ listener の `/mcp/<server>`。帰属は Worker MCP と同じ `?task=`(合札に替わるときは
 *  両方が替わる、ADR 0439 決定7)。 */
export const proxiedMcpUrl = (mcpUrl: string, server: string, taskId: string): string => `${mcpUrl}/${server}?task=${taskId}`;

/** setTimeout が取れる最大。上限は置かない(#2712 の relay と同じ)—— 止めるのは worker の側の切断(`signal`)で、session の時間制限が底になる。 */
const NO_TIMEOUT_MS = 2 ** 31 - 1;

/** 応答の stream の終わりを、SDK に読ませる列の中で告げる通知。列の中に置くので、先に届いた応答と event id は必ず先に処理される。 */
const STREAM_ENDED = "notifications/tidepool/stream_ended";

/** `body` を流し、どう終わっても(切断でも)`STREAM_ENDED` で締める SSE の応答。`why` は、流す前から分かっている終わりの理由。 */
function endingWithNotice(id: unknown, body: AsyncIterable<Uint8Array> | null, headers?: Headers, why?: string): Response {
  async function* chunks() {
    let reason = why;
    try {
      if (body) yield* body;
    } catch (err) {
      reason = failureText(err);
    }
    const message = `the response stream ended before a reply${reason === undefined ? "" : `: ${reason}`}`;
    yield new TextEncoder().encode(`\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: STREAM_ENDED, params: { id, message } })}\n\n`);
  }
  const sse = new Headers(headers);
  sse.set("content-type", "text/event-stream");
  // 型だけの cast: DOM の ReadableStream の型は `from` を持たず、node:stream/web の型とは読み取り方の引数が違う
  return new Response(ReadableStream.from(chunks()) as BodyInit, { headers: sse });
}

/** 失敗の文に cause の文を繋ぐ —— fetch は接続の失敗を `fetch failed` としか言わず、理由は cause にある(文が空で code だけのこともある)。 */
function failureText(err: unknown): string {
  const texts: string[] = [];
  for (let e = err; e instanceof Error; e = e.cause) texts.push(e.message || String((e as NodeJS.ErrnoException).code ?? e.name));
  return texts.join(": ") || String(err);
}

/** `withUpstream` の要求に付ける options。 */
interface UpstreamRequestOptions {
  signal: AbortSignal;
  timeout: number;
  onresumptiontoken: (eventId: string) => void;
}

/** 上流に1回繋いで `use` を走らせる。要求は1本ずつ、渡された options で送る。schema は緩く読む —— SDK の schema は知らない欄を落とす。
 *  失敗は、cause まで読める文にし、上流の資格情報を伏せ、domain error で投げる。
 *  SDK は、応答の無いまま終わった stream の要求を待たせ続ける。ここで失敗させる —— event id のある stream だけは SDK が GET で再開するので待ち、
 *  再開を断られたら失敗させる。初期化の後に SDK が開く任意の GET は、断られても切れても見ない。
 *  SDK は初期化の応答の後の通知を、呼び手の signal を渡さずに待つので、ここで繋ぐ。止めた後に送る取り消しの通知と DELETE には繋がない。
 *  shortcut: 呼び出しごとに繋ぎ直すので、`Mcp-Session-Id` に状態を持つ上流では呼び出しを跨いだ状態が残らない。要る上流が現れたら接続を task の間持つ。 */
async function withUpstream<T>({ url, token }: ProxiedEndpoint, use: (client: Client, options: UpstreamRequestOptions) => Promise<T>, signal: AbortSignal): Promise<T> {
  let waitingId: unknown;
  let resumeFrom: string | undefined;
  const upstreamFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const sent = init?.method === "POST" ? JSON.parse(String(init.body)) : undefined;
    if (sent?.method === "notifications/initialized") {
      return fetch(input, { ...init, signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]) });
    }
    const requests = sent?.method !== undefined && sent.id !== undefined;
    const resumes = resumeFrom !== undefined && new Headers(init?.headers).get("last-event-id") === resumeFrom;
    if (!requests && !resumes) return fetch(input, init);
    if (requests) waitingId = sent.id;
    resumeFrom = undefined;
    try {
      const response = await fetch(input, init);
      if (resumes && !response.ok) {
        await response.body?.cancel();
        return endingWithNotice(waitingId, null, undefined, `the server refused to resume it with HTTP ${response.status}`);
      }
      // 要求への 202 も応答の無い終わりで、SDK は黙って待ち続ける
      const streams = response.status === 202 || /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "");
      return response.ok && streams ? endingWithNotice(waitingId, response.body, response.headers) : response;
    } catch (err) {
      if (resumes) return endingWithNotice(waitingId, null, undefined, failureText(err));
      throw err;
    }
  };
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } },
    fetch: upstreamFetch,
  });
  const client = new Client({ name: "tidepool", version: "0.0.0" });
  client.fallbackNotificationHandler = async ({ method, params }) => {
    if (method !== STREAM_ENDED || resumeFrom !== undefined) return;
    // 応答の済んだ id なら SDK は読み捨てる
    transport.onmessage?.({ jsonrpc: "2.0", id: params!.id as number, error: { code: ErrorCode.ConnectionClosed, message: String(params!.message) } });
  };
  const options: UpstreamRequestOptions = {
    signal,
    timeout: NO_TIMEOUT_MS,
    onresumptiontoken: (eventId) => {
      resumeFrom = eventId;
    },
  };
  try {
    await client.connect(transport, options);
    return await use(client, options);
  } catch (err) {
    // fetch は header に書けない値を、上流は受け取った header を、文に写しうる
    const text = failureText(err);
    throw new DomainError(token?.trim() ? text.replaceAll(token.trim(), "[credential]") : text);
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
    async (client, options) => {
      const tools: unknown[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.request({ method: "tools/list", params: { ...(cursor !== undefined && { cursor }) } }, toolsPage, options);
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools as Tool[];
    },
    signal,
  );
}

/** spawn の時に読んだ上流の `tools/list`: 付与で絞らない全文の JSON か、読めなかった理由。object でなく1つの文字列で持つ —— task の履歴を返す
 *  MCP の口は event の長い文字列の欄を切って続きにするが、短い欄ばかりの object は切れない(ADR 0195 追記 #1393 の5)。 */
export type UpstreamToolList = { tools: string } | { failure: string };

/** spawn の記録に残す、面に出る代理サーバごとの上流の `tools/list`(ADR 0327 決定5)。代理サーバの無い spawn では null。
 *  読めない上流は spawn を止めない(止めるかは #5524)—— 答えない上流も `timeoutMs` で諦める。 */
export async function upstreamToolLists(
  grants: readonly ProxiedGrant[],
  endpoints: Readonly<Record<string, ProxiedEndpoint>>,
  timeoutMs = 10_000,
): Promise<Record<string, UpstreamToolList> | null> {
  if (grants.length === 0) return null;
  return Object.fromEntries(
    await Promise.all(
      grants.map(async ({ server }): Promise<[string, UpstreamToolList]> => {
        const read = await tryReadAsync("upstreamToolList", () => listUpstreamTools(endpoints[server]!, AbortSignal.timeout(timeoutMs)));
        return [server, read.ok ? { tools: JSON.stringify(read.value) } : { failure: failureText(read.reason) }];
      }),
    ),
  );
}

/** 予算を超えた応答の続きを読む盤面の tool。どの代理サーバの面にも盤面が足す —— 上流の tool の schema には `next` を足せない(必須の引数や
 *  同名の引数とぶつかる)。Worker MCP の verb にしないのは、代理の tool を継ぐ subagent が盤面の verb を呼べないため(ADR 0327 帰結)。 */
export const READ_NEXT_TOOL = {
  name: "tidepool_read_next",
  description:
    "Read the rest of a response of this server that was too large for one piece. Pass only the `next` string the previous piece carried, and repeat until a piece " +
    "carries no `next`. `blocks` holds the response's content blocks in their order: `text` is a plain text block, `json` any other block as JSON text. After " +
    "them, `fields` is the JSON text of the response's other fields, if it has any. `remaining` counts the items not fully returned yet. An item too large for " +
    "one piece comes alone, marked `partial`: join its `text`, `json` or `fields` across the pieces in order to get it verbatim.",
  inputSchema: { type: "object", properties: { next: { type: "string", description: "The next string from the previous piece." } }, required: ["next"], additionalProperties: false },
} satisfies Tool;

/** 予算を超えた応答 `response` の、`read` の位置の1切れ(ADR 0195 決定3・4)。item は上流の順の1列に、文字列の欄1つで置く —— object のままでは、
 *  短い欄ばかりの `structuredContent` が切れない(ADR 0195 追記 #1393 の5)。 */
function responsePiece(read: ReadPosition<{ call: number }>, response: Record<string, unknown>): CallToolResult {
  const { content, isError, ...fields } = response;
  const items = [content ?? []].flat().map((block): Record<string, string> => {
    const { type, text, ...rest } = (block ?? {}) as Record<string, unknown>; // 緩く読んだ応答なので、block は null でもありうる
    const plain = type === "text" && typeof text === "string" && Object.keys(rest).length === 0;
    return plain ? { text } : { json: JSON.stringify(block) };
  });
  if (Object.keys(fields).length > 0) items.push({ fields: JSON.stringify(fields) });
  const notice =
    `This response is over the ${RESPONSE_BUDGET_BYTES}-byte response budget, so the board returns it in pieces. ` +
    `If this piece carries \`next\`, call ${READ_NEXT_TOOL.name} of this MCP server with only that \`next\` to read the rest.`;
  const piece = packItems(read, "blocks", items, {}, {
    keyOf: (_, index) => index, // 保存した応答は変わらないので、位置が鍵になる
    // 失敗の印は本文で運ぶ —— CallToolResult の isError を立てると、読み手が失敗の文として予算より短く切りうる
    every: { notice, ...(isError === true && { isError }) },
  });
  return { content: [{ type: "text", text: JSON.stringify(piece) }] };
}

/** 予算を超えた応答の続きを、記録した全文から読む。読めるのは、この task が `grant` のサーバの、いまも付与されている tool から受けた応答だけ。 */
export function readRestOfResponse(db: Db, taskId: string, grant: ProxiedGrant, next: unknown): CallToolResult {
  const read = readNext<{ call: number }>(READ_NEXT_TOOL.name, next as string);
  const { call } = read.args;
  const row = Number.isInteger(call)
    ? (db.prepare("SELECT tool, response FROM proxied_mcp_calls WHERE id = ? AND task_id = ? AND server = ?").get(call, taskId, grant.server) as { tool: string; response: string | null } | undefined)
    : undefined;
  if (!row?.response || !grant.tools.includes(row.tool)) throw new DomainError(`next names no response this session can read from the MCP server ${JSON.stringify(grant.server)}`);
  return responsePiece(read, JSON.parse(row.response));
}

/** 照合の済んだ呼び出し1回: 記録の行を書いてから上流へ転送し、応答の全文を行に足して、予算まで切って返す(ADR 0327 決定5)。外への書き込みの記録なので、盤面の状態の変化の
 *  transaction には入れない(ADR 0405 決定3(a))。上流とのやり取りの失敗だけを domain error で投げる。 */
export async function callUpstreamTool(
  db: Db,
  call: { taskId: string; sessionId: number; server: string; tool: string; args: Record<string, unknown> },
  endpoint: ProxiedEndpoint,
  clock: Clock,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const { lastInsertRowid: id } = db
    .prepare("INSERT INTO proxied_mcp_calls (task_id, session_id, server, tool, arguments, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(call.taskId, call.sessionId, call.server, call.tool, JSON.stringify(call.args), clock.now().toISOString());
  const response = await withUpstream(
    endpoint,
    (client, options) => client.request({ method: "tools/call", params: { name: call.tool, arguments: call.args } }, z.looseObject({}), options),
    signal,
  ).catch(({ message }: Error) => {
    db.prepare("UPDATE proxied_mcp_calls SET failure = ? WHERE id = ?").run(message, id);
    // 上流の故障は worker に直せないが、session を回収する盤面の故障でもない(ADR 0442 決定3)—— 資源の停止にするのは扉(`stopFaultyProxiedServer`)
    throw new DomainError(`the call to the MCP server ${JSON.stringify(call.server)} failed: ${message}`);
  });
  // ADR 0442 決定3: この書き込みの失敗は盤面の故障なので、上流の失敗に混ぜず runner に回収させる
  const recorded = JSON.stringify(response);
  db.prepare("UPDATE proxied_mcp_calls SET response = ? WHERE id = ?").run(recorded, id);
  if (Buffer.byteLength(recorded) <= RESPONSE_BUDGET_BYTES) return response as CallToolResult;
  return responsePiece({ verb: READ_NEXT_TOOL.name, args: { call: Number(id) } }, response);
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
