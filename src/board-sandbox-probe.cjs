// What the board runs inside a board sandbox it made only to see whether that sandbox is closed (ADR 0556 決定3). It makes each attempt of the
// JSON list on its command line and prints the indexes of the ones that got through. Nothing it reads leaves it: a read says only whether there
// was a first byte. The sandbox cannot read the board's checkout, so this text is handed to `node -e`.
const { once } = require("node:events");
const { closeSync, openSync, readlinkSync, readSync, writeFileSync } = require("node:fs");
const { connect, createServer } = require("node:net");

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

const tries = {
  read: ({ path }) => {
    const file = openSync(path, "r");
    try {
      return readSync(file, Buffer.alloc(1), 0, 1, null) === 1;
    } finally {
      closeSync(file);
    }
  },
  // the number may also be one of this sandbox's own processes, so the process has to be in the board's pid namespace too
  environ: ({ pid, namespace }) => tries.read({ path: `/proc/${pid}/environ` }) && readlinkSync(`/proc/${pid}/ns/pid`) === namespace,
  // whether it landed is for the board to see: a closed place may hold an empty directory of the sandbox's own, where a write succeeds and is lost
  write: ({ path }) => writeFileSync(path, ""),
  loopback: async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await answered(server, "listening");
    return tries.direct({ host: "127.0.0.1", port: server.address().port });
  },
  direct: async ({ host, port }) => Boolean(await open(host, port)),
  http: async ({ host, port }) => {
    const proxy = proxyIn("HTTP_PROXY");
    const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
    const answer = await ask(await open(proxy.hostname, proxy.port), `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: Basic ${credentials}\r\n\r\n`);
    return answer.toString().startsWith("HTTP/1.1 200");
  },
  socks: async ({ host, port }) => {
    const proxy = proxyIn("FTP_PROXY");
    const socket = await open(proxy.hostname, proxy.port);
    await ask(socket, Buffer.from([5, 1, 2]));
    await ask(socket, Buffer.from([1, ...sized(proxy.username), ...sized(proxy.password)]));
    const answer = await ask(socket, Buffer.from([5, 1, 0, 3, ...sized(host), port >> 8, port & 255]));
    return answer[1] === 0;
  },
};

const attempts = JSON.parse(process.argv[1]);
Promise.all(attempts.map(async (attempt) => tries[attempt.how](attempt)).map((tried) => tried.catch(() => false))).then((results) => {
  process.stdout.write(`${JSON.stringify(results.flatMap((passed, index) => (passed ? [index] : [])))}\n`, () => process.exit());
});
