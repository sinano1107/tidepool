import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { BoardCall } from "../src/board-call.js";
import { enumerateHostSkills, enumerateToolsThrough, probeToolSurfaceCapability } from "../src/claude-worker.js";
import { FakeContainerRuntime, FakeWorkerArea, recordingSpawn, ScriptedWorker } from "./fakes.js";
import { api, type BootOptions, bootClaudeOn, bootTidepool, callAsTask, checkoutOf, claudeSpawnOf, failQuarantineQuestion, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, QUIET_EXIT, questions, queueWork, sessionId, shimGit, type Tidepool } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** 取り分の停止(GLOSSARY.md / ADR 0477 決定6): session が取り分に当たると回収し、worker の取り分という資源の
 *  Quarantine を1つ立てて pickup を止める。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const KILLED = { ...QUIET_EXIT, exit_code: null, signal: "SIGKILL" } as const;

const settle = () => new Promise((resolve) => setImmediate(resolve));
const stops = async () => (await questions(t)).filter((q) => q.question_quarantine_kind === "workerAllotment");
const answer = (question: { id: string }, text: string) => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: [text] });
const events = async (id: string): Promise<any[]> => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json;
const queueOrder = async () => (await api(t.baseUrl, "GET", "/api/queue")).json.tasks.map((x: any) => x.id);
const released = () => vi.waitFor(async () => expect((await api(t.baseUrl, "GET", "/api/queue")).json.teardown).toBeUndefined(), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 走っている session がメモリの取り分に当たり、後ろに1つ task が待つ盤面。 */
async function hitByWorker(options: BootOptions = {}) {
  const workspace = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace, ...options });
  const task = queueWork(t, "eats memory");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([task.id]);
  const next = queueWork(t, "waits behind it");
  writeFileSync(join(checkoutOf(t.db, task.id), "draft.txt"), "unfinished\n");
  t.containers.hitAllotment(task.id, "memory");
  t.worker.exitWith(task.id, KILLED);
  await settle();
  return { task, next, workspace };
}

it("session が取り分に当たると回収され、task は位置を変えずに todo へ戻り、停止の question が1つだけ出て次の task は走らない", async () => {
  const { task, next, workspace } = await hitByWorker();

  expect(t.containers.forceReclaims).toContain(String(sessionId(t.db, task.id)));
  const open = (await questions(t)).filter((q) => q.status === "todo");
  expect(open.map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]);
  // どの session のどの資源か(spec #4472 の user story 12)
  expect(open[0].purpose).toContain(task.id);
  expect(open[0].purpose).toContain("4096 MiB of memory");
  // 回収された session も slot-release tree rule と後始末を経る: 途中の成果はタスクブランチに残り、枠は空いている
  await released();
  expect(git(workspace.path, "show", `task/${task.id}:draft.txt`)).toBe("unfinished");

  await t.clock.advance(HOUR);

  expect(t.worker.started.map((x) => x.id)).toEqual([task.id]);
  const queue = (await api(t.baseUrl, "GET", "/api/queue")).json;
  expect(queue.halts).toEqual([{ kind: "workerAllotment" }]);
  expect(queue.tasks.filter((x: any) => [task.id, next.id].includes(x.id)).map((x: any) => [x.id, x.status])).toEqual([
    [task.id, "skipped"],
    [next.id, "todo"], // 盤面全体の停止は行の性質ではない(ADR 0068 決定4)
  ]);
});

