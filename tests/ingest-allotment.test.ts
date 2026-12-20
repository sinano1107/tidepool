import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodexWorker } from "../src/codex-worker.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { codexLedgerPath } from "../src/subagent-ledger.js";
import { closedCodexSkillsCall, FakeContainerRuntime, healthyOpenai, recordingSpawn, withHealthyUsage } from "./fakes.js";
import { api, bootClaudeOn, bootTidepool, callAsTask, checkoutOf, claudeSpawnOf, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, QUIET_EXIT, questions, queueWork, sessionId, type Tidepool, WORK_COMPLETION } from "./harness.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

/** 盤面が session から取り込む量の上限(ADR 0477 決定3): 記録の file が上限に届くと session を回収し、取り分の停止を立てる。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// 盤面の側の空き(ディスクと一時置き場)を決める口 —— 既定は素通し
const fsHook = vi.hoisted(() => ({ free: undefined as number | undefined, tipCopies: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const statfsSync = ((path: string, options?: object) => (fsHook.free === undefined ? fs.statfsSync(path, options) : { bavail: fsHook.free, bsize: 1 })) as typeof fs.statfsSync;
  // tip の写しを置く dir を盤面が作った回数
  const mkdtempSync = ((prefix: string) => {
    if (prefix.includes("tidepool-untrusted-tip-")) fsHook.tipCopies++;
    return fs.mkdtempSync(prefix);
  }) as typeof fs.mkdtempSync;
  return { ...fs, default: { ...fs, statfsSync, mkdtempSync }, statfsSync, mkdtempSync };
});

const MIB = 1024 ** 2;
const MIN = 60 * 1000;
/** 記録の file の上限を 1 MiB にする空き。 */
const SMALL_DISK = 200 * MIB;
const WATCHDOG = { timeLimits: { work: 90 * MIN }, grace: 30 * MIN, reclaimTimeout: 5 * MIN };

let t: Tidepool;
afterEach(async () => {
  fsHook.free = undefined;
  fsHook.tipCopies = 0;
  await t?.stop();
});

const open = async () => (await questions(t)).filter((q) => q.status === "todo");
const answer = (question: { id: string }, text: string) => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: [text] });
const released = () => vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 走っている session: 偽の子と、台帳の path。 */
interface Running {
  task: { id: string };
  child: ReturnType<typeof recordingSpawn>["processes"][number];
  exit: () => void;
  ledgers: { subagent_ledger: string; hook_ledger?: string };
}

async function runClaude(): Promise<Running> {
  const booted = await bootClaudeOn(await makeWorkspace("sandbox"), { watchdog: WATCHDOG });
  t = booted.t;
  const { proc } = booted;
  const task = queueWork(t, "floods the record");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(claudeSpawnOf(proc, task.id)).toBeDefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  const call = claudeSpawnOf(proc, task.id)!;
  const settings = JSON.parse(readFileSync(call.args[call.args.indexOf("--settings") + 1]!, "utf8"));
  const command: string = settings.hooks.SubagentStart[0].hooks[0].command;
  return {
    task,
    child: proc.processes[proc.calls.indexOf(call)]!,
    exit: () => proc.emitExitAt(proc.calls.indexOf(call), null, "SIGKILL"),
    ledgers: { subagent_ledger: /'([^']+\.subagents\.jsonl)'/.exec(command)![1]! },
  };
}

async function runCodex(): Promise<Running> {
  const workspace = await makeWorkspace("sandbox");
  const registryDir = await makeRegistry({
    "agents/codex-agent.md": "---\ndescription: Codex agent\nversion: 1.2.3\nauthority: standard\nprovider: openai\nskills: []\n---\nYou are the Codex worker.",
    "workspaces.yaml": `${workspace.name}:\n  path: ${workspace.path}\n`,
  });
  const codexHome = await tempDir("ingest-codex-home-");
  const codexHomesDir = await tempDir("ingest-codex-homes-");
  const proc = recordingSpawn();
  t = await bootTidepool({
    workspace,
    watchdog: WATCHDOG,
    openaiUsage: healthyOpenai,
    containerRuntime: new FakeContainerRuntime(proc.spawn),
    taskExecutionCandidates: (task) => executionSettingsFor(t.db, { provider: ["openai"] }, task),
    workerAdapter: (deps) =>
      withHealthyUsage(
        new CodexWorker({
          ...deps,
          registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME },
          agent: "codex-agent",
          workspace: workspace.name,
          workspacesDir: tmpdir(),
          mcpUrl: "http://127.0.0.1:1/mcp",
          codexHome,
          codexHomesDir,
          cliVersion: "codex-cli 0.147.0",
          executable: "/opt/tidepool/bin/codex",
          boardCall: closedCodexSkillsCall(),
        }),
        deps.clock,
      ),
  });
  const task = queueWork(t, "floods the record");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  const spawned = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json.find((e: any) => e.kind === "worker_spawned").id;
  return {
    task,
    child: proc.processes[0]!,
    exit: () => proc.emitExit(null, "SIGKILL"),
    ledgers: { subagent_ledger: codexLedgerPath(codexHome, task.id, sessionId(t.db, task.id)), hook_ledger: join(t.dir, `${task.id}.${spawned}.hooks.jsonl`) },
  };
}

