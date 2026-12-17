/** 盤面の worker の tool の記述が、呼ぶ前に全文で worker の model に届くかを、固定版の CLI で実測する(ADR 0467 決定5 / #4343)。
 *  版上げの門の1行で、CI では回さない(手順は docs/claude-cli-version-bump.md と docs/codex-cli-version-bump.md)。
 *
 *  - claude: 盤面の worker MCP と、印の無い tool を1本持つ対照の stdio MCP を並べ、`ToolSearch` を面に足して tool search を
 *    force する。debug log の遅らせた本数が対照の1本だけで、model が最長の記述の末尾の句(CLI の既定の切り位置より後ろにあり、
 *    ほかの記述に無い句)を答えれば合格。
 *  - codex: 盤面の種の openai 行のモデルごとに、worker と同じ閉じ方と盤面の MCP の面で `codex exec` を1回走らせ、
 *    `CODEX_ROLLOUT_TRACE_ROOT` に残る request の tool の列に、盤面の verb が名前空間の直接の function tool として、遅延の印なしに、
 *    `tools/list` と同じ記述の全文で載れば合格。
 *
 *  使い方: npx tsx scripts/tool-description-reach.ts <claude|codex> <worker MCP の URL(?task= 付き)>
 *  (`serve` は子として立つ対照の MCP の口で、人間は打たない) */
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { boardCallEnv, MCP_DESCRIPTION_LENGTH, MCP_DESCRIPTION_LENGTH_ENV } from "../src/claude-worker.js";
import { BOARD_MCP_SERVER, boardMcpConfig, closedSurfaceConfig, configArgs, FORCED_LOGIN_METHOD, mcpNamespace, WORKER_EXEC_FLAGS } from "../src/codex-worker.js";
import { SEED_EXECUTION_SETTINGS } from "../src/execution-setting.js";

