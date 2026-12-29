import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { UnhideableTaskSettingsError } from "../src/harness-containment.js";
import type { ProxiedEndpoint } from "../src/proxied-mcp.js";
import { workspaceContainmentValue } from "../src/quarantine.js";
import type { CheckAnswer, SessionPickup } from "../src/worker-session.js";
import { UnknownWorkspaceError } from "../src/workspace.js";
import { FakeContainerRuntime, healthyOpenai, recordingSpawn, ScriptedHarness } from "./fakes.js";
import {
  api,
  type BootOptions,
  bootTidepool,
  executionSetting,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  makeWorkspace,
  mcpClient,
  questions,
  queueWork,
  type Tidepool,
  unhandledRejectionsDuring,
  WORK_COMPLETION,
  workerSessions,
} from "./harness.js";
import { breakRegistry, makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

/** worker session の手順の並び(ADR 0544 決定1)を、台本どおりに答える偽の Harness と偽の容器で、盤面の上で言う。記録と片付けは本物である。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const MIN = 60 * 1000;
const WATCHDOG = { timeLimits: { work: 90 * MIN }, grace: 30 * MIN, reclaimTimeout: 5 * MIN };

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

async function boot(options: Pick<BootOptions, "taskExecutionCandidates"> & { defaultWorkspace?: string; registryBroken?: boolean; blender?: ProxiedEndpoint } = {}) {
  const workspace = await makeWorkspace("sandbox");
  const registryDir = await makeRegistry({
    "workspaces.yaml": `sandbox:\n  path: ${JSON.stringify(workspace.path)}\n`,
    ...(options.blender && {
      "proxied-servers/blender.yaml": "operator: self\ntools:\n  render: read\n",
      "agents/deckhand.md": "---\nversion: 1\nauthority: standard\nprovider: anthropic\nskills: []\ndescription: d\nmcp:\n  blender:\n    - render\n---\np\n",
    }),
  });
  if (options.registryBroken) breakRegistry(registryDir);
  const proc = recordingSpawn();
  const harnesses = {} as Record<"claude" | "codex", ScriptedHarness>;
  const board = await bootTidepool({
    workspace,
    watchdog: WATCHDOG,
    openaiUsage: healthyOpenai,
    taskExecutionCandidates: options.taskExecutionCandidates,
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    workerAdapter: (deps) => {
      harnesses.claude = new ScriptedHarness("claude-code", deps.clock);
      harnesses.codex = new ScriptedHarness("codex", deps.clock);
      return workerSessions(
        { ...deps, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME }, agent: "deckhand", workspace: options.defaultWorkspace ?? "sandbox", workspacesDir: join(workspace.path, "..", "workspaces"), proxiedEndpoints: (): Record<string, ProxiedEndpoint> => (options.blender ? { blender: options.blender } : {}) },
        { "claude-code": harnesses.claude, codex: harnesses.codex },
      );
    },
  });
  t = board;
  const events = async (id: string): Promise<any[]> => (await api(board.baseUrl, "GET", `/api/tasks/${id}/events`)).json;
  return {
    t: board,
    proc,
    registryDir,
    ...harnesses,
    kinds: async (id: string) => (await events(id)).map((event) => event.kind),
    event: async (id: string, kind: string) => (await events(id)).filter((event) => event.kind === kind),
    status: async (id: string) => (await api(board.baseUrl, "GET", `/api/tasks/${id}`)).json.status,
    /** pickup から、枠が空くまで。 */
    released: () => vi.waitFor(async () => expect((await api(board.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT }),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** 繋がるが答えない代理 MCP の上流。`waiting` は来た要求で、盤面が待つのをやめると `closed` になる。 */
async function silentUpstream() {
  const waiting: ServerResponse[] = [];
  const server = createServer((_req, res) => void waiting.push(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, waiting };
}

it("pickup から片付けまでが通り、Harness の答えを載せた worker_spawned と worker_exited が残って、枠と一時 dir が空く", async () => {
  const { t, proc, claude, event, status, released } = await boot();
  const task = queueWork(t, "runs to the end");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  const [spawned] = await event(task.id, "worker_spawned");
  expect(spawned).toMatchObject({ actor_id: "deckhand", payload: { harness: "claude-code", cli_version: "scripted 1.0", provider: "anthropic" } });
  expect(proc.calls[0]).toMatchObject({ command: "/opt/scripted", args: [String(spawned.id)], cwd: claude.checked[0]!.place.path });
  expect(proc.processes[0]!.stdin.read()?.toString()).toContain("runs to the end");
  expect(claude.leftDirs(task.id)).toHaveLength(1);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  } finally {
    await client.close();
  }
  proc.emitExit(0, null);
  await released();

  const exits = await event(task.id, "worker_exited");
  expect(exits.map((exit) => exit.payload)).toEqual([expect.objectContaining({ exit_code: 0, turn_ran: true, output_closed: true, worker_spawned_event_id: spawned.id })]);
  expect(await status(task.id)).toBe("done");
  expect(claude.leftDirs(task.id)).toEqual([]);
});

it("盤面が選んだ実行設定の Provider の正準 Harness だけに、その設定のまま聞く(ADR 0098 / ADR 0110 決定3)", async () => {
  // 温存中の anthropic を避けて openai が選ばれた、の形
  const setting = executionSetting("openai", "gpt-6-astra");
  const { t, proc, claude, codex, event } = await boot({ taskExecutionCandidates: () => [setting] });
  const task = queueWork(t, "goes to codex");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  expect(claude.checked).toEqual([]);
  expect(codex.checked.map((pickup) => pickup.setting)).toEqual([setting]);
  expect((await event(task.id, "worker_spawned"))[0].payload).toMatchObject({ harness: "codex", provider: "openai", model: "gpt-6-astra" });
});

it("時間制限の畳み込み停止は、走っている session の root に Harness の合図で届く", async () => {
  const { t, proc } = await boot();
  queueWork(t, "runs too long");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1));

  await t.clock.advance(WATCHDOG.timeLimits.work);

  expect(proc.killed).toEqual(["SIGINT"]);
});

describe("起動しない失敗(ADR 0544 決定3)", () => {
  /** 同じ tree を読む限り通らない失敗の question は、retry を出さない(ADR 0360 決定3 / ADR 0379 決定3)。 */
  const abandonOnly = { options: ["abandon"], recommendation: "abandon" };
  const eitherAnswer = { options: ["retry", "abandon"] };

  it.each<[string, (harness: ScriptedHarness) => void, object, string]>([
    ["検査の同期の部分が投げた、task の失敗", (harness) => { harness.answer = () => { throw new UnhideableTaskSettingsError("the tree cannot be hidden"); }; }, abandonOnly, "the tree cannot be hidden"],
    ["検査の答えが言う、task の失敗", (harness) => { harness.answer = async () => ({ cannotRun: { error_code: null, message: "the skills cannot be hidden", kind: "unhideable-task-skills" } }); }, abandonOnly, "the skills cannot be hidden"],
    ["検査の同期の部分が投げた、型の無い失敗", (harness) => { harness.answer = () => { throw new Error("check blew up"); }; }, eitherAnswer, "check blew up"],
    ["待った後に落ちた検査", (harness) => { harness.answer = async () => { throw new Error("check blew up later"); }; }, eitherAnswer, "check blew up later"],
    ["起動の形を組む手の失敗", (harness) => { harness.answer = async (pickup) => ({ run: { ...harness.session(pickup), launchForm: () => { throw new Error("no launch form"); } } }); }, eitherAnswer, "no launch form"],
  ])("%s は、spawn_failed 1つと failure question 1枚になり、process も一時 dir も残さない", async (_name, script, item, message) => {
    const { t, proc, claude, event, status, released } = await boot();
    script(claude);
    const task = queueWork(t, "never runs");
    await t.clock.advance(HOUR);
    await vi.waitFor(async () => expect(await questions(t)).toHaveLength(1));
    await released();

    const [question] = await questions(t);
    expect(question.title).toBe("worker never started for task: never runs");
    expect(question.question_items[0]).toMatchObject(item);
    expect((await event(task.id, "spawn_failed")).map((failed) => failed.payload)).toEqual([{ kind: "spawn_failed", error_code: null, message }]);
    expect(await status(task.id)).toBe("blocked");
    expect(proc.calls).toEqual([]);
    expect(claude.checked).toHaveLength(1);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("検査の途中で registry が読めなくなれば、開くのは registry の止まり1枚だけで、task は失敗にならず todo へ戻る(ADR 0444 決定3)", async () => {
    const { t, proc, claude, registryDir, event, kinds, status, released } = await boot();
    claude.answer = async (pickup) => {
      breakRegistry(registryDir);
      pickup.resolveCurrent("sandbox");
      throw new Error("unreachable");
    };
    const task = queueWork(t, "loses the registry");
    await t.clock.advance(HOUR);
    await vi.waitFor(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));
    await released();

    expect((await questions(t)).map((question) => question.question_quarantine_kind)).toEqual(["registryUnreadable"]);
    expect(await kinds(task.id)).not.toContain("spawn_failed");
    expect(await status(task.id)).toBe("todo");
    expect(proc.calls).toEqual([]);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });
});

describe("起動前の検査が見つけた、壊れている資源", () => {
  const plain = (quarantine: "containment" | "workerMcpReachability" | "providerAuth", value: string | null) => (): CheckAnswer => ({ stop: { quarantine, value, reason: "it is broken" } });

  it.each<[string, (pickup: SessionPickup) => CheckAnswer, string | null]>([
    ["workspace", () => ({ stop: { workspace: "sandbox", error: new Error("it is broken") } }), "sandbox"],
    ["workspaceContainment", ({ place }) => ({ stop: { pair: place.namedPlace, reason: "it is broken" } }), workspaceContainmentValue("claude-code", "sandbox")],
    ["skillInjection", () => ({ stop: { missingSkills: { inject: ["sextant"], unlock: [] } } }), JSON.stringify(["deckhand", "sandbox"])],
    ["containment", plain("containment", null), null],
    ["workerMcpReachability", plain("workerMcpReachability", "claude-code"), "claude-code"],
    ["providerAuth", plain("providerAuth", "anthropic"), "anthropic"],
  ])("%s は、その資源の Quarantine の question 1枚になり、task は失敗にならず todo へ戻る(ADR 0274)", async (kind, answer, value) => {
    const { t, proc, claude, event, kinds, status, released } = await boot();
    claude.answer = async (pickup) => answer(pickup);
    const task = queueWork(t, "meets a broken resource");
    await t.clock.advance(HOUR);
    await vi.waitFor(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));
    await released();

    expect((await event(task.id, "pickup_stopped"))[0].payload).toMatchObject({ quarantine: kind, value });
    expect((await questions(t)).map((question) => [question.question_quarantine_kind, question.question_quarantine_value])).toEqual([[kind, value]]);
    expect(await kinds(task.id)).not.toContain("spawn_failed");
    expect(await status(task.id)).toBe("todo");
    expect(proc.calls).toEqual([]);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("引けない workspace の停止は、登録の手が書く文のまま —— 盤面が基準を持つ名前なら、最初の撮りが止まることも言う(ADR 0373 決定13)", async () => {
    const { t, claude, registryDir, event } = await boot();
    claude.answer = async () => ({ stop: { workspace: "sandbox", error: new UnknownWorkspaceError("sandbox", { dir: registryDir, mode: "purely-local" }) } });
    const task = queueWork(t, "loses its workspace");
    await t.clock.advance(HOUR);
    await vi.waitFor(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));

    expect((await event(task.id, "pickup_stopped"))[0].payload.reason).toContain('The board holds a baseline for "sandbox"');
  });

  it("検査の同期の部分が答えた停止も同じ", async () => {
    const { t, proc, claude, event, status, released } = await boot();
    claude.answer = () => ({ stop: { workspace: "sandbox", error: new Error("it is broken") } });
    const task = queueWork(t, "meets a broken resource");
    await t.clock.advance(HOUR);
    await released();

    expect((await event(task.id, "pickup_stopped"))[0].payload).toEqual({ kind: "pickup_stopped", quarantine: "workspace", value: "sandbox", reason: "it is broken" });
    expect(await status(task.id)).toBe("todo");
    expect(proc.calls).toEqual([]);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it.each<[string, (answer: Extract<CheckAnswer, { stop: unknown }>) => ReturnType<ScriptedHarness["check"]>]>([
    ["同期の部分", (answer) => answer],
    ["待った後", async (answer) => answer],
  ])("%sの答えの原因が区画の尽きたことなら、答えの資源でなく取り分の停止になる(ADR 0477 決定6)", async (_name, give) => {
    const { t, claude, event, status, released } = await boot();
    claude.answer = () => {
      t.area.exhaust("disk");
      return give({ stop: { workspace: "sandbox", error: new Error("could not write") }, cause: new Error("could not write") });
    };
    const task = queueWork(t, "runs out of the area");
    await t.clock.advance(HOUR);
    await vi.waitFor(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));
    await released();

    expect((await questions(t)).map((question) => question.question_quarantine_kind)).toEqual(["workerAllotment"]);
    expect(await status(task.id)).toBe("todo");
    expect(claude.leftDirs(task.id)).toEqual([]);
  });
});

it.each<[string, (pickup: SessionPickup, harness: ScriptedHarness) => CheckAnswer]>([
  ["走らせてよいと答えても", (pickup, harness) => ({ run: harness.session(pickup) })],
  ["壊れている資源を答えても", () => ({ stop: { workspace: "sandbox", error: new Error("it is broken") } })],
  ["走らせられないと答えても", () => ({ cannotRun: { error_code: null, message: "it cannot run" } })],
  ["投げても", () => { throw new Error("the check failed after the stop"); }],
])("検査を待つ間に人間が止めた task は、検査がその後%s、記録も process も一時 dir も増やさない(#1973)", async (_name, answer) => {
  const { t, proc, claude, kinds, released } = await boot();
  let finish!: () => void;
  claude.answer = async (pickup) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return answer(pickup, claude);
  };
  const task = queueWork(t, "stopped while checked");
  await t.clock.advance(HOUR);
  expect(claude.leftDirs(task.id)).toHaveLength(1);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
  await t.clock.advance(WATCHDOG.grace);
  await released();
  const before = await kinds(task.id);

  finish();
  await settle();

  expect(await kinds(task.id)).toEqual(before);
  for (const kind of ["worker_spawned", "spawn_failed", "pickup_stopped"]) expect(before).not.toContain(kind);
  expect((await questions(t)).map((question) => question.title)).toEqual(["stopped by human: stopped while checked"]);
  expect(proc.calls).toEqual([]);
  expect(claude.leftDirs(task.id)).toEqual([]);
});

describe("答えない代理 MCP の上流", () => {
  it.each<[string, CheckAnswer, string]>([
    ["走らせられない", { cannotRun: { error_code: null, message: "it cannot run" } }, "worker never started for task: never runs"],
    ["壊れている資源", { stop: { quarantine: "containment", value: null, reason: "it is broken" } }, "containment"],
  ])("%sという検査の答えは、上流の tools/list を待たずに question になり、枠と一時 dir が空く", async (_name, answer, asked) => {
    const upstream = await silentUpstream();
    const { t, claude, released } = await boot({ blender: { url: upstream.url } });
    claude.answer = async () => {
      await vi.waitFor(() => expect(upstream.waiting).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
      return answer;
    };
    const task = queueWork(t, "never runs");
    await t.clock.advance(HOUR);

    await vi.waitFor(async () => expect((await questions(t)).map((question) => question.question_quarantine_kind ?? question.title)).toEqual([asked]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
    await released();
    expect(upstream.waiting[0]!.closed).toBe(false);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("待たれないまま落ちた tools/list の読みは、unhandled にならない", async () => {
    const { t, claude } = await boot({ blender: { get url(): string { throw new TypeError("a bug in the read"); } } });
    claude.answer = async () => {
      await settle();
      return { cannotRun: { error_code: null, message: "it cannot run" } };
    };
    queueWork(t, "never runs");

    const unhandled = await unhandledRejectionsDuring(async () => {
      await t.clock.advance(HOUR);
      await vi.waitFor(async () => expect(await questions(t)).toHaveLength(1));
    });

    expect(unhandled).toEqual([]);
  });

  it("上流の tools/list だけを待つ間に人間が止めた task は、記録も process も一時 dir も増やさない(#1973)", async () => {
    const upstream = await silentUpstream();
    const { t, proc, claude, kinds, released } = await boot({ blender: { url: upstream.url } });
    const task = queueWork(t, "stopped while listed");
    await t.clock.advance(HOUR);
    await vi.waitFor(() => expect(upstream.waiting).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
    expect(claude.leftDirs(task.id)).toHaveLength(1);
    expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
    await t.clock.advance(WATCHDOG.grace);
    await released();
    const before = await kinds(task.id);

    upstream.waiting[0]!.writeHead(500).end();
    await vi.waitFor(() => expect(claude.leftDirs(task.id)).toEqual([]));

    expect(await kinds(task.id)).toEqual(before);
    for (const kind of ["worker_spawned", "spawn_failed", "pickup_stopped"]) expect(before).not.toContain(kind);
    expect(proc.calls).toEqual([]);
  });
});

describe("起動時の既定の検査", () => {
  it("既定の workspace が解決できない盤面は、その名前を言って起動を断る", async () => {
    await expect(boot({ defaultWorkspace: "no-such-workspace" })).rejects.toThrow(/unknown workspace.*no-such-workspace/);
  });

  it("registry が読めないだけなら騒いで起動し、registry の止まりが1枚立つ(ADR 0052 決定4)", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => said.mockRestore());

    const { t } = await boot({ registryBroken: true });

    expect((await questions(t)).map((question) => question.question_quarantine_kind)).toEqual(["registryUnreadable"]);
    expect(said.mock.calls.flat().join("\n")).toContain("the worker's defaults could not be checked at startup; the board is starting anyway");
  });
});
