import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { createBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { CODEX_CLI_VERSION } from "../src/codex-worker.js";
import { openDb } from "../src/db.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { loadRegistry } from "../src/registry.js";
import { LoggingWorker } from "../src/server-options.js";
import { pickupTask, registerTask } from "../src/tasks.js";
import { TranscriptStore } from "../src/transcript-store.js";
import type { WorkerAdapter } from "../src/worker.js";
import { homeWorkerArea, workerArea } from "../src/worker-area.js";
import { closedCodexSkillsCall, containerHarness, FakeClock, FakeWorkerArea, noSkillPings, passthroughContainers, recordingSpawn, ScriptedHarness, ScriptedWorker } from "./fakes.js";
import { claudeWorker, codexWorker, codexWritableRoots, recordCheckoutAtWorkspace, sessionId, within, workerSessions } from "./harness.js";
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
}

workerAdapterContract("ScriptedWorker", async () => new ScriptedWorker(new FakeClock()));

workerAdapterContract("LoggingWorker", async () => new LoggingWorker());

it.each<[string, () => WorkerAdapter]>([
  ["ScriptedWorker", () => new ScriptedWorker(new FakeClock())],
  ["LoggingWorker", () => new LoggingWorker()],
])("%s: 使用量の観測は text か、観測できなければ null を返す(fail-closed)", async (_name, build) => {
  const usage = await build().checkUsage();
  expect(usage === null || typeof usage === "string").toBe(true);
});

// 実 adapter 2つの worker の口は、どちらもこの module である(ADR 0544 決定1)
workerAdapterContract("WorkerSessions", async () => {
  const clock = new FakeClock();
  return workerSessions(
    {
      db: openDb(":memory:"),
      clock,
      registry: { dir: await makeRegistry(), mode: "purely-local", homeId: TEST_BOARD_HOME },
      agent: "deckhand",
      workspace: "tidepool",
      transcripts: new TranscriptStore(await tempDir("tidepool-contract-logs-")),
      containers: passthroughContainers(),
    },
    () => ({ "claude-code": new ScriptedHarness("claude-code", clock), codex: new ScriptedHarness("codex", clock) }),
  );
});

/** 記録された spawn を持つ、session を1つ起こせる adapter。 */
async function spawnable(name: "ClaudeCodeWorker" | "CodexWorker", provider: "anthropic" | "openai") {
  const checkout = await tempDir("tidepool-contract-checkout-");
  const registry = {
    dir: await makeRegistry({
      "agents/deckhand.md": `---\ndescription: d\nversion: 1.0.0\nauthority: standard\nprovider: ${provider}\nskills: []\n---\nYou are a worker.`,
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
  const common = { db, clock: new FakeClock(), registry, agent: "deckhand", workspace: "tidepool", mcpUrl: "http://127.0.0.1:4589/mcp", transcripts: new TranscriptStore(logDir), containers };
  const worker =
    name === "ClaudeCodeWorker"
      ? claudeWorker({ ...common, logDir, boardCall, ...noSkillPings })
      : codexWorker({ ...common, codexHome, codexHomesDir, cliVersion: CODEX_CLI_VERSION, executable: "/opt/tidepool/bin/codex", boardCall: closedCodexSkillsCall() });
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
      : codexWritableRoots(args.find((arg) => arg.includes(".filesystem="))!);
  expect(writable).toContain(env.TMPDIR);
  for (const place of [places.dbPath, places.logDir, places.apiTokenFile]) {
    expect(writable.filter((root) => within(root, place) || within(place, root))).toEqual([]);
  }
});
