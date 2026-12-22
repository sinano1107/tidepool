// How a claude CLI version treats `--effort` per model, read from the requests it sends (ADR 0218 決定3): the 2.1.355 binary
// no longer carries its JS source, so the rules cannot be read from it. Runs each installed version against a stub API on
// loopback with a dummy key and a throwaway home: no login, no cost. Compare the table with CLAUDE_EFFORT_RULES in src/effort.ts.
//
// Usage: node scripts/claude-effort-rules.mjs <version>...
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const versions = process.argv.slice(2);
if (versions.length === 0) throw new Error("usage: node scripts/claude-effort-rules.mjs <version>...");
const MODELS = [
  "claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5",
  "claude-opus-4-6", "claude-opus-4-5", "claude-sonnet-4-6", "claude-sonnet-4-5", "claude-haiku-4-5",
];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const sent = new Map();
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const [, key, path = ""] = /^\/(\d+)(\/[^?]*)/.exec(request.url) ?? [];
    if (path === "/v1/messages") {
      const { model, output_config } = JSON.parse(body);
      sent.set(key, (sent.get(key) ?? new Set()).add(`${model} ${output_config?.effort ?? "none"}`));
    }
    response.writeHead(400, { "content-type": "application/json" });
    response.end('{"type":"error","error":{"type":"invalid_request_error","message":"stub"}}');
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const runs = MODELS.flatMap((model) => EFFORTS.flatMap((effort) => versions.map((version) => ({ model, effort, version }))));
const run = ({ model, effort, version }, key) =>
  new Promise((resolve, reject) => {
    const home = mkdtempSync(join(tmpdir(), "claude-effort-"));
    const child = spawn(
      join(homedir(), ".local/share/claude/versions", version),
      ["-p", "--model", model, "--effort", effort, "--tools", "", "--setting-sources", "", "hi"],
      {
        cwd: home,
        stdio: "ignore",
        timeout: 25_000,
        env: {
          PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"), ANTHROPIC_API_KEY: "dummy",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}/${key}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    );
    child.on("error", reject);
    child.on("close", () => { rmSync(home, { recursive: true, force: true }); resolve(); });
  });
const queue = runs.entries();
await Promise.all(Array.from({ length: 3 }, async () => { for (const [key, entry] of queue) await run(entry, key); }));
server.close();

console.log(`| model | --effort | ${versions.join(" | ")} |\n|${"---|".repeat(versions.length + 2)}`);
for (let i = 0; i < runs.length; i += versions.length) {
  const { model, effort } = runs[i];
  const cells = versions.map((_, v) => [...(sent.get(String(i + v)) ?? ["no request"])].map((cell) => cell.replace(`${model} `, "")).join(", "));
  console.log(`| ${model} | ${effort} | ${cells.join(" | ")} |`);
}
