import { type ChildProcess, spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { parse } from "yaml";

/** Host relay(GLOSSARY.md、ADR 0327 決定2)の本体。設定に並ぶ stdio の MCP サーバ(上流)を起こし、1つの上流を1つの URL の
 *  Streamable HTTP の MCP として見せる。message は中身を読まずに運ぶ —— SDK の client と server を挟むと、schema の知らない欄が落ち、
 *  既定の 60 秒で長い tool の呼び出しが切れる。Mac へは1ファイルに束ねて運ぶので、盤面の module は import しない。 */

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** 数は読んだ綴りのまま持って書き戻す —— JS の数に直すと、大きな整数と `1.0` と `1e400` が変わる。TypeScript の lib にはまだ型が無い。 */
const rawJson = JSON as unknown as {
  parse(source: string, reviver: (key: string, value: unknown, context: { source: string }) => unknown): RpcMessage;
  rawJSON(source: string): unknown;
};

function parseMessage(source: string): RpcMessage {
  if (!/^\s*\{/.test(source)) throw new Error("not one JSON-RPC message");
  return rawJson.parse(source, (_key, value, context) => (typeof value === "number" ? rawJson.rawJSON(context.source) : value));
}

/** 止めるとき、上流が自分で片付ける時間。 */
const STOP_GRACE_MS = 2_000;

/** 起動コマンドが動くのに要る env だけを渡す。盤面の env は渡さない。 */
export function relayEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(["HOME", "LANG", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER"].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])));
}

class Upstream {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, { resolve: (message: RpcMessage) => void; reject: (reason: Error) => void }>();
  private lastId = 0;
  private ended: Error | undefined;
  private stopping = false;
  /** 上流が自分の `initialize` に返した結果。HTTP の client の `initialize` にはこれを返す —— stdio の上流の初期化は1回だけ。 */
  readonly initialized: Promise<unknown>;

  constructor(
    private readonly name: string,
    command: string,
    startLimitMs: number,
    private readonly onEnd: () => void,
  ) {
    // detached: 自分の process group を持たせ、`npx` → sh → node の孫まで1つの signal で届かせる
    this.child = spawn("/bin/sh", ["-c", command], { cwd: homedir(), env: relayEnv(), detached: true, stdio: ["pipe", "pipe", "inherit"] });
    this.child.on("error", (err) => this.end(err.message));
    this.child.on("exit", (code, signal) => this.end(signal ? `killed by ${signal}` : `exit code ${code}`));
    // 死んだ上流への書き込み。待っている呼び出しは exit が終わらせる
    this.child.stdin!.on("error", () => {});
    // readline は JSON の文字列の中の U+2028 でも行を切るので、\n だけで切る
    let rest = "";
    this.child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      for (const line of lines) this.receive(line);
    });
    this.initialized = this.initialize(startLimitMs);
  }

  private async initialize(startLimitMs: number): Promise<unknown> {
    const limit = setTimeout(() => this.end(`it did not initialize within ${startLimitMs / 1000} seconds`), startLimitMs);
    const { result, error } = await this.request({
      jsonrpc: "2.0",
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "tidepool-host-relay", version: "1" } },
    }).finally(() => clearTimeout(limit));
    if (error) {
      this.end(`it refused to initialize: ${error.message}`);
      throw this.ended;
    }
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return result;
  }

  /** 待っている呼び出しを終わらせ、次の要求が起こし直せるようにする。親だけが死んだ group に残る孫もここで終わる。 */
  private end(why: string): void {
    if (this.ended) return;
    this.ended = new Error(`the host relay's server "${this.name}" ended: ${why}`);
    for (const { reject } of this.pending.values()) reject(this.ended);
    // 止めている間は stop() が group の最後まで見る。relay が途中で落ちても `exit` の手が届くよう、一覧からも外さない
    if (this.stopping) return;
    this.signal("SIGKILL");
    this.onEnd();
    console.error(this.ended.message);
  }

  /** 上流の process group へ送る。group に誰も居なければ false。 */
  signal(signal: NodeJS.Signals | 0): boolean {
    try {
      // shortcut: 自分で session を分けた孫(setsid)には届かない。relay が SIGKILL で落ちれば送る者が居らず、stdin の EOF を聞かない上流が
      // 残る。残る上流が観測されたら、子孫を辿るか容器に入れる
      return this.child.pid !== undefined && process.kill(-this.child.pid, signal);
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.child.stdin!.end();
    this.signal("SIGTERM");
    for (const deadline = Date.now() + STOP_GRACE_MS; Date.now() < deadline && this.signal(0); ) await sleep(50);
    this.signal("SIGKILL");
  }

  private send(message: RpcMessage): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    let message: RpcMessage;
    try {
      message = parseMessage(line);
    } catch {
      console.error(`host relay: "${this.name}" wrote a line to stdout that is not a JSON-RPC message; ignored`);
      return;
    }
    if (message.method !== undefined) {
      // 上流からの要求に答えないと、上流はそこで待ち続ける。relay は client の能力を何も名乗っていないので、ping の他は断る
      if (message.id === undefined) return;
      this.send({ jsonrpc: "2.0", id: message.id, ...(message.method === "ping" ? { result: {} } : { error: { code: -32601, message: "the host relay answers only ping" } }) });
      return;
    }
    const id = Number((message.id as { rawJSON?: string } | null | undefined)?.rawJSON);
    this.pending.get(id)?.resolve(message);
    this.pending.delete(id);
  }

  /** client どうしの id はぶつかるので、上流には自分の id で送り、応答で戻す。 */
  async request(message: RpcMessage): Promise<RpcMessage> {
    if (this.ended) throw this.ended;
    const id = ++this.lastId;
    const answer = new Promise<RpcMessage>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ ...message, id });
    return { ...(await answer), id: message.id };
  }
}

