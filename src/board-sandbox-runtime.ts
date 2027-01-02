/** 盤面の sandbox の口の実物(ADR 0556 決定4): sandbox-runtime の設定と、中に残る1つの process とのやりとり。 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { showAmount } from "./allotments.js";
import { TOOLCHAIN_NODE } from "./board-node.js";
import { type BoardSandbox, BoardSandboxError, type BoardSandboxSpec, KEPT_OUTPUT_CHARS, type MakeBoardSandbox, STOP_GRACE_MS } from "./board-sandbox.js";
import { readLines, readStderrTail } from "./child-stream.js";
import type { ProcessContainer } from "./process-container.js";
import { boardNodeCommand } from "./shell-command.js";
import { socketFilter } from "./socket-filter.js";
import { parseStreamLine } from "./stream-json.js";
import { makeCommandHome, workerBaseEnv } from "./worker.js";

const HELPER = fileURLToPath(new URL("./board-sandbox-helper.mjs", import.meta.url));
const RUNNER = readFileSync(new URL("./board-sandbox-runner.cjs", import.meta.url), "utf8");

/** 中からの1行の上限。本物の行は出力の1切れ(4万字)を JSON にしたもの。 */
const ANSWER_MAX_BYTES = 1_000_000;
/** 中のプログラムも、答えの通り道に書ける。待っている答えでない行が1つでも来たら終わりにする —— 読み続けると、流し込みが盤面の event loop を塞ぐ。 */
const NOT_AN_ANSWER = "something in it wrote to the channel the board reads its answers from";
/** 断りの伝え口は中の process の手に無い(src/board-sandbox-refusals.mjs)。読めない行が来たら、その前提が崩れている。 */
const NOT_A_REFUSAL = "something in it wrote to the channel the board learns of refused destinations from";

const exitSchema = z.object({ code: z.number().nullable(), signal: z.string().nullable() });
const outputSchema = z.object({ text: z.string(), from: z.number().int().nonnegative(), end: z.number().int().nonnegative(), exit: exitSchema.nullable() });
const resultSchema = z.object({ exit: exitSchema, stderr: z.string(), cut: z.enum(["time", "output"]).optional() });
const refusalsSchema = z.array(z.tuple([z.string().nullable(), z.number().int().positive()]));
const lineSchema = z.union([
  z.object({ ready: z.literal(true) }),
  z.object({ id: z.number(), part: z.string() }),
  z.object({ id: z.number(), answer: z.unknown() }),
  z.object({ id: z.number(), error: z.string() }),
]);

/** 中の process が流し込みうる stream を1行ずつ読む。終わらない行が上限を超えたら `tooLong`。 */
function readBoundedLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void, tooLong: () => void): void {
  let unread = 0;
  stream.on("data", (chunk: Buffer) => {
    unread = chunk.includes(10) ? chunk.length - chunk.lastIndexOf(10) : unread + chunk.length;
    if (unread > ANSWER_MAX_BYTES) tooLong();
  });
  readLines(stream, onLine);
}

/** ADR 0556 決定2: 読み書きは床から導いた範囲、通信先は workspace の許可リストだけ。allowNestedUserNamespaces は付けない —— 書き込みの拒否を弱める
 *  (#5842 の実測3)。allowAllUnixSockets が外す sandbox-runtime の filter の代わりは `socketFilter`。 */
const sandboxRuntimeConfig = ({ range, allowedDomains }: BoardSandboxSpec) => ({
  network: { allowedDomains, deniedDomains: [], allowLocalBinding: true, allowAllUnixSockets: true },
  filesystem: range,
  // sandbox-runtime は `/tmp/claude` への書き込みをいつも許すので、host にそれが在ると session どうしが出会う(#5842 の実測)。`denyRead` は書ける場所を
  // 上に張り直されて効かず、張り直しを止めるのは資格情報の deny だけ(0.0.84 の source と実機の検査)
  credentials: { files: [{ path: "/tmp/claude", mode: "deny" }] },
});

