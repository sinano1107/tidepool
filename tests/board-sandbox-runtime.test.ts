import { type ChildProcessByStdio, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { BoardSandboxError } from "../src/board-sandbox.js";
import { sandboxRuntimeBoardSandbox } from "../src/board-sandbox-runtime.js";
import { type BoardSandboxLimitHit, type ContainedProcess, type ContainerSpawn, defaultSpawn, type InnerContainer, type ProcessContainer } from "../src/process-container.js";
import { boardSandboxRange } from "../src/sandbox.js";
import { socketFilter } from "../src/socket-filter.js";
import { tempDir } from "./temp-dir.js";

// 盤面の sandbox の口の実物(ADR 0556)のうち、隔離を要しない部分: 中に残る process(runner)を素の node で、盤面の側の読みを偽の process で言う。
// 隔離そのものは scripts/board-sandbox-conformance.ts が実機で言う。

const RUNNER = readFileSync(new URL("../src/board-sandbox-runner.cjs", import.meta.url), "utf8");

/** 素の node で起こした runner。`ask` は要求を1つ送って答えを待つ。 */
function runner({ kept = 200_000, graceMs = 5_000, env = {} }: { kept?: number; graceMs?: number; env?: Record<string, string> } = {}) {
  const child: ChildProcessByStdio<Writable, Readable, null> = spawn(process.execPath, ["-e", RUNNER, String(kept), String(graceMs)], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  onTestFinished(() => void child.stdin.end());
  const waiting = new Map<number, (line: any) => void>();
  const parts: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if ("part" in message) parts.push(message.part);
    else waiting.get(message.id)?.(message);
  });
  let last = 0;
  const ask = (request: object): Promise<any> =>
    new Promise((resolve) => {
      waiting.set(++last, ({ answer, error }) => resolve(error === undefined ? answer : { error }));
      child.stdin.write(`${JSON.stringify({ id: last, ...request })}\n`);
    });
  const output = (from = 0) => ask({ op: "output", program: 1, from });
  /** `text` が出力に現れるまで待つ。 */
  const showing = async (text: string) => {
    while (!(await output()).text.includes(text)) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const run = (argv: string[], over: object = {}) => ask({ op: "run", argv, env: {}, limitMs: 10_000, maxOutput: 1_000_000, ...over });
  return { start: (command: string) => ask({ op: "start", program: 1, command }), output, showing, stop: () => ask({ op: "stop", program: 1 }), run, parts };
}

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const node = (script: string) => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;

it("runner: 起こしたプログラムは次の要求でも動いていて、出力と終わり方を答える", async () => {
  const { start, output, showing } = runner();
  await start("echo up; sleep 0.3; echo down >&2; exit 3");
  await showing("up");
  expect((await output()).exit).toBeNull();
  await showing("down");
  await expect.poll(async () => await output()).toEqual({ text: "up\ndown\n", from: 0, end: 8, exit: { code: 3, signal: null } });
});

// 先頭の shell は SIGTERM ですぐ終わる —— その終わりだけを待つと、後ろのサーバーは片付けの途中で殺される
// 末尾の `; true` が shell を残す —— 最後のコマンドなら、bash は自分をそれに置き換える
it("runner: 複合コマンドを止めると、起こした子が自分の片付けを終えるまで待つ", async () => {
  const { start, output, showing, stop } = runner();
  await start(`${node("process.on('SIGTERM', () => setTimeout(() => { console.log('closed'); process.exit(); }, 300)); setInterval(() => {}, 1000); console.log('up')")}; true`);
  await showing("up");

  expect(await stop()).toEqual({ code: null, signal: "SIGTERM" });
  expect((await output()).text).toBe("up\nclosed\n");
});

it("runner: SIGTERM を無視する子は、猶予の後に殺す", async () => {
  const { start, output, showing, stop } = runner({ graceMs: 200 });
  await start(`${node("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log(process.pid)")}; true`);
  await showing("\n");
  const pid = Number((await output()).text);

  await stop();

  await expect.poll(() => alive(pid)).toBe(false);
});

it("runner: 残した分より前の出力は落ち、複数 byte の文字を割らずに、残っている所から続きを読める", async () => {
  const { start, output } = runner({ kept: 101 });
  const written = "🐙潮".repeat(200);
  await start(`printf %s ${JSON.stringify(written)}`);
  await expect.poll(async () => (await output()).end).toBe(written.length);

  const first = await output();
  expect(first.from).toBeGreaterThan(0);
  expect(first.text).toBe(written.slice(first.from));
  expect(first.text.isWellFormed()).toBe(true);
  expect((await output(first.from + 3)).text).toBe(written.slice(first.from + 3));
  expect(await output(written.length)).toMatchObject({ text: "", from: written.length });
});

it("runner: 終わりまで動かすコマンドは、shell を通らずに渡した語と env で走り、出力は答えの前に1行ずつの切れで届く", async () => {
  const { run, parts } = runner();
  const script = "process.stdout.write(process.argv[1] + process.env.LINE.repeat(40_000)); console.error('warned'); process.exitCode = 3";
  const result = await run([process.execPath, "-e", script, "$(id); `id`"], { env: { LINE: "🐙潮" } });
  expect(result).toEqual({ exit: { code: 3, signal: null }, stderr: "warned\n" });
  expect(parts.join("")).toBe(`$(id); \`id\`${"🐙潮".repeat(40_000)}`);
  expect(Math.max(...parts.map(({ length }) => length))).toBeLessThanOrEqual(40_000);
  expect(await run(["/nowhere/browser"])).toEqual({ error: expect.stringContaining("ENOENT") });
});

it.each([
  ["時間", { limitMs: 200 }, "time"],
  ["出力の量", { maxOutput: 1_000 }, "output"],
])("runner: 終わりまで動かすコマンドが%sの上限に届けば、group ごと殺して、どちらの上限かを答える", async (_, limit, cut) => {
  const { run, parts } = runner();
  const result = await run(["/bin/bash", "-c", `${node("setInterval(() => process.stdout.write('x'.repeat(100)), 20)")}; true`], limit);
  expect(result).toMatchObject({ cut, exit: { code: null, signal: "SIGKILL" } });
  expect(parts.join("").length).toBeLessThanOrEqual(1_000);
});

it("runner: 終わりまで動かすコマンドには、合言葉の要らない proxy を見せ、合言葉は runner が足して本物の proxy に渡す", async () => {
  const proxy = createServer((req, res) => res.end(`${req.method} ${req.url} ${req.headers["proxy-authorization"]}`));
  proxy.on("connect", (req, socket) => socket.end(`HTTP/1.1 403 ${req.url} ${req.headers["proxy-authorization"]}\r\n\r\n`));
  await new Promise<void>((resolve) => void proxy.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void proxy.close());
  const given = `http://srt.a%3D:secret@127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const { run, start, output, parts } = runner({ env: { HTTP_PROXY: given, https_proxy: given, NODE_USE_ENV_PROXY: "1", NO_PROXY: "", no_proxy: "" } });
  const ask = `
    const { hostname, port, username } = new URL(process.env.HTTP_PROXY);
    const http = require("node:http");
    const same = process.env.HTTP_PROXY === process.env.https_proxy;
    // agent: false —— 既定の agent は、NODE_USE_ENV_PROXY の下では自分で proxy を通り、path を書き換える
    http.get({ agent: false, hostname, port, path: "http://example.com/a" }, (res) => res.on("data", (page) => {
      http.request({ agent: false, hostname, port, method: "CONNECT", path: "example.com:443" }).on("connect", (answer, socket) => {
        socket.destroy();
        console.log(JSON.stringify([username, same, String(page), answer.statusCode, answer.statusMessage]));
      }).end();
    }));`;
  await run([process.execPath, "-e", ask]);
  const basic = `Basic ${Buffer.from("srt.a=:secret").toString("base64")}`;
  expect(JSON.parse(parts.join(""))).toEqual(["", true, `GET http://example.com/a ${basic}`, 403, `example.com:443 ${basic}`]);

  await start("echo $HTTP_PROXY");
  await expect.poll(async () => (await output()).text).toBe(`${given}\n`);
});

it("runner: 中継の client が途中で居なくなれば、本物の proxy への要求もやめる", async () => {
  let gone = false;
  const proxy = createServer((req) => void req.socket.on("close", () => (gone = true))); // 答えない
  await new Promise<void>((resolve) => void proxy.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void proxy.close());
  const { run } = runner({ env: { HTTP_PROXY: `http://u:p@127.0.0.1:${(proxy.address() as AddressInfo).port}` } });
  const ask = `
    const { hostname, port } = new URL(process.env.HTTP_PROXY);
    require("node:http").get({ hostname, port, path: "http://example.com/never" }).on("error", () => {});
    setTimeout(() => process.exit(), 200);`;
  await run([process.execPath, "-e", ask]);
  await expect.poll(() => gone).toBe(true);
});

/** sandbox-runtime の process のうち、断りを盤面へ伝える部分だけを素の node で、本物と同じ起こし方(fd 3 の pipe)で起こす。`script` の中では `refused(host)` が
 *  断り1回。答えは、終わるまでに伝わった行。 */
async function toldRefusals(script: string): Promise<[string | null, number][][]> {
  const told = JSON.stringify(new URL("../src/board-sandbox-refusals.mjs", import.meta.url).href);
  const child = defaultSpawn(process.execPath, ["--input-type=module", "-e", `import { tellRefusals } from ${told}; const refused = tellRefusals(); ${script}`], { cwd: ".", env: process.env, fd3: "pipe" });
  let text = "";
  child.fd3!.on("data", (chunk) => {
    text += chunk;
  });
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

it("断りの伝え方: 初めての host は、直後に殺されても伝わる", async () => {
  expect(await toldRefusals('refused("a.example"); refused("b.example"); process.kill(process.pid, "SIGKILL")')).toEqual([[["a.example", 1]], [["b.example", 1]]]);
});

it("断りの伝え方: 繰り返しはまとめて回数だけを伝え、短い間に違う host が多すぎれば、あふれた分は名前を言わない", async () => {
  const told = await toldRefusals('for (let i = 0; i < 5_000; i++) refused("a.example"); for (let i = 0; i < 1_000; i++) refused(`h${i}.example`)');
  expect(told.length).toBeLessThan(150);
  expect(Math.max(...told.map((line) => line.length))).toBeLessThanOrEqual(201);
  const total = (of: (host: string | null) => boolean) => told.flat().filter(([host]) => of(host)).reduce((sum, [, count]) => sum + count, 0);
  expect([total((host) => host === "a.example"), total((host) => host === null) > 0, total(() => true)]).toEqual([5_000, true, 6_000]);
});

it("断りの伝え方: 一度伝えた host の繰り返しは、違う host があふれた間の分も、回数を落とさない", async () => {
  const told = await toldRefusals('for (let i = 0; i < 1_000; i++) refused(`h${i}.example`); for (let i = 0; i < 5; i++) refused("h7.example")');
  expect(told.flat().filter(([host]) => host === "h7.example")).toEqual([["h7.example", 1], ["h7.example", 5]]);
});

// 許可リストに足せない宛先の総当たりが、足せる host の場所を取らない
it("断りの伝え方: IP は、どの綴りでも伝えない", async () => {
  const spelled = ["93.184.216.34", "2852039166", "127.1", "0x7f.0.0.1", "10.0.0.1.", "2606:2800::1", "[2606:2800::1]"];
  expect(await toldRefusals(`for (const host of ${JSON.stringify(spelled)}) refused(host); for (let i = 0; i < 1_000; i++) refused(\`10.0.\${i >> 8}.\${i & 255}\`); refused("a.example")`)).toEqual([[["a.example", 1]]]);
});

// 中のプログラムが伝え口を持てば、断りを騙れる
it("断りの伝え方: そこから起こした process は伝え口を持たない", async () => {
  expect(await toldRefusals(`refused("a.example"); (await import("node:child_process")).spawnSync("/bin/sh", ["-c", "echo '[]' >&3"])`)).toEqual([[["a.example", 1]]]);
});

/** 偽の process の上の盤面の sandbox。`says` は中からの1行、`tells` は断りの伝え口の1行、`hit` は上限の当たり(signal で届く)、`unread` はまだ読まれていない当たり。 */
async function sandboxOnFake({ openInner }: { openInner?: () => InnerContainer } = {}) {
  const temp = await tempDir("tidepool-board-sandbox-");
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), fd3: new PassThrough(), kill: () => true });
  const spawned: { opts?: Parameters<ContainerSpawn>[2] } = {};
  let onLimit!: (hit: BoardSandboxLimitHit) => void;
  let pending: BoardSandboxLimitHit | undefined;
  const inner: InnerContainer = {
    spawn: (_command, _args, opts) => {
      spawned.opts = opts;
      return child as unknown as ContainedProcess;
    },
    forceReclaim: () => {},
    reclaimed: Promise.resolve(),
    onLimitHit: (listener) => void (onLimit = listener),
    checkLimit: () => pending && onLimit(pending),
  };
  const container = { openInner: openInner ?? (() => inner) };
  const range = boardSandboxRange({ taskType: "work", workspacePath: temp, temp, lib64: false, readPaths: [] });
  const box = sandboxRuntimeBoardSandbox(container as unknown as ProcessContainer, { cwd: temp, temp, range, allowedDomains: [] });
  return {
    box, child, spawned, says: (line: string) => child.stdout.write(`${line}\n`), tells: (line: string) => child.fd3.write(`${line}\n`), hit: (reached: BoardSandboxLimitHit) => onLimit(reached),
    unread: (reached: BoardSandboxLimitHit) => {
      pending = reached;
    },
  };
}
const NOT_AN_ANSWER = "something in it wrote to the channel the board reads its answers from";