/** 固定版 2.1.337 の CLI が、上限の env が無いときに記述を切る字数(binary の読み、#4036。2.1.286 は 2048)。 */
const CLI_DEFAULT_DESCRIPTION_CAP = 4096;
/** 句の照合は小文字の語の列で —— 記号と大小の違いで model の引用を外さない。 */
const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
const phrase = (list: string[]) => ` ${list.join(" ")} `;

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
  const scratch = mkdtempSync(join(tmpdir(), "tidepool-reach-"));
  const run = (bin: string, args: string[], env: NodeJS.ProcessEnv, input = "") =>
    spawnSync(bin, args, { cwd: scratch, env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
  console.error(`records kept in ${scratch}`);
  console.log(`${tools.length} worker tools`);
  let pass: boolean;

  if (mode === "claude") {
    const longest = tools.reduce((a, b) => ((b.description ?? "").length > (a.description ?? "").length ? b : a));
    const description = longest.description ?? "";
    // 末尾の句のうち最短で、既定の切り位置より後ろに収まり、記述の頭にもほかの記述にも無いもの —— 切られた記述からは答えられない
    const all = words(description);
    const others = tools.filter((tool) => tool !== longest).map((tool) => phrase(words(tool.description ?? "")));
    const head = phrase(words(description.slice(0, CLI_DEFAULT_DESCRIPTION_CAP)));
    const room = words(description.slice(CLI_DEFAULT_DESCRIPTION_CAP)).length - 1;
    const n = Array.from({ length: Math.max(room, 0) }, (_, i) => i + 1).find((size) => {
      const tail = phrase(all.slice(-size));
      return !head.includes(tail) && !others.some((other) => other.includes(tail));
    });
    if (n === undefined) {
      throw new Error(
        `the longest description (${longest.name}, ${description.length} chars) has no closing phrase after char ${CLI_DEFAULT_DESCRIPTION_CAP} ` +
          "that no other tool repeats, so this check cannot tell a cut description from a whole one; pass a routing meta-review's task id " +
          "(docs/claude-cli-version-bump.md step 5)",
      );
    }
    const expected = all.slice(-n).join(" ");
    console.log(`the longest description is ${longest.name} (${description.length} chars); check phrase: "${expected}"`);
    writeFileSync(join(scratch, "mcp.json"), JSON.stringify({ mcpServers: {
      [BOARD_MCP_SERVER]: { type: "http", url },
      control: { command: process.execPath, args: [...process.execArgv, import.meta.filename, "serve"] },
    } }));
    const result = run("claude", [
      "-p", `Do not call any tool. If the full description of mcp__${BOARD_MCP_SERVER}__${longest.name} is visible to you right now, reply with the last ${n} words of that description. Otherwise reply exactly NOT_VISIBLE.`,
      "--model", "haiku", "--setting-sources", "project", "--strict-mcp-config", "--mcp-config", join(scratch, "mcp.json"),
      "--tools", "ToolSearch", "--debug-file", join(scratch, "debug.log"),
    ], { ...boardCallEnv(scratch), ENABLE_TOOL_SEARCH: "force", [MCP_DESCRIPTION_LENGTH_ENV]: String(MCP_DESCRIPTION_LENGTH) });
    const lines = readFileSync(join(scratch, "debug.log"), "utf8").split("\n").filter((line) => /Dynamic tool loading|Tool search disabled/.test(line));
    const answer = result.stdout.trim();
    // 対照の1本だけが遅らされた —— 盤面の tool はどれも遅らされていない
    const onlyControlDeferred = lines.some((line) => / \d+\/1 deferred tools/.test(line));
    pass = onlyControlDeferred && phrase(words(answer)).includes(phrase(all.slice(-n)));
    console.log(`debug: ${lines.map((line) => line.replace(/^\S+ /, "")).join(" / ") || "(no tool-search line)"}`);
    console.log(`answer: ${JSON.stringify(answer)}`);
  } else {
    // 公開の形は model の metadata(tool_mode / supports_search_tool)で変わりうるので、canary と同じく openai 行ごとに測る
    const config = [...closedSurfaceConfig(), 'developer_instructions=""', FORCED_LOGIN_METHOD, ...boardMcpConfig(url, tools.map((tool) => tool.name))];
    pass = true;
    for (const { model } of SEED_EXECUTION_SETTINGS.filter((row) => row.provider === "openai")) {
      const trace = join(scratch, `trace-${model}`);
      const result = run("codex", [
        "--ask-for-approval", "never", "exec", "--json", ...WORKER_EXEC_FLAGS, "--skip-git-repo-check", "-s", "read-only", "-m", model, "-C", scratch,
        ...configArgs(config),
        // ADR 0510 決定2: 盤面の worker と同じく空の HOME。CODEX_HOME の既定は HOME から導かれるので先に解く
      ], { ...process.env, CODEX_HOME: process.env.CODEX_HOME ?? join(homedir(), ".codex"), HOME: mkdtempSync(join(scratch, "home-")), CODEX_ROLLOUT_TRACE_ROOT: trace }, "Reply with the single word DONE.");
      if (result.status !== 0) console.log(`${model}: codex exited ${result.status}: ${result.stderr.trim().split("\n").at(-1)}`);
      // 推論の request(input を持つ payload)の tool の列だけを読む —— 上の段の `tools` と、responses lite の `additional_tools` の
      // input(rust-v0.163.0 の実測)。0.174.0 は websocket の warmup が tool の列を運び、推論の request は previous_response_id で続く
      // (#4036 の実測)ので、warmup も読む。tool_search の出力に載った deferred の spec は数えない
      type Spec = { type?: string; name?: string; description?: string; defer_loading?: boolean; tools?: Spec[] };
      type Payload = { model?: unknown; parallel_tool_calls?: unknown; input?: Array<{ type?: string; tools?: Spec[] }>; tools?: Spec[] };
      const sent = new Map<string, Spec>();
      const outsideBoardNamespace = new Set<string>();
      for (const payload of tracePayloads(trace) as Iterable<Payload>) {
        if (!Array.isArray(payload.input)) continue;
        // ADR 0452 決定3・7 / ADR 0467 決定3 の前提の観測(門ではない): 推論の request の parallel_tool_calls と、盤面の名前空間の外の tool
        if (payload.model !== undefined) console.log(`${model}: request parallel_tool_calls=${JSON.stringify(payload.parallel_tool_calls)}`);
        const listed = [...(payload.tools ?? []), ...payload.input.filter((item) => item.type === "additional_tools").flatMap((item) => item.tools ?? [])];
        for (const spec of listed) if (!(spec.type === "namespace" && spec.name === mcpNamespace(BOARD_MCP_SERVER))) outsideBoardNamespace.add(`${spec.type}:${spec.name}`);
        for (const namespace of listed.filter((spec) => spec.type === "namespace" && spec.name === mcpNamespace(BOARD_MCP_SERVER)))
          for (const spec of namespace.tools ?? []) if (spec.name) sent.set(spec.name, { ...spec, defer_loading: spec.defer_loading || namespace.defer_loading });
      }
      const wrong = tools.flatMap((tool) => {
        const spec = sent.get(tool.name);
        if (spec === undefined) return [`${tool.name} (absent)`];
        if (spec.type !== "function") return [`${tool.name} (${spec.type}, not a function)`];
        if (spec.defer_loading === true) return [`${tool.name} (defer_loading)`];
        return spec.description === tool.description ? [] : [`${tool.name} (description differs)`];
      });
      console.log(`${model}: other tools in the request: ${[...outsideBoardNamespace].join(", ") || "none"}`);
      const ok = result.status === 0 && wrong.length === 0;
      pass &&= ok;
      console.log(`${model}: ${sent.size} tools in ${mcpNamespace(BOARD_MCP_SERVER)}${wrong.length ? `; not whole: ${wrong.join(", ")}` : ""} — ${ok ? "合格" : "不合格"}`);
    }
  }
  console.log(pass ? "合格" : "不合格");
  process.exit(pass ? 0 : 1);
}

/** trace の payload の全件(schema 3、#4036 の実測): `payloads/*.zst` は zstd の shard で、1件は id の長さ(u16 LE)・本文の長さ(u64 LE)・id・JSON の本文。 */
function* tracePayloads(trace: string): Generator<unknown> {
  for (const path of globSync(join(trace, "**/payloads/*.zst"))) {
    const shard = zstdDecompressSync(readFileSync(path));
    for (let at = 0; at < shard.length; ) {
      const idLength = shard.readUInt16LE(at);
      const length = Number(shard.readBigUInt64LE(at + 2));
      const start = at + 10 + idLength;
      yield JSON.parse(shard.subarray(start, start + length).toString("utf8"));
      at = start + length;
    }
  }
}
