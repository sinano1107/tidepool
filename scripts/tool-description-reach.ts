/** 盤面の worker の tool の記述が、呼ぶ前に全文で worker の model に届くかを、固定版の CLI で実測する(ADR 0467 決定5 / #4343)。
 *  版上げの門の1行で、CI では回さない(手順は docs/claude-cli-version-bump.md と docs/codex-cli-version-bump.md)。
 *
 *  - claude: 盤面の worker MCP と、印の無い tool を1本持つ対照の stdio MCP を並べ、`ToolSearch` を面に足して tool search を
 *    force する。debug log の遅らせた本数が対照の1本だけで、model が最長の記述の末尾の語を答えれば合格。
 *  - codex: worker と同じ閉じ方と面で `codex exec` を1回走らせ、`CODEX_ROLLOUT_TRACE_ROOT` に残る request に、盤面の verb が
 *    名前空間 `mcp__tidepool` の直接の function tool として、`tools/list` と同じ記述の全文で載れば合格。
 *
 *  使い方: npx tsx scripts/tool-description-reach.ts <claude|codex> <worker MCP の URL(?task= 付き)>
 *  (`serve` は子として立つ対照の MCP の口で、人間は打たない) */
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { boardCallEnv, type ProviderRouting, workerSpawnEnv } from "../src/claude-worker.js";
import { closedSurfaceConfig, configArgs, exposedToolsConfig, FORCED_LOGIN_METHOD, WORKER_EXEC_FLAGS } from "../src/codex-worker.js";
import { SEED_EXECUTION_SETTINGS } from "../src/execution-setting.js";

const [mode, url] = process.argv.slice(2);
if (mode === "serve") {
  const server = new McpServer({ name: "control", version: "0.0.0" });
  server.registerTool("probe", { description: "A control tool without the always-load mark." }, async () => ({ content: [{ type: "text", text: "pong" }] }));
  await server.connect(new StdioServerTransport());
} else {
  if ((mode !== "claude" && mode !== "codex") || url === undefined) throw new Error("usage: tool-description-reach.ts <claude|codex> <worker MCP URL with ?task=>");
  const client = new Client({ name: "tidepool-reach", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  const { tools } = await client.listTools();
  await client.close();
  const longest = tools.reduce((a, b) => ((b.description ?? "").length > (a.description ?? "").length ? b : a));
  const scratch = mkdtempSync(join(tmpdir(), "tidepool-reach-"));
  const run = (bin: string, args: string[], env: NodeJS.ProcessEnv, input = "") =>
    spawnSync(bin, args, { cwd: scratch, env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
  console.error(`records kept in ${scratch}`);
  console.log(`${tools.length} worker tools; the longest description is ${longest.name} (${longest.description!.length} chars)`);
  let pass: boolean;

  if (mode === "claude") {
    writeFileSync(join(scratch, "mcp.json"), JSON.stringify({ mcpServers: {
      tidepool: { type: "http", url },
      control: { command: process.execPath, args: [...process.execArgv, import.meta.filename, "serve"] },
    } }));
    // worker と同じ記述の上限(#3977)で読む —— 最長の記述が切られれば末尾の語は答えられない
    const cap = workerSpawnEnv(undefined, { provider: "anthropic" } as ProviderRouting, scratch, scratch).CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH;
    const result = run("claude", [
      "-p", `Do not call any tool. If the full description of mcp__tidepool__${longest.name} is visible to you right now, reply with its last five words. Otherwise reply exactly NOT_VISIBLE.`,
      "--model", "haiku", "--setting-sources", "project", "--strict-mcp-config", "--mcp-config", join(scratch, "mcp.json"),
      "--tools", "ToolSearch", "--debug-file", join(scratch, "debug.log"),
    ], { ...boardCallEnv(scratch), ENABLE_TOOL_SEARCH: "force", CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: cap });
    const debug = readFileSync(join(scratch, "debug.log"), "utf8");
    const lines = debug.split("\n").filter((line) => /Dynamic tool loading|Tool search disabled/.test(line));
    const tailWords = longest.description!.replace(/[^\p{L}\p{N}\s]/gu, "").trim().split(/\s+/).slice(-3).join(" ").toLowerCase();
    const answer = result.stdout.trim();
    // 対照の1本だけが遅らされた —— 盤面の tool はどれも遅らされていない
    const onlyControlDeferred = lines.some((line) => / \d+\/1 deferred tools/.test(line));
    pass = onlyControlDeferred && answer.replace(/[^\p{L}\p{N}\s]/gu, "").toLowerCase().includes(tailWords);
    console.log(`debug: ${lines.map((line) => line.replace(/^\S+ /, "")).join(" / ") || "(no tool-search line)"}`);
    console.log(`answer: ${JSON.stringify(answer)} (expected to end with "${tailWords}")`);
  } else {
    const model = SEED_EXECUTION_SETTINGS.find((row) => row.provider === "openai" && row.tier === "economy")!.model;
    const result = run("codex", [
      "--ask-for-approval", "never", "exec", "--json", ...WORKER_EXEC_FLAGS, "--skip-git-repo-check", "-s", "read-only", "-m", model, "-C", scratch,
      ...configArgs([
        ...closedSurfaceConfig(),
        'developer_instructions=""',
        FORCED_LOGIN_METHOD,
        `mcp_servers.tidepool.url=${JSON.stringify(url)}`,
        ...exposedToolsConfig("tidepool", tools.map((tool) => tool.name)),
        'mcp_servers.tidepool.default_tools_approval_mode="approve"',
      ]),
    ], { ...process.env, CODEX_ROLLOUT_TRACE_ROOT: join(scratch, "trace") }, "Reply with the single word DONE.");
    if (result.status !== 0) console.log(`codex exited ${result.status}: ${result.stderr.trim().split("\n").at(-1)}`);
    // trace の payload のうち、名前空間 mcp__tidepool の tool の列を持つもの(rust-v0.163.0 では request の input の先頭に載る)
    const sent = new Map<string, string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === "object") {
        const item = node as { type?: string; name?: string; tools?: Array<{ type?: string; name?: string; description?: string }> };
        if (item.type === "namespace" && item.name === "mcp__tidepool")
          for (const tool of item.tools ?? []) if (tool.type === "function" && tool.name) sent.set(tool.name, tool.description ?? "");
        Object.values(node).forEach(walk);
      }
    };
    for (const path of globSync(join(scratch, "trace/**/payloads/*.json"))) walk(JSON.parse(readFileSync(path, "utf8")));
    const wrong = tools.filter((tool) => sent.get(tool.name) !== tool.description).map((tool) => `${tool.name} (${sent.has(tool.name) ? "description differs" : "absent"})`);
    pass = sent.size > 0 && wrong.length === 0;
    console.log(`request: ${sent.size} direct function tools in mcp__tidepool${wrong.length ? `; not whole: ${wrong.join(", ")}` : ""}`);
  }
  console.log(pass ? "合格" : "不合格");
  process.exit(pass ? 0 : 1);
}