it("盤面は、起き終えた合図の後、待っている要求への答えを読む", async () => {
  const { box, child, says } = await sandboxOnFake();
  says('{"ready":true}');
  await box.ready;
  const read = box.output(1, 0);
  const { id } = JSON.parse(String(child.stdin.read()));
  says(JSON.stringify({ id, answer: { text: "hi", from: 0, end: 2, exit: null } }));
  expect(await read).toEqual({ text: "hi", from: 0, end: 2, exit: null });

  const refused = box.start(2, "true");
  says(JSON.stringify({ id: JSON.parse(String(child.stdin.read())).id, error: "spawn E2BIG" }));
  await expect(refused).rejects.toThrow("the board sandbox could not do it: spawn E2BIG");
  const malformed = box.stop(1);
  says(JSON.stringify({ id: JSON.parse(String(child.stdin.read())).id, answer: "gone" }));
  await expect(malformed).rejects.toThrow("gave an answer the board cannot read");
});

it("終わりまで動かすコマンドの出力は、切れをつないだもの。頼んだ量を超えて届けば、盤面の sandbox を終わりにする", async () => {
  const { box, child, says } = await sandboxOnFake();
  says('{"ready":true}');
  const command = { argv: ["true"], env: {}, limitMs: 1_000, maxOutput: 8 } as const;
  const result = box.run(command);
  const { id } = JSON.parse(String(child.stdin.read()));
  for (const part of ["潮だ", "まり"]) says(JSON.stringify({ id, part }));
  says(JSON.stringify({ id, answer: { exit: { code: 0, signal: null }, stderr: "" } }));
  expect(await result).toEqual({ stdout: "潮だまり", stderr: "", exit: { code: 0, signal: null } });

  void box.run(command);
  says(JSON.stringify({ id: JSON.parse(String(child.stdin.read())).id, part: "x".repeat(9) }));
  expect(await box.ended).toBe(NOT_AN_ANSWER);
});

