// The one long-lived process inside the board sandbox (ADR 0556 決定1): it starts the worker's programs and keeps them and their output. The
// board sandbox cannot read the board's checkout, so this text is handed to `node -e`. It takes one JSON request a line on stdin and answers each with
// one JSON line on stdout, after the lines that carry a command's output. The board treats the answers as untrusted: a program in here can write to this stdout too.
const { spawn } = require("node:child_process");
const http = require("node:http");
const { connect } = require("node:net");
const { createInterface } = require("node:readline");
const { pipeline } = require("node:stream");

/** How many characters of a program's output are kept, counted from its end, and how long its processes may take to end after SIGTERM. */
const [keptOutput, stopGraceMs] = process.argv.slice(1).map(Number);
/** How much of a program's output one answer carries. More than a verb's response takes. */
const PIECE = 40_000;

const programs = new Map();
const say = (answer) => process.stdout.write(`${JSON.stringify(answer)}\n`);
const splitsPair = (code) => code >= 0xdc00 && code <= 0xdfff;

function keep(program, text) {
  program.output += text;
  if (program.output.length <= 2 * keptOutput) return;
  let drop = program.output.length - keptOutput;
  if (splitsPair(program.output.charCodeAt(drop))) drop++;
  program.output = program.output.slice(drop);
  program.dropped += drop;
}

/** False when no process is left in the program's group. */
function signalGroup({ child }, signal) {
  try {
    return process.kill(-child.pid, signal);
  } catch (err) {
    if (err.code === "ESRCH") return false;
    throw err;
  }
}

/** The proxy variables for the board's own commands: the board sandbox's proxy behind a relay that adds its password. With a password to answer,
 *  agent-browser 0.45.1 loses the whole browser when a page opens a tab without an opener (every target="_blank" link) — docs/board-sandbox-version-bump.md. */
const withoutPassword = {};
async function relayProxy() {
  const given = process.env.HTTP_PROXY && new URL(process.env.HTTP_PROXY);
  if (!given) return;
  const { hostname: host, port } = given;
  const auth = `Basic ${Buffer.from(`${decodeURIComponent(given.username)}:${decodeURIComponent(given.password)}`).toString("base64")}`;
  const relay = http.createServer((req, res) => {
    // the default agent takes the proxy variables itself when NODE_USE_ENV_PROXY is set, as sandbox-runtime sets it, and rewrites the path
    const asked = http.request({ agent: false, host, port, method: req.method, path: req.url, headers: { ...req.headers, "proxy-authorization": auth } }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      pipeline(answer, res, () => {});
    });
    asked.on("error", () => res.destroy());
    res.on("close", () => asked.destroy());
    pipeline(req, asked, () => {});
  });
  relay.on("connect", (req, socket, head) => {
    const tunnel = connect(port, host);
    tunnel.write(`CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    tunnel.write(head);
    pipeline(socket, tunnel, socket, () => {});
  });
  await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
  for (const name of ["http_proxy", "https_proxy", "all_proxy"]) withoutPassword[name] = withoutPassword[name.toUpperCase()] = `http://127.0.0.1:${relay.address().port}`;
}

const requests = {
  start: ({ program: id, command }) =>
    new Promise((resolve, reject) => {
      const child = spawn("/bin/bash", ["-c", command], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const program = { child, output: "", dropped: 0, exit: null };
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => keep(program, text));
      // "exit", not "close": a child the program leaves behind may hold the pipes open
      program.ended = new Promise((end) => child.on("exit", (code, signal) => end((program.exit = { code, signal }))));
      child.on("spawn", () => resolve(void programs.set(id, program)));
      child.on("error", reject);
    }),
  output: ({ program: id, from }) => {
    const { output, dropped, exit } = programs.get(id);
    const start = Math.min(Math.max(from - dropped, 0), output.length);
    let end = Math.min(start + PIECE, output.length);
    if (splitsPair(output.charCodeAt(end))) end--;
    return { text: output.slice(start, end), from: dropped + start, end: dropped + output.length, exit };
  },
  stop: async ({ program: id }) => {
    const program = programs.get(id);
    // the whole group, not the shell that leads it: the shell ends first, while what it started is still shutting down
    const until = Date.now() + stopGraceMs;
    let left = signalGroup(program, "SIGTERM");
    while (left && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      left = signalGroup(program, 0);
    }
    if (left) signalGroup(program, "SIGKILL");
    return program.ended;
  },
  /** Runs one command to its end and sends its stdout in parts as it comes. No shell: each word of argv reaches the command as it is. */
  run: ({ argv: [file, ...args], env, limitMs, maxOutput }, sendPart) =>
    new Promise((resolve, reject) => {
      const child = spawn(file, args, { env: { ...process.env, ...withoutPassword, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let [cut, size, stderr] = [undefined, 0, ""];
      const end = (reached) => {
        cut ??= reached;
        signalGroup({ child }, "SIGKILL");
      };
      const timer = setTimeout(end, limitMs, "time");
      child.stdout.setEncoding("utf8").on("data", (text) => {
        if (cut) return;
        size += text.length;
        if (size > maxOutput) return end("output");
        for (let at = 0; at < text.length; at += PIECE) sendPart(text.slice(at, at + PIECE));
      });
      child.stderr.setEncoding("utf8").on("data", (text) => {
        stderr = (stderr + text).slice(-2_000);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ exit: { code, signal }, stderr, ...(cut && { cut }) });
      });
    }),
};

createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const { id, op, ...request } = JSON.parse(line);
    try {
      say({ id, answer: (await requests[op](request, (part) => say({ id, part }))) ?? null });
    } catch (err) {
      say({ id, error: err.message });
    }
  })
  .on("close", () => process.exit());
relayProxy().then(() => say({ ready: true }));
