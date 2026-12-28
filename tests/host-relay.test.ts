import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it, onTestFinished } from "vitest";
import type { runHostRelay } from "../src/host-relay.js";
import { alive, answerOf, FAKE, send } from "./host-relay-client.js";
import { tempDir } from "./temp-dir.js";

/** host relay 自身の HTTP の境界(spec #2710): 実物の relay の process に、偽の stdio MCP を起動コマンドとして渡す。 */
const ROOT = join(import.meta.dirname, "..");
const SECRET = "relay-secret";

const relays: ChildProcess[] = [];
afterEach(async () => {
  for (const relay of relays.splice(0)) await stop(relay);
});

async function stop(relay: ChildProcess): Promise<void> {
  if (relay.exitCode !== null || relay.signalCode !== null) return;
  const exited = once(relay, "exit");
  relay.kill("SIGTERM");
  await exited;
}

type Limits = NonNullable<Parameters<typeof runHostRelay>[3]>;

async function launch(
  config: string,
  { secret = SECRET, env = {}, port = 0, limits }: { secret?: string | null; env?: Record<string, string>; port?: number; limits?: Limits } = {},
): Promise<ChildProcess> {
  const dir = await tempDir("tidepool-host-relay-");
  writeFileSync(join(dir, "config.yaml"), config);
  if (secret !== null) writeFileSync(join(dir, "secret"), secret);
  const files = [join(dir, "config.yaml"), join(dir, "secret")];
  // 待ちの長さを縮められるのは関数の引数だけ —— 入口の script には口が無い
  const program = limits
    ? ["--input-type=module", "-e", `import { runHostRelay } from "./src/host-relay.ts"; runHostRelay(...${JSON.stringify([...files, port, limits])});`]
    : ["scripts/host-relay.ts", ...files, String(port)];
  const relay = spawn(process.execPath, ["--import", "tsx", ...program], {
    cwd: ROOT,
    env: { ...process.env, HOME: dir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relays.push(relay);
  return relay;
}

/** 起動を拒んだ relay の終了コードと stderr。 */
async function refusal(relay: ChildProcess): Promise<[string]> {
  const [stderr, [code]] = await Promise.all([text(relay.stderr!), once(relay, "exit")]);
  return [`exit ${code}: ${stderr}`];
}

async function startRelay(config: string, options?: Parameters<typeof launch>[1]): Promise<{ url: string; relay: ChildProcess }> {
  const relay = await launch(config, options);
  const [line] = await Promise.race([once(createInterface({ input: relay.stdout! }), "line"), refusal(relay)]);
  expect(line).toMatch(/listening on http/);
  return { url: String(line).match(/http:\/\/127\.0\.0\.1:\d+/)![0], relay };
}

const post = (url: string, message: unknown, { authorization = `Bearer ${SECRET}`, signal }: { authorization?: string; signal?: AbortSignal } = {}) =>
  send(url, authorization, typeof message === "string" ? message : JSON.stringify(message), signal);

const rpc = async (url: string, method: string, params: unknown, id: number | string = 1): Promise<any> =>
  JSON.parse(await answerOf(await post(url, { jsonrpc: "2.0", id, method, params })));
const call = (url: string, name: string, args: unknown = {}, id?: number | string) => rpc(url, "tools/call", { name, arguments: args }, id);

/** `npx` と同じ形: shell の下の孫が本物のサーバで、stdin の EOF も SIGTERM も聞かない。 */
const WRAPPED = `sh -c '${FAKE} --ignore-sigterm; true'; true`;

it("上流の tools/list と tools/call の結果とエラーを、知らない欄ごとそのまま返す", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);

  expect(await rpc(`${url}/fake`, "tools/list", {}, "a")).toEqual({
    jsonrpc: "2.0",
    id: "a",
    result: { tools: [{ name: "echo", inputSchema: { type: "object", "x-schema": true }, "x-tool": "kept" }] },
  });
  expect(await call(`${url}/fake`, "echo", { text: "行\u2028区切り" })).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: "行\u2028区切り", "x-part": 1 }], "x-result": { kept: true } },
  });
  expect(await call(`${url}/fake`, "refuse")).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32042, message: "refused by the upstream", data: { why: "because" } },
  });
});