it("断りの伝え口の行は、答えの通り道と別に、盤面の sandbox が起きる前でも終わった後でも届く", async () => {
  const { box, child, tells, spawned } = await sandboxOnFake();
  const heard: [string | null, number][] = [];
  box.onRefusal((host, count) => void heard.push([host, count]));
  expect(spawned.opts?.fd3).toBe("pipe");
  tells('[["a.example",1]]');
  child.stdout.write('{"ready":true}\n');
  await box.ready;
  child.emit("exit", null, "SIGKILL");
  await box.ended;
  tells('[["a.example",3],[null,2]]');
  await vi.waitFor(() => expect(heard).toEqual([["a.example", 1], ["a.example", 3], [null, 2]]));
});

// 書けるのは盤面の helper だけのはずなので、読めない行が来たら、中の何かが伝え口に届いている
it.each([
  ["JSON でない行", "junk\n"],
  ["形の違う行", '{"host":"forged.example"}\n'],
  ["終わらない長い行", "x".repeat(1_000_001)],
])("盤面は、断りの伝え口に%sが来たら、記録しなかった宛先があると伝えてから、盤面の sandbox を終わりにする", async (_, written) => {
  const { box, child } = await sandboxOnFake();
  const heard: unknown[] = [];
  let ended = false;
  void box.ended.then(() => {
    ended = true;
  });
  box.onRefusal((host) => void heard.push([host, ended]));
  child.fd3.write(written);
  expect(await box.ended).toBe("something in it wrote to the channel the board learns of refused destinations from");
  expect(heard).toEqual([[null, false]]);
});