/** 設定(YAML)を読む: 1行に1つ、`名前: 起動コマンド`。名前は URL の path になり、コマンドは /bin/sh が読む。 */
function readConfig(file: string): Map<string, string> {
  const parsed: object | string | number | boolean = parse(readFileSync(file, "utf8")) ?? {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must hold one \`name: command\` line per server`);
  const commands = new Map<string, string>();
  for (const [name, command] of Object.entries(parsed)) {
    if (!/^[\w-]+$/.test(name)) throw new Error(`${file}: the server name "${name}" may hold only letters, digits, "_" and "-"`);
    if (typeof command !== "string" || !command.trim()) throw new Error(`${file}: "${name}" has no command to start it with`);
    commands.set(name, command);
  }
  return commands;
}

/** fail-closed: 照合する secret が無ければ起動しない —— 127.0.0.1 への接続はどれも同じに見え、secret が唯一の門(#2707 の測定 3)。 */
export function readRelaySecret(file: string): string {
  const secret = readFileSync(file, "utf8").trim();
  if (!secret) throw new Error(`the host relay's shared secret file is empty — delete ${file} and run this again`);
  return secret;
}

function answer(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** `keepaliveMs`: 既定で無音の HTTP 応答を切る client がある(Node の fetch は 300 秒)ので、待つ間もこの間隔で comment を流す。
 *  `startLimitMs`: 上流の起動の上限 —— 初回の `npx` は package を落としてくる。どちらも縮めるのはテストだけ。 */
export function runHostRelay(configFile: string, secretFile: string, port: number, { keepaliveMs = 30_000, startLimitMs = 180_000 } = {}): void {
  const commands = readConfig(configFile);
  const expected = digest(`Bearer ${readRelaySecret(secretFile)}`);
  const running = new Map<string, Upstream>();

  async function forward(name: string, message: RpcMessage): Promise<RpcMessage> {
    const upstream = running.get(name) ?? new Upstream(name, commands.get(name)!, startLimitMs, () => running.delete(name));
    running.set(name, upstream);
    const result = await upstream.initialized;
    return message.method === "initialize" ? { jsonrpc: "2.0", id: message.id, result } : upstream.request(message);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) return answer(res, 401, "the host relay's shared secret is missing or wrong");
    const name = req.url!.slice(1);
    if (!commands.has(name)) return answer(res, 404, `the host relay has no server at ${req.url}`);
    if (req.method !== "POST") return answer(res.setHeader("allow", "POST"), 405, "the host relay takes only POST");
    let message: RpcMessage;
    try {
      message = parseMessage(await text(req));
    } catch {
      return answer(res, 400, "the body is not one JSON-RPC message");
    }
    // 上流の初期化は relay が済ませ、client の取り消しの id は上流の id ではない —— 通知は受け取って終える
    if (message.method === undefined || message.id === undefined) return void res.writeHead(202).end();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }).flushHeaders();
    const keepalive = setInterval(() => res.write(": waiting\n\n"), keepaliveMs);
    res.on("close", () => clearInterval(keepalive));
    const answered = await forward(name, message).catch((err: Error): RpcMessage => ({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: err.message } }));
    res.end(`event: message\ndata: ${JSON.stringify(answered)}\n\n`);
  }

  let stopping = false;
  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    await Promise.all([...running.values()].map((upstream) => upstream.stop()));
    process.exit(0);
  }
  process.on("SIGTERM", stop).on("SIGINT", stop).on("SIGHUP", stop);
  // 盤面の子として走るとき(src/board-relay.ts)、盤面がどう落ちても IPC が切れる。launchd の下では起きない
  process.on("disconnect", stop);
  // relay 自身の異常終了でも上流を残さない
  process.on("exit", () => {
    for (const upstream of running.values()) upstream.signal("SIGKILL");
  });

  const server = createServer((req, res) => void handle(req, res));
  // ADR 0436 決定6: listen の失敗は port を言う停止
  server.on("error", (err: NodeJS.ErrnoException) => {
    console.error(`host relay: ${err.code === "EADDRINUSE" ? `port ${port} on 127.0.0.1 is already in use` : err.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`host relay listening on http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });
}