// 401 は 403 にしない理由と同じ所(src/stateless-mcp.ts)で決まる: Claude CLI は 403 を受けた server 名を覚えて繋がなくなる
it.each([
  ["無い", ""],
  ["違う", "Bearer relay-secreT"],
  ["Bearer でない", SECRET],
])("secret が%s接続は、path に依らず 401 で拒む", async (_name, authorization) => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);

  for (const path of ["/fake", "/unknown", "/"]) {
    const res = await post(`${url}${path}`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization });
    expect(res.status, path).toBe(401);
  }
});

it.each([
  ["無い", null],
  ["空の", " \n"],
])("secret のファイルが%s relay は起動を拒む", async (_name, secret) => {
  const [refused] = await refusal(await launch(`fake: ${FAKE}\n`, { secret }));

  expect(refused).toMatch(/^exit 1: host relay: .*secret/);
});

it("設定の書き方が違えば、直す所を言って起動を拒む", async () => {
  for (const [config, why] of [
    ["- npx a\n", "one `name: command` line per server"],
    ["a/b: npx a\n", '"a/b"'],
    ["a:\n", '"a"'],
  ] as const) {
    const [refused] = await refusal(await launch(config));
    expect(refused).toMatch(/^exit 1: host relay: /);
    expect(refused).toContain(why);
  }
});

it("MCP の client が何本繋いでも、上流の初期化は1回だけ済ませてあり、client には上流の名乗りを返す", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);
  const connect = async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/fake`), { requestInit: { headers: { authorization: `Bearer ${SECRET}` } } }));
    onTestFinished(() => client.close());
    return client;
  };

  const [client] = await Promise.all([connect(), connect()]);

  expect(client.getServerVersion()).toEqual({ name: "fake", version: "1.2.3" });
  expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["echo"]);
  expect((await call(`${url}/fake`, "inspect")).result).toMatchObject({ initializes: 1, ready: true });
});

it("同じ id の呼び出しが重なっても、それぞれに自分の応答を返す", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);

  const slow = call(`${url}/fake`, "slow", { ms: 200 }, 7);
  const echo = call(`${url}/fake`, "echo", { text: "速い方" }, 7);

  expect(await echo).toMatchObject({ id: 7, result: { content: [{ text: "速い方" }] } });
  expect(await slow).toEqual({ jsonrpc: "2.0", id: 7, result: { slow: true } });
});

it("待つのをやめた client がいても、次の呼び出しに答える", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);
  const slow = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: { ms: 100 } } };

  const abandoned = await post(`${url}/fake`, slow, { signal: AbortSignal.timeout(50) }).then((res) => res.text()).catch((err: Error) => err.name);
  await call(`${url}/fake`, "slow", { ms: 100 });

  expect(abandoned).toBe("TimeoutError");
  expect(await call(`${url}/fake`, "echo", { text: "まだ居る" })).toMatchObject({ result: { content: [{ text: "まだ居る" }] } });
});

it("上流からの要求を待たせない —— ping には答え、他は断る", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);

  expect((await call(`${url}/fake`, "ask")).result).toEqual({ answers: [{}, -32601] });
});

it("上流に渡す env は、起動コマンドが動くのに要るものと、コマンド自身がファイルから読んだものだけ", async () => {
  const key = join(await tempDir("tidepool-relay-key-"), "key");
  writeFileSync(key, "the key\n");
  const { url } = await startRelay(`fake: KEY="$(cat ${key})" ${FAKE}\n`, { env: { TIDEPOOL_BOARD_ONLY: "x" } });

  const { env } = (await call(`${url}/fake`, "inspect")).result;

  expect(env).toMatchObject({ HOME: expect.any(String), PATH: expect.any(String), KEY: "the key" });
  expect(env).not.toHaveProperty("TIDEPOOL_BOARD_ONLY");
  expect(JSON.stringify(env)).not.toContain(SECRET);
});

it("relay を止めると、shell の下で EOF も SIGTERM も聞かない上流まで残らず終わる", async () => {
  const { url, relay } = await startRelay(`wrapped: ${WRAPPED}\n`);
  const { pid } = (await call(`${url}/wrapped`, "inspect")).result;
  expect(alive(pid)).toBe(true);

  await stop(relay);

  await expect.poll(() => alive(pid)).toBe(false);
});

it("上流が死ぬと待っていた呼び出しはエラーで終わり、次の呼び出しが起こし直す。他の上流は動き続ける", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\nother: ${FAKE}\nbroken: exit 9\n`);
  const pidOf = async (name: string) => (await call(`${url}/${name}`, "inspect")).result.pid;
  const before = await pidOf("fake");
  const other = await pidOf("other");

  expect((await call(`${url}/fake`, "die")).error.message).toContain('"fake"');
  expect((await call(`${url}/broken`, "echo", {}, 5))).toMatchObject({ id: 5, error: { message: expect.stringContaining('"broken"') } });

  expect(await pidOf("fake")).not.toBe(before);
  expect(await pidOf("other")).toBe(other);
});