// 中のプログラムも同じ stdout に書ける(ADR 0556)—— 読み続けると、流し込みが盤面の event loop を塞ぐ
it.each<[string, string]>([
  ["JSON でない行", "junk\n"],
  ["待っていない要求への答え", '{"id":7,"answer":null}\n'],
  ["待っていない要求への出力の切れ", '{"id":7,"part":"x"}\n'],
  ["2度目の起き終えた合図", '{"ready":true}\n'],
  ["終わらない長い行", "x".repeat(1_000_001)],
])("盤面は、答えの通り道に%sが来たら、盤面の sandbox を終わりにする", async (_, written) => {
  const { box, child, says } = await sandboxOnFake();
  says('{"ready":true}');
  await box.ready;

  child.stdout.write(written);

  expect(await box.ended).toBe(NOT_AN_ANSWER);
});

it("起きる前に落ちれば、終わり方と stderr の末尾が終わった理由になる", async () => {
  const { box, child } = await sandboxOnFake();
  child.stderr.write("setpriv: unrecognized option '--seccomp-filter'\n");
  await new Promise((resolve) => setImmediate(resolve));
  child.emit("exit", 1, null);
  expect(await box.ended).toBe("its process exited with code 1: setpriv: unrecognized option '--seccomp-filter'");
});