const FLOOD = `${"x".repeat(MIB)}\n`;
const CUT = /\{"type":"tidepool_record_cut"[^\n]*\}\n$/;

it.each([
  ["Claude", "transcript", "1 MiB of transcript", runClaude],
  ["Claude", "stderr", "1 MiB of stderr output", runClaude],
  ["Claude", "subagent_ledger", "1 MiB of subagent ledger", runClaude],
  ["Codex", "transcript", "1 MiB of transcript", runCodex],
  ["Codex", "stderr", "1 MiB of stderr output", runCodex],
  ["Codex", "subagent_ledger", "1 MiB of subagent ledger", runCodex],
  ["Codex", "hook_ledger", "1 MiB of tool-call ledger", runCodex],
] as const)("%s の session の %s が上限に届くと、回収されて task は todo へ戻り、停止が1つ立って次の task は走らず、記録に切れた印が残る", async (_harness, resource, named, run) => {
  fsHook.free = SMALL_DISK;
  const { task, child, exit, ledgers } = await run();
  const next = queueWork(t, "waits behind it");
  const session = String(sessionId(t.db, task.id));

  let file: string;
  if (resource === "transcript" || resource === "stderr") {
    child[resource === "transcript" ? "stdout" : "stderr"].write(FLOOD);
    file = join(t.dir, readdirSync(t.dir).find((name) => name.startsWith(task.id) && name.endsWith(resource === "transcript" ? ".stream.jsonl" : ".stderr.log"))!);
  } else {
    // 台帳を書くのは hook で、子の出力が無くても tick が観測する
    file = ledgers[resource]!;
    appendFileSync(file, FLOOD);
    expect(t.containers.forceReclaims).not.toContain(session);
    await t.clock.advance(MIN);
  }
  await vi.waitFor(() => expect(t.containers.forceReclaims).toContain(session));
  exit();
  await vi.waitFor(async () => expect((await open()).map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

  const [stop] = await open();
  expect(stop.purpose).toContain(named);
  expect(stop.purpose).toContain(task.id);
  expect(stop.question_items[0].options).toEqual(["the limit was raised", "do not run this task"]);
  expect(readFileSync(file, "utf8")).toMatch(CUT);
  await released();
  await t.clock.advance(HOUR);
  const queue = (await api(t.baseUrl, "GET", "/api/queue")).json;
  expect(queue.halts).toEqual([{ kind: "workerAllotment" }]);
  expect(queue.tasks.filter((x: any) => [task.id, next.id].includes(x.id)).map((x: any) => [x.id, x.status])).toEqual([
    [task.id, "skipped"],
    [next.id, "todo"],
  ]);
});

it("subagent の台帳が上限に届いた session の完了は、次の tick を待たずに通らない —— 以後の subagent を数えられない成果を記録せず、停止が立つ", async () => {
  fsHook.free = SMALL_DISK;
  const { task, exit, ledgers } = await runClaude();
  appendFileSync(ledgers.subagent_ledger, FLOOD);

  const refused = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("this session is over");
  expect(t.containers.forceReclaims).toContain(String(sessionId(t.db, task.id)));
  exit();
  await vi.waitFor(async () => expect((await open()).map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
});

/** tip の写しの上限を 2 MiB にする一時置き場。 */
const SMALL_TMP = 10 * MIB;
/** 写しが上限を超える、圧縮の効かない中身。 */
const BIG = randomBytes(3 * MIB);

const KILLED = { ...QUIET_EXIT, exit_code: null, signal: "SIGKILL" } as const;
const events = async (id: string): Promise<any[]> => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json;
const started = () => t.worker.started.map((x) => x.id);

/** 走っている session の checkout に `big.bin` を書いた盤面。`commit` すればタスクブランチに、しなければ worktree だけに在る。 */
async function bigWork({ commit }: { commit: boolean }) {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace });
  const task = queueWork(t, "writes a big file");
  await t.clock.advance(HOUR);
  expect(started()).toEqual([task.id]);
  const checkout = checkoutOf(t.db, task.id);
  writeFileSync(join(checkout, "big.bin"), BIG);
  if (commit) {
    git(checkout, "add", "big.bin");
    git(checkout, "-c", "user.name=w", "-c", "user.email=w@example.com", "commit", "-qm", "Add a big file");
  }
  const next = queueWork(t, "waits behind it");
  const onBranch = () => {
    try {
      return Buffer.from(git(workspace.path, "cat-file", "-s", `task/${task.id}:big.bin`)).toString();
    } catch {
      return undefined;
    }
  };
  return { task, next, workspace, checkout, onBranch };
}

/** 完了の門が上限を超える tip に当たって、session が回収された盤面。 */
async function tipOverLimit() {
  const work = await bigWork({ commit: true });
  fsHook.free = SMALL_TMP;
  const session = String(sessionId(t.db, work.task.id));
  const refused = await callAsTask(t, work.task.id, "complete_task", WORK_COMPLETION);
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("this session is over");
  expect(refused.content[0].text).not.toContain("MiB"); // worker には上限を言わない
  expect(t.containers.forceReclaims).toContain(session);
  t.worker.exitWith(work.task.id, KILLED);
  await vi.waitFor(async () => expect(await open()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();
  return work;
}

it("tip の写しが上限を超えると何も写さずに停止だけが立ち、作業は checkout に残り、名前の場所は隔離されない —— 一時置き場が広がれば、運んでから同じ task が走る", async () => {
  const { task, next, checkout, onBranch } = await tipOverLimit();

  expect(fsHook.tipCopies).toBe(0);
  const [stop] = await open();
  expect(stop.question_quarantine_kind).toBe("workerAllotment");
  expect(stop.purpose).toContain("2 MiB of work copied out of the task checkout");
  expect(stop.purpose).not.toContain(checkout); // ADR 0485 決定3
  await t.clock.advance(HOUR); // 済んでいない解放を poll が名前の場所の Quarantine に変えない
  expect((await open()).map((q) => q.id)).toEqual([stop.id]);
  expect(onBranch()).toBeUndefined();
  expect(existsSync(join(checkout, "big.bin"))).toBe(true);

  expect((await answer(stop, "the limit was raised")).status).toBe(409);
  fsHook.free = 15 * MIB; // 3 MiB に広がっても、object と見出しの分で 3 MiB をまだ超える
  const still = await answer(stop, "the limit was raised");
  expect(still.status).toBe(409);
  expect(still.json.error).toContain("still exceeds the limit of 3 MiB");
  expect((await open()).map((q) => q.id)).toEqual([stop.id]);

  fsHook.free = undefined;
  expect((await answer(stop, "the limit was raised")).status).toBe(200);
  expect(onBranch()).toBe(String(BIG.length));
  await vi.waitFor(() => expect(started()).toEqual([task.id, task.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  const resumed = checkoutOf(t.db, task.id);
  expect(existsSync(join(resumed, "big.bin"))).toBe(true);
  expect(started()).not.toContain(next.id);
});

it("「この task を走らせない」は、運べない作業を盤面が持って問い、failure question は1枚だけで、次の task が走る", async () => {
  const { task, next, checkout, onBranch } = await tipOverLimit();
  const [stop] = await open();

  expect((await answer(stop, "do not run this task")).status).toBe(200);

  const asked = (await open()).filter((q) => q.parent_id === task.id);
  expect(asked.filter((q) => q.question_cancel_option === "abandon")).toHaveLength(1);
  expect(asked.find((q) => q.question_cancel_option === "abandon").purpose).toContain("2 MiB of work copied out of the task checkout");
  expect((await events(task.id)).find((e) => e.kind === "task_checkout_held").payload).toMatchObject({ cause: "over_limit" });
  expect(existsSync(join(checkout, "big.bin"))).toBe(true);
  expect(onBranch()).toBeUndefined();
  expect((await open()).filter((q) => q.question_quarantine_kind)).toEqual([]);
  await vi.waitFor(() => expect(started()).toEqual([task.id, next.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
});

it("報告せずに終わった session の未 commit の作業が上限を超えても、解放は停止を立てて作業を残し、広がれば task branch へ運ぶ", async () => {
  const { task, onBranch } = await bigWork({ commit: false });
  fsHook.free = SMALL_TMP;
  t.worker.exitWith(task.id, { ...QUIET_EXIT });
  await vi.waitFor(async () => expect(await open()).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();

  const stop = (await open()).find((q) => q.question_quarantine_kind === "workerAllotment");
  const failure = (await open()).find((q) => q.question_cancel_option === "abandon");
  expect(stop.purpose).toContain("so the board copied nothing");
  expect(onBranch()).toBeUndefined();

  fsHook.free = undefined;
  expect((await answer(stop, "the limit was raised")).status).toBe(200);

  expect(onBranch()).toBe(String(BIG.length));
  expect((await open()).map((q) => q.id)).toEqual([failure.id]);
});

it("決着した task の checkout が上限を超えても停止は立たない —— 成果はもう記録されている", async () => {
  const { task, next, onBranch } = await bigWork({ commit: true });
  t.containers.hold(task.id);
  const session = String(sessionId(t.db, task.id));
  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError).not.toBe(true);
  fsHook.free = SMALL_TMP;
  t.containers.fireEmpty(session);
  await released();

  expect(onBranch()).toBe(String(BIG.length));
  expect((await open()).map((q) => q.question_quarantine_kind)).toEqual([]);
  await vi.waitFor(() => expect(started()).toEqual([task.id, next.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
});
