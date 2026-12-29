import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { markNamedPlace } from "../src/belonging-mark.js";
import { enumerateHostSkills } from "../src/claude-worker.js";
import { executionSettingsFor } from "../src/execution-setting.js";
import { codexLedgerPath } from "../src/subagent-ledger.js";
import { closedCodexSkillsCall, FakeContainerRuntime, healthyOpenai, recordingSpawn, withHealthyUsage } from "./fakes.js";
import { api, type BootOptions, bootClaudeOn, bootScriptedHarnesses, bootTidepool, callAsTask, checkoutOf, claudeSpawnOf, codexWorkerOnBoard, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, QUIET_EXIT, questions, queueWork, sessionId, shimGit, type Tidepool, until, WORK_COMPLETION } from "./harness.js";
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

/** 走っている session と、その hook が書く台帳の path。 */
interface Running {
  task: { id: string };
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
        codexWorkerOnBoard(deps, {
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
    exit: () => proc.emitExit(null, "SIGKILL"),
    ledgers: { subagent_ledger: codexLedgerPath(codexHome, task.id, sessionId(t.db, task.id)), hook_ledger: join(t.dir, `${task.id}.${spawned}.hooks.jsonl`) },
  };
}

const FLOOD = `${"x".repeat(MIB)}\n`;
const CUT = /\{"type":"tidepool_record_cut"[^\n]*\}\n$/;

/** 記録の file を session の上限まで太らせる。台帳を書くのは hook で、子の出力が無くても tick が観測する。 */
async function floodLedger(ledger: string) {
  appendFileSync(ledger, FLOOD);
  await t.clock.advance(MIN);
}

it.each([
  ["transcript", "1 MiB of transcript"],
  ["stderr", "1 MiB of stderr output"],
  ["subagent_ledger", "1 MiB of subagent ledger"],
  ["hook_ledger", "1 MiB of hook ledger"],
] as const)("%s が上限に届いた session は、どの Harness でも回収され、その資源を名指す停止が立ち、記録に切れた印が残る", async (resource, named) => {
  fsHook.free = SMALL_DISK;
  const { claude, proc, running, session, ...booted } = await bootScriptedHarnesses();
  t = booted.t;
  const ledgers = { subagent_ledger: join(t.dir, "scripted.subagents.jsonl"), hook_ledger: join(t.dir, "scripted.hooks.jsonl") };
  claude.ledgers = ledgers;
  const task = await running("floods the record");
  const container = await session(task.id);
  const [spawned] = await booted.event(task.id, "worker_spawned");
  const file = { ...ledgers, transcript: join(t.dir, `${task.id}.${spawned.id}.stream.jsonl`), stderr: join(t.dir, `${task.id}.${spawned.id}.stderr.log`) }[resource];

  if (resource === "transcript") proc.processes[0]!.stdout.write(FLOOD);
  else if (resource === "stderr") proc.processes[0]!.stderr.write(FLOOD);
  else await floodLedger(file);
  await until(() => expect(t.containers.forceReclaims).toContain(container));
  proc.emitExit(null, "SIGKILL");
  await until(async () => expect((await open()).map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]));

  const [stop] = await open();
  expect(stop.purpose).toContain(named);
  expect(stop.purpose).toContain(task.id);
  expect(readFileSync(file, "utf8")).toMatch(CUT);
});