it("「取り分を広げた」は、導き直した取り分が広がっていなければ両方の値を名指して拒み、広がっていれば受理して task が元の位置から走る", async () => {
  const { task, next } = await hitByWorker();
  await released();
  const [stop] = await stops();

  const refused = await answer(stop, "the limit was raised");
  expect(refused.status).toBe(409);
  expect((await stops())[0].status).toBe("todo");

  t.containers.allotments.worker_session = { memory: 3072 * 1024 ** 2, pids: 4096 }; // 別の資源だけ広げても解けない
  const lower = await answer(stop, "the limit was raised");
  expect(lower.status).toBe(409);
  expect(lower.json.error).toContain("3072 MiB of memory");
  expect(lower.json.error).toContain("4096 MiB of memory");

  t.containers.allotments.worker_session = { memory: 4097 * 1024 ** 2, pids: 2048 };
  expect((await answer(stop, "the limit was raised")).status).toBe(200);

  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id, task.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  expect((await queueOrder()).indexOf(task.id)).toBeLessThan((await queueOrder()).indexOf(next.id));

  // 走り直した session は、広げる前の値で切られたこと(ADR 0104 決定4)と、残した commit の題を読む
  const { history } = JSON.parse((await callAsTask(t, task.id, "get_current_task", {})).content[0].text);
  expect(history).toEqual([
    { id: expect.any(Number), interrupted_by_limit: { limit: "memory", amount_at_that_time: "4096 MiB of memory" } },
    { id: expect.any(Number), commits: `WIP: task ${task.id} — eats memory` },
  ]);
});

it("どちらの選択肢でもない回答は「取り分を広げた」と同じ検査に掛かる", async () => {
  await hitByWorker();
  await released();
  const [stop] = await stops();

  expect((await answer(stop, "do not run this task, please")).status).toBe(409);
  expect((await questions(t)).filter((q) => q.status === "todo").map((q) => q.id)).toEqual([stop.id]);
});

it("取り分を導けないホストでは「取り分を広げた」を拒み、前提検査の理由を言う", async () => {
  await hitByWorker();
  await released();
  t.containers.allotments.worker_session = { memory: 8192 * 1024 ** 2, pids: 2048 };
  t.containers.scriptPreflight("the memory controller is not delegated");

  const refused = await answer((await stops())[0], "the limit was raised");

  expect(refused.status).toBe(409);
  expect(refused.json.error).toContain("the memory controller is not delegated");
});

it("「この task を走らせない」は停止を解き、当たった資源を名指す failure question を立てて、次の task が走る", async () => {
  const { task, next } = await hitByWorker();
  await released();
  const [stop] = await stops();
  expect(stop.question_items[0].options).toEqual(["the limit was raised", "do not run this task"]);

  expect((await answer(stop, "do not run this task")).status).toBe(200);

  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id, next.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([]);
  const [failure, ...more] = (await questions(t)).filter((q) => q.status === "todo");
  expect(more).toEqual([]);
  expect(failure.parent_id).toBe(task.id);
  expect(failure.question_items[0].options).toEqual(["retry", "abandon"]);
  expect(failure.purpose).toContain("4096 MiB of memory");
});

it("「この task を走らせない」の failure question が書けなければ、停止の回答も残らない(ADR 0405)", async () => {
  await hitByWorker();
  await released();
  const [stop] = await stops();
  const repair = failQuarantineQuestion(t.db);

  await answer(stop, "do not run this task").catch(() => {}); // 500 の本文は JSON でない
  expect((await stops()).map((q) => q.status)).toEqual(["todo"]);

  repair();
  expect((await answer(stop, "do not run this task")).status).toBe(200);
});

it("「この task を走らせない」は、その session の後始末が終わるまで拒む", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const task = queueWork(t, "eats memory");
  await t.clock.advance(HOUR);
  const session = String(sessionId(t.db, task.id));
  t.containers.hold(session);
  t.containers.hitAllotment(task.id, "pids");
  t.worker.exitWith(task.id, KILLED);
  await settle();
  const [stop] = await stops();

  expect((await answer(stop, "do not run this task")).status).toBe(409);
  expect((await questions(t)).filter((q) => q.status === "todo").map((q) => q.id)).toEqual([stop.id]);

  t.containers.fireEmpty(session);
  await released();
  expect((await answer(stop, "do not run this task")).status).toBe(200);
});

