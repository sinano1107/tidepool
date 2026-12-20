import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ClaudeCodeWorker } from "../src/claude-worker.js";
import { openDb } from "../src/db.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { listEvents } from "../src/events.js";
import { HOURLY, startScheduler } from "../src/scheduler.js";
import { startServer, type TidepoolServer } from "../src/server.js";
import { implicitTaskExecutionCandidates } from "../src/server-options.js";
import { Slot } from "../src/slot.js";
import { registerTask } from "../src/tasks.js";
import { TranscriptStore } from "../src/transcript-store.js";
import type { WorkerAdapter } from "../src/worker.js";
import {
  FakeClock,
  FakeContainerRuntime,
  FakeWorkerArea,
  fakeContainers,
  noRetrospectiveCalls,
  noSkillPings,
  pinnedCliVersions,
  recordingSpawn,
  ScriptedWorker,
  withHealthyUsage,
} from "./fakes.js";
import { api, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeWorkspace, TEST_CREDENTIAL } from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let server: TidepoolServer | undefined;

afterEach(async () => {
  await server?.stop();
  server = undefined;
});

it("assignee 未指定の review を pickup すると、pickup と spawn の両イベントが Auditor に帰属する(issue #223)", async () => {
  const workspace = await makeWorkspace("review-pickup-attribution");
  const registryDir = await makeRegistry({
    "agents/tako.md": `---
description: Default agent
version: 1.0.0
authority: standard
provider: anthropic
skills:
  - "*"
---
You are Tako.
`,
    "agents/fugu.md": `---
description: Independent auditor
version: 1.0.0
authority: standard
provider: anthropic
skills:
  - "*"
---
You are Fugu.
`,
    "workspaces.yaml": `tidepool:\n  path: ${workspace.path}\n`,
  });
  const boardDir = await tempDir("tidepool-review-attribution-");
  const logDir = await tempDir("tidepool-worker-logs-");
  const clock = new FakeClock();

  const boardDb = openDb(join(boardDir, "board.sqlite"));
  const proc = recordingSpawn();
  onTestFinished(proc.removeClaudeTaskTempsAndConfigDirs); // task temp と config dir の後始末(ADR 0257 / ADR 0354 決定1)
  server = await startServer({
    db: boardDb,
    taskExecutionCandidates: implicitTaskExecutionCandidates(boardDb),
    port: 0,
    mcpPort: 0,
    credential: TEST_CREDENTIAL,
    clock,
    auditorName: "fugu",
    // ADR 0356 決定2: adapter は盤面が pickup で開いた task の checkout で走る —— 盤面がその名前の場所を準備する
    workspace: { name: "tidepool", path: workspace.path },
    workspacesDir: join(boardDir, "workspaces"),
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    workerArea: new FakeWorkerArea(),
    transcripts: new TranscriptStore(logDir),
    // 家を通らない盤面 —— 在らない置き場は復旧が読み飛ばす
    codexHomesDir: "/nonexistent/codex-homes",
    checkHarnessCliVersion: pinnedCliVersions,
    worker: ({ db, containers, boardCall }): WorkerAdapter => {
      const worker = new ClaudeCodeWorker({
        db,
        clock,
        registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
        agent: "tako",
        auditorName: "fugu",
        workspace: "tidepool",
        mcpUrl: "http://127.0.0.1:1/mcp",
        logDir,
        transcripts: new TranscriptStore(logDir),
        containers,
        boardCall,
        ...noSkillPings,
      });
      return withHealthyUsage(worker, clock);
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const review = (
    await api(baseUrl, "POST", "/api/tasks", {
      type: "review",
      title: "independent review",
      purpose: "audit independently",
      completion_criteria: "record findings",
    })
  ).json;

  await clock.advance(HOUR);

  const events = (await api(baseUrl, "GET", `/api/tasks/${review.id}/events`)).json;
  expect(
    events
      .filter((event: any) => ["task_picked_up", "worker_spawned"].includes(event.kind))
      .map((event: any) => ({ kind: event.kind, actor_id: event.actor_id })),
  ).toEqual([
    { kind: "task_picked_up", actor_id: "fugu" },
    { kind: "worker_spawned", actor_id: "fugu" },
  ]);
});

it("startScheduler を直接構築しても、省略された Auditor は既定ポインタへ解決される(issue #223)", async () => {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const worker = new ScriptedWorker(clock);
  const scheduler = startScheduler({
    retrospectiveCalls: noRetrospectiveCalls,
    converge: async () => [],
    db,
    clock,
    slot: new Slot(),
    worker,
    containers: fakeContainers(),
    onSpawnFailed: () => {},
    onRecordContainerFailed: () => {},
    onPickupStopped: () => {},
    onInstructionStop: () => {},
    taskExecutionCandidates: implicitTaskExecutionCandidates(db),
  });
  const review = registerTask(
    db,
    {
      type: "review",
      title: "review with the implicit Auditor",
      purpose: "preserve attribution outside the server composition root",
      completion_criteria: "pickup is attributed to the default Auditor pointer",
    },
    clock.now(),
    ...HUMAN_WEBUI,
  );

  await clock.advance(HOURLY);

  const pickedUp = listEvents(db, review.id).find((event) => event.kind === "task_picked_up");
  scheduler.stop();
  db.close();
  expect(pickedUp?.actor_id).toBe(DEFAULT_AUDITOR_NAME);
});
