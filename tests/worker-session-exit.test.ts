import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ResourceStop } from "../src/events.js";
import { FAILED_TEARDOWN_QUESTION_TITLE, UNCLOSED_SESSION_QUESTION_TITLE } from "../src/quarantine.js";
import type { HarnessSession } from "../src/worker-session.js";
import { FakeAttributionClient, FakeContainerRuntime, recordingSpawn, type ScriptedHarness, scriptedExit } from "./fakes.js";
import {
  api,
  bootScriptedHarnesses,
  callAsTask,
  checkoutOf,
  failEventInsert,
  failQuarantineQuestion,
  failTeardownMark,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  leaveReadOnlyFixture,
  questions,
  queueWork,
  SCRIPTED_WATCHDOG,
  silenceErrors,
  type Tidepool,
  unhandledRejectionsDuring,
  until,
} from "./harness.js";

/** worker session の終わり方 —— 起動の失敗の記録(process が起きなかったものも含む)と、process を起こしてから片付けるまで(ADR 0544 決定1・3)—— を、
 *  偽の Harness と偽の容器で、盤面の上で言う。解決・検査・起動の記録は worker-session.test.ts。 */
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const MIN = 60 * 1000;
const settle = () => new Promise((resolve) => setImmediate(resolve));

const titles = async (t: Tidepool): Promise<string[]> => (await questions(t)).map((question) => question.title);
const openKinds = async (t: Tidepool): Promise<string[]> =>
  (await questions(t)).filter((question) => question.status === "todo" && question.question_quarantine_kind !== null).map((question) => question.question_quarantine_kind).sort();
const accept = async (t: Tidepool, title: string, answer = "repaired by hand") => {
  const question = (await questions(t)).find((candidate) => candidate.title === title && candidate.status === "todo");
  return (await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: [answer] })).status;
};
const queue = async (t: Tidepool) => (await api(t.baseUrl, "GET", "/api/queue")).json;

const DRIFT = { quarantine: "containment", value: null, reason: "the tool surface drifted" } as const satisfies ResourceStop;
/** 封じ込めの停止への回答が検査を通る盤面。 */
const CONTAINED = { harnessContainment: async () => ({ available: true as const }) };
const AUTH = { quarantine: "providerAuth", value: "anthropic", reason: "HTTP 401" } as const satisfies ResourceStop;
const enoent = () => Object.assign(new Error("spawn scripted ENOENT"), { code: "ENOENT", syscall: "spawn scripted" });