/** ADR 0358 決定2 / ADR 0556 決定2: 列挙だけで組む。盤面の env からは何も写さない(`PATH` と `HOME` は下で置き換える)。 */
function sandboxEnv({ temp }: BoardSandboxSpec): NodeJS.ProcessEnv {
  return {
    ...workerBaseEnv(temp),
    PATH: [dirname(TOOLCHAIN_NODE), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: makeCommandHome(temp),
    // sandbox-runtime が中の `TMPDIR` に置く値。無ければ、どの sandbox にも同じ `/tmp/claude` になる
    CLAUDE_CODE_TMPDIR: temp,
  };
}

/** 上限を付けた中の容器。付けられない host では作らない(ADR 0556 決定3)。worker の session は続けられるので、盤面のバグの失敗にはしない。 */
function openLimited(container: ProcessContainer) {
  try {
    return container.openInner();
  } catch (err) {
    throw new BoardSandboxError(`the board sandbox could not be made: ${(err as Error).message}`);
  }
}

/** sandbox-runtime で盤面の sandbox を作る。中の1つの process が、プログラムを起こして持ち続ける。 */
export const sandboxRuntimeBoardSandbox: MakeBoardSandbox = (container, spec) => {
  // 中のプログラムが起きる前に1度だけ読まれる
  const filter = join(spec.temp, "socket-filter.bpf");
  writeFileSync(filter, socketFilter(process.arch));
  const inner = openLimited(container);
  const command = boardNodeCommand("-e", RUNNER, String(KEPT_OUTPUT_CHARS), String(STOP_GRACE_MS));
  const child = inner.spawn(
    process.execPath,
    [HELPER, JSON.stringify({ config: sandboxRuntimeConfig(spec), command, filter })],
    { cwd: spec.cwd, env: sandboxEnv(spec), stdin: "pipe", fd3: "pipe" },
  );
  const waiting = new Map<number, { resolve(answer: unknown): void; reject(err: Error): void; part?(text: string): boolean }>();
  let lastRequest = 0;
  let isReady = false;
  let markReady!: () => void;
  let markEnded!: (reason: string) => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let limitReached = false;
  const ended = new Promise<string>((resolve) => {
    markEnded = (reason) => {
      inner.checkLimit(); // 上限で殺されたことは、process の終わりより後に届きうる
      resolve(reason);
    };
    inner.onLimitHit(({ resource, amount }) => {
      limitReached = true;
      resolve(`it reached its limit of ${showAmount[resource](amount)}`);
    });
  });
  const remove = () => {
    // cgroup へ入る前の process には cgroup.kill が届かないので、直の子へは signal でも送る
    child.kill("SIGKILL");
    inner.forceReclaim();
    return inner.reclaimed;
  };

  const stderrTail = readStderrTail(child.stderr);
  child.on("exit", (code, signal) => markEnded([`its process exited with ${signal ?? `code ${code}`}`, stderrTail()].filter(Boolean).join(": ")));
  child.on("error", (err) => markEnded(err.message));
  // 終わった sandbox へ書いた要求は EPIPE になる —— 待っている呼び出しには `ended` が答える
  child.stdin!.on("error", () => {});

  let onRefusal: Parameters<BoardSandbox["onRefusal"]>[0] = () => {};
  const unreadableRefusal = () => {
    onRefusal(null, 1); // 読めなかった分があるのに、記録が全部に見えないように
    markEnded(NOT_A_REFUSAL);
  };
  readBoundedLines(child.fd3!, (line) => {
    const refusals = refusalsSchema.safeParse(parseStreamLine(line)).data;
    if (!refusals) return unreadableRefusal();
    for (const [host, count] of refusals) onRefusal(host, count);
  }, unreadableRefusal);
  readBoundedLines(child.stdout, (line) => {
    const message = lineSchema.safeParse(parseStreamLine(line)).data;
    if (message && "ready" in message && !isReady) {
      isReady = true;
      return markReady();
    }
    const call = message && "id" in message && waiting.get(message.id);
    if (!call) return markEnded(NOT_AN_ANSWER);
    if ("part" in message) return call.part?.(message.part) ? undefined : markEnded(NOT_AN_ANSWER);
    waiting.delete(message.id);
    // 上限に断られた fork の答え(EAGAIN)は、当たりの signal より先に届きうるし、監視を張れていなければ signal は来ない。`ended` が当たった上限を言う
    inner.checkLimit();
    if (limitReached) return;
    if ("error" in message) call.reject(new BoardSandboxError(`the board sandbox could not do it: ${message.error}`));
    else call.resolve(message.answer);
  }, () => markEnded(NOT_AN_ANSWER));

  /** `part` は答えの前に届く出力の切れを受け、受けてよい量を超えたら false を返す。 */
  const ask = <T>(answer: z.ZodType<T>, request: object, part?: (text: string) => boolean): Promise<T> =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++lastRequest;
      waiting.set(id, { resolve, reject, part });
      child.stdin!.write(`${JSON.stringify({ id, ...request })}\n`);
    }).then((given) => {
      const read = answer.safeParse(given);
      if (!read.success) throw new BoardSandboxError("the board sandbox gave an answer the board cannot read");
      return read.data;
    });

  return {
    ready,
    ended,
    start: async (program, command) => {
      await ask(z.unknown(), { op: "start", program, command });
    },
    output: (program, from) => ask(outputSchema, { op: "output", program, from }),
    stop: (program) => ask(exitSchema, { op: "stop", program }),
    run: async (command) => {
      const parts: string[] = [];
      let room = command.maxOutput;
      const result = await ask(resultSchema, { op: "run", ...command }, (text) => {
        parts.push(text);
        room -= text.length;
        return room >= 0;
      });
      return { ...result, stdout: parts.join("") };
    },
    onRefusal: (listener) => {
      onRefusal = listener;
    },
    remove,
  };
};
