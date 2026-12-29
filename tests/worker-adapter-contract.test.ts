import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join, relative } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import express from "express";
import { expect, it, onTestFinished, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { createBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { ClaudeCodeWorker } from "../src/claude-worker.js";
import { CODEX_CLI_VERSION, CodexWorker } from "../src/codex-worker.js";
import { openDb } from "../src/db.js";
import { pickupSpawn } from "../src/events.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import type { PtyFn } from "../src/process-container.js";
import type { ProxiedEndpoint } from "../src/proxied-mcp.js";
import { loadRegistry } from "../src/registry.js";
import { LoggingWorker } from "../src/server-options.js";
import { createStatelessMcpRouter } from "../src/stateless-mcp.js";
import { pickupTask, registerTask } from "../src/tasks.js";
import { TranscriptStore } from "../src/transcript-store.js";
import type { WorkerAdapter } from "../src/worker.js";
import { homeWorkerArea, workerArea } from "../src/worker-area.js";
import { closedCodexSkillsCall, containerHarness, FakeClock, FakeWorkerArea, noSkillPings, passthroughContainers, recordingSpawn, ScriptedWorker } from "./fakes.js";
import { recordCheckoutAtWorkspace, sessionId } from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

/** 公開 contract の共通テスト(ADR 0099 決定1)。**adapter が持つ終了の語彙は
 *  畳み込み停止だけ**であり、raw signal 名は seam に一度も現れない — 合図の選択は
 *  Harness の性質なので実装の中に沈む。ここで測るのはその形が全 adapter で同じ
 *  であることであり、fake だけで閉じる(ADR 0027: 実 CLI は起こさない)。 */
function workerAdapterContract(name: string, build: () => Promise<WorkerAdapter>): void {
  it(`${name}: 既定エージェント名を名乗る`, async () => {
    const worker = await build();
    expect(worker.id.length).toBeGreaterThan(0);
  });

  it(`${name}: 知らない / 既に終わった task への畳み込み停止は no-op`, async () => {
    const worker = await build();
    expect(() => worker.gracefulStop("no-such-task")).not.toThrow();
  });

  it(`${name}: 使用量の観測は text か、観測できなければ null を返す(fail-closed)`, async () => {
    const worker = await build();
    const usage = await worker.checkUsage();
    expect(usage === null || typeof usage === "string").toBe(true);
  });
}

/** 実 PTY を起こさずに「観測できなかった」を返す(ADR 0028 の fail-closed)。 */
const deadPty: PtyFn = () => ({
  onData: () => {},
  write: () => {},
  kill: () => {},
  onExit: (listener) => setTimeout(listener, 0),
});

workerAdapterContract("ScriptedWorker", async () => new ScriptedWorker(new FakeClock()));

workerAdapterContract("LoggingWorker", async () => new LoggingWorker());

workerAdapterContract("ClaudeCodeWorker", async () => {
  const registryDir = await makeRegistry();
  const logDir = await tempDir("tidepool-contract-logs-");
  return new ClaudeCodeWorker({
    db: openDb(":memory:"),
    clock: new FakeClock(),
    registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
    agent: "deckhand",
    workspace: "tidepool",
    mcpUrl: "http://127.0.0.1:4589/mcp",
    logDir,
    transcripts: new TranscriptStore(logDir),
    pty: deadPty,
    ...containerHarness(passthroughContainers()),
  });
});

workerAdapterContract("CodexWorker", async () => {
  const registryDir = await makeRegistry();
  const codexHome = await tempDir("tidepool-contract-codex-home-");
  const codexHomesDir = await tempDir("tidepool-contract-codex-homes-");
  const logDir = await tempDir("tidepool-contract-codex-logs-");
  return new CodexWorker({
    db: openDb(":memory:"),
    clock: new FakeClock(),
    registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
    agent: "deckhand",
    workspace: "tidepool",
    mcpUrl: "http://127.0.0.1:4589/mcp",
    transcripts: new TranscriptStore(logDir),
    codexHome,
    codexHomesDir,
    cliVersion: CODEX_CLI_VERSION,
    executable: "/opt/tidepool/bin/codex",
    ...containerHarness(passthroughContainers()),
  });
});

/** 記録された spawn を持つ、session を1つ起こせる adapter。`mcp` は agent 定義に足す代理サーバの付与の行。 */
async function spawnable(name: "ClaudeCodeWorker" | "CodexWorker", provider: "anthropic" | "openai", { mcp = "", proxiedEndpoints }: { mcp?: string; proxiedEndpoints?: () => Record<string, ProxiedEndpoint> } = {}) {
  const checkout = await tempDir("tidepool-contract-checkout-");
  const registry = {
    dir: await makeRegistry({
      "agents/deckhand.md": `---\ndescription: d\nversion: 1.0.0\nauthority: standard\nprovider: ${provider}\nskills: []\n${mcp}---\nYou are a worker.`,
      "proxied-servers/blender.yaml": "operator: self\ntools:\n  render: read\n",
      "workspaces.yaml": `tidepool:\n  path: ${checkout}\n`,
    }),
    mode: "purely-local" as const,
    homeId: TEST_BOARD_HOME,
  };
  const boardHome = await tempDir("tidepool-contract-home-");
  const { identifier } = createBoardHome(boardHome);
  const places = resolveBoardPlaces({ TIDEPOOL_HOME: boardHome });
  mkdirSync(places.logDir);
  const { logDir, codexHome, codexHomesDir } = places;
  const db = openDb(":memory:");
  const registered = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, new Date(0), HUMAN_ACTOR_ID, "webui");
  const task = pickupTask(db, registered, "deckhand", new Date(0), { workspace: "tidepool", assignee: "deckhand" })!;
  recordCheckoutAtWorkspace(db, task, registry, "tidepool");
  const proc = recordingSpawn();
  onTestFinished(() => proc.emitExit(0, null));
  const area = homeWorkerArea(new FakeWorkerArea(), identifier);
  const { containers, boardCall } = containerHarness(passthroughContainers(proc.spawn, area));
  expect(containers.preflight()).toEqual({ available: true }); // 盤面と同じく、家の領域はここで出来る
  const common = { db, clock: new FakeClock(), registry, agent: "deckhand", workspace: "tidepool", mcpUrl: "http://127.0.0.1:4589/mcp", transcripts: new TranscriptStore(logDir), containers, proxiedEndpoints };
  const worker =
    name === "ClaudeCodeWorker"
      ? new ClaudeCodeWorker({ ...common, logDir, boardCall, ...noSkillPings })
      : new CodexWorker({ ...common, codexHome, codexHomesDir, cliVersion: CODEX_CLI_VERSION, executable: "/opt/tidepool/bin/codex", boardCall: closedCodexSkillsCall() });
  const setting = executionSettingsFor(db, loadRegistry(registry.dir, registry.mode).agents.deckhand!, task)[0]!;
  return { worker, task, db, setting, proc, containers, places };
}

/** ADR 0477 決定4: どの Harness でも、worker session が書く置き場は worker の区画の下に在り、ホストの一時置き場には何も作られない。 */
it.each([
  ["ClaudeCodeWorker", "anthropic"],
  ["CodexWorker", "openai"],
] as const)("%s: session が書く置き場は worker の区画の下に在り、ホストの一時置き場には作られない", async (name, provider) => {
  const { worker, task, db, setting, proc, containers } = await spawnable(name, provider);
  const hostTemp = await tempDir("tidepool-contract-host-temp-");
  vi.stubEnv("TMPDIR", hostTemp);
  onTestFinished(() => void vi.unstubAllEnvs());

  void worker.start(task, sessionId(db, task.id), setting);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  const { TMPDIR, CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME, XDG_STATE_HOME, npm_config_cache } = proc.calls[0]!.env;
  expect(dirname(TMPDIR!)).toBe(containers.areaPath);
  // Claude の CLI は sandbox の proxy の socket を task temp の直下に作る。unix socket の path は 107 文字までで、超えると sandbox が
  // 起動しない(「Failed to create bridge sockets」、2.1.337 の実測)。本番の区画の家の領域と、adapter が本当に付けた名前で数える
  const longestSocket = `claude-socks-${"0".repeat(16)}.sock`;
  expect(join(homeWorkerArea(workerArea([]), randomUUID()).path, basename(TMPDIR!), longestSocket).length).toBeLessThanOrEqual(107);
  if (provider === "anthropic") expect(dirname(CLAUDE_CONFIG_DIR!)).toBe(containers.areaPath);
  for (const place of [XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME, XDG_STATE_HOME, npm_config_cache]) expect(place!.startsWith(`${TMPDIR}/`)).toBe(true);
  // Codex の spawn ごとの HOME は worker が書けず、盤面の家に在る(ADR 0512 決定1)
  expect(readdirSync(hostTemp).filter((entry) => !entry.startsWith("tidepool-git-view-"))).toEqual([]);
});

/** ADR 0040 の線: worker の sandbox が書ける根は、盤面の家の db・worker logs・token の祖先でも中でもない。 */
it.each([
  ["ClaudeCodeWorker", "anthropic"],
  ["CodexWorker", "openai"],
] as const)("%s: work の sandbox の書ける範囲は、盤面の家の db・worker logs・token に届かない", async (name, provider) => {
  const { worker, task, db, setting, proc, places } = await spawnable(name, provider);

  void worker.start(task, sessionId(db, task.id), setting);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  const { args, env } = proc.calls[0]!;
  const writable: string[] =
    name === "ClaudeCodeWorker"
      ? JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")).sandbox.filesystem.allowWrite
      : [...args.find((arg) => arg.includes(".filesystem="))!.matchAll(/"(\/[^"]*)"="write"/g)].map(([, path]) => path!);
  expect(writable).toContain(env.TMPDIR);
  const within = (ancestor: string, path: string) => !relative(ancestor, path).startsWith("..");
  for (const place of [places.dbPath, places.logDir, places.apiTokenFile]) {
    expect(writable.filter((root) => within(root, place) || within(place, root))).toEqual([]);
  }
});

/** 代理サーバの上流の tools/list(ADR 0327 決定5)は、どの Harness でも spawn の記録に残る。列の中身と読めない上流は proxied-mcp-domain.test.ts が言う。 */
it.each([
  ["ClaudeCodeWorker", "anthropic"],
  ["CodexWorker", "openai"],
] as const)("%s: worker_spawned は代理サーバごとの上流の tools/list を持ち、付与の無い spawn では null", async (name, provider) => {
  const upstream = createServer(
    express().use(
      createStatelessMcpRouter(() => {
        const server = new McpServer({ name: "blender", version: "1" });
        server.registerTool("render", {}, () => ({ content: [] }));
        return server;
      }),
    ),
  );
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (upstream.closeAllConnections(), upstream.close()));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`;

  const spawnedWith = async (mcp: string) => {
    const { worker, task, db, setting, proc } = await spawnable(name, provider, { mcp, proxiedEndpoints: () => ({ blender: { url } }) });
    void worker.start(task, sessionId(db, task.id), setting);
    await vi.waitFor(() => expect(proc.calls).toHaveLength(1));
    return pickupSpawn(db, task.id)!.payload.proxied_tools;
  };
  expect(await spawnedWith("mcp:\n  blender:\n    - render\n")).toEqual({ blender: { tools: expect.stringContaining('"render"') } });
  expect(await spawnedWith("")).toBeNull();
});