describe("起きなかった process(ADR 0118 / ADR 0544 決定3)", () => {
  /** 起きた後の配線(`exit` を聞く手)だけが投げる子。 */
  function brokenWiring() {
    const proc = recordingSpawn();
    return {
      ...proc,
      spawn: ((command, args, opts) => {
        const child = proc.spawn(command, args, opts);
        return { ...child, on: (event: string, listener: never) => { if (event === "exit") throw new Error("the wiring blew up"); child.on(event as never, listener); } } as typeof child;
      }) as typeof proc.spawn,
    };
  }

  it.each<[string, () => Pick<ReturnType<typeof recordingSpawn>, "spawn" | "killed" | "emitError">, string]>([
    ["spawn が投げれば", () => ({ ...recordingSpawn(), spawn: () => { throw new Error("spawn blew up"); } }), "spawn blew up"],
    ["spawn の後の配線が投げれば", brokenWiring, "the wiring blew up"],
  ])("%s、spawn_failed 1つと failure question 1枚になり、一時 dir と走行中の印を残さず、続く spawn の error は2行目を書かない", async (_name, child, message) => {
    const { spawn, killed, emitError } = child();
    const { t, claude, sessions, event, released } = await bootScriptedHarnesses({ containerRuntime: new FakeContainerRuntime(spawn) });
    const task = queueWork(t, "never runs");
    await t.clock.advance(HOUR);
    await until(async () => expect(await event(task.id, "spawn_failed")).toHaveLength(1));
    await released();
    sessions.gracefulStop(task.id);
    emitError(enoent());
    await settle();

    expect((await event(task.id, "spawn_failed")).map((failed) => [failed.origin, failed.payload])).toEqual([["board", { kind: "spawn_failed", error_code: null, message }]]);
    expect(await event(task.id, "worker_spawned")).toHaveLength(1);
    expect(await titles(t)).toEqual(["worker never started for task: never runs"]);
    expect(killed).toEqual([]);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("process の error は、spawn の失敗なら code つきの spawn_failed になって後始末は「走らなかった session」として進み、ほかの error なら session は走り続ける", async () => {
    const { t, proc, claude, sessions, running, event, status, released, session } = await bootScriptedHarnesses();
    const task = await running("fails to spawn");
    t.containers.hold(task.id);

    proc.emitError(Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" }));
    expect(await status(task.id)).toBe("in_progress");
    expect(await event(task.id, "spawn_failed")).toEqual([]);
    sessions.gracefulStop(task.id);
    expect(proc.killed).toEqual(["SIGINT"]);

    proc.emitError(enoent());
    sessions.gracefulStop(task.id);
    expect((await event(task.id, "spawn_failed")).map((failed) => [failed.actor_id, failed.origin, failed.payload])).toEqual([["deckhand", "board", { kind: "spawn_failed", error_code: "ENOENT", message: "spawn scripted ENOENT" }]]);
    expect((await queue(t)).teardown).toMatchObject({ taskId: task.id, settlement: "never_ran" });
    expect(proc.killed).toEqual(["SIGINT"]);
    expect(claude.leftDirs(task.id)).toEqual([]);

    t.containers.fireEmpty(await session(task.id));
    await released();
    expect(await status(task.id)).toBe("blocked");
  });

  it.each<[string, (t: Tidepool) => () => void, (harness: ScriptedHarness) => void, (proc: ReturnType<typeof recordingSpawn>) => void, string]>([
    ["検査の失敗の spawn_failed", (t) => failEventInsert(t.db, "spawn_failed"), (harness) => { harness.answer = async () => ({ cannotRun: { error_code: null, message: "it cannot run" } }); }, () => {}, "it cannot run"],
    ["spawn の error の spawn_failed", (t) => failEventInsert(t.db, "spawn_failed"), () => {}, (proc) => proc.emitError(enoent()), "spawn scripted ENOENT"],
    ["spawn の error の後始末の印", (t) => failTeardownMark(t.db), () => {}, (proc) => proc.emitError(enoent()), "spawn scripted ENOENT"],
  ])("%sの書き込みが投げれば、外へ抜けず落ちた後始末になり、受理が失敗を1度だけ書く(ADR 0342 決定5・6 / #2036)", async (_name, breakWrite, script, fail, message) => {
    silenceErrors();
    const { t, proc, claude, event, status, released } = await bootScriptedHarnesses();
    script(claude);
    const repair = breakWrite(t);
    const task = queueWork(t, "never runs");

    expect(await unhandledRejectionsDuring(async () => {
      await t.clock.advance(HOUR);
      await until(() => expect(claude.checked).toHaveLength(1));
      await settle();
      fail(proc);
      await until(async () => expect(await titles(t)).toEqual([FAILED_TEARDOWN_QUESTION_TITLE]));
    })).toEqual([]);
    expect(await event(task.id, "spawn_failed")).toEqual([]);
    expect(await status(task.id)).toBe("in_progress");
    expect(claude.leftDirs(task.id)).toEqual([]);

    repair();
    expect(await accept(t, FAILED_TEARDOWN_QUESTION_TITLE)).toBe(200);
    await released();
    expect((await event(task.id, "spawn_failed")).map((failed) => failed.payload.message)).toEqual([message]);
    expect(await titles(t)).toContain("worker never started for task: never runs");
  });

  it("失敗を落ちた後始末としてさえ書けなければ記録済みと読まず、次の spawn の error が書く(ADR 0342 決定5)", async () => {
    silenceErrors();
    const { t, proc, running, event } = await bootScriptedHarnesses();
    const task = await running("never runs");
    const repairs = [failEventInsert(t.db, "spawn_failed"), failQuarantineQuestion(t.db)];

    expect(() => proc.emitError(enoent())).toThrow();
    for (const repair of repairs) repair();
    proc.emitError(enoent());

    expect(await event(task.id, "spawn_failed")).toHaveLength(1);
  });

  it.each<[string, (harness: ScriptedHarness, full: () => Error) => void]>([
    ["起動の形を組む手の失敗", (harness, full) => { harness.runsWith({ launchForm: () => { throw full(); } }); }],
    ["走らせられないという答えの原因", (harness, full) => { harness.answer = async () => ({ cannotRun: { error_code: "ENOSPC", message: "no copy" }, cause: full() }); }],
  ])("%sが区画の尽きたことなら、failure question でなく取り分の停止になり、task は todo へ戻る(ADR 0477 決定6)", async (_name, script) => {
    const { t, claude, status, released } = await bootScriptedHarnesses();
    // 作り手は作りかけを消してから投げるので、区画の空きを読んでも見えない —— 見えるのは失敗そのものからだけ
    script(claude, () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC", path: join(t.areaPath, "a-session-dir") }));
    const task = queueWork(t, "runs out of the area");
    await t.clock.advance(HOUR);
    await released();

    expect(await openKinds(t)).toEqual(["workerAllotment"]);
    expect(await titles(t)).toHaveLength(1);
    expect(await status(task.id)).toBe("todo");
    expect(claude.leftDirs(task.id)).toEqual([]);
  });
});

describe("出力の読み切り(ADR 0201)", () => {
  /** 読んだ行と、exit で聞かれた root の事実を、exit の事実に写す。 */
  const echoing = (): Partial<HarnessSession> => {
    const lines: string[] = [];
    return {
      readLine: (line) => void lines.push(line),
      exit: (root) => scriptedExit({ fields: { last_message: lines.join("|"), reported_error: `${root.exit_code}: ${root.stderr_tail}` } }),
    };
  };

  it("root の exit で強制回収し、記録は読み切りまで待つ —— その間に届いた行も、改行の無い最後の行も Harness が読み、exit の事実が worker_exited と failure question に載る", async () => {
    const said = silenceErrors();
    const { t, proc, claude, running, event, status, released, session } = await bootScriptedHarnesses();
    claude.runsWith(echoing());
    const task = await running("exits with late output");
    const [spawned] = await event(task.id, "worker_spawned");
    const { stdout, stderr } = proc.processes[0]!;
    stdout.write("first\n");
    await settle();

    proc.emitExitOnlyAt(0, 1, null);
    await settle();
    expect(t.containers.forceReclaims).toEqual([await session(task.id)]);
    expect(await event(task.id, "worker_exited")).toEqual([]);
    expect(await status(task.id)).toBe("in_progress");
    expect(claude.leftDirs(task.id)).toHaveLength(1);

    stdout.write("second\nunterminated");
    stderr.write("LAST-STDERR\n");
    await settle();
    proc.emitCloseAt(0, 1, null);
    await released();

    const [exited, ...more] = await event(task.id, "worker_exited");
    expect(more).toEqual([]);
    expect(exited).toMatchObject({ actor_id: "deckhand", origin: "board" });
    // 観測していない印と読めなかった印は起動時の復旧だけが書く(ADR 0315 決定2 / ADR 0432 決定1)
    expect(exited.payload).toEqual({
      kind: "worker_exited",
      exit_code: 1,
      signal: null,
      stderr_tail: "LAST-STDERR",
      reported_error: "1: LAST-STDERR",
      last_message: "first|second|unterminated",
      worker_spawned_event_id: spawned.id,
      output_closed: true,
      usage: null,
      model_swaps: [],
      refusals: [],
      turn_ran: true,
      allowlist_refusals: {},
    });
    const [question, ...others] = await questions(t);
    expect(others).toEqual([]);
    expect(question.title).toBe("worker exited without reporting: exits with late output");
    expect(question.purpose).toContain("exit code 1");
    expect(question.purpose).toContain("last message from the worker:\nfirst|second|unterminated\n\nerror reported by the CLI:\n1: LAST-STDERR\n\nstderr tail:\nLAST-STDERR");
    expect(await status(task.id)).toBe("blocked");
    expect(claude.leftDirs(task.id)).toEqual([]);
    expect(said).toHaveBeenCalledWith("[worker] scripted exited with 1");
  });

  it("読み切りが回収 timeout までに来なければ、それまでに読めた分で記録する", async () => {
    const { t, proc, claude, running, event, released } = await bootScriptedHarnesses();
    claude.runsWith(echoing());
    const task = await running("never closes its output");
    proc.processes[0]!.stdout.write("first\nunterminated");
    proc.processes[0]!.stderr.write("stuck\n");
    await settle();

    proc.emitExitOnlyAt(0, 0, null);
    await t.clock.advance(SCRIPTED_WATCHDOG.reclaimTimeout);
    await released();

    expect((await event(task.id, "worker_exited")).map((exited) => exited.payload)).toMatchObject([{ exit_code: 0, output_closed: false, last_message: "first|unterminated", stderr_tail: "stuck" }]);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("stdout と stderr は、その session の worker_spawned の id を名前に持つ file に全量残り、同じ task の次の session は別の file に書く(ADR 0149 / #379)", async () => {
    const { t, proc, running, event } = await bootScriptedHarnesses();
    const task = await running("runs twice");
    proc.processes[0]!.stdout.write("one\n");
    proc.processes[0]!.stderr.write("first warning\n");
    await settle();
    proc.emitExitAt(0, 0, null);
    await until(async () => expect(await titles(t)).toHaveLength(1));
    expect(await accept(t, "worker exited without reporting: runs twice", "retry")).toBe(200);
    await until(() => expect(proc.calls).toHaveLength(2));
    proc.processes[1]!.stdout.write("two\n");

    const [first, second] = (await event(task.id, "worker_spawned")).map((spawned) => join(t.dir, `${task.id}.${spawned.id}`));
    await until(() => {
      expect(readFileSync(`${first}.stream.jsonl`, "utf8")).toBe("one\n");
      expect(readFileSync(`${first}.stderr.log`, "utf8")).toBe("first warning\n");
      expect(readFileSync(`${second}.stream.jsonl`, "utf8")).toBe("two\n");
    });
    expect([first, second].map((base) => existsSync(`${base}.prompt.json`))).toEqual([true, true]);
  });

  it("prompt を渡しきれなければ root の exit を待たずに強制回収し、exit 0 でも報告なき exit として残る", async () => {
    silenceErrors();
    const { t, proc, running, event, status, released, session } = await bootScriptedHarnesses();
    const task = await running("loses its stdin");

    proc.processes[0]!.stdin.emit("error", new Error("broken pipe"));
    expect(t.containers.forceReclaims).toEqual([await session(task.id)]);
    proc.emitExit(0, null);
    await released();

    expect((await event(task.id, "worker_exited"))[0].payload).toMatchObject({ exit_code: 0, reported_error: null });
    expect(await titles(t)).toEqual(["worker exited without reporting: loses its stdin"]);
    expect(await status(task.id)).toBe("blocked");
  });

  it("Episode の投影は Transcript が閉じた後に走り、人間の停止の帰責は投影の決着まで待つ(ADR 0344 決定1 / #2570)", async () => {
    const attributionClient = new FakeAttributionClient();
    const { t, proc, running, event, released } = await bootScriptedHarnesses({ attributionClient });
    const task = await running("stopped by a human");
    proc.processes[0]!.stdout.write(`${JSON.stringify({ type: "assistant", uuid: "u1", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } })}\n`);
    await settle();
    expect((await api(t.baseUrl, "POST", `/api/tasks/${task.id}/stop`, { reason: "wrong direction" })).status).toBe(200);
    proc.emitExitOnlyAt(0, null, "SIGINT");
    await t.clock.advance(SCRIPTED_WATCHDOG.grace);
    await released();
    await t.clock.advance(HOUR);
    expect(await event(task.id, "worker_exited")).toHaveLength(1);
    expect(attributionClient.stopCalls).toEqual([]);

    proc.emitCloseAt(0, null, "SIGINT");
    await until(async () => {
      await t.clock.advance(HOUR);
      expect(attributionClient.stopCalls).toHaveLength(1);
    });

    expect(attributionClient.stopCalls[0]!.input.actions).toMatchObject({ calls: [{ tool: "Bash", args: "ls" }] });
  });
});

it("Episode の投影が落ちた session は閉じ切らなかった session で止まり、受理は直るまで 409、直れば 200 になる(ADR 0344 の追記 #2918)", async () => {
  silenceErrors();
  const { t, proc, running, released } = await bootScriptedHarnesses();
  await running("projection fails");
  t.db.exec("CREATE TEMP TRIGGER projection_fails BEFORE INSERT ON episodes BEGIN SELECT RAISE(ABORT, 'projection bug'); END");
  proc.emitExit(1, null);
  await until(async () => expect(await titles(t)).toContain(UNCLOSED_SESSION_QUESTION_TITLE));

  expect(await accept(t, UNCLOSED_SESSION_QUESTION_TITLE)).toBe(409);
  t.db.exec("DROP TRIGGER projection_fails");
  expect(await accept(t, UNCLOSED_SESSION_QUESTION_TITLE)).toBe(200);
  await released();
});

describe("exit で見つけた停止と、記録の撃ち直し(ADR 0544 決定3)", () => {
  /** 上限到達と一緒に後から決まる値。 */
  const later = (late: { capInterrupted: boolean; stop?: ResourceStop }) => Promise.resolve({ usage_recheck: { result: "not_full" as const }, ...late });

  it.each([
    ["exit の時点の", { stop: DRIFT }],
    ["上限到達と一緒に後から決まる", { cap: later({ capInterrupted: false, stop: DRIFT }) }],
  ])("%s停止は、0ターンなら question 1枚で task を位置を変えず todo へ戻し、ターンが走っていれば failure question も残す(ADR 0331 決定2・4)", async (_name, found) => {
    const { t, proc, claude, running, event, status, released } = await bootScriptedHarnesses(CONTAINED);
    claude.runsWith({ exit: () => scriptedExit({ ...found, fields: { turn_ran: false } }) });
    const task = await running("stopped at its exit");
    const next = queueWork(t, "next in line");
    proc.emitExitAt(0, 1, null);
    await released();

    const [spawned] = await event(task.id, "worker_spawned");
    expect((await event(task.id, "session_stopped_by_resource")).map((stopped) => [stopped.origin, stopped.payload])).toEqual([["board", { kind: "session_stopped_by_resource", ...DRIFT, worker_spawned_event_id: spawned.id }]]);
    expect(await openKinds(t)).toEqual(["containment"]);
    expect(await titles(t)).toHaveLength(1);
    expect((await queue(t)).tasks.map((row: { id: string }) => row.id)).toEqual([task.id, next.id]);
    expect(await status(task.id)).toBe("todo");

    claude.runsWith({ exit: () => scriptedExit(found) });
    expect(await accept(t, (await titles(t))[0]!)).toBe(200);
    await until(() => expect(proc.calls).toHaveLength(2));
    proc.emitExitAt(1, 1, null);
    await until(async () => expect(await status(task.id)).toBe("blocked"));

    expect(await openKinds(t)).toEqual(["containment"]);
    expect(await titles(t)).toContain("worker exited without reporting: stopped at its exit");
    expect(await event(task.id, "session_stopped_by_resource")).toHaveLength(1);
  });

  it.each<[string, (t: Tidepool) => () => void, Partial<ReturnType<HarnessSession["exit"]>>, string[], string, string[]]>([
    ["exit の時点の停止の登録", (t) => failQuarantineQuestion(t.db, "containment"), { stop: DRIFT }, [], "todo", ["containment"]],
    ["後から決まる停止の登録", (t) => failQuarantineQuestion(t.db, "containment"), { cap: later({ capInterrupted: false, stop: DRIFT }) }, [], "todo", ["containment"]],
    ["停止の無い exit の worker_exited", (t) => failEventInsert(t.db, "worker_exited"), {}, [], "blocked", []],
    ["登録を終えた停止の後の worker_exited", (t) => failEventInsert(t.db, "worker_exited"), { stop: DRIFT }, ["containment"], "todo", ["containment"]],
  ])("%sの書き込みが投げれば、worker_exited を書かずに、書けた停止を残して閉じ切らなかった session で止まり、受理が停止と exit を1度ずつ、exit を観測した時刻で書く(ADR 0342 決定6 / ADR 0315 決定2)", async (_name, breakWrite, answer, registered, ends, stops) => {
    silenceErrors();
    const { t, proc, claude, running, event, status, released } = await bootScriptedHarnesses();
    claude.runsWith({ exit: () => scriptedExit({ ...answer, fields: { turn_ran: false } }) });
    const task = await running("fails to close");
    const repair = breakWrite(t);
    const observedAt = t.clock.now().toISOString();
    proc.emitExit(1, null);
    await until(async () => expect(await openKinds(t)).toEqual([...registered, "unclosedSession"]));
    expect(await event(task.id, "worker_exited")).toEqual([]);
    expect(await status(task.id)).toBe("in_progress");
    expect(claude.leftDirs(task.id)).toHaveLength(1);

    repair();
    await t.clock.advance(MIN);
    expect(await accept(t, UNCLOSED_SESSION_QUESTION_TITLE)).toBe(200);
    await released();

    expect((await event(task.id, "worker_exited")).map((exited) => [exited.created_at, exited.payload.usage_recheck])).toEqual([[observedAt, answer.cap && { result: "not_full" }]]);
    expect((await event(task.id, "session_stopped_by_resource")).map((stopped) => stopped.payload.quarantine)).toEqual(stops);
    expect(await openKinds(t)).toEqual(stops);
    expect(await status(task.id)).toBe(ends);
    expect(claude.leftDirs(task.id)).toEqual([]);
  });

  it("後から決まる値を待つ間は exit を記録も決定もせず、値が決まった時刻で読み直しの結果と一緒に記録し、上限到達なら question 無しで task を拾い直させる(ADR 0309 / ADR 0261)", async () => {
    let decide!: (late: { capInterrupted: boolean; usage_recheck: { result: "full"; windows: [] } }) => void;
    const { t, proc, claude, running, event, status, released, session } = await bootScriptedHarnesses();
    claude.runsWith({ exit: () => scriptedExit({ cap: new Promise((resolve) => { decide = resolve; }) }) });
    const task = await running("capped later");
    t.containers.hold(task.id);
    proc.emitExit(1, null);
    await t.clock.advance(MIN);
    expect(await event(task.id, "worker_exited")).toEqual([]);
    expect(await status(task.id)).toBe("in_progress");
    expect((await queue(t)).teardown).toBeUndefined();

    const decidedAt = t.clock.now().toISOString();
    decide({ capInterrupted: true, usage_recheck: { result: "full", windows: [] } });
    await until(async () => expect(await event(task.id, "worker_exited")).toHaveLength(1));
    t.containers.fireEmpty(await session(task.id));
    await released();

    expect((await event(task.id, "worker_exited"))[0]).toMatchObject({ created_at: decidedAt, payload: { usage_recheck: { result: "full", windows: [] } } });
    expect(await event(task.id, "cap_interrupted")).toHaveLength(1);
    expect(await questions(t)).toEqual([]);
    await until(() => expect(proc.calls).toHaveLength(2));
  });

  it.each(["回収済み", "回収 timeout"])("値が決まる前に時間制限の梯子が%sに着いても、決まるまで question を立てず、worker_exited より後に exit の事実を持つ1枚を立てる(ADR 0309)", async (bottom) => {
    let decide!: (late: { capInterrupted: boolean; usage_recheck: { result: "not_full" } }) => void;
    const { t, proc, claude, running, events, event, session } = await bootScriptedHarnesses();
    claude.runsWith({ exit: () => scriptedExit({ fields: { last_message: "LAST", reported_error: "ERROR" }, cap: new Promise((resolve) => { decide = resolve; }) }) });
    const task = await running("runs too long");
    const container = await session(task.id);
    t.containers.hold(task.id);
    await t.clock.advance(SCRIPTED_WATCHDOG.timeLimits.work);
    proc.processes[0]!.stderr.write("STDERR\n");
    await settle();
    proc.emitExit(1, null);
    await t.clock.advance(SCRIPTED_WATCHDOG.grace);
    if (bottom === "回収済み") t.containers.fireEmpty(container);
    else await t.clock.advance(2 * SCRIPTED_WATCHDOG.reclaimTimeout);
    await settle();
    expect(await questions(t)).toEqual([]);
    expect(await event(task.id, "worker_exited")).toEqual([]);

    decide({ capInterrupted: false, usage_recheck: { result: "not_full" } });
    await until(async () => expect(await titles(t)).toContain("watchdog killed task: runs too long"));

    const question = (await questions(t)).find((candidate) => candidate.title === "watchdog killed task: runs too long");
    expect(question.purpose).toContain("last message from the worker:\nLAST\n\nerror reported by the CLI:\nERROR\n\nstderr tail:\nSTDERR");
    const kinds = (await events(task.id)).map((recorded) => recorded.kind);
    expect(kinds.indexOf("task_escalated")).toBeGreaterThan(kinds.indexOf("worker_exited"));
  });

  it("exit の時点の停止と後から決まる停止が重なれば、先のものだけを登録して渡す(ADR 0348 決定4)", async () => {
    const { t, proc, claude, running, event, released } = await bootScriptedHarnesses();
    claude.runsWith({ exit: () => scriptedExit({ stop: DRIFT, cap: later({ capInterrupted: false, stop: AUTH }), fields: { turn_ran: false } }) });
    const task = await running("stopped twice");
    proc.emitExit(1, null);
    await until(async () => expect(await event(task.id, "session_stopped_by_resource")).toHaveLength(1));
    await released();

    expect((await event(task.id, "session_stopped_by_resource"))[0].payload.quarantine).toBe("containment");
    expect(await openKinds(t)).toEqual(["containment"]);
  });

  it("上限到達の exit は中断を1度だけ刻み、容器が空になるまで枠を空けず、途中の成果を task のブランチに残して todo へ戻る(ADR 0104 / ADR 0099 決定3)", async () => {
    const { t, workspace, proc, claude, running, event, status, released, session } = await bootScriptedHarnesses();
    claude.runsWith({ exit: () => scriptedExit({ cap: { capInterrupted: true } }) });
    const task = await running("capped");
    t.containers.hold(task.id);
    const checkout = checkoutOf(t.db, task.id);
    writeFileSync(join(checkout, "wip.txt"), "half-done work\n");
    proc.emitExit(1, null);
    await settle();
    expect((await queue(t)).teardown).toMatchObject({ taskId: task.id, settlement: "interrupted" });
    expect(await status(task.id)).toBe("in_progress");

    t.containers.fireEmpty(await session(task.id));
    await released();

    expect((await event(task.id, "cap_interrupted")).map((interrupted) => [interrupted.actor_id, interrupted.origin])).toEqual([["tidepool", "board"]]);
    expect(await questions(t)).toEqual([]);
    expect(git(workspace.path, "show", `task/${task.id}:wip.txt`)).toBe("half-done work");
    expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    // ほかに候補が無いので、todo へ戻った task がそのまま拾い直され、次の session は、残した commit の題と、切られた理由(ADR 0104 決定4)を history で読む
    await until(() => expect(proc.calls).toHaveLength(2));
    const { history } = JSON.parse((await callAsTask(t, task.id, "get_current_task", {})).content[0].text);
    expect(history).toEqual([
      { id: expect.any(Number), commits: `WIP: task ${task.id} — capped` },
      { id: (await event(task.id, "cap_interrupted"))[0].id, interrupted_by_limit: { limit: "usage" } },
    ]);
  });

  it("行の拒否は、同じ session の停止より優先して spawn の id つきで盤面に渡り、停止の登録も行う(ADR 0338 決定1)", async () => {
    const { t, proc, claude, running, event, status, released } = await bootScriptedHarnesses();
    claude.runsWith({
      readLine: () => ({ stop: DRIFT, toExit: true }),
      exit: () => scriptedExit({ refusal: { provider: "anthropic", model: "claude-sonnet-5-6", cause: "api_404" }, stop: AUTH, fields: { turn_ran: false } }),
    });
    const task = await running("refused by its row");
    proc.processes[0]!.stdout.write("drifted\n");
    await settle();
    proc.emitExit(1, null);
    await released();

    const [spawned] = await event(task.id, "worker_spawned");
    expect((await event(task.id, "row_refused")).map((refused) => refused.payload)).toEqual([expect.objectContaining({ provider: "anthropic", model: "claude-sonnet-5-6", cause: "api_404", worker_spawned_event_id: spawned.id })]);
    expect(await event(task.id, "session_stopped_by_resource")).toEqual([]);
    expect(await openKinds(t)).toEqual(["containment", "providerAuth", "tableRow"]);
    expect(await status(task.id)).toBe("todo");
  });

  it("model の差し替えと拒否は、failure question まで届く(ADR 0215 決定5 / ADR 0416 決定3)", async () => {
    const { t, proc, claude, running, released } = await bootScriptedHarnesses();
    claude.runsWith({ exit: () => scriptedExit({ fields: { model_swaps: [{ from: "claude-fable-5-1", to: "claude-opus-5", scope: "session", category: "cyber" }], refusals: ["cyber"] } }) });
    await running("swapped and refused");
    proc.emitExit(0, null);
    await released();

    const [question] = await questions(t);
    expect(question.purpose).toContain("claude-fable-5-1 → claude-opus-5");
    expect(question.purpose).toContain("responses stopped by the provider's safeguards: 1 (cyber)");
  });

  it("一時 dir は、畳み込み停止を届けても root の exit まで残り、0555 の親の下に中身があっても exit の後には残らない(ADR 0257 / ADR 0486 決定2)", async () => {
    const { proc, claude, sessions, running, event, released } = await bootScriptedHarnesses();
    const task = await running("leaves a read-only fixture");
    leaveReadOnlyFixture(claude.leftDirs(task.id)[0]!);
    sessions.gracefulStop(task.id);
    expect(proc.killed).toEqual(["SIGINT"]);
    expect(claude.leftDirs(task.id)).toHaveLength(1);

    proc.emitExit(null, "SIGINT");
    await released();

    expect((await event(task.id, "worker_exited"))[0].payload).toMatchObject({ exit_code: null, signal: "SIGINT", stderr_tail: null });
    expect(claude.leftDirs(task.id)).toEqual([]);
  });
});

describe("走っている途中の停止(ADR 0544 決定3)", () => {
  /** 行に書いた名前の停止を見つける Harness。`auth` は exit に載り、`nested` は載らない。 */
  const readLine: HarnessSession["readLine"] = (line) =>
    line === "drift"
      ? { stop: DRIFT, toExit: true }
      : line === "nested"
        ? { stop: { quarantine: "harnessContainment", value: "claude-code", reason: "a skill was discovered" }, toExit: false }
        : undefined;
  const zeroTurnExit = () => scriptedExit({ fields: { turn_ran: false } });

  it("exit に載る停止は、その場で1度だけ登録と強制回収をし、後から見つけた停止を登録せず、exit では登録し直さずに task を todo へ戻す", async () => {
    const { t, proc, claude, running, event, status, released, session } = await bootScriptedHarnesses(CONTAINED);
    claude.runsWith({ readLine, exit: zeroTurnExit });
    const task = await running("drifts mid-run");
    proc.processes[0]!.stdout.write("fine\ndrift\nnested\ndrift\n");
    await settle();
    expect(t.containers.forceReclaims).toEqual([await session(task.id)]);
    expect(await openKinds(t)).toEqual(["containment"]);

    // exit の前に人間が答えても、exit は同じ停止を立て直さない
    expect(await accept(t, (await titles(t))[0]!)).toBe(200);
    proc.emitExitAt(0, null, "SIGKILL");
    await until(async () => expect(await event(task.id, "session_stopped_by_resource")).toHaveLength(1));

    const [spawned] = await event(task.id, "worker_spawned");
    expect((await event(task.id, "session_stopped_by_resource"))[0].payload).toEqual({ kind: "session_stopped_by_resource", ...DRIFT, worker_spawned_event_id: spawned.id });
    expect(await questions(t)).toEqual([]);
    await released();
    expect(await status(task.id)).not.toBe("blocked");
  });

  it("exit に載らない停止は、0ターンの exit でも failure question を残す(ADR 0473 決定2)", async () => {
    const { t, proc, claude, running, event, status, released, session } = await bootScriptedHarnesses();
    claude.runsWith({ readLine, exit: zeroTurnExit });
    const task = await running("discovers a skill");
    proc.processes[0]!.stdout.write("nested\nnested\n");
    await settle();
    expect(t.containers.forceReclaims).toEqual([await session(task.id)]);
    proc.emitExit(null, "SIGKILL");
    await released();

    expect(await openKinds(t)).toEqual(["harnessContainment"]);
    expect(await titles(t)).toContain("worker exited without reporting: discovers a skill");
    expect(await event(task.id, "session_stopped_by_resource")).toEqual([]);
    expect(await status(task.id)).toBe("blocked");
  });

  it("登録が投げても worker は先に強制回収されていて、登録できなかった停止は exit に載らず failure question が残る", async () => {
    const { t, proc, claude, running, event, released, session } = await bootScriptedHarnesses();
    claude.runsWith({ readLine, exit: zeroTurnExit });
    const task = await running("cannot record its drift");
    const repair = failQuarantineQuestion(t.db, "containment");

    expect(() => proc.processes[0]!.stdout.emit("data", Buffer.from("drift\n"))).toThrow("quarantine write failed");

    expect(t.containers.forceReclaims).toEqual([await session(task.id)]);
    repair();
    proc.emitExit(null, "SIGKILL");
    await released();
    expect(await titles(t)).toEqual(["worker exited without reporting: cannot record its drift"]);
    expect(await event(task.id, "session_stopped_by_resource")).toEqual([]);
  });

  it("exit で見つけた停止と重なれば両方を登録し、盤面へ渡すのは exit の停止になる", async () => {
    const { t, proc, claude, running, event, released } = await bootScriptedHarnesses();
    claude.runsWith({ readLine, exit: () => scriptedExit({ stop: AUTH, fields: { turn_ran: false } }) });
    const task = await running("stopped by two resources");
    proc.processes[0]!.stdout.write("drift\n");
    await settle();
    proc.emitExit(1, null);
    await released();

    expect(await openKinds(t)).toEqual(["containment", "providerAuth"]);
    expect((await event(task.id, "session_stopped_by_resource")).map((stopped) => stopped.payload.quarantine)).toEqual(["providerAuth"]);
  });
});

it("止めて retry した後に届いた前の session の行・prompt の失敗・exit は、自分の spawn の記録にだけ残り、今の session を回収せず、畳み込み停止は今の root に届く", async () => {
  const { t, proc, claude, sessions, running, event, status, session, stopByHuman } = await bootScriptedHarnesses();
  silenceErrors();
  claude.runsWith({ readLine: (line) => (line === "nested" ? { stop: { quarantine: "harnessContainment", value: "claude-code", reason: "late" }, toExit: false } : undefined) });
  const task = await running("retried while its old session lingers");
  await stopByHuman(task.id);
  expect(await accept(t, "stopped by human: retried while its old session lingers", "retry")).toBe(200);
  await until(() => expect(proc.calls).toHaveLength(2));
  const [original] = await event(task.id, "worker_spawned");
  const forced = [...t.containers.forceReclaims];
  expect(forced).not.toContain(await session(task.id));

  proc.processes[0]!.stdin.emit("error", new Error("old broken pipe"));
  proc.processes[0]!.stdout.write("nested\n");
  await settle();
  proc.emitExitAt(0, 1, null);
  await until(async () => expect(await event(task.id, "worker_exited")).toHaveLength(1));
  await settle();

  expect((await event(task.id, "worker_exited"))[0].payload.worker_spawned_event_id).toBe(original.id);
  expect(t.containers.forceReclaims).toEqual(forced);
  expect(await status(task.id)).toBe("in_progress");
  expect((await questions(t)).filter((question) => question.status === "todo" && question.question_quarantine_kind === null)).toEqual([]);
  sessions.gracefulStop(task.id);
  expect(proc.killedByProcess[1]).toEqual(["SIGINT"]);
});