// process の数の上限は、当たっても何も殺さない(#5842 の実測1)—— 終わったと言えば、盤面が消す
it("上限に当たったら、process が生きていても終わりで、理由は当たった上限を量とともに言う", async () => {
  const { box, hit } = await sandboxOnFake();
  hit({ resource: "pids", amount: 3325 });
  expect(await box.ended).toBe("it reached its limit of 3325 processes and threads");
});

it("上限で殺された sandbox は、当たりの signal より先に process の終わりが見えても、理由は上限になる", async () => {
  const { box, child, unread } = await sandboxOnFake();
  unread({ resource: "memory", amount: 2755 * 1024 ** 2 });
  child.emit("exit", null, "SIGKILL");
  expect(await box.ended).toBe("it reached its limit of 2755 MiB of memory");
});

// fork を断られたプログラムの答え(EAGAIN)は、当たりの signal より先に届きうる。監視を張れなかった盤面では、signal は届かない
it.each([["断り", { error: "spawn /bin/bash EAGAIN" }], ["答え", { answer: null }]])("中から%sが届いた時に上限に当たっていれば、呼び出しにはそれを返さず、終わった理由に任せる", async (_, given) => {
  const { box, child, says, unread } = await sandboxOnFake();
  says('{"ready":true}');
  await box.ready;
  let settled = false;
  const settle = () => {
    settled = true;
  };
  box.start(1, "true").then(settle, settle);
  const { id } = JSON.parse(String(child.stdin.read()));
  unread({ resource: "pids", amount: 3325 });

  says(JSON.stringify({ id, ...given }));

  expect(await box.ended).toBe("it reached its limit of 3325 processes and threads");
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
});

