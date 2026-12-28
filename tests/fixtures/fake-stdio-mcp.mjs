// host relay のテストが起こす偽の stdio MCP。stdin の EOF では終わらない —— 実物の stdio サーバにもそういうものがある。
if (process.argv.includes("--ignore-sigterm")) process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let initializes = 0;
let ready = false;
let asking;
const asked = [];

const calls = {
  echo: (args) => ({ result: { content: [{ type: "text", text: args.text, "x-part": 1 }], "x-result": { kept: true } } }),
  refuse: () => ({ error: { code: -32042, message: "refused by the upstream", data: { why: "because" } } }),
  inspect: () => ({ result: { pid: process.pid, ppid: process.ppid, env: process.env, initializes, ready } }),
  die: () => process.exit(3),
};

let rest = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop();
  lines.forEach(receive);
});

function receive(line) {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === undefined) asked.push(result ?? error.code);
  if (asked.length === 2) send({ id: asking, result: { answers: asked.splice(0) } });
  if (method === "notifications/initialized") ready = true;
  if (method === "initialize") {
    initializes++;
    send({ id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.2.3" } } });
  }
  if (method === "tools/list") {
    send({ id, result: { tools: [{ name: "echo", inputSchema: { type: "object", "x-schema": true }, "x-tool": "kept" }] } });
  }
  if (method === "tools/call" && params.name === "slow") setTimeout(() => send({ id, result: { slow: true } }), params.arguments.ms);
  else if (method === "tools/call" && params.name === "numbers") {
    const sent = '{"big":12345678901234567890,"huge":1e400,"one":1.0}';
    process.stdout.write(`{"jsonrpc":"2.0","id":${id},"result":{"sent":${sent},"received":${JSON.stringify(line)}}}\n`);
  } else if (method === "tools/call" && params.name === "ask") {
    asking = id;
    send({ id: "q1", method: "ping" });
    send({ id: "q2", method: "roots/list" });
  } else if (method === "tools/call") send({ id, ...calls[params.name](params.arguments) });
}