it.each([
  ["Claude の subagent", "subagent_ledger", "1 MiB of subagent ledger", runClaude],
  ["Codex の subagent", "subagent_ledger", "1 MiB of subagent ledger", runCodex],
  ["Codex の hook", "hook_ledger", "1 MiB of hook ledger", runCodex],
] as const)("%s の台帳は、hook が書くその file が起動の形に載っている", async (_name, resource, named, run) => {
  fsHook.free = SMALL_DISK;
  const { exit, ledgers } = await run();

  await floodLedger(ledgers[resource]!);
  exit();

  await until(async () => expect((await open()).map((q) => q.purpose)).toEqual([expect.stringContaining(named)]));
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
async function bigWork({ commit }: { commit: boolean }, options: BootOptions = {}) {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace, ...options });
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
  expect(fsHook.tipCopies).toBeGreaterThan(0); // 上の 0 は、写しの dir の名前が変わって数えなくなったからではない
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
  const [failure, ...more] = asked.filter((q) => q.question_cancel_option === "abandon");
  expect(more).toEqual([]);
  expect(failure.title).toContain("over the limit of 2 MiB of work copied out of the task checkout");
  expect(failure.purpose).toContain("so the board reclaimed it");
  const kept = asked.find((q) => q.id !== failure.id);
  expect(kept.purpose).toContain("is over the limit of 2 MiB");
  expect(kept.purpose).toContain("once the board's temporary directory has more free space");
  for (const { title, purpose } of asked) expect(`${title}\n${purpose}`).not.toMatch(/could not (be )?read/);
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
  expect(stop.purpose).not.toContain("reclaimed"); // session は自分で終わった
  expect(onBranch()).toBeUndefined();

  fsHook.free = undefined;
  expect((await answer(stop, "the limit was raised")).status).toBe(200);

  expect(onBranch()).toBe(String(BIG.length));
  expect((await open()).map((q) => q.id)).toEqual([failure.id]);
});