it("上流の親の shell だけが死んでも、残った孫を終わらせてから起こし直す", async () => {
  const { url } = await startRelay(`wrapped: ${WRAPPED}\n`);
  const { pid, ppid } = (await call(`${url}/wrapped`, "inspect")).result;
  const leader = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(ppid)], { encoding: "utf8" }));

  process.kill(leader, "SIGKILL");
  await expect.poll(() => alive(pid)).toBe(false);

  expect((await call(`${url}/wrapped`, "inspect")).result.pid).not.toBe(pid);
});

it("数は、桁も綴りも変えずに両方の向きへ運ぶ", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);
  const numbers = '{"big":12345678901234567890,"huge":1e400,"one":1.0}';

  const answer = await answerOf(await post(`${url}/fake`, `{"jsonrpc":"2.0","id":98765432109876543210,"method":"tools/call","params":{"name":"numbers","arguments":${numbers}}}`));

  expect(answer).toContain('"id":98765432109876543210');
  expect(answer).toContain(`"sent":${numbers}`);
  expect(JSON.parse(answer).result.received).toContain(`"arguments":${numbers}`);
});

it("1つの JSON-RPC の message でない body は 400 で断る", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`);

  for (const body of ["{", "", "null", "5", '"tools/list"', '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]']) {
    expect((await post(`${url}/fake`, body)).status, body).toBe(400);
  }
});

it("上流が stdout に message でない行を書いても、その行だけを飛ばす", async () => {
  const { url } = await startRelay(`noisy: echo null; echo 5; echo '[]'; echo hello; ${FAKE}\n`);

  expect(await call(`${url}/noisy`, "echo", { text: "届く" })).toMatchObject({ result: { content: [{ text: "届く" }] } });
});

it("port が使用中なら、その port を1行で言って起動を拒む", async () => {
  const { url } = await startRelay("");
  const port = Number(new URL(url).port);

  const [refused] = await refusal(await launch("", { port }));

  expect(refused).toMatch(new RegExp(`^exit 1: host relay: port ${port} .*in use.*\n$`));
});

// Node の fetch は、300 秒のあいだ何も届かない応答を切る
it("答えを待つ間も、応答に何かを流し続ける", async () => {
  const { url } = await startRelay(`fake: ${FAKE}\n`, { limits: { keepaliveMs: 50 } });

  const body = await (await post(`${url}/fake`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: { ms: 300 } } })).text();

  expect(body).toMatch(/^(: .*\n\n)+event: message\n/);
});

it("初期化に答えない上流は、上限で終わらせてエラーを返す", async () => {
  const { url } = await startRelay("mute: sleep 60; true\n", { limits: { startLimitMs: 200 } });

  expect((await call(`${url}/mute`, "echo")).error.message).toContain("did not initialize");
});