// `BoardSandboxError` でない失敗は、worker の session ごと回収する(ADR 0424 決定2)
it("上限を書けない host では、上限の無い sandbox を作らず、session を終わらせない失敗として言う", async () => {
  const made = sandboxOnFake({
    openInner: () => {
      throw new Error("EACCES: permission denied, open 'pids.max'");
    },
  });
  await expect(made).rejects.toThrow(new BoardSandboxError("the board sandbox could not be made: EACCES: permission denied, open 'pids.max'"));
  await expect(made).rejects.toBeInstanceOf(BoardSandboxError);
});

/** kernel が filter を1つの呼び出しに当てた答え。filter が使う4つの命令だけを解く。 */
function verdictOf(filter: Buffer, call: { arch: number; nr: number; arg0?: number }): number {
  const loaded: Record<number, number> = { 0: call.nr, 4: call.arch, 16: call.arg0 ?? 0 };
  let value = 0;
  for (let at = 0; ; at++) {
    const [code, jt, jf, k] = [filter.readUInt16LE(at * 8), filter.readUInt8(at * 8 + 2), filter.readUInt8(at * 8 + 3), filter.readUInt32LE(at * 8 + 4)];
    if (code === 0x06) return k;
    else if (code === 0x20) value = loaded[k]!;
    else if (code === 0x15) at += value === k ? jt : jf;
    else if (code === 0x35) at += value >= k ? jt : jf;
    else throw new Error(`unknown instruction ${code}`);
  }
}

// 期待値は linux の uapi の値: AUDIT_ARCH_*、socket(2) と io_uring_* の番号、SECCOMP_RET_*、errno
it.each([
  ["arm64", { arch: 0xc00000b7, socket: 198, otherAbi: { arch: 0x40000028, nr: 281 } }],
  ["x64", { arch: 0xc000003e, socket: 41, otherAbi: { arch: 0x40000003, nr: 102 } }],
] as const)("socket の filter(%s): unix・inet・netlink だけを通し、vsock と io_uring を断り、別の ABI の呼び出しは殺す", (architecture, { arch, socket, otherAbi }) => {
  const filter = socketFilter(architecture);
  const [allow, kill] = [0x7fff0000, 0x80000000];
  for (const family of [1, 2, 10, 16]) expect(verdictOf(filter, { arch, nr: socket, arg0: family })).toBe(allow);
  // AF_ALG・AF_VSOCK・AF_QIPCRTR
  for (const family of [38, 40, 42]) expect(verdictOf(filter, { arch, nr: socket, arg0: family })).toBe(0x00050000 + 97);
  for (const nr of [425, 426, 427]) expect(verdictOf(filter, { arch, nr })).toBe(0x00050000 + 38);
  for (const nr of [0, 59, 221, 424, 428]) expect(verdictOf(filter, { arch, nr, arg0: 40 })).toBe(allow);
  expect(verdictOf(filter, otherAbi)).toBe(kill);
  // x32 は x86_64 と同じ arch を名乗り、番号に bit を立てる
  expect(verdictOf(filter, { arch, nr: 0x40000000 + 41, arg0: 40 })).toBe(kill);
});

it("番号を知らない arch では、filter の無いまま進まずに投げる", () => {
  expect(() => socketFilter("riscv64")).toThrow("no socket filter for riscv64");
});
