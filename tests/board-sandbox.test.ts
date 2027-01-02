import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { appendEvent } from "../src/events.js";
import { getTask, registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { CLAUDE_BASELINE, claudeCommand } from "./container-listings.js";
import { FAKE_PNG, type FakeBoardSandbox } from "./fakes.js";
import { api, BOARD_SANDBOX_VERBS, BROWSER_VERBS, bootTidepool, callAsTask, checkoutOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, makeWorkspace, mcpClient, PROGRAM_VERBS, questions, queueWork, RESPONSE_BUDGET_BYTES, rawMcpClient, sessionId, type Tidepool, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";

// 盤面の sandbox(ADR 0556、spec #5841)の盤面境界: 許可に応じた面、いつ作りいつ消すか、1呼び出し1行の記録。sandbox の口は偽物で、本物の隔離と
// 回収は scripts/board-sandbox-conformance.ts が実機で言う。役ごとの面は board-sandbox-domain.test.ts。
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

const MIN = 60 * 1000;

async function boot({ permitted = true, allowed_domains, atSpawn }: { permitted?: boolean; atSpawn?: string[] } & Pick<WorkspaceConfig, "allowed_domains"> = {}) {
  const workspace = { ...(await makeWorkspace("sandbox")), ...(allowed_domains && { allowed_domains }) };
  t = await bootTidepool({
    workspace,
    ...(atSpawn && { workspaceEntryAt: () => ({ path: workspace.path, allowed_domains: atSpawn }) }),
    watchdog: { timeLimits: { work: 90 * MIN }, grace: MIN, reclaimTimeout: 5 * MIN },
    // 後の1つは、review を拾う既定の agent
    agentAdmin: { list: () => ["fake-worker", DEFAULT_AUDITOR_NAME].map((name) => ({ name, ...(permitted && { boardSandbox: true }) }) as AgentView) },
  });
}

async function pickUp(title = "build the page"): Promise<Task> {
  const task = queueWork(t, title);
  await t.clock.advance(HOUR);
  expect(t.worker.started.map(({ id }) => id)).toContain(task.id);
  // 台本の worker は spawn を記録しない —— pickup の検査に合格した spawn の記録を置く。検査そのものは worker-session.test.ts が言う
  spawned(task);
  return task;
}

const spawned = (task: Task, over: Partial<typeof WORKER_SPAWNED> = {}) =>
  appendEvent(t.db, { taskId: task.id, actorId: t.worker.id, origin: "board", at: t.clock.now(), payload: { ...WORKER_SPAWNED, board_sandbox_verbs: BOARD_SANDBOX_VERBS, ...over } });

const call = (task: Task, verb: string, args: Record<string, unknown> = {}): Promise<any> => callAsTask(t, task.id, verb, args);
const text = (result: any): string => result.content[0].text;
/** verb の応答。拒まれていれば落ちる。 */
async function ok(task: Task, verb: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(task, verb, args);
  expect(result.isError, text(result)).not.toBe(true);
  return JSON.parse(text(result));
}
const start = async (task: Task, command = "npm run dev"): Promise<number> => (await ok(task, "program_start", { command })).program_id;
const made = (): FakeBoardSandbox[] => t.boardSandboxes.made;
const statusOf = async (task: Task) => (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status;
const calls = async (task: Task) => (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/board-sandbox-calls`)).json;
/** 時計を進める前に、走り出した呼び出しが盤面に届くのを待つ。 */
const reached = (check: () => void) => vi.waitFor(check);

async function toolNames(task: Task): Promise<string[]> {
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    return (await client.listTools()).tools.map(({ name }) => name);
  } finally {
    await client.close();
  }
}

const boardSandboxVerbs = async (task: Task) => (await toolNames(task)).filter((name) => /^(program|browser)_/.test(name));

it("agent 定義の許可が無ければ盤面の sandbox の verb は面に出ず、呼んでも何も作らずに拒まれ、その呼び出しも記録に残る", async () => {
  await boot({ permitted: false });
  const task = await pickUp();

  expect(await boardSandboxVerbs(task)).toEqual([]);
  const refused = await call(task, "program_start", { command: "true" });

  expect(text(refused)).toBe("program_start is not available in this session");
  expect(made()).toEqual([]);
  expect(await calls(task)).toMatchObject([{ verb: "program_start", outcome: "refused", detail: "program_start is not available in this session" }]);
});

// 走っている間に定義が許可に変わった session など —— 盤面の sandbox を確かめていない(ADR 0556 決定3)
it("spawn が盤面の sandbox の verb を記録しなかった session では、定義が許していても面に出ず、名指して呼んでも拒まれる", async () => {
  await boot();
  const task = await pickUp();
  spawned(task, { board_sandbox_verbs: undefined });

  expect(await boardSandboxVerbs(task)).toEqual([]);
  expect(text(await call(task, "program_start", { command: "true" }))).toBe("program_start is not available in this session");
  expect(made()).toEqual([]);
});

it("許可があれば盤面の sandbox の verb が面に出て、盤面の sandbox は最初の呼び出しまで作られず、重なった最初の呼び出しも1つにまとまる", async () => {
  await boot({ allowed_domains: ["example.com"] });
  const task = await pickUp();
  expect(await boardSandboxVerbs(task)).toEqual(BOARD_SANDBOX_VERBS);
  await ok(task, "get_current_task");
  expect(made()).toEqual([]);

  const ids = await Promise.all([start(task, "npm run dev"), start(task, "npm run api")]);

  expect(made()).toHaveLength(1);
  expect([...made()[0]!.running]).toEqual(expect.arrayContaining([[ids[0], "npm run dev"], [ids[1], "npm run api"]]));
  expect(new Set(ids).size).toBe(2);
  const { spec } = made()[0]!;
  expect(spec).toMatchObject({ cwd: realpathSync(checkoutOf(t.db, task.id)), allowedDomains: ["example.com"] });
  // 起動時の復旧が task の接頭辞で掃く場所(ADR 0315 決定5)
  expect(spec.temp.startsWith(join(realpathSync(t.areaPath), `${task.id}-`))).toBe(true);
});

// worker の床は spawn の時点の宣言で決まる —— 今の registry を読むと、走っている間に足したドメインが worker の床を越えて届く(ADR 0556 決定2)
it("通信先は、今の宣言でなく session の spawn が記録した registry の commit の許可リスト", async () => {
  await boot({ allowed_domains: ["example.com", "added.example"], atSpawn: ["example.com"] });
  const task = await pickUp();
  await start(task);
  expect(made()[0]!.spec.allowedDomains).toEqual(["example.com"]);
});

it("起こしたプログラムは次の呼び出しでも動いていて、続きの出力を next で読め、止めると終わり方が返る", async () => {
  await boot();
  const task = await pickUp();
  const program_id = await start(task);
  const { scripted } = made()[0]!;
  const long = "ログ".repeat(RESPONSE_BUDGET_BYTES);
  scripted.set(program_id, { output: long });

  let read = await ok(task, "program_output", { program_id });
  expect(read).toMatchObject({ program_id, running: true, remaining: long.length - read.output.length });
  let output = read.output;
  while (read.remaining) {
    read = await ok(task, "program_output", { next: read.next });
    output += read.output;
  }
  expect(output).toBe(long);
  scripted.set(program_id, { output: `${long}listening\n`, exit: { code: 1, signal: null } });
  expect(await ok(task, "program_output", { next: read.next })).toEqual({ program_id, running: false, exit_code: 1, signal: null, output: "listening\n" });

  expect(await ok(task, "program_stop", { program_id })).toEqual({ program_id, running: false, exit_code: null, signal: "SIGTERM" });
  expect(made()).toHaveLength(1);
  expect(text(await call(task, "program_stop", { program_id: 9 }))).toBe("no program in this session has the program_id 9");
});

it("盤面の sandbox が上限に当たっても session は続き、question も停止も立たず、次の pickup も起きる(ADR 0556 決定2)", async () => {
  await boot();
  const task = await pickUp();
  await start(task);

  made()[0]!.end("it reached its limit of 2755 MiB of memory");
  await reached(() => expect(made()[0]!.removed).toBe(true));

  expect(await statusOf(task)).toBe("in_progress");
  expect(await questions(t)).toEqual([]);
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([]);

  commitWork(checkoutOf(t.db, task.id), "page.html", "<h1>hi</h1>\n");
  await ok(task, "complete_task", WORK_COMPLETION);
  await vi.waitFor(() => expect(t.worker.started).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT }); // 完了時レビュー
});

it("盤面の sandbox の答えを待つ間も盤面はほかの要求に答え、時間の上限を超えた呼び出しは tool の失敗として返る", async () => {
  await boot();
  const task = await pickUp();
  const program_id = await start(task);
  let asked = false;
  made()[0]!.output = () => {
    asked = true;
    return new Promise(() => {});
  };
  let answered = false;
  const pending = call(task, "program_output", { program_id }).finally(() => {
    answered = true;
  });
  await reached(() => expect(asked).toBe(true));

  await ok(task, "get_current_task");
  expect(answered).toBe(false);

  await t.clock.advance(MIN);
  expect((await pending).isError).toBe(true);
});

// 完了の門が読む木に、プログラムの最後の書き込みまで入っている —— 消すのが門の後なら、この書き込みは門を通って残る
it("完了は、盤面の sandbox を消してから門が木を読む。門が拒めば session は続き、次の program_start が作り直す", async () => {
  await boot();
  const task = await pickUp();
  await start(task);
  const checkout = checkoutOf(t.db, task.id);
  commitWork(checkout, "page.html", "<h1>hi</h1>\n");
  made()[0]!.onRemoved = () => writeFileSync(join(checkout, "last-words.txt"), "written while dying\n");

  const refused = await call(task, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(text(refused)).toContain("last-words.txt");
  expect(made()[0]!.removed).toBe(true);
  expect(await statusOf(task)).toBe("in_progress");
  await start(task);
  expect(made()).toHaveLength(2);
});

it.each<[string, Record<string, unknown>, string]>([
  ["complete_task", WORK_COMPLETION, "done"],
  ["escalate", { context: "c", questions: [{ title: "which way?", options: ["a", "b"], recommendation: "a" }] }, "blocked"],
  ["decompose", { reason: "two parts", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, "blocked"],
])("%s は、盤面の sandbox を消してから結果を記録し、その後の program_start は作らない", async (verb, args, settled) => {
  await boot();
  const task = await pickUp();
  await start(task);
  commitWork(checkoutOf(t.db, task.id), "page.html", "<h1>hi</h1>\n");
  let statusAtRemoval: string | undefined;
  const { spec } = made()[0]!;
  made()[0]!.onRemoved = () => {
    statusAtRemoval = getTask(t.db, task.id)!.status;
  };
  // 枠を空けない —— 終わった session からの呼び出しとして拒まれることを見る
  t.containers.hold(task.id);

  await ok(task, verb, args);

  expect(statusAtRemoval).toBe("in_progress");
  expect(await statusOf(task)).toBe(settled);
  expect(existsSync(spec.temp)).toBe(false);
  expect((await call(task, "program_start", { command: "true" })).isError).toBe(true);
  expect(made()).toHaveLength(1);
});

it("session を終えない1回目の呼び出しと、走っている作業の拒否では、盤面の sandbox を消さない", async () => {
  await boot();
  const task = await pickUp();
  await start(task);
  const client = await rawMcpClient(t.mcpBaseUrl, task.id);
  try {
    expect((await client.callTool({ name: "complete_task", arguments: {} })).isError).not.toBe(true);
    expect(made()[0]!.removed).toBe(false);

    t.containers.scriptProcesses(claudeCommand(["npm", "test"]));
    const reads = t.containers.processReads;
    const pending = client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
    await reached(() => expect(t.containers.processReads).toBeGreaterThan(reads));
    await t.clock.advance(10_000);

    expect(text(await pending)).toContain("- npm test");
    expect([...made()[0]!.running]).toHaveLength(1);

    // 消えるのを待つ間に始まった worker のコマンドも、成果として記録する前に拒む
    t.containers.scriptProcesses(CLAUDE_BASELINE);
    made()[0]!.onRemoved = () => t.containers.scriptProcesses(claudeCommand(["npm", "run", "late"]));
    expect(text(await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION }))).toContain("- npm run late");
    expect(await statusOf(task)).toBe("in_progress");
  } finally {
    await client.close();
  }
});

it("盤面の sandbox を消している間の program_start は拒まれ、新しいものを作らない", async () => {
  await boot();
  const task = await pickUp();
  await start(task);
  commitWork(checkoutOf(t.db, task.id), "page.html", "<h1>hi</h1>\n");
  let during: Promise<any> | undefined;
  const remove = made()[0]!.remove.bind(made()[0]!);
  made()[0]!.remove = async () => {
    during = call(task, "program_start", { command: "true" });
    await during;
    await remove();
  };

  await ok(task, "complete_task", WORK_COMPLETION);

  expect(text(await during)).toBe("this session is ending, so nothing can run in its board sandbox");
  expect(made()).toHaveLength(1);
});

// 終える verb を通らない終わり方は、session の容器の強制回収が中の盤面の sandbox ごと殺す。回収を撃った後の容器には何も起こさせない
it.each<[string, (task: Task) => Promise<unknown>]>([
  ["worker の root の exit", async (task) => t.worker.exit(task.id)],
  ["人間の停止", async (task) => {
    expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, {})).status).toBe(200);
    await t.clock.advance(2 * MIN);
  }],
  ["時間切れ", () => t.clock.advance(95 * MIN)],
])("%s では、容器の回収とともに盤面の sandbox が終わって一時領域が消え、もう作られない", async (_, end) => {
  await boot();
  const task = await pickUp();
  const program_id = await start(task);
  const { spec } = made()[0]!;
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    // 空になるまでの間にも作らせない
    t.containers.hold(task.id);
    const session = String(sessionId(t.db, task.id));
    await end(task);
    await reached(() => expect(t.containers.forceReclaims).toContain(session));
    expect((await client.callTool({ name: "program_start", arguments: { command: "true" } })).isError).toBe(true);
    expect(made()).toHaveLength(1);

    t.containers.fireEmpty(session);
    await reached(() => expect(existsSync(spec.temp)).toBe(false));
    expect([...made()[0]!.running]).toEqual([]);
    expect((await client.callTool({ name: "program_output", arguments: { program_id } })).isError).toBe(true);
    expect(made()).toHaveLength(1);
  } finally {
    await client.close();
  }
});

it("program_* の1呼び出しごとに、session・引数・結果・かかった時間の1行が残る", async () => {
  await boot();
  const task = await pickUp();
  const at = t.clock.now().toISOString();
  const program_id = await start(task, "npm run dev");
  await ok(task, "program_output", { program_id });
  await call(task, "program_stop", { program_id: 7 });
  const session_id = sessionId(t.db, task.id);
  const row = { session_id, duration_ms: 0, created_at: at };

  expect(await calls(task)).toEqual([
    { ...row, verb: "program_start", arguments: { command: "npm run dev" }, outcome: "ok", detail: null },
    { ...row, verb: "program_output", arguments: { program_id }, outcome: "ok", detail: null },
    { ...row, verb: "program_stop", arguments: { program_id: 7 }, outcome: "refused", detail: "no program in this session has the program_id 7" },
  ]);
});

it("検査がブラウザだけを伏せた session では、browser_* は面に出ず、program_* は使える", async () => {
  await boot();
  const task = await pickUp();
  spawned(task, { board_sandbox_verbs: PROGRAM_VERBS });
  expect(await boardSandboxVerbs(task)).toEqual(PROGRAM_VERBS);
  expect(text(await call(task, "browser_open", { url: "http://localhost/" }))).toBe("browser_open is not available in this session");
  await start(task);
});

async function pickUpReview(): Promise<Task> {
  const task = registerTask(t.db, { type: "review", title: "look at the page", purpose: "p", completion_criteria: "c" }, t.clock.now(), ...HUMAN_WEBUI);
  await t.clock.advance(HOUR);
  return task;
}

it("review は program_* と browser_* を使え、盤面の sandbox は checkout を見せるが書かせない", async () => {
  await boot();
  const task = await pickUpReview();
  spawned(task);
  expect(await boardSandboxVerbs(task)).toEqual(BOARD_SANDBOX_VERBS);

  await start(task, "npm run dev");

  const { cwd, temp, range } = made()[0]!.spec;
  expect(cwd).toBe(realpathSync(checkoutOf(t.db, task.id)));
  expect(range.allowRead).toContain(cwd);
  expect(range.allowWrite).toEqual([temp]);
});

it("検査が program_* を伏せた review では、browser_* だけが面に出て使え、盤面の sandbox は checkout を見せない", async () => {
  await boot();
  const task = await pickUpReview();
  spawned(task, { board_sandbox_verbs: BROWSER_VERBS });
  expect(await boardSandboxVerbs(task)).toEqual(BROWSER_VERBS);

  await ok(task, "browser_open", { url: "http://localhost:3000/" });

  expect(JSON.stringify(made()[0]!.spec.range)).not.toContain(checkoutOf(t.db, task.id));
  expect(text(await call(task, "program_start", { command: "true" }))).toBe("program_start is not available in this session");
});

it("browser_screenshot は画像を画像として返し、browser_* の1呼び出しごとの行は見えていたページを持ち、画像は記録に残さない", async () => {
  await boot();
  const task = await pickUp();
  t.boardSandboxes.web.set("http://localhost:3000/", { redirect: "http://localhost:3000/home" });
  await ok(task, "browser_open", { url: "http://localhost:3000/" });
  await ok(task, "browser_read");

  const { content } = await call(task, "browser_screenshot");

  expect(content).toEqual([{ type: "text", text: expect.stringContaining("http://localhost:3000/home") }, { type: "image", data: FAKE_PNG, mimeType: "image/png" }]);
  await call(task, "browser_read", { browser: "other" });
  const shown = { outcome: "ok", detail: null, page_url: "http://localhost:3000/home" };
  const rows = await calls(task);
  expect(rows).toMatchObject([
    { verb: "browser_open", arguments: { url: "http://localhost:3000/" }, ...shown },
    { verb: "browser_read", arguments: {}, ...shown },
    { verb: "browser_screenshot", arguments: {}, ...shown },
    { verb: "browser_read", arguments: { browser: "other" }, outcome: "refused" },
  ]);
  expect(rows[3]).not.toHaveProperty("page_url");
  expect(JSON.stringify(rows)).not.toContain(FAKE_PNG);
});

it("browser_act は無い操作を口の型で拒み、拒んだ呼び出しは何も動かさない。通った呼び出しは、した事ごと記録に残る", async () => {
  await boot();
  const task = await pickUp();
  await ok(task, "browser_open", { url: "http://localhost:3000/", phone: true });
  const ran = made()[0]!.ran.length;
  expect((await call(task, "browser_act", { action: "eval", text: "1" })).isError).toBe(true);
  expect(made()[0]!.ran).toHaveLength(ran);

  await ok(task, "browser_act", { action: "press", ref: "e1" });

  expect((await calls(task)).slice(1)).toMatchObject([{ verb: "browser_act", arguments: { action: "press", ref: "e1" }, outcome: "ok", page_url: "http://localhost:3000/" }]);
});

it("終える verb は、ブラウザだけを使った session の盤面の sandbox も消し、cookie を持つ一時領域を残さない", async () => {
  await boot();
  const task = await pickUp();
  await ok(task, "browser_open", { url: "http://localhost:3000/" });
  const { spec } = made()[0]!;
  commitWork(checkoutOf(t.db, task.id), "page.html", "<h1>hi</h1>\n");
  await ok(task, "complete_task", WORK_COMPLETION);
  expect(made()[0]!.removed).toBe(true);
  expect(existsSync(spec.temp)).toBe(false);
});