it("決着した task の checkout が上限を超えても停止は立たない —— 成果はもう記録されている", async () => {
  const { task, next, onBranch } = await bigWork({ commit: true });
  // task の完了時レビューは next より先に枠を取るので、人間が next を前へ動かしておく(ADR 0524 決定1)
  await api(t.baseUrl, "POST", `/api/tasks/${next.id}/move`, { after: null });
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

it("区画が尽きて回収された session の作業が写しの上限も超えると、停止は区画の1つだけで、名前の場所は隔離されず、区画だけを広げた回答は拒まれ、一時置き場も広げれば運んでから走る", async () => {
  const { task, onBranch, checkout } = await bigWork({ commit: true });
  expect(checkout).toContain(`${t.area.path}/`);
  fsHook.free = SMALL_TMP;
  t.area.exhaust("disk");
  await t.clock.advance(10 * 1000);
  expect(t.containers.forceReclaims).toContain(String(sessionId(t.db, task.id)));
  t.worker.exitWith(task.id, KILLED);
  await vi.waitFor(async () => expect(await open()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();
  await t.clock.advance(HOUR);
  const [stop, ...more] = await open();
  expect(more).toEqual([]);
  expect(stop.purpose).toContain("disk space in the worker area");
  expect(existsSync(join(checkout, "big.bin"))).toBe(true);

  expect((await answer(stop, "the limit was raised")).json.error).toContain("the limit was not raised"); // 区画の大きさと比べる
  t.area.amounts.disk *= 2;
  t.area.exhaust();
  const tipStill = await answer(stop, "the limit was raised");
  expect(tipStill.status).toBe(409);
  expect(tipStill.json.error).toContain("still exceeds the limit of 2 MiB of work copied out of the task checkout");

  fsHook.free = undefined;
  expect((await answer(stop, "the limit was raised")).status).toBe(200);
  expect(onBranch()).toBe(String(BIG.length));
  await vi.waitFor(() => expect(started()).toEqual([task.id, task.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
});

it("写しの上限に当たって回収された session が終わる前に区画も尽きても、停止は最初の当たりの1つだけで、「この task を走らせない」は区画が尽きたままでも作業を失わない", async () => {
  const { task, checkout } = await bigWork({ commit: true });
  fsHook.free = SMALL_TMP;
  await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);
  t.area.exhaust("inodes");
  await t.clock.advance(10 * 1000);
  t.worker.exitWith(task.id, KILLED);
  await vi.waitFor(async () => expect(await open()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();
  const [stop] = await open();
  expect(stop.purpose).toContain("2 MiB of work copied out of the task checkout");

  expect((await answer(stop, "do not run this task")).status).toBe(200);

  expect((await open()).filter((q) => q.question_quarantine_kind === "workspace")).toEqual([]);
  expect((await events(task.id)).find((e) => e.kind === "task_checkout_held").payload).toMatchObject({ cause: "over_limit" });
  expect(existsSync(join(checkout, "big.bin"))).toBe(true);
});

it("メモリの停止への「この task を走らせない」は、作業も写しの上限を超えていれば、両方の資源を名指す failure question を1枚だけ立てる(ADR 0477 決定6)", async () => {
  const { task } = await bigWork({ commit: true });
  fsHook.free = SMALL_TMP;
  t.containers.hitAllotment(task.id, "memory");
  t.worker.exitWith(task.id, KILLED);
  await vi.waitFor(async () => expect(await open()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();
  const [stop] = await open();
  expect(stop.purpose).toContain("4096 MiB of memory");

  expect((await answer(stop, "do not run this task")).status).toBe(200);

  const [failure, ...more] = (await open()).filter((q) => q.parent_id === task.id && q.question_cancel_option === "abandon");
  expect(more).toEqual([]);
  expect(failure.purpose).toContain("4096 MiB of memory");
  expect(failure.purpose).toContain("2 MiB of work copied out of the task checkout");
});

/** Board call が立てた停止が開いている間に、上限を超える作業を残して session が終わった盤面 —— 停止は task を名指さない。 */
async function overLimitUnderBoardCallStop() {
  const recorder = recordingSpawn();
  const runtime = new FakeContainerRuntime(recorder.spawn);
  const work = await bigWork({ commit: true }, { containerRuntime: runtime, hostSkills: enumerateHostSkills });
  fsHook.free = SMALL_TMP;
  const pending = api(t.baseUrl, "GET", "/api/skills");
  await vi.waitFor(() => expect(recorder.calls).toHaveLength(1));
  runtime.hitAllotment(runtime.created.at(-1)!, "memory");
  recorder.emitExit(null, "SIGKILL");
  await pending;
  await vi.waitFor(async () => expect(await open()).toHaveLength(1));
  const [stop] = await open();
  t.worker.exitWith(work.task.id, { ...QUIET_EXIT });
  await vi.waitFor(async () => expect(await open()).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();
  return { ...work, stop };
}

it.each([
  ["まだ収まらない作業は盤面が持つ", false],
  ["収まるようになった作業は task branch へ運ぶ", true],
] as const)("Board call の停止が開いている間に終わった session の作業が上限を超えれば、「pickup を再開する」は取り分を検査せずに受理され、%s —— 名前の場所は隔離されない", async (_what, fits) => {
  const { task, checkout, onBranch, stop } = await overLimitUnderBoardCallStop();
  await t.clock.advance(HOUR); // 停止が名指さない解放も、poll は名前の場所の Quarantine に変えない
  expect((await open()).filter((q) => q.question_quarantine_kind).map((q) => q.id)).toEqual([stop.id]);

  if (fits) fsHook.free = undefined;
  expect((await answer(stop, "resume pickup")).status).toBe(200);
  await t.clock.advance(HOUR); // 停止が閉じた後の poll も、済んでいない解放に会わない

  const held = (await events(task.id)).find((e) => e.kind === "task_checkout_held");
  if (fits) {
    expect(onBranch()).toBe(String(BIG.length));
    expect(held).toBeUndefined();
  } else {
    expect(onBranch()).toBeUndefined();
    expect(held.payload).toMatchObject({ cause: "over_limit" });
    expect(existsSync(join(checkout, "big.bin"))).toBe(true);
  }
  expect((await open()).filter((q) => q.question_quarantine_kind)).toEqual([]);
});

/** 解放を記録した後の ref の比較だけを、disk の満杯で落とす。返り値で戻す。 */
async function fillDiskAtTheComparison(workspace: { path: string }): Promise<() => void> {
  const path = process.env.PATH;
  await shimGit({ fails: ["symbolic-ref -q HEAD", "fatal: write error: No space left on device", realpathSync(workspace.path)] });
  return () => { process.env.PATH = path; };
}

// 解放は記録済みで、もう一度答えてもやり直さない —— 撃ち直す後始末も無いので、checkout はこの回答が消す
it.each([["消せれば残さず", true], ["消せなくても", false]])("「the limit was raised」がやり直す解放が、運び終えた後に disk の満杯で落ちれば、checkout は%s、回答は満杯を言って拒まれる", async (_, removable) => {
  const { workspace, checkout, onBranch } = await tipOverLimit();
  const [stop] = await open();
  fsHook.free = undefined;
  const repair = await fillDiskAtTheComparison(workspace);
  if (!removable) chmodSync(dirname(checkout), 0o555);

  const refused = await answer(stop, "the limit was raised");
  repair();
  if (!removable) chmodSync(dirname(checkout), 0o755);

  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("No space left on device");
  expect(onBranch()).toBe(String(BIG.length));
  expect(existsSync(checkout)).toBe(!removable);
  expect((await answer(stop, "the limit was raised")).status).toBe(200);
});

it("「pickup を再開する」がやり直す解放が、運び終えた後に disk の満杯で落ちても、回答は通り、checkout は残らない", async () => {
  const { workspace, checkout, onBranch, stop } = await overLimitUnderBoardCallStop();
  fsHook.free = undefined;
  vi.spyOn(console, "error").mockImplementation(() => {});
  const repair = await fillDiskAtTheComparison(workspace);

  const passed = await answer(stop, "resume pickup");
  repair();

  expect(passed.status).toBe(200);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("could not be redone"), expect.objectContaining({ message: expect.stringContaining("No space left on device") }));
  expect(onBranch()).toBe(String(BIG.length));
  expect(existsSync(checkout)).toBe(false);
});

it("解放の前に cancel された task の作業が上限を超えても停止は立たず、作業は盤面が持つ", async () => {
  const { task, next, checkout } = await bigWork({ commit: true });
  fsHook.free = SMALL_TMP;
  const session = String(sessionId(t.db, task.id));
  t.containers.hold(task.id);
  t.worker.exitWith(task.id, { ...QUIET_EXIT });
  await vi.waitFor(async () => expect(await open()).toHaveLength(1));
  expect((await answer((await open())[0], "abandon")).status).toBe(200);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("cancelled");

  t.containers.fireEmpty(session);
  await released();

  expect((await open()).filter((q) => q.question_quarantine_kind)).toEqual([]);
  expect((await events(task.id)).find((e) => e.kind === "task_checkout_held").payload).toMatchObject({ cause: "over_limit" });
  expect(existsSync(join(checkout, "big.bin"))).toBe(true);
  await vi.waitFor(() => expect(started()).toEqual([task.id, next.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
});

it("停止への回答がやり直す解放も、別の盤面の家の印を持つ名前の場所へは運ばず、その workspace の Quarantine にする(ADR 0436 決定3・4)", async () => {
  const { workspace, onBranch } = await tipOverLimit();
  const [stop] = await open();
  markNamedPlace(workspace.path, "another-board-home", () => {});
  fsHook.free = undefined;

  await answer(stop, "the limit was raised");

  expect(onBranch()).toBeUndefined();
  const [quarantine] = (await open()).filter((q) => q.question_quarantine_kind === "workspace");
  expect(quarantine.purpose).toContain("another-board-home");
});

it("取り分の停止が開いていても、写しの上限に依らない済んでいない解放の Quarantine は poll が戻す(ADR 0369 決定4)", async () => {
  const { task, workspace } = await bigWork({ commit: false });
  t.containers.hitAllotment(task.id, "memory");
  markNamedPlace(workspace.path, "another-board-home", () => {}); // 名前の場所の事情で解放が済まない
  t.worker.exitWith(task.id, KILLED);
  await vi.waitFor(async () => expect((await open()).map((q) => q.question_quarantine_kind).sort()).toEqual(["workerAllotment", "workspace"]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();
  const quarantine = (await open()).find((q) => q.question_quarantine_kind === "workspace");
  // 受理が済まないまま閉じた形(setup のみ)
  t.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(quarantine.id);

  await t.clock.advance(HOUR);

  expect((await open()).map((q) => q.question_quarantine_kind).sort()).toEqual(["workerAllotment", "workspace"]);
});
