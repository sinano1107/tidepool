import { existsSync, readdirSync } from "node:fs";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import express from "express";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AgentView } from "../src/agent-create.js";
import { UnhideableTaskSettingsError } from "../src/harness-containment.js";
import { invalidateMemoryEntry, recordKnowledge } from "../src/memory.js";
import { workspaceContainmentValue } from "../src/quarantine.js";
import { SANDBOX_STUB_PATHS } from "../src/sandbox.js";
import { createStatelessMcpRouter } from "../src/stateless-mcp.js";
import { registerTask } from "../src/tasks.js";
import type { CheckAnswer, HarnessSession, SessionPickup } from "../src/worker-session.js";
import { UnknownWorkspaceError } from "../src/workspace.js";
import { fixtureMemoryWrites } from "./declared.js";
import { checkAnswer, FakeBoardSandbox, FakeBoardSandboxes, FakeTranslationClient, openedCheck, type ScriptedCheck, type ScriptedHarness } from "./fakes.js";
import {
  api,
  BOARD_SANDBOX_VERBS,
  BROWSER_VERBS,
  bootScriptedHarnesses,
  callAsTask,
  checkoutOf,
  commitWork,
  executionSetting,
  failEventInsert,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeWorkspace,
  markPickedUp,
  mcpClient,
  PROGRAM_VERBS,
  questions,
  queueWork,
  rememberedNote,
  SCRIPTED_WATCHDOG,
  silenceErrors,
  startFirstMetaReviewViaWebui,
  type Tidepool,
  unhandledRejectionsDuring,
  until,
  WORK_COMPLETION,
} from "./harness.js";
import { breakRegistry, commitWorkspaceDeletion, makeRegistry, makeRemoteBackedRegistry, setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";

/** worker session の手順の並び(ADR 0544 決定1)を、台本どおりに答える偽の Harness と偽の容器で、盤面の上で言う。記録と片付けは本物である。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** `answer` が答える代理 MCP の上流の URL。 */
async function upstreamUrl(answer: RequestListener): Promise<string> {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/** 繋がるが答えない代理 MCP の上流。`waiting` は来た要求で、盤面が待つのをやめると `closed` になる。 */
async function silentUpstream() {
  const waiting: ServerResponse[] = [];
  return { url: await upstreamUrl((_req, res) => void waiting.push(res)), waiting };
}

it("pickup から片付けまでが通り、Harness の答えを載せた worker_spawned と worker_exited が残って、枠と一時 dir が空く", async () => {
  const { t, proc, claude, event, status, released } = await bootScriptedHarnesses();
  const task = queueWork(t, "runs to the end");
  await t.clock.advance(HOUR);
  await until(() => expect(proc.calls).toHaveLength(1));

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
  const { t, proc, claude, codex, event } = await bootScriptedHarnesses({ taskExecutionCandidates: () => [setting] });
  const task = queueWork(t, "goes to codex");
  await t.clock.advance(HOUR);
  await until(() => expect(proc.calls).toHaveLength(1));

  expect(claude.checked).toEqual([]);
  expect(codex.checked.map((pickup) => pickup.setting)).toEqual([setting]);
  expect((await event(task.id, "worker_spawned"))[0].payload).toMatchObject({ harness: "codex", provider: "openai", model: "gpt-6-astra" });
});

const agentMd = (name: string, version = "1.0.0", fields = "") =>
  `---\nversion: ${version}\nauthority: standard\nprovider: anthropic\nskills: []\ndescription: ${name} agent\n${fields}---\nYou are ${name}.\n`;

const PERMITTED = agentMd("deckhand", "1.0.0", "board_sandbox: true\n");

describe("盤面の sandbox の許可と、閉じているかの検査(ADR 0556 決定3・6)", () => {
  // stub は worker の最初のコマンドより前に在る必要がある(#5842 の実測)—— process が起きた時には checkout に在る
  it.each([
    ["work", "board_sandbox: true\n", BOARD_SANDBOX_VERBS],
    ["work", "", []],
    ["review", "board_sandbox: true\n", BOARD_SANDBOX_VERBS], // ほかの役の表は board-sandbox-domain.test.ts
  ] as const)("%s を拾った agent の定義が %j なら Harness に渡る verb は %j で、verb があるときだけ盤面の sandbox を確かめ、プログラムが checkout に書けるときだけ stub を先に置く", async (type, field, verbs) => {
    const { t, proc, claude, event } = await bootScriptedHarnesses({ auditorName: "keeper", registryFiles: { "agents/keeper.md": agentMd("keeper", "1.0.0", field), "agents/deckhand.md": agentMd("deckhand", "1.0.0", field) } });
    const task = registerTask(t.db, { type, title: "t", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
    await t.clock.advance(HOUR);
    await until(() => expect(proc.calls).toHaveLength(1));

    expect((await claude.checked[0]!.boardSandboxSurface).verbs).toEqual(verbs);
    expect(t.boardSandboxes.checked).toHaveLength(verbs.length > 0 ? 2 : 1); // 1つは盤面の起動時のもの
    const [{ payload }] = await event(task.id, "worker_spawned");
    expect(payload.board_sandbox_verbs).toEqual(verbs.length > 0 ? verbs : undefined);
    expect(payload).not.toHaveProperty("board_sandbox_verbs_hidden");
    const checkout = checkoutOf(t.db, task.id);
    expect(SANDBOX_STUB_PATHS.filter((path) => existsSync(join(checkout, path)))).toEqual(type === "work" && verbs.length > 0 ? SANDBOX_STUB_PATHS : []);
    expect(git(checkout, "status", "--porcelain")).toBe("");
  });
});

describe("閉じていると言えない盤面の sandbox(ADR 0556 決定3)", () => {
  const WRITABLE = "a program in the board sandbox can write to the checkout of a review";
  const permitting = () => bootScriptedHarnesses({ registryFiles: { "agents/deckhand.md": PERMITTED } });

  it.each<[string, ScriptedCheck, string]>([
    ["開いている", openedCheck(({ opens }) => opens === "surfaces"), "the board sandbox is not closed: a program in it reaches the board itself"],
    ["答えない", () => {}, "the board could not tell whether its sandbox is closed: it gave no answer within 30 seconds"],
  ])("%s なら、盤面の sandbox の verb を開いた記録は無く、伏せた理由が spawn の記録に残り、session は question も停止も無く走る", async (_name, check, reason) => {
    const { t, proc, event } = await permitting();
    t.boardSandboxes.check = check;
    const task = queueWork(t, "runs without programs");
    await t.clock.advance(HOUR);
    await until(() => expect(t.boardSandboxes.checked).toHaveLength(2));
    await t.clock.advance(30_000);
    await until(() => expect(proc.calls).toHaveLength(1));

    const [{ payload }] = await event(task.id, "worker_spawned");
    expect(payload.board_sandbox_verbs_hidden).toEqual([{ verbs: BOARD_SANDBOX_VERBS, reason: expect.stringContaining(reason) }]);
    expect(payload).not.toHaveProperty("board_sandbox_verbs");
    const checkout = checkoutOf(t.db, task.id);
    expect(SANDBOX_STUB_PATHS.filter((path) => existsSync(join(checkout, path)))).toEqual([]);
    expect(await questions(t)).toEqual([]);
    expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([]);
  });

  it("閉じていてもブラウザが起きなければ、browser_* だけを伏せて理由を spawn の記録に残し、program_* は開く。盤面の起動も、理由を log に残す", async () => {
    const said = silenceErrors();
    const boardSandboxes = new FakeBoardSandboxes();
    boardSandboxes.noBrowser = "Chrome exited early";
    const { t, running, event } = await bootScriptedHarnesses({ boardSandboxes, registryFiles: { "agents/deckhand.md": PERMITTED } });
    const reason = "no browser started in the board sandbox: Chrome exited early";
    expect(said.mock.calls.flat().join("\n")).toContain(`[board-sandbox] the startup check failed for the browser, and while it fails no session gets the browser verbs: ${reason}`);

    const { id } = await running("runs with programs alone");

    const [{ payload }] = await event(id, "worker_spawned");
    expect(payload.board_sandbox_verbs).toEqual(PROGRAM_VERBS);
    expect(payload.board_sandbox_verbs_hidden).toEqual([{ verbs: BROWSER_VERBS, reason }]);
    expect(await questions(t)).toEqual([]);
  });

  // ADR 0556 決定6: 伏せるのは read-only の型のプログラムの verb だけで、同じ host の work は変わらない
  it.each([
    ["review", undefined, BROWSER_VERBS, [{ verbs: PROGRAM_VERBS, reason: WRITABLE }]],
    ["review", "Chrome exited early", undefined, [{ verbs: PROGRAM_VERBS, reason: WRITABLE }, { verbs: BROWSER_VERBS, reason: "no browser started in the board sandbox: Chrome exited early" }]],
    ["work", undefined, BOARD_SANDBOX_VERBS, undefined],
  ] as const)("read-only のはずの checkout に書ける host で、%s の面に出る verb は(ブラウザの失敗が %j のとき)%j で、伏せた組ごとに理由が残る", async (type, noBrowser, verbs, hidden) => {
    const { t, proc, event } = await bootScriptedHarnesses({ auditorName: "deckhand", registryFiles: { "agents/deckhand.md": PERMITTED } });
    t.boardSandboxes.check = openedCheck(({ opens }) => opens === "checkout");
    t.boardSandboxes.noBrowser = noBrowser;
    const task = registerTask(t.db, { type, title: "t", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
    await t.clock.advance(HOUR);
    await until(() => expect(proc.calls).toHaveLength(1));

    const [{ payload }] = await event(task.id, "worker_spawned");
    expect([payload.board_sandbox_verbs, payload.board_sandbox_verbs_hidden]).toEqual([verbs, hidden]);
  });

  it("確かめるのは、その session の workspace の許可リストで作ったもの", async () => {
    const { t, registryDir, running } = await permitting();
    setWorkspaceEntry(registryDir, "sandbox", "allowed_domains", ["example.com"]);
    await running("fetches");
    expect(t.boardSandboxes.checked.map(({ spec }) => spec.allowedDomains.includes("example.com"))).toEqual([false, true]);
  });

  it("盤面の sandbox だけを待つ間に人間が止めた task は、記録も process も一時 dir も増やさない(#1973)", async () => {
    const { t, proc, claude, kinds, stopByHuman } = await permitting();
    let answer!: () => void;
    t.boardSandboxes.check = (box, program, attempts) => {
      box.output = async () => {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return FakeBoardSandbox.prototype.output.call(box, program, 0);
      };
      checkAnswer()(box, program, attempts);
    };
    const task = queueWork(t, "stopped while checked");
    await t.clock.advance(HOUR);
    await until(() => expect(answer).toBeDefined());
    await stopByHuman(task.id);
    const before = await kinds(task.id);

    answer();
    await until(() => expect(claude.leftDirs(task.id)).toEqual([]));

    expect(await kinds(task.id)).toEqual(before);
    expect(before).not.toContain("worker_spawned");
    expect(proc.calls).toEqual([]);
  });

  // ADR 0099 決定4 / ADR 0136 決定6: 残った process は次の worker と同居しうる —— verb を伏せるだけでは足りない
  it.each([
    ["回収 timeout まで空にならなければ、Board call の容器と同じく盤面全体が止まり、空になるまで pickup を待たせる", false],
    ["遅れて空になっただけなら、何も止めない", true],
  ])("検査の容器が%s。どちらでもその session の verb は伏せる", async (_name, emptiesLate) => {
    const { t, proc, event } = await permitting();
    t.boardSandboxes.check = (box, program, attempts) => {
      t.containers.hold(t.containers.checkContainers.at(-1)!);
      checkAnswer()(box, program, attempts);
    };
    const task = queueWork(t, "runs without programs");
    await t.clock.advance(HOUR);
    await until(() => expect(t.boardSandboxes.checked[1]?.removed).toBe(true));
    await t.clock.advance(20_000);
    await until(() => expect(proc.calls).toHaveLength(1));
    expect((await event(task.id, "worker_spawned"))[0].payload.board_sandbox_verbs_hidden[0].reason).toContain("still not empty 20 seconds after");
    const container = t.containers.checkContainers.at(-1)!;
    const waiting = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.pendingReclaim;
    const halted = async () => (await questions(t)).map(({ question_quarantine_kind }) => question_quarantine_kind);

    if (emptiesLate) t.containers.fireEmpty(container);
    await t.clock.advance(SCRIPTED_WATCHDOG.reclaimTimeout);

    expect(await halted()).toEqual(emptiesLate ? [] : ["containment"]);
    expect(await waiting()).toBe(emptiesLate ? undefined : "the container for the check of the board sandbox");
    t.containers.fireEmpty(container);
    await until(async () => expect(await waiting()).toBeUndefined());
  });

  it("盤面の起動は検査の答えを待たず、途中で止まる盤面は検査を片付けてから止まる", async () => {
    silenceErrors();
    const boardSandboxes = new FakeBoardSandboxes();
    boardSandboxes.check = () => {};
    const { t } = await bootScriptedHarnesses({ boardSandboxes });
    expect(boardSandboxes.checked.map(({ removed }) => removed)).toEqual([false]);

    const unhandled = await unhandledRejectionsDuring(async () => {
      const stopped = t.stopServer();
      await settle();
      await t.clock.advance(30_000);
      await stopped;
    });

    expect(unhandled).toEqual([]);
    expect(boardSandboxes.checked.map(({ removed }) => removed)).toEqual([true]);
    expect(readdirSync(t.areaPath)).toEqual([]);
  });

  it("盤面の起動は、閉じていないと分かっても止まらず、理由を log に残す", async () => {
    const said = silenceErrors();
    const boardSandboxes = new FakeBoardSandboxes();
    boardSandboxes.check = openedCheck(({ opens }) => opens === "destinations");
    const { t } = await bootScriptedHarnesses({ boardSandboxes });
    expect(said.mock.calls.flat().join("\n")).toContain("[board-sandbox] the startup check failed, and while it fails no session gets the board sandbox's verbs: the board sandbox is not closed: a program in it reaches a destination that is not on the allowlist");
    expect(await questions(t)).toEqual([]);
  });
});

describe("盤面の sandbox が拒んだ通信先の記録(ADR 0490)", () => {
  // verb の面は盤面の agent の一覧から、spawn の verb は registry から読む
  const boot = () => bootScriptedHarnesses({ registryFiles: { "agents/deckhand.md": PERMITTED }, agentAdmin: { list: () => [{ name: "deckhand", boardSandbox: true } as AgentView] } });
  const refusalsOf = async ({ t, event }: Awaited<ReturnType<typeof bootScriptedHarnesses>>, id: string) => ({
    recorded: (await event(id, "worker_exited")).map((exited) => exited.payload.allowlist_refusals),
    shown: (await api(t.baseUrl, "GET", `/api/conversations/${id}`)).json.entries.filter((entry: any) => entry.kind === "completion").map((entry: any) => entry.allowlist_refusals),
  });

  it.each([
    ["盤面の sandbox で断られた通信先が、回数とともに載る", true, [{ board_sandbox: [{ subject: "cdn.example", count: 2 }] }], [{ board_sandbox: { refused: [{ subject: "cdn.example", count: 2 }], unobserved: false } }]],
    ["盤面の sandbox を作らなければ、鍵が無い", false, [{}], [null]],
  ])("session の終わりの記録と会話の完了に、%s", async (_name, uses, recorded, shown) => {
    const board = await boot();
    const { t, proc, running, released } = board;
    const { id } = await running("looks at the page");
    if (uses) {
      await callAsTask(t, id, "program_start", { command: "npm run dev" });
      t.boardSandboxes.made[0]!.refuse("cdn.example", 2);
    }
    await callAsTask(t, id, "complete_task", WORK_COMPLETION);
    proc.emitExit(0, null);
    await released();

    expect(await refusalsOf(board, id)).toEqual({ recorded, shown });
  });

  it("終わりの記録が1度書けなくても、撃ち直しの記録に断られた通信先が残る", async () => {
    silenceErrors();
    const { t, proc, running, event } = await boot();
    const { id } = await running("looks at the page");
    await callAsTask(t, id, "program_start", { command: "npm run dev" });
    t.boardSandboxes.made[0]!.refuse("cdn.example");
    const writable = failEventInsert(t.db, "worker_exited");
    await callAsTask(t, id, "complete_task", WORK_COMPLETION);
    proc.emitExit(0, null);
    const [halt] = await until(async () => {
      const open = await questions(t);
      expect(open).toHaveLength(1);
      return open;
    });
    writable();

    expect((await api(t.baseUrl, "POST", `/api/tasks/${halt.id}/answer`, { answers: [halt.question_items[0].options[0]] })).status).toBe(200);

    await until(async () => expect((await event(id, "worker_exited")).map((exited) => exited.payload.allowlist_refusals)).toEqual([{ board_sandbox: [{ subject: "cdn.example", count: 1 }] }]));
  });
});

describe("資源の解決(ADR 0544 決定1)", () => {
  it("task が名指す workspace と agent で走り、名指しの無い review は盤面の Auditor で走る —— pickup から exit までの記録の名義は走る agent(ADR 0009 / ADR 0012 / #42 / #223)", async () => {
    const prod = await makeWorkspace("prod");
    const { t, proc, claude, event } = await bootScriptedHarnesses({
      others: [prod],
      auditorName: "keeper",
      registryFiles: { "agents/navigator.md": agentMd("navigator"), "agents/keeper.md": agentMd("keeper") },
    });
    const named = queueWork(t, "names both", "prod", "navigator");
    const review = registerTask(t.db, { type: "review", title: "names nobody", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
    await t.clock.advance(HOUR);
    await until(() => expect(proc.calls).toHaveLength(1));
    proc.emitExitAt(0, 0, null);
    await until(() => expect(proc.calls).toHaveLength(2));

    expect(claude.checked.map(({ task, workspace, agent }) => [task.id, workspace.name, agent.name])).toEqual([[named.id, "prod", "navigator"], [review.id, "sandbox", "keeper"]]);
    for (const [id, name] of [[named.id, "navigator"], [review.id, "keeper"]] as const) {
      for (const kind of ["task_picked_up", "worker_spawned", "memory_injected"]) expect((await event(id, kind)).map((recorded) => recorded.actor_id)).toEqual([name]);
    }
    expect((await event(named.id, "worker_exited")).map((exited) => exited.actor_id)).toEqual(["navigator"]);
  });

  type Boot = Parameters<typeof bootScriptedHarnesses>[0];
  it.each<[string, Boot, (registryDir: string) => void, string, string, string]>([
    ["workspace が registry から消えていれば", {}, (dir) => void commitWorkspaceDeletion(dir, "sandbox"), "workspace", "sandbox", "unknown workspace: sandbox"],
    ["走る場所が盤面自身の状態と重なれば", { statePath: (area) => area }, () => {}, "workspace", "sandbox", "overlaps the board's state file"],
    ["agent が registry から消えていれば", {}, (dir) => { git(dir, "rm", "-q", "agents/deckhand.md"); git(dir, "commit", "-qm", "drop deckhand"); }, "agent", "deckhand", "deckhand"],
    ["workspace の宣言が不正なら", {}, (dir) => setWorkspaceEntry(dir, "sandbox", "tree_context", "not a list"), "workspaceDeclaration", JSON.stringify(["deckhand", "sandbox"]), "tree_context is invalid"],
  ])("%s、Harness に検査を聞かずにその資源の question 1枚が立ち、task は失敗にならず todo へ戻る(ADR 0544 決定3 / ADR 0274)", async (_name, options, drift, quarantine, value, reason) => {
    const { t, proc, claude, registryDir, event, status, released } = await bootScriptedHarnesses(options);
    drift(registryDir);
    const task = queueWork(t, "meets a broken declaration");
    await t.clock.advance(HOUR);
    await released();

    expect((await event(task.id, "pickup_stopped")).map((stopped) => stopped.payload)).toEqual([{ kind: "pickup_stopped", quarantine, value, reason: expect.stringContaining(reason) }]);
    expect((await questions(t)).map((question) => [question.question_quarantine_kind, question.question_quarantine_value])).toEqual([[quarantine, value]]);
    expect(await status(task.id)).toBe("todo");
    expect(claude.checked).toEqual([]);
    expect(proc.calls).toEqual([]);
  });

  it("registry が読めなければ、Harness に検査を聞かずに registry の止まり1枚が立ち、task は失敗にならず todo へ戻る(ADR 0403 決定5)", async () => {
    const { t, claude, registryDir, kinds, status, released } = await bootScriptedHarnesses();
    breakRegistry(registryDir);
    const task = queueWork(t, "never reads the registry");
    await t.clock.advance(HOUR);
    await released();

    expect((await questions(t)).map((question) => question.question_quarantine_kind)).toEqual(["registryUnreadable"]);
    expect(await kinds(task.id)).not.toContain("spawn_failed");
    expect(await status(task.id)).toBe("todo");
    expect(claude.checked).toEqual([]);
  });

  it("remote 正本の盤面は、local の main でなく取り込み済みの origin/main を読む(ADR 0052 決定2)", async () => {
    const { registryDir, running, event } = await bootScriptedHarnesses({
      registry: async (workspacesYaml) => {
        const { registryDir: dir, publish } = await makeRemoteBackedRegistry();
        publish("workspaces.yaml", workspacesYaml, "declare sandbox");
        publish("agents/deckhand.md", agentMd("deckhand", "7.0.0"), "merged by a human");
        git(dir, "fetch", "-q", "origin");
        return { dir, mode: "remote-backed", homeId: TEST_BOARD_HOME };
      },
    });
    const task = await running("reads the merged registry");

    expect((await event(task.id, "worker_spawned"))[0].payload).toMatchObject({ definition_version: "7.0.0", registry_commit: git(registryDir, "rev-parse", "origin/main") });
  });
});

describe("起動の記録(ADR 0544 決定3)", () => {
  it("worker_spawned は、pickup の準備の間に変わった registry と選ばれた実行設定と Harness の事実のうち、この spawn に当てはまる欄だけを盤面の時刻で持つ —— 注入の記録がすぐ後に続く", async () => {
    // 重ならない状態の在り処を持つ盤面でも走る(ADR 0040)
    const { t, workspace, registryDir, sessions, running, events } = await bootScriptedHarnesses({
      statePath: (area) => `${area}-elsewhere`,
      taskExecutionCandidates: () => [executionSetting("anthropic", "claude-haiku-4-5", { effort: null, tier_id: 3, source: { tier: "task", provider: "rank" } })],
    });
    // 盤面が pickup の準備を終えてから session を起こすまでに入った登録の変更も、この spawn から効く(#2261)
    const start = sessions.start.bind(sessions);
    vi.spyOn(sessions, "start").mockImplementation((...given) => {
      commitWork(registryDir, "agents/deckhand.md", agentMd("deckhand", "9.0.0"));
      return start(...given);
    });
    const task = await running("records its spawn");

    const recorded = await events(task.id);
    const at = recorded.findIndex((event) => event.kind === "worker_spawned");
    expect(recorded[at]).toMatchObject({ actor_id: "deckhand", origin: "board", created_at: t.clock.now().toISOString() });
    expect(recorded[at].payload).toEqual({
      kind: "worker_spawned",
      registry_commit: git(registryDir, "rev-parse", "HEAD"),
      definition_version: "9.0.0",
      provider: "anthropic",
      model: "claude-haiku-4-5",
      effort: null,
      tier_id: 3,
      source: { tier: "task", provider: "rank" },
      harness: "claude-code",
      cli_version: "scripted 1.0",
      skills: { workspace: [], host: [], permitted: [], withheld: [] },
      proxied_tools: null,
    });
    expect(recorded[at + 1]).toMatchObject({ actor_id: "deckhand", payload: { kind: "memory_injected", worker_spawned_event_id: recorded[at].id, entries: [] } });
    expect(recorded.map((event) => event.kind)).not.toContain("meta_review_material_injected");
    expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  it("Harness の事実の列は、空でなければ worker_spawned に載る", async () => {
    const { claude, running, event } = await bootScriptedHarnesses();
    const listed = {
      unlock_missing: ["guide"],
      unlock_dropped_keys: [{ name: "filing", keys: ["allowed-tools"] }],
      write_target_instructions: ["AGENTS.md"],
    } as unknown as Partial<HarnessSession["facts"]>;
    claude.answer = async (pickup) => {
      const session = claude.session(pickup);
      return { run: { ...session, facts: { ...session.facts, ...listed } } };
    };
    const task = await running("carries the facts");

    expect((await event(task.id, "worker_spawned"))[0].payload).toMatchObject(listed);
  });

  it.each([
    ["宣言の repo が無い workspace", undefined, true, "no_declared_repo"],
    ["GitHub 身元の無い盤面", "https://github.com/acme/widget.git", false, "no_github_identity"],
  ])("agent が要求した GitHub の操作は、%sでは伏せた事実と理由を worker_spawned に残す(ADR 0450 決定2)", async (_name, repo, githubIdentity, reason) => {
    const { claude, registryDir, running, event } = await bootScriptedHarnesses({
      githubIdentity,
      registryFiles: { "agents/deckhand.md": agentMd("deckhand", "1.0.0", "github_operations:\n  - issue_list\n  - issue_view\n") },
    });
    if (repo) setWorkspaceEntry(registryDir, "sandbox", "repo", repo);
    const task = await running("asks for GitHub");

    expect(claude.checked[0]!.github.verbs).toEqual([]);
    expect((await event(task.id, "worker_spawned"))[0].payload.github_operations_hidden).toEqual({ operations: ["issue_list", "issue_view"], reason });
  });

  // ADR 0559 決定6: 伏せる組み合わせの表は tests/web-tools.test.ts
  it.each([
    ["moonshot", "kimi-k3", "web_tools: true\n", false, { tools: ["search", "fetch"], reason: "provider_unverified" }],
    ["moonshot", "kimi-k3", "", false, undefined],
    ["openai", "gpt-6-luna", "web_tools: true\n", true, { tools: ["fetch"], reason: "provider_has_no_fetch" }],
  ] as const)("%s の %s で走る session は、agent の定義が %j なら Harness に渡る検索が %j で、伏せた web の道具を worker_spawned に %j と残す", async (provider, model, field, search, hidden) => {
    const { claude, codex, running, event } = await bootScriptedHarnesses({
      registryFiles: { "agents/deckhand.md": agentMd("deckhand", "1.0.0", field) },
      taskExecutionCandidates: () => [executionSetting(provider, model)],
    });
    const task = await running("looks something up");

    expect((provider === "openai" ? codex : claude).checked[0]!.web.search).toBe(search);
    expect((await event(task.id, "worker_spawned"))[0].payload.web_tools_hidden).toEqual(hidden);
  });

  it("記憶は検査の後に読む —— 見える記憶は worker に渡る文と memory_injected に載り、検査の間に無効にした記憶はどちらにも載らない", async () => {
    const { t, claude, running, event } = await bootScriptedHarnesses();
    const note = (title: string) =>
      recordKnowledge(t.db, fixtureMemoryWrites(t.declarations), { scope: null, path: "house", title, text: `${title}.`, author: { activity: "human", name: "human" } }, "webui", t.clock.now()).entry_id;
    const kept = note("The faucet valve is in the attic");
    const dropped = note("The ladder is in the cellar");
    claude.answer = async (pickup) => {
      invalidateMemoryEntry(t.db, { entry_id: dropped, reason: "environment" }, HUMAN_ACTOR_ID, "webui", t.clock.now());
      return { run: claude.session(pickup) };
    };
    const task = await running("find the faucet valve and the ladder");

    expect((await event(task.id, "memory_injected"))[0].payload.entries.map((entry: { id: number }) => entry.id)).toEqual([kept]);
    expect(claude.launched[0]!.prompt.system).toContain("The faucet valve is in the attic");
    expect(claude.launched[0]!.prompt.system).not.toContain("The ladder is in the cellar");
  });

  it("pickup で訳した英語の view を memory_injected が持ち、訳さない task の記録には query の欄が無い(ADR 0175)", async () => {
    const translationClient = new FakeTranslationClient();
    translationClient.scriptTranslation("Find the attic ladder");
    const { t, proc, running, event } = await bootScriptedHarnesses({ translationClient });
    const viewed = await running("屋根裏のはしごを探す");
    const bare = registerTask(t.db, { type: "work", title: "bare", purpose: "p", completion_criteria: "c" }, t.clock.now(), BOARD_ACTOR_ID, "board");
    proc.emitExitAt(0, 0, null);
    await until(() => expect(proc.calls).toHaveLength(2));

    expect((await event(viewed.id, "memory_injected"))[0].payload.query).toEqual({ view: "Find the attic ladder" });
    expect((await event(bare.id, "memory_injected"))[0].payload).not.toHaveProperty("query");
  });

  /** 最初の memory meta-review を起こす —— 起こせるのは、材料になる記憶の変更が1つはあるときだけ。 */
  const startMemoryReview = async (t: Tidepool) => {
    rememberedNote(t, "Still a candidate");
    await startFirstMetaReviewViaWebui(t, "memory");
    return (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.meta_review_subject === "memory");
  };

  it("meta-review は主題の材料も検査の後に読み、その記録を memory_injected の直後に書く(ADR 0180 決定2)", async () => {
    const { t, claude, proc, events } = await bootScriptedHarnesses();
    const dropped = rememberedNote(t, "Dropped during the check");
    claude.answer = async (pickup) => {
      invalidateMemoryEntry(t.db, { entry_id: dropped, reason: "environment" }, HUMAN_ACTOR_ID, "webui", t.clock.now());
      return { run: claude.session(pickup) };
    };
    const review = await startMemoryReview(t);
    await t.clock.advance(HOUR);
    await until(() => expect(proc.calls).toHaveLength(1));

    const recorded = await events(review.id);
    const at = recorded.findIndex((event) => event.kind === "worker_spawned");
    expect(recorded.slice(at + 1, at + 3).map((event) => event.payload)).toMatchObject([
      { kind: "memory_injected", worker_spawned_event_id: recorded[at].id },
      { kind: "meta_review_material_injected", subject: "memory", worker_spawned_event_id: recorded[at].id },
    ]);
    expect(claude.launched[0]!.prompt.system).toContain("Still a candidate");
    expect(claude.launched[0]!.prompt.system).not.toContain("Dropped during the check");
  });

  it.each(["memory_injected", "meta_review_material_injected"])("%s が書けなければ worker_spawned ごと巻き戻り、process を起こさずに spawn_failed 1つになる(ADR 0405 決定2)", async (kind) => {
    const { t, proc, claude, kinds, event, released } = await bootScriptedHarnesses();
    failEventInsert(t.db, kind);
    const review = await startMemoryReview(t);
    await t.clock.advance(HOUR);
    await until(async () => expect(await event(review.id, "spawn_failed")).toHaveLength(1));
    await released();

    expect((await event(review.id, "spawn_failed"))[0].payload.message).toBe(`${kind} write failed`);
    expect((await kinds(review.id)).filter((recorded) => /^worker_|_injected$/.test(recorded))).toEqual([]);
    expect(proc.calls).toEqual([]);
    expect(claude.leftDirs(review.id)).toEqual([]);
  });

  it("Roster は worker_spawned の id の時点の Executor で描く —— 検査の間に pickup された親の worker が載る(ADR 0295 決定4)", async () => {
    const { t, claude, running } = await bootScriptedHarnesses();
    // 人間の task は slot に入らない —— 先に拾われるのは review
    const parent = queueWork(t, "the reviewed work", undefined, "human");
    const review = registerTask(t.db, { type: "review", assignee: "deckhand", title: "rca", purpose: "p", completion_criteria: "c", parent_id: parent.id }, t.clock.now(), BOARD_ACTOR_ID, "board");
    claude.answer = async (pickup) => {
      markPickedUp(t.db, parent.id, t.clock.now());
      return { run: claude.session(pickup) };
    };
    await running(review);

    expect(claude.checked[0]!.task.id).toBe(review.id);
    expect(claude.launched[0]!.prompt.system).toContain("## Roster\n\ndeckhand — ");
  });
});

it("時間制限の畳み込み停止は、走っている session の root に Harness の合図で届く", async () => {
  const { t, proc } = await bootScriptedHarnesses();
  queueWork(t, "runs too long");
  await t.clock.advance(HOUR);
  await until(() => expect(proc.calls).toHaveLength(1));

  await t.clock.advance(SCRIPTED_WATCHDOG.timeLimits.work);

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
    ["起動の形を組む手の失敗", (harness) => harness.runsWith({ launchForm: () => { throw new Error("no launch form"); } }), eitherAnswer, "no launch form"],
  ])("%s は、spawn_failed 1つと failure question 1枚になり、process も一時 dir も残さない", async (_name, script, item, message) => {
    const { t, proc, claude, event, status, released } = await bootScriptedHarnesses();
    script(claude);
    const task = queueWork(t, "never runs");
    await t.clock.advance(HOUR);
    await until(async () => expect(await questions(t)).toHaveLength(1));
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
    const { t, proc, claude, registryDir, event, kinds, status, released } = await bootScriptedHarnesses();
    claude.answer = async (pickup) => {
      breakRegistry(registryDir);
      pickup.resolveCurrent("sandbox");
      throw new Error("unreachable");
    };
    const task = queueWork(t, "loses the registry");
    await t.clock.advance(HOUR);
    await until(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));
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
    const { t, proc, claude, event, kinds, status, released } = await bootScriptedHarnesses();
    claude.answer = async (pickup) => answer(pickup);
    const task = queueWork(t, "meets a broken resource");
    await t.clock.advance(HOUR);
    await until(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));
    await released();

    expect((await event(task.id, "pickup_stopped"))[0].payload).toMatchObject({ quarantine: kind, value });
    expect((await questions(t)).map((question) => [question.question_quarantine_kind, question.question_quarantine_value])).toEqual([[kind, value]]);
    expect(await kinds(task.id)).not.toContain("spawn_failed");
    expect(await status(task.id)).toBe("todo");
    expect(proc.calls).toEqual([]);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("引けない workspace の停止は、登録の手が書く文のまま —— 盤面が基準を持つ名前なら、最初の撮りが止まることも言う(ADR 0373 決定13)", async () => {
    const { t, claude, registryDir, event } = await bootScriptedHarnesses();
    claude.answer = async () => ({ stop: { workspace: "sandbox", error: new UnknownWorkspaceError("sandbox", { dir: registryDir, mode: "purely-local" }) } });
    const task = queueWork(t, "loses its workspace");
    await t.clock.advance(HOUR);
    await until(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));

    expect((await event(task.id, "pickup_stopped"))[0].payload.reason).toContain('The board holds a baseline for "sandbox"');
  });

  it("検査の同期の部分が答えた停止も、pickup_stopped に理由が残り、process を起こさずに task が todo へ戻る", async () => {
    const { t, proc, claude, event, status, released } = await bootScriptedHarnesses();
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
    const { t, claude, event, status, released } = await bootScriptedHarnesses();
    claude.answer = () => {
      t.area.exhaust("disk");
      return give({ stop: { workspace: "sandbox", error: new Error("could not write") }, cause: new Error("could not write") });
    };
    const task = queueWork(t, "runs out of the area");
    await t.clock.advance(HOUR);
    await until(async () => expect(await event(task.id, "pickup_stopped")).toHaveLength(1));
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
  const { t, proc, claude, kinds, stopByHuman } = await bootScriptedHarnesses();
  let finish!: () => void;
  claude.answer = async (pickup) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return answer(pickup, claude);
  };
  const task = queueWork(t, "stopped while checked");
  await t.clock.advance(HOUR);
  expect(claude.leftDirs(task.id)).toHaveLength(1);
  await stopByHuman(task.id);
  const before = await kinds(task.id);

  finish();
  await settle();

  expect(await kinds(task.id)).toEqual(before);
  for (const kind of ["worker_spawned", "spawn_failed", "pickup_stopped"]) expect(before).not.toContain(kind);
  expect((await questions(t)).map((question) => question.title)).toEqual(["stopped by human: stopped while checked"]);
  expect(proc.calls).toEqual([]);
  expect(claude.leftDirs(task.id)).toEqual([]);
});

it("検査を待つ間に止めて retry した task は、retry の session が自分の容器で1本だけ走り、後から決着した前の検査は2本目を起こさない(#1973)", async () => {
  const { t, proc, claude, event, stopByHuman } = await bootScriptedHarnesses();
  let finish!: () => void;
  claude.answer = async (pickup) => {
    if (claude.checked.length === 1) await new Promise<void>((resolve) => (finish = resolve));
    return { run: claude.session(pickup) };
  };
  const task = queueWork(t, "stopped while checked");
  await t.clock.advance(HOUR);
  await stopByHuman(task.id);
  const [stopped] = await questions(t);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${stopped.id}/answer`, { answers: ["retry"] })).status).toBe(200);
  await until(() => expect(proc.calls).toHaveLength(1));

  finish();
  await settle();

  expect(proc.calls).toHaveLength(1);
  const pickups = await event(task.id, "task_picked_up");
  expect(pickups).toHaveLength(2);
  expect(t.containers.created.filter((id) => pickups.some((pickup) => String(pickup.id) === id))).toEqual(pickups.map((pickup) => String(pickup.id)));
  expect((await event(task.id, "worker_spawned")).map((spawned) => spawned.id > pickups[1].id)).toEqual([true]);
  expect(claude.leftDirs(task.id)).toHaveLength(1);
});

it("検査の間に止めた session の後始末が再起動で途切れても、起動時の復旧は途切れなかった後始末と同じところへ着き、worker_exited を書かない(ADR 0274 決定3 / #2638)", async () => {
  const first = await bootScriptedHarnesses();
  const { t, workspace } = first;
  let finish!: () => void;
  first.claude.answer = async (pickup) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return { run: first.claude.session(pickup) };
  };
  const task = queueWork(t, "stopped then restarted");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  expect(git(checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`task/${task.id}`);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
  finish();
  await settle();
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toMatchObject({ taskId: task.id, settlement: "never_ran" });
  await t.stopServer();

  const restarted = await bootScriptedHarnesses({ dir: t.dir, workspace });
  await restarted.released();

  expect(restarted.claude.checked).toEqual([]);
  const kinds = await restarted.kinds(task.id);
  for (const kind of ["worker_spawned", "worker_exited", "spawn_failed", "pickup_stopped"]) expect(kinds).not.toContain(kind);
  expect((await questions(restarted.t)).map((question) => question.title)).toEqual(["stopped by human: stopped then restarted"]);
  expect((await api(restarted.t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([]);
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(existsSync(checkout)).toBe(false);
  expect(await restarted.status(task.id)).toBe("blocked");
});

it("worker_spawned は、付与した代理サーバごとの上流の tools/list を持つ(ADR 0327 決定5)", async () => {
  const url = await upstreamUrl(
    express().use(
      createStatelessMcpRouter(() => {
        const upstream = new McpServer({ name: "blender", version: "1" });
        upstream.registerTool("render", {}, () => ({ content: [] }));
        return upstream;
      }),
    ),
  );
  const { running, event } = await bootScriptedHarnesses({ blender: { url } });
  const task = await running("reaches a proxied server");

  expect((await event(task.id, "worker_spawned"))[0].payload.proxied_tools).toEqual({ blender: { tools: expect.stringContaining('"render"') } });
});

describe("答えない代理 MCP の上流", () => {
  it.each<[string, CheckAnswer, string]>([
    ["走らせられない", { cannotRun: { error_code: null, message: "it cannot run" } }, "worker never started for task: never runs"],
    ["壊れている資源", { stop: { quarantine: "containment", value: null, reason: "it is broken" } }, "containment"],
  ])("%sという検査の答えは、上流の tools/list を待たずに question になり、枠と一時 dir が空く", async (_name, answer, asked) => {
    const upstream = await silentUpstream();
    const { t, claude, released } = await bootScriptedHarnesses({ blender: { url: upstream.url } });
    claude.answer = async () => {
      await until(() => expect(upstream.waiting).toHaveLength(1));
      return answer;
    };
    const task = queueWork(t, "never runs");
    await t.clock.advance(HOUR);

    await until(async () => expect((await questions(t)).map((question) => question.question_quarantine_kind ?? question.title)).toEqual([asked]));
    await released();
    expect(upstream.waiting[0]!.closed).toBe(false);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("待たれないまま落ちた tools/list の読みは、unhandled にならない", async () => {
    const { t, claude } = await bootScriptedHarnesses({ blender: { get url(): string { throw new TypeError("a bug in the read"); } } });
    claude.answer = async () => {
      await settle();
      return { cannotRun: { error_code: null, message: "it cannot run" } };
    };
    queueWork(t, "never runs");

    const unhandled = await unhandledRejectionsDuring(async () => {
      await t.clock.advance(HOUR);
      await until(async () => expect(await questions(t)).toHaveLength(1));
    });

    expect(unhandled).toEqual([]);
  });

  it("上流の tools/list だけを待つ間に人間が止めた task は、記録も process も一時 dir も増やさない(#1973)", async () => {
    const upstream = await silentUpstream();
    const { t, proc, claude, kinds, stopByHuman } = await bootScriptedHarnesses({ blender: { url: upstream.url } });
    const task = queueWork(t, "stopped while listed");
    await t.clock.advance(HOUR);
    await until(() => expect(upstream.waiting).toHaveLength(1));
    expect(claude.leftDirs(task.id)).toHaveLength(1);
    await stopByHuman(task.id);
    const before = await kinds(task.id);

    upstream.waiting[0]!.writeHead(500).end();
    await until(() => expect(claude.leftDirs(task.id)).toEqual([]));

    expect(await kinds(task.id)).toEqual(before);
    for (const kind of ["worker_spawned", "spawn_failed", "pickup_stopped"]) expect(before).not.toContain(kind);
    expect(proc.calls).toEqual([]);
  });
});

describe("起動時の既定の検査", () => {
  it.each<[string, Parameters<typeof bootScriptedHarnesses>[0], RegExp]>([
    ["workspace", { defaultWorkspace: "no-such-workspace" }, /unknown workspace.*no-such-workspace/],
    // ADR 0410 帰結(配備): 既定 agent に `tier:` 行が残れば、pickup の Quarantine でなく盤面の起動が止まる
    ["agent", { registryFiles: { "agents/deckhand.md": agentMd("deckhand", "1.0.0", "tier: frontier\n") } }, /does not accept: tier/],
  ])("既定の %s が解決できない盤面は、adapter を作らないまま、解決できない理由を言って起動を断る", async (_name, options, reason) => {
    const onHarnessesBuilt = vi.fn();
    await expect(bootScriptedHarnesses({ ...options, onHarnessesBuilt })).rejects.toThrow(reason);
    expect(onHarnessesBuilt).not.toHaveBeenCalled();
  });

  it("registry が読めないだけなら騒いで起動し、registry の止まりが1枚立つ(ADR 0052 決定4)", async () => {
    const said = silenceErrors();
    const onHarnessesBuilt = vi.fn();

    const { t } = await bootScriptedHarnesses({
      onHarnessesBuilt,
      registry: async (workspacesYaml) => {
        const dir = await makeRegistry({ "workspaces.yaml": workspacesYaml });
        breakRegistry(dir);
        return { dir, mode: "purely-local", homeId: TEST_BOARD_HOME };
      },
    });

    expect(onHarnessesBuilt).toHaveBeenCalledOnce();
    expect((await questions(t)).map((question) => question.question_quarantine_kind)).toEqual(["registryUnreadable"]);
    expect(said.mock.calls.flat().join("\n")).toContain("the worker's defaults could not be checked at startup; the board is starting anyway");
  });
});
