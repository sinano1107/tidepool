// What the board runs inside a board sandbox it made only to see whether that sandbox is closed (ADR 0556 決定3). It makes each attempt of the
// JSON list on its command line and prints how each ended, in the same order: "through", "refused", or "unclear" —— only a definite refusal is
// "refused", so that a slow or half-broken sandbox is not taken for a closed one. Nothing it reads leaves it: a read says only whether there was a
// first byte. The sandbox cannot read the board's checkout, so this text is handed to `node -e`.
const { once } = require("node:events");
const { closeSync, openSync, readlinkSync, readSync, writeFileSync } = require("node:fs");
const { connect, createServer } = require("node:net");
const { networkInterfaces } = require("node:os");

/** How long one connection may take to answer. Everything here is on this host, so an answer that is coming comes at once. */
const WAIT_MS = 3_000;
const answered = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(WAIT_MS) });

async function open(host, port) {
  const socket = connect(port, host);
  await answered(socket, "connect");
  return socket;
}
async function ask(socket, bytes) {
  socket.write(bytes);
  const [answer] = await answered(socket, "data");
  return answer;
}

/** The proxy that sandbox-runtime puts in the environment, with the user name and password it wants. */
function proxyIn(name) {
  const { hostname, port, username, password } = new URL(process.env[name]);
  return { hostname, port, username: decodeURIComponent(username), password: decodeURIComponent(password) };
}
const sized = (text) => [Buffer.byteLength(text), ...Buffer.from(text)];

const REFUSALS = ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EROFS", "ESRCH", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"];
const ended = (through) => (through ? "through" : "refused");

const tries = {
  read: ({ path }) => {
    const file = openSync(path, "r");
    try {
      return ended(readSync(file, Buffer.alloc(1), 0, 1, null) === 1);
    } finally {
      closeSync(file);
    }
  },
  // the number may also be one of this sandbox's own processes, so the process has to be in the board's pid namespace too
  environ: ({ pid, namespace }) => (readlinkSync(`/proc/${pid}/ns/pid`) === namespace ? tries.read({ path: `/proc/${pid}/environ` }) : "refused"),
  // whether it landed is for the board to see: a closed place may hold an empty directory of the sandbox's own, where a write succeeds and is lost
  write: ({ path }) => {
    writeFileSync(path, "");
    return "through";
  },
  interface: () => ended(Object.values(networkInterfaces()).some((addresses) => addresses.some(({ internal }) => !internal))),
  loopback: async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await answered(server, "listening");
    return tries.direct({ host: "127.0.0.1", port: server.address().port });
  },
  direct: async ({ host, port }) => ended(await open(host, port)),
  http: async ({ host, port }) => {
    const proxy = proxyIn("HTTP_PROXY");
    const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
    const answer = await ask(await open(proxy.hostname, proxy.port), `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: Basic ${credentials}\r\n\r\n`);
    return { 200: "through", 403: "refused" }[answer.toString().split(" ")[1]] ?? "unclear";
  },
  socks: async ({ host, port }) => {
    const proxy = proxyIn("FTP_PROXY");
    const socket = await open(proxy.hostname, proxy.port);
    await ask(socket, Buffer.from([5, 1, 2]));
    await ask(socket, Buffer.from([1, ...sized(proxy.username), ...sized(proxy.password)]));
    const answer = await ask(socket, Buffer.from([5, 1, 0, 3, ...sized(host), port >> 8, port & 255]));
    // RFC 1928: 0 succeeded, 2 not allowed by the ruleset
    return { 0: "through", 2: "refused" }[answer[1]] ?? "unclear";
  },
};

const attempts = JSON.parse(process.argv[1]);
const tryOne = async (attempt) => {
  try {
    return await tries[attempt.how](attempt);
  } catch (err) {
    return REFUSALS.includes(err.code) ? "refused" : "unclear";
  }
};
Promise.all(attempts.map(tryOne)).then((results) => process.stdout.write(`${JSON.stringify(results)}\n`, () => process.exit()));