it("停止の間に cancel された task には、「この task を走らせない」は停止を解くだけで failure question を立てない", async () => {
  const { task } = await hitByWorker();
  await released();
  expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/cancel`, { reason: "not needed" })).status).toBe(200);

  expect((await answer((await stops())[0], "do not run this task")).status).toBe(200);

  expect((await questions(t)).filter((q) => q.status === "todo")).toEqual([]);
});

it("停止は再起動をまたいで残り、「取り分を広げた」は再起動の後に導き直した取り分と比べられる", async () => {
  const { task, workspace } = await hitByWorker();
  await released();
  await t.stopServer();

  t = await bootTidepool({ dir: t.dir, workspace });
  const [stop] = await stops();
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([{ kind: "workerAllotment" }]);
  expect((await answer(stop, "the limit was raised")).status).toBe(409); // VM を大きくせずに立て直しただけ
  await t.stopServer();

  const larger = new FakeContainerRuntime();
  larger.allotments.worker_session = { memory: 8192 * 1024 ** 2, pids: 2048 };
  t = await bootTidepool({ dir: t.dir, workspace, containerRuntime: larger });
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);

  expect((await answer((await stops())[0], "the limit was raised")).status).toBe(200);
  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
});

/** skill の列挙(Board call)が取り分に当たる。 */
async function hitByBoardCall(options: BootOptions = {}) {
  const recorder = recordingSpawn();
  const runtime = new FakeContainerRuntime(recorder.spawn);
  t = await bootTidepool({ containerRuntime: runtime, hostSkills: enumerateHostSkills, ...options });
  const enumerate = async () => {
    const before = recorder.calls.length;
    const pending = api(t.baseUrl, "GET", "/api/skills");
    await vi.waitFor(() => expect(recorder.calls).toHaveLength(before + 1));
    runtime.hitAllotment(runtime.created.at(-1)!, "memory");
    recorder.emitExit(null, "SIGKILL");
    await pending;
    await settle();
  };
  await enumerate();
  return { runtime, enumerate };
}

it("Board call が取り分に当たると同じ停止が1つ立ち、唯一の選択肢「pickup を再開する」は、取り分が同じでも受理されて待っていた task が走り、また当たれば停止がまた1つ立つ", async () => {
  const { enumerate } = await hitByBoardCall();

  await enumerate(); // 開いている間の2度目の当たりは何も足さない
  const [stop, ...more] = await stops();
  expect(more).toEqual([]);
  expect(stop.question_items[0].options).toEqual(["resume pickup"]);
  expect(stop.purpose).toContain("skill enumeration");
  expect(stop.purpose).toContain("512 MiB of memory");
  expect(stop.purpose).toContain("cannot tell whether the limit is too small or the call ran away");
  expect(stop.purpose).toContain("opens again if a Board call reaches its limit again");
  expect(stop.purpose).toContain("update tidepool to a version with a larger limit");
  expect(stop.purpose).toContain("a larger host does not raise it");
  const waiting = queueWork(t, "waits for the stop");
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);

  expect((await answer(stop, "resume pickup")).status).toBe(200);
  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([waiting.id]));

  await enumerate();
  const [again, ...others] = await stops();
  expect(others).toEqual([]);
  expect(again.id).not.toBe(stop.id);
});

it("Board call の停止は「pickup を再開する」の完全一致だけが検査を通らず、ほかの回答は取り分が広がっていなければ拒まれて開いたまま、広がっていれば「取り分を広げた」で解ける", async () => {
  const { runtime } = await hitByBoardCall();
  const [stop] = await stops();

  for (const text of ["do not run this task", "the limit was raised", "resume pickup, please"]) {
    expect((await answer(stop, text)).status).toBe(409);
    expect((await stops()).map((q) => [q.id, q.status])).toEqual([[stop.id, "todo"]]);
  }

  runtime.allotments.board_call = { memory: 1024 * 1024 ** 2, pids: 256 };
  expect((await answer(stop, "the limit was raised")).status).toBe(200);
  expect(await stops()).toEqual([]);
});

it("前提検査が成り立たないホストでも「pickup を再開する」は受理され、pickup は封じ込めの停止が止める", async () => {
  const { runtime } = await hitByBoardCall({ harnessContainment: async () => ({ available: true }) });
  runtime.scriptPreflight("the memory controller is not delegated");
  queueWork(t, "waits for the host");

  expect((await answer((await stops())[0], "resume pickup")).status).toBe(200);

  await vi.waitFor(async () => expect((await questions(t)).map((q) => q.question_quarantine_kind)).toEqual(["harnessContainment"]));
  expect(t.worker.started).toEqual([]);
});

it("worker session の停止に「pickup を再開する」と答えても、検査なしには解けない", async () => {
  await hitByWorker();
  await released();
  const [stop] = await stops();

  expect((await answer(stop, "resume pickup")).status).toBe(409);
  expect((await stops()).map((q) => [q.id, q.status])).toEqual([[stop.id, "todo"]]);
});

it("Board call の停止の間に走っていた worker session も当たると question は1つのままで、再開の後に task がもう一度走り、また当たれば2択の停止が立つ", async () => {
  const { enumerate } = await hitByBoardCall();
  await answer((await stops())[0], "resume pickup");
  const task = queueWork(t, "eats memory");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([task.id]);
  const next = queueWork(t, "waits behind it");
  const workerHits = async () => {
    t.containers.hitAllotment(task.id, "memory");
    t.worker.exitWith(task.id, KILLED);
    await settle();
    await released();
  };

  await enumerate();
  const [stop] = await stops();
  await workerHits();

  expect((await questions(t)).map((q) => q.id)).toEqual([stop.id]);
  expect((await queueOrder()).filter((id: string) => [task.id, next.id].includes(id))).toEqual([task.id, next.id]);
  // 当たった事実は task の event に残る
  expect((await events(task.id)).find((e) => e.kind === "session_stopped_by_resource").payload.reason).toContain("4096 MiB of memory");

  expect((await answer(stop, "resume pickup")).status).toBe(200);
  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id, task.id]), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await workerHits();

  const [own, ...more] = await questions(t);
  expect(more).toEqual([]);
  expect(own.question_items[0].options).toEqual(["the limit was raised", "do not run this task"]);
  expect(own.purpose).toContain(task.id);
});

it("pickup の skill の列挙が取り分に当たっても task の失敗にせず、開くのは停止1つだけで、task は todo へ戻って解けた後に走り直す", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => errors.mockRestore());
  const booted = await bootClaudeOn(await makeWorkspace("sandbox"), { skillPings: {} });
  t = booted.t;
  const { proc } = booted;
  const task = queueWork(t, "needs its skills enumerated");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

  for (const call of t.containers.created.filter((id) => id.startsWith("board-call-"))) t.containers.hitAllotment(call, "memory");
  proc.emitExit(null, "SIGKILL");
  await vi.waitFor(async () => expect((await events(task.id)).map((e) => e.kind)).toContain("pickup_stopped"), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();

  expect((await questions(t)).map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]);
  const history = await events(task.id);
  expect(history.map((e) => e.kind)).not.toContain("spawn_failed");
  expect(history.find((e) => e.kind === "pickup_stopped").payload).toMatchObject({ quarantine: "workerAllotment" });
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("todo");
  // 開いている間の2度目の当たりは question を足さず、log に残る
  expect(errors.mock.calls.flat().filter((line) => /Board call reached its limit of 512 MiB of memory/.test(String(line)))).toHaveLength(1);

  expect((await answer((await stops())[0], "resume pickup")).status).toBe(200);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(4), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
});

it("pickup の前の封じ込めの probe が取り分に当たっても Harness は隔離せず、開くのは停止1つだけで task は拾われない", async () => {
  const recorder = recordingSpawn();
  let call!: BoardCall;
  let worker!: ScriptedWorker;
  let probing = false; // 起動時の検査は通す
  t = await bootTidepool({
    containerRuntime: new FakeContainerRuntime(recorder.spawn),
    workerAdapter: (deps) => {
      call = deps.boardCall;
      return (worker = new ScriptedWorker(deps.clock));
    },
    harnessContainment: async () => (probing ? probeToolSurfaceCapability(enumerateToolsThrough(call)) : { available: true }),
  });
  probing = true;
  queueWork(t, "waits behind the probe");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(recorder.calls).toHaveLength(1));

  t.containers.hitAllotment(t.containers.created[0]!, "memory");
  recorder.emitExit(null, "SIGKILL");
  await vi.waitFor(async () => expect(await stops()).toHaveLength(1));
  await settle();

  expect((await questions(t)).map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]);
  expect(worker.started).toEqual([]);
});

// ── worker の区画(ADR 0477 決定4)──────────────────────────────────────

const GIB = 1024 ** 3;
const AREA_TICK = 10 * 1000;

it("走っている間に区画が尽きると、その session を回収して停止が1つ立ち、途中の成果は失われず、区画を広げれば元の位置から走る", async () => {
  const workspace = await makeWorkspace("sandbox");
  const booted = await bootClaudeOn(workspace);
  t = booted.t;
  const { proc } = booted;
  const task = queueWork(t, "fills the area");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  const next = queueWork(t, "waits behind it");
  writeFileSync(join(checkoutOf(t.db, task.id), "draft.txt"), "unfinished\n");

  t.area.exhaust("disk");
  await t.clock.advance(AREA_TICK);
  expect(t.containers.forceReclaims).toEqual([String(sessionId(t.db, task.id))]);
  proc.emitExit(null, "SIGKILL");
  await vi.waitFor(async () => expect(await stops()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();

  const open = (await questions(t)).filter((q) => q.status === "todo");
  expect(open.map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]);
  expect(open[0].purpose).toContain(task.id);
  expect(open[0].purpose).toContain("20480 MiB of disk space in the worker area");
  // 後始末は区画が尽きたまま走る —— 盤面は自分の置き場でだけ写しを作る
  expect(git(workspace.path, "show", `task/${task.id}:draft.txt`)).toBe("unfinished");

  expect((await answer(open[0], "the limit was raised")).status).toBe(409);
  t.area.amounts.disk = 40 * GIB;
  t.area.exhaust();
  expect((await answer(open[0], "the limit was raised")).status).toBe(200);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  expect(claudeSpawnOf(proc, next.id)).toBeUndefined();
});

it("区画が尽きた直後に自分で終わった session も、空きを読む前に置き場を消した exit にはならない", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const task = queueWork(t, "runs out and exits");
  await t.clock.advance(HOUR);

  t.area.exhaust("inodes");
  t.worker.exitWith(task.id, QUIET_EXIT); // exit の観測より前に空きを読んだ tick は無い
  await released();

  expect((await stops()).map((q) => q.purpose)).toEqual([expect.stringContaining("1000000 files and directories in the worker area")]);
});

it("task の checkout を区画に作れない pickup は、workspace も task も責めずに停止を1つ立て、task は位置を変えずに todo へ戻る", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const task = queueWork(t, "does not fit");
  const next = queueWork(t, "waits behind it");
  // checkout を作る fetch だけが `--update-head-ok` を持つ。作りかけは消えるので、その後の空きの読みには何も残らない
  await shimGit({ fails: ["--update-head-ok", "error: unable to write file: No space left on device"] });

  await t.clock.advance(HOUR);
  await vi.waitFor(async () => expect(await stops()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();

  expect((await questions(t)).map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]);
  const history = await events(task.id);
  expect(history.map((e) => e.kind)).not.toContain("spawn_failed");
  expect(history.find((e) => e.kind === "pickup_stopped").payload).toMatchObject({ quarantine: "workerAllotment" });
  expect(t.worker.started).toEqual([]);
  expect(await queueOrder()).toEqual([task.id, next.id]);
  expect((await stops())[0].question_items[0].options).toEqual(["the limit was raised", "do not run this task"]);
});

it("pickup の準備の間に区画が尽きても worker は起動せず、task は停止と一緒に todo へ戻る", async () => {
  const booted = await bootClaudeOn(await makeWorkspace("sandbox"), { skillPings: {} });
  t = booted.t;
  const task = queueWork(t, "prepares in a full area");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(booted.proc.calls).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

  t.area.exhaust("disk");
  await t.clock.advance(AREA_TICK);
  for (const { stdout } of booted.proc.processes) stdout.write(`${JSON.stringify({ type: "system", subtype: "init", skills: [], agents: [], slash_commands: [] })}\n`);
  await settle();
  booted.proc.emitExit(0, null);
  await vi.waitFor(async () => expect(await stops()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();

  expect(claudeSpawnOf(booted.proc, task.id)).toBeUndefined();
  // 並んで走っていた準備の Board call でなく、この task の session の当たり
  expect((await questions(t)).map((q) => [q.question_quarantine_kind, q.question_items[0].options])).toEqual([["workerAllotment", ["the limit was raised", "do not run this task"]]]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("todo");
});

it("worker session の居ない間に区画が尽きた Board call の停止も「pickup を再開する」だけを出し、直し方はコードの定数でなく区画を広げることを言う", async () => {
  const recorder = recordingSpawn();
  t = await bootTidepool({ containerRuntime: new FakeContainerRuntime(recorder.spawn), hostSkills: enumerateHostSkills });
  const pending = api(t.baseUrl, "GET", "/api/skills");
  await vi.waitFor(() => expect(recorder.calls).toHaveLength(1));

  t.area.exhaust("disk");
  recorder.emitExit(null, "SIGKILL");
  await pending;

  const [stop] = await stops();
  expect(stop.question_items[0].options).toEqual(["resume pickup"]);
  expect(stop.purpose).toContain("disk space in the worker area");
  expect(stop.purpose).toContain("make the worker area larger");
  expect(stop.purpose).not.toContain("update tidepool");
  // ほかの回答は、区画の大きさを読み直す検査に掛かる
  expect((await answer(stop, "the limit was raised")).status).toBe(409);
  expect((await answer(stop, "resume pickup")).status).toBe(200);
});

it("区画の前提検査が不成立の盤面は、容器の前提検査と同じ確認 question を立て、pickup も Board call も起こさない", async () => {
  const area = new FakeWorkerArea();
  area.scriptPreflight("the worker area is missing");
  const recorder = recordingSpawn();
  t = await bootTidepool({ workerArea: area, containerRuntime: new FakeContainerRuntime(recorder.spawn), hostSkills: enumerateHostSkills });
  queueWork(t, "waits for the area");
  await t.clock.advance(HOUR);

  const [question, ...more] = await questions(t);
  expect(more).toEqual([]);
  expect(question.question_quarantine_kind).toBe("containment");
  expect(question.purpose).toContain("the worker area is missing");
  expect(t.worker.started).toEqual([]);
  expect((await api(t.baseUrl, "GET", "/api/skills")).json).toEqual({ skills: [], degraded: true });
  expect(recorder.calls).toEqual([]);
});

// adapter の session の置き場は tests/worker-adapter-contract.test.ts。ここに現れるのは、scheduler が作る checkout と、口を通る Board call
it("盤面の pickup は task の checkout と準備の Board call の置き場を区画の下に作り、ホストの一時置き場には何も作らない(ADR 0477 決定4)", async () => {
  const hostTemp = realpathSync(await tempDir("tidepool-host-temp-"));
  const booted = await bootClaudeOn(await makeWorkspace("sandbox"), { skillPings: {} });
  t = booted.t;
  const { proc } = booted;
  vi.stubEnv("TMPDIR", hostTemp);
  onTestFinished(() => void vi.unstubAllEnvs());
  const task = queueWork(t, "writes only in the area");
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(proc.calls).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT });

  const checkout = checkoutOf(t.db, task.id);
  expect(checkout).toContain(`${t.area.path}/`);
  for (const { env } of proc.calls) {
    expect(env.TMPDIR).toContain(`${t.area.path}/`);
    expect(env.CLAUDE_CONFIG_DIR).toContain(`${t.area.path}/`);
  }
  expect(readdirSync(hostTemp)).toEqual([]);
});

it("checkout の settings を隠す間に区画が尽きた pickup は、workspace を隔離せずに停止を立てる", async () => {
  const workspace = await makeWorkspace("sandbox");
  mkdirSync(join(workspace.path, ".claude"));
  writeFileSync(join(workspace.path, ".claude", "settings.json"), "{}\n");
  git(workspace.path, "add", "-A");
  git(workspace.path, "commit", "--quiet", "-m", "settings");
  const booted = await bootClaudeOn(workspace);
  t = booted.t;
  const task = queueWork(t, "cannot hide the settings");
  await shimGit({ fails: ["sparse-checkout", "error: unable to write file: No space left on device"] });

  await t.clock.advance(HOUR);
  await vi.waitFor(async () => expect(await stops()).toHaveLength(1), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  await released();

  expect((await questions(t)).map((q) => q.question_quarantine_kind)).toEqual(["workerAllotment"]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("todo");
  expect(booted.proc.calls).toEqual([]);
});
