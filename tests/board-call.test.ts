import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { type BoardCallSpec, createBoardCalls, type PtyBoardCallSpec, readOutput } from "../src/board-call.js";
import { claudeBoardCallSpec } from "../src/claude-board-call-spec.js";
import { checkClaudeCliVersion, execThrough } from "../src/claude-worker.js";
import { type ContainmentCapability, quarantineContainment } from "../src/containment.js";
import { openDb } from "../src/db.js";
import { GitToolError, git } from "../src/git.js";
import type { ContainedProcess, PtyFn, PtyProcess } from "../src/process-container.js";
import { ProcessContainers } from "../src/process-container.js";
import type { Harness } from "../src/registry.js";
import { RECLAIM_TIMEOUT } from "../src/watchdog.js";
import { FakeClock, FakeContainerRuntime, FakeWorkerArea, recordingPty, recordingSpawn } from "./fakes.js";
import { failQuarantineQuestion, quarantineQuestion, shimGit, unhandledRejectionsDuring } from "./harness.js";

/** Board call の口(ADR 0136)のドメイン層。容器機構は fake、process は scripted、
 *  時間は FakeClock —— 口が持つのは「容器・上限・force・観測の順序」だけなので、
 *  実 CLI も実カーネルも要らない。 */

const LIMIT = 15_000;

// 口は姿勢を読まない(ADR 0341 決定2)—— Claude の注文は入口だけが組める
const spec: BoardCallSpec = claudeBoardCallSpec({
  kind: "skill enumeration",
  posture: "worker-shaped",
  command: "claude",
  args: ["-p", "/usage"],
  cwd: "/workspaces/sandbox",
  env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" },
  configDir: "/tmp/tidepool-claude-config-fixture",
  limitMs: LIMIT,
});

/** stdout を読み切って返す reader。口は答えの形を知らないので、テストは
 *  「口が root の exit のあとに1度だけ読む」ことだけを使う。 */
const readAll = (proc: ContainedProcess) => {
  let text = "";
  proc.stdout.on("data", (chunk: Buffer | string) => {
    text += chunk.toString();
  });
  return () => text || null;
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(onReclaimTimeout?: (reason: string, clock: FakeClock) => void, onAllotmentHit: () => void = () => {}, spawn?: ConstructorParameters<typeof FakeContainerRuntime>[0]) {
  const { calls: spawns, ...recorder } = recordingSpawn();
  const clock = new FakeClock();
  const runtime = new FakeContainerRuntime(spawn ?? recorder.spawn);
  const area = new FakeWorkerArea();
  const containers = new ProcessContainers(runtime, area);
  const quarantined: string[] = [];
  /** Harness ごとの版の検査の答え。テストは呼び出しの合間に書き換える。 */
  const versions: Record<Harness, ContainmentCapability> = {
    "claude-code": { available: true },
    codex: { available: true },
  };
  const mismatches: Array<[Harness, string]> = [];
  const pollNow = vi.fn();
  const calls = createBoardCalls({
    containers,
    clock,
    reclaimTimeout: RECLAIM_TIMEOUT,
    pollNow,
    onReclaimTimeout: (reason) => (onReclaimTimeout ? onReclaimTimeout(reason, clock) : quarantined.push(reason)),
    checkCliVersion: async (harness) => versions[harness],
    onCliVersionRefused: (harness, reason) => mismatches.push([harness, reason]),
    onAllotmentHit,
  });
  const spawned = (n: number) => vi.waitFor(() => expect(spawns.length).toBe(n));
  /** stdout に1行流して、reader がそれを受け取るまで待つ(PassThrough の data は
   *  次の tick で届くので、書いた直後に exit を撃つと読み落とす)。呼び手は常に
   *  1本目の process だけが動いている状態で使う。 */
  const say = async (text: string) => {
    recorder.processes[0]!.stdout.write(text);
    await settle();
  };
  return { ...recorder, spawns, clock, runtime, area, containers, calls, quarantined, versions, mismatches, pollNow, spawned, say };
}

const DRIFTED = { available: false, reason: "the board pins Claude CLI 2.1.280, but this host's is 2.1.290" } as const;

it("Harness の CLI の版が一致すれば、口は今までどおり起動する", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);

  await t.say("skills");
  t.emitExit(0, null);
  expect(await call).toBe("skills");
  expect(t.mismatches).toEqual([]);
});

it("版が一致しなければ起動せずに fail-closed の結果を返し、Harness と理由を盤面へ渡す", async () => {
  const t = setup();
  t.versions["claude-code"] = DRIFTED;

  expect(await t.calls.call(spec, readAll)).toBeNull();
  expect(t.spawns).toEqual([]);
  expect(t.runtime.created).toEqual([]);
  expect(t.mismatches).toEqual([["claude-code", DRIFTED.reason]]);
});

it("版の検査が投げたら、不一致として断る", async () => {
  const t = setup();
  const calls = createBoardCalls({
    containers: t.containers,
    clock: t.clock,
    reclaimTimeout: RECLAIM_TIMEOUT,
    pollNow: () => {},
    onReclaimTimeout: () => {},
    checkCliVersion: async () => {
      throw new Error("spawn claude ENOENT");
    },
    onCliVersionRefused: (harness, reason) => t.mismatches.push([harness, reason]),
    onAllotmentHit: () => {},
  });

  expect(await calls.call(spec, readAll)).toBeNull();
  expect(t.spawns).toEqual([]);
  expect(t.mismatches).toHaveLength(1);
  expect(t.mismatches[0]![1]).toContain("ENOENT");
});

/** 版の読みが順に `answers` で答える口。関数は投げる読み。 */
function versionReads(...answers: Array<ContainmentCapability | (() => never | Promise<ContainmentCapability>)>) {
  const t = setup();
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => said.mockRestore());
  const checkCliVersion = vi.fn(async () => {
    const answer = answers.shift();
    if (answer === undefined) throw new Error("the version was read more often than this test allows");
    return typeof answer === "function" ? answer() : answer;
  });
  const refusedAsUnobservable: boolean[] = [];
  const calls = createBoardCalls({
    containers: t.containers,
    clock: t.clock,
    reclaimTimeout: RECLAIM_TIMEOUT,
    pollNow: () => {},
    onReclaimTimeout: () => {},
    checkCliVersion,
    onCliVersionRefused: (harness, reason, unobservable) => {
      t.mismatches.push([harness, reason]);
      refusedAsUnobservable.push(unobservable);
    },
    onAllotmentHit: () => {},
  });
  return { ...t, calls, checkCliVersion, said, refusedAsUnobservable };
}
const NO_ANSWER = { available: false, unobservable: true, reason: "`claude --version` was ended before it answered" } as const;
/** `execFile` が timeout で返す失敗の形(実物の形は tool-surface-containment.test.ts)。Codex の版の検査は投げて届く。 */
const timedOut = (): never => {
  throw Object.assign(new Error("Command failed: codex --version"), { killed: true, signal: "SIGTERM", code: null });
};
/** `execFile` が 0 以外の exit で返す失敗の形。 */
const exitedNonZero = (): never => {
  throw Object.assign(new Error("Command failed: codex --version"), { killed: false, signal: null, code: 1 });
};
/** `claude --version` が正常に終わって何も出力しなかったときの、本物の照合の答え(#5522)。 */
const printedNothing = () => checkClaudeCliVersion(async () => "");

it.each([
  ["観測不能と答えた", NO_ANSWER, NO_ANSWER.reason],
  ["timeout で投げた", timedOut, "Command failed: codex --version"],
  ["0 以外の exit で投げた", exitedNonZero, "Command failed: codex --version"],
  ["空だった", printedNothing, "printed nothing"],
] as const)("版の読みが1回目だけ%sなら、撃ち直して呼び出しを通し、1回目の理由を log に残す(ADR 0537 決定8)", async (_, first, reason) => {
  const t = versionReads(first, { available: true });
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  await t.say("skills");
  t.emitExit(0, null);

  expect(await call).toBe("skills");
  expect(t.checkCliVersion).toHaveBeenCalledTimes(2);
  expect(t.mismatches).toEqual([]);
  expect(t.said.mock.calls.flat().join("\n")).toContain(reason);
});

it.each([
  ["2回とも答えなければ、2回で諦めて観測不能として", [timedOut, timedOut], 2, true],
  ["2回とも空なら、2回で諦めて観測不能として", [printedNothing, printedNothing], 2, true],
  ["版が一致しなければ、撃ち直さずに", [DRIFTED], 1, false],
  ["名指していない失敗で投げたら、撃ち直さずに", [() => { throw new Error("spawn codex ENOENT"); }], 1, false],
] as const)("版の読みが%s断り、観測不能だったかを添えて盤面へ1度だけ渡す(ADR 0537 決定3・8)", async (_, answers, reads, unobservable) => {
  const t = versionReads(...answers);

  expect(await t.calls.call(spec, readAll)).toBeNull();

  expect(t.checkCliVersion).toHaveBeenCalledTimes(reads);
  expect(t.spawns).toEqual([]);
  expect(t.mismatches).toHaveLength(1);
  expect(t.refusedAsUnobservable).toEqual([unobservable]);
});

it("門を外した注文(封じ込めの probe)は、版が一致しなくても起動する", async () => {
  const t = setup();
  t.versions["claude-code"] = DRIFTED;
  const call = t.calls.call({ ...spec, kind: "tool-surface probe", bypassVersionGate: true }, readAll);
  await t.spawned(1);

  t.emitExit(0, null);
  await call;
  expect(t.mismatches).toEqual([]);
});

it("版は呼び出しのたびに読まれる — 2回目の前に版が変われば、2回目が断られる", async () => {
  const t = setup();
  const first = t.calls.call(spec, readAll);
  await t.spawned(1);
  t.emitExit(0, null);
  await first;

  t.versions["claude-code"] = DRIFTED;

  expect(await t.calls.call(spec, readAll)).toBeNull();
  expect(t.spawns).toHaveLength(1);
  expect(t.mismatches).toEqual([["claude-code", DRIFTED.reason]]);
});

it("codex の注文も同じ門を通る — 読むのは codex の版で、claude の版ではない", async () => {
  const t = setup();
  t.versions.codex = { available: false, reason: "expected codex-cli 0.147.0, observed codex-cli 0.148.0" };

  expect(await t.calls.call({ ...spec, harness: "codex", command: "codex" }, readAll)).toBeNull();
  expect(t.spawns).toEqual([]);
  expect(t.mismatches).toEqual([["codex", "expected codex-cli 0.147.0, observed codex-cli 0.148.0"]]);
});

it("呼び出し1回につき容器が1つ開き、重なった呼び出しは別の容器を持つ", async () => {
  const t = setup();
  const first = t.calls.call(spec, readAll);
  const second = t.calls.call(spec, readAll);
  await t.spawned(2);

  expect(new Set(t.runtime.created).size).toBe(2);
  t.emitExitAt(0, 0, null);
  t.emitExitAt(1, 0, null);
  await Promise.all([first, second]);
});

// ADR 0519 決定5: 版上げの適合試験のテスト一式の行は、worker がテストを走らせるのと同じ取り分で撃つ
it("worker session の口は、注文を worker session の単位の容器で撃ち、Board call の場所を取らない", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(0);
  const order = { kind: "conformance tidepool tests", command: "node", args: [], cwd: "/workspaces/sandbox", env: {}, limitMs: LIMIT };

  const run = t.calls.inWorkerSession(order, readAll);
  await t.spawned(1);
  await t.say("report");
  t.emitExit(1, null);

  expect(await run).toBe("report");
  expect(t.runtime.createdUnits).toEqual(["worker_session"]);
});

it("同時実行の上限を超えた呼び出しは失敗せずに待ち、走っている呼び出しの容器が空になると走る — 答えが返っただけでは空かない(ADR 0477 決定2)", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  const first = t.calls.call(spec, readAll);
  await t.spawned(1);
  const container = t.runtime.created[0]!;
  t.runtime.hold(container);
  const second = t.calls.call(spec, () => () => "second");

  t.emitExitAt(0, 0, null);
  await first;
  await t.clock.advance(RECLAIM_TIMEOUT + LIMIT * 100); // 回収 timeout を報告した後も、容器は空になるまで場所を占める
  await settle();
  expect(t.spawns).toHaveLength(1);

  t.runtime.fireEmpty(container);
  await t.spawned(2);
  t.emitExitAt(1, 0, null);
  expect(await second).toBe("second");
});

it("空きを待っていた呼び出しは、待ち始めた順に走る", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  const calls = ["first", "second", "third"].map((name) => t.calls.call({ ...spec, cwd: name }, readAll));
  for (const n of [1, 2, 3]) {
    await t.spawned(n);
    t.emitExitAt(n - 1, 0, null);
  }
  await Promise.all(calls);

  expect(t.spawns.map(({ cwd }) => cwd)).toEqual(["first", "second", "third"]);
});

it("待っている間に前提検査が上限を広げたら、広がった上限で走る — 後から来た呼び出しは列を追い越さない", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  const call = (cwd: string) => t.calls.call({ ...spec, cwd }, readAll);
  const calls = [call("first"), call("second")];
  await t.spawned(1);

  t.runtime.scriptBoardCallLimit(2);
  calls.push(call("third"));
  await t.spawned(2);
  await settle();
  expect(t.spawns.map(({ cwd }) => cwd)).toEqual(["first", "second"]);

  t.emitExitAt(0, 0, null);
  await t.spawned(3);
  t.emitExitAt(1, 0, null);
  t.emitExitAt(2, 0, null);
  await Promise.all(calls);
});

it("時間上限は走り始めてから数える — 待った時間は引かれない", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  const first = t.calls.call({ ...spec, limitMs: LIMIT * 10 }, readAll);
  const second = t.calls.call(spec, () => () => "second");
  await t.spawned(1);
  await t.clock.advance(LIMIT * 9);
  t.emitExitAt(0, 0, null);
  await first;
  await t.spawned(2);

  await t.clock.advance(LIMIT - 1);
  t.emitExitAt(1, 0, null);
  expect(await second).toBe("second");
});

it("版と機構前提は、待った後に読み直す — 待つ前の答えで起動しない(ADR 0186 決定3)", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  const first = t.calls.call(spec, readAll);
  const stale = t.calls.call({ ...spec, kind: "version changed" }, readAll);
  const uncontained = t.calls.call({ ...spec, bypassVersionGate: true }, readAll);
  await t.spawned(1);

  t.versions["claude-code"] = DRIFTED;
  t.emitExitAt(0, 0, null);
  await first;
  expect(await stale).toBeNull();
  expect(t.mismatches).toEqual([["claude-code", DRIFTED.reason]]);
  await t.spawned(2);

  const queued = t.calls.call({ ...spec, bypassVersionGate: true }, readAll);
  t.runtime.scriptPreflight("the host shrank");
  t.emitExitAt(1, 0, null);
  await uncontained;
  expect(await queued).toBeNull();
  expect(t.spawns).toHaveLength(2);
});

/** 失敗した呼び出しが場所を返したかは、上限1の盤面で次の呼び出しが走るかで見る。 */
it.each<[string, (t: ReturnType<typeof setup>) => Promise<unknown>]>([
  ["版の不一致", (t) => {
    t.versions["claude-code"] = DRIFTED;
    return t.calls.call(spec, readAll);
  }],
  ["置き場を作れない", (t) => {
    rmSync(t.area.path, { recursive: true });
    return t.calls.call(spec, readAll).catch(() => mkdirSync(t.area.path));
  }],
  ["容器を作れない", (t) => {
    vi.spyOn(t.runtime, "create").mockImplementationOnce(() => {
      throw new Error("mkdir failed");
    });
    return t.calls.call(spec, readAll).catch(() => {});
  }],
  ["spawn が投げた", (t) => t.calls.call(ptySpec(() => {
    throw new Error("posix_spawnp failed");
  }), () => () => "screen")],
  ["読み手が投げた", (t) => t.calls.call(spec, () => {
    throw new Error("reader failed");
  }).catch(() => {})],
])("途中で失敗した呼び出しは場所を返す — %s", async (_label, fail) => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  await fail(t);
  t.versions["claude-code"] = { available: true };
  const before = t.spawns.length;

  const next = t.calls.call(spec, () => () => "next");
  await t.spawned(before + 1);
  t.emitExitAt(before, 0, null);
  expect(await next).toBe("next");
});

it("容器の中へ起こす — cwd と Board call の env がそのまま process 境界に現れる", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);

  expect(t.spawns[0]!.command).toBe("claude");
  expect(t.spawns[0]!.cwd).toBe("/workspaces/sandbox");
  expect(t.spawns[0]!.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
  t.emitExit(0, null);
  await call;
});

it("root の exit で強制回収が撃たれる", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  expect(t.runtime.forceReclaims).toEqual([]);

  await t.say("skills");
  t.emitExit(0, null);

  expect(await call).toBe("skills");
  expect(t.runtime.forceReclaims).toEqual(t.runtime.created);
});

it("時間上限の到達で強制回収が撃たれ、呼び出しは fail-closed の結果を返す", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  await t.say("half an answer");

  await t.clock.advance(LIMIT);

  expect(await call).toBeNull();
  expect(t.runtime.forceReclaims).toEqual(t.runtime.created);
});

it("既定の結果は root の exit で返る — 容器が空にならなくても待たない", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  t.runtime.hold(t.runtime.created[0]!); // force では空にならないホスト

  await t.say("skills");
  t.emitExit(0, null);

  expect(await call).toBe("skills");
});

it("回収済み観測のあとに返す呼び出しは、容器が空になるまで返らない", async () => {
  const t = setup();
  const call = t.calls.call({ ...spec, awaitReclaimed: true }, readAll);
  await t.spawned(1);
  const container = t.runtime.created[0]!;
  t.runtime.hold(container);

  await t.say("skills");
  t.emitExit(0, null);
  let settled = false;
  void call.then(() => {
    settled = true;
  });
  await settle();
  expect(settled).toBe(false);

  t.runtime.fireEmpty(container);

  expect(await call).toBe("skills");
});

it("機構前提検査が不成立なら process を起こさず、その呼び出しの fail-closed の結果を返す", async () => {
  const t = setup();
  t.runtime.scriptPreflight("cgroup v2 is not mounted at /sys/fs/cgroup");

  expect(await t.calls.call(spec, readAll)).toBeNull();
  expect(t.spawns).toEqual([]);
  expect(t.runtime.created).toEqual([]);
});

it("強制回収のあと回収 timeout まで空を観測できなければ、盤面へ不成立を報告する", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  const container = t.runtime.created[0]!;
  t.runtime.hold(container);
  t.emitExit(0, null);
  await call;
  expect(t.quarantined).toEqual([]);

  await t.clock.advance(RECLAIM_TIMEOUT);

  // 文面から「Board call の容器であること」と「呼び出しの種類」が読める
  expect(t.quarantined).toHaveLength(1);
  expect(t.quarantined[0]).toContain("Board call");
  expect(t.quarantined[0]).toContain("skill enumeration");
  // 回答時の再検査が読む口も同じことを答える
  expect(t.calls.pendingReclaim()).toContain("skill enumeration");

  // 遅れて空になれば保留は解ける
  t.runtime.fireEmpty(container);
  await settle();
  expect(t.calls.pendingReclaim()).toBeUndefined();
});

/** 回収 timeout まで空にならない呼び出しを1つ流す。戻り値は容器 id と、timeout の間に上がった unhandled rejection。 */
async function unreclaimedCall(t: ReturnType<typeof setup>, order: BoardCallSpec, index: number) {
  const call = t.calls.call(order, readAll);
  await t.spawned(index + 1);
  const container = t.runtime.created[index]!;
  t.runtime.hold(container);
  t.emitExitAt(index, 0, null);
  await call;
  return { container, rejections: await unhandledRejectionsDuring(() => t.clock.advance(RECLAIM_TIMEOUT)) };
}

it("回収 timeout の報告の書き込みが rollback しても帳簿は容器を名指し続け、次の呼び出しの timeout で報告でき、容器が空になるまで解けない(ADR 0347 決定2)", async () => {
  const db = openDb(":memory:");
  const t = setup((reason, clock) => quarantineContainment(db, reason, clock.now()));
  const dropTrigger = failQuarantineQuestion(db);

  const first = await unreclaimedCall(t, spec, 0);
  expect(first.rejections).toEqual([expect.objectContaining({ message: "quarantine write failed" })]);
  expect(t.calls.pendingReclaim()).toContain("skill enumeration");
  dropTrigger();

  const second = await unreclaimedCall(t, { ...spec, kind: "usage read" }, 1);
  expect(second.rejections).toEqual([]);
  expect(quarantineQuestion(db, "containment", null)?.purpose).toContain("usage read");
  t.runtime.fireEmpty(second.container);
  await settle();
  expect(t.calls.pendingReclaim()).toContain("skill enumeration");

  t.runtime.fireEmpty(first.container);
  await settle();
  expect(t.calls.pendingReclaim()).toBeUndefined();
});

// ADR 0347 決定3: 契機は帳簿の有無で撃つ —— 報告の書き込みの成否に依らない
it.each([
  ["報告が書けた", false],
  ["報告が投げた", true],
])("帳簿に載った容器が遅れて空になると pollNow が1度撃たれ、空にならない間は撃たれない(%s)", async (_label, reportThrows) => {
  const db = openDb(":memory:");
  const t = setup((reason, clock) => quarantineContainment(db, reason, clock.now()));
  if (reportThrows) failQuarantineQuestion(db);

  const { container, rejections } = await unreclaimedCall(t, spec, 0);
  expect(rejections).toHaveLength(reportThrows ? 1 : 0);
  await t.clock.advance(RECLAIM_TIMEOUT);
  await settle();
  expect(t.pollNow).not.toHaveBeenCalled();

  t.runtime.fireEmpty(container);
  await settle();
  expect(t.pollNow).toHaveBeenCalledTimes(1);
  expect(t.calls.pendingReclaim()).toBeUndefined();
});

it("空になった呼び出しは回収 timeout を報告しない", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  t.emitExit(0, null);
  await call;

  await t.clock.advance(RECLAIM_TIMEOUT * 2);

  expect(t.quarantined).toEqual([]);
  expect(t.calls.pendingReclaim()).toBeUndefined();
});

it("機構前提検査に渡る「今生きている容器」に、実行中の Board call の容器が含まれる", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);

  t.containers.preflight();

  expect([...(t.runtime.preflightLive.at(-1) ?? [])]).toContain(t.runtime.created[0]!);
  t.emitExit(0, null);
  await call;
});

it("答えを読む関数は root の exit code を受け取る — 口が決着する前に読み手が exit を見る順序に依らない", async () => {
  const t = setup();
  const call = t.calls.call(spec, (proc) => {
    const text = readAll(proc);
    return (exitCode) => `${text()} exited ${exitCode}`;
  });
  await t.spawned(1);

  await t.say("envelope");
  t.emitExit(1, null);

  expect(await call).toBe("envelope exited 1");
});

it("stdin は既定で閉じており、opt-in した呼び出しだけが開けたまま書ける", async () => {
  const t = setup();
  const closed = t.calls.call(spec, readAll);
  await t.spawned(1);
  expect(t.spawns[0]!.stdin).toBeUndefined();
  t.emitExitAt(0, 0, null);
  await closed;

  const piped = t.calls.call({ ...spec, stdin: "pipe" }, (proc) => {
    proc.stdin!.write("request\n");
    return () => "written";
  });
  await t.spawned(2);
  expect(t.spawns[1]!.stdin).toBe("pipe");
  expect(t.processes[1]!.stdin.read()?.toString()).toBe("request\n");
  t.emitExitAt(1, 0, null);
  expect(await piped).toBe("written");
});

const ptySpec = (launch: PtyFn): PtyBoardCallSpec => ({
  ...spec,
  kind: "usage TUI",
  pty: { launch, cols: 200, rows: 50 },
});

it("pty の呼び出しも容器の中へ、渡された launcher で起こす", async () => {
  const t = setup();
  const pty = recordingPty();
  let read: PtyProcess | undefined;
  const call = t.calls.call(ptySpec(pty.pty), (proc) => {
    read = proc;
    return () => "screen";
  });
  await vi.waitFor(() => expect(pty.calls).toHaveLength(1));

  expect(t.runtime.created).toHaveLength(1);
  const { command, args, cwd, env } = spec;
  expect(pty.calls[0]).toEqual({ command, args, cwd, env: { ...env, TMPDIR: expect.stringContaining(`${t.area.path}/`) }, cols: 200, rows: 50 });
  expect(read).toBeDefined();
  expect(t.spawns).toEqual([]); // stream の口は通らない
  pty.emitExit();
  expect(await call).toBe("screen");
});

it("pty の root の exit で強制回収が撃たれる", async () => {
  const t = setup();
  const pty = recordingPty();
  const call = t.calls.call(ptySpec(pty.pty), () => () => "screen");
  await vi.waitFor(() => expect(pty.calls).toHaveLength(1));
  expect(t.runtime.forceReclaims).toEqual([]);

  pty.emitExit();

  expect(await call).toBe("screen");
  expect(t.runtime.forceReclaims).toEqual(t.runtime.created);
});

it("呼び手の done で強制回収が撃たれ、呼び出しは読み手の答えを返す — root が exit しなくても", async () => {
  const t = setup();
  const pty = recordingPty();
  let done!: () => void;
  const call = t.calls.call(ptySpec(pty.pty), (_proc, finished) => {
    done = finished;
    return (exitCode) => `screen (exit ${exitCode})`;
  });
  await vi.waitFor(() => expect(pty.calls).toHaveLength(1));
  expect(t.runtime.forceReclaims).toEqual([]);

  done();

  // 上限到達の null ではなく読み手の答え(ADR 0074 のベストエフォート画面を失わない)
  expect(await call).toBe("screen (exit null)");
  expect(t.runtime.forceReclaims).toEqual(t.runtime.created);
});

it("断ったことの報告が投げても、口は null を返す —— 失敗は結果とは別に上がる(ADR 0136 の契約)", async () => {
  const t = setup();
  const failure = new Error("registerQuarantine failed");
  const raised = new Promise((resolve) => process.once("unhandledRejection", resolve));
  const calls = createBoardCalls({
    containers: t.containers,
    clock: t.clock,
    reclaimTimeout: RECLAIM_TIMEOUT,
    pollNow: () => {},
    onReclaimTimeout: () => {},
    checkCliVersion: async () => DRIFTED,
    onCliVersionRefused: () => {
      throw failure;
    },
    onAllotmentHit: () => {},
  });

  expect(await calls.call(spec, readAll)).toBeNull();
  expect(await raised).toBe(failure);
});

it("取り分に当たったことの報告が投げても、口の結果は変わらない —— 失敗は結果とは別に上がる(ADR 0477 決定6)", async () => {
  const failure = new Error("registerQuarantine failed");
  const raised = new Promise((resolve) => process.once("unhandledRejection", resolve));
  const t = setup(undefined, () => {
    throw failure;
  });
  const call = t.calls.call(spec, () => () => null);
  await t.spawned(1);

  t.runtime.hitAllotment(t.runtime.created[0]!, "memory");
  t.emitExit(null, "SIGKILL");

  expect(await call).toBeNull();
  expect(await raised).toBe(failure);
});

it("root の exit のあと、出力の読み切りの前に届いた stdout / stderr も結果に入る(ADR 0201)", async () => {
  const t = setup();
  const call = t.calls.call(spec, readOutput);
  await t.spawned(1);

  t.emitExitOnlyAt(0, 0, null);
  // exit で決着させる実装が、遅れて届く出力を読む前に決着し終えるように間を挟む
  await settle();
  t.processes[0]!.stdout.write("late answer");
  t.processes[0]!.stderr.write("late warning");
  await settle();
  t.emitCloseAt(0, 0, null);

  expect(await call).toEqual({ exitCode: 0, stdout: "late answer", stderr: "late warning" });
});

it("強制回収は root の exit の時点で撃たれ、結果は出力の読み切りまで返らない(ADR 0201)", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  let settled = false;
  void call.then(() => {
    settled = true;
  });

  t.emitExitOnlyAt(0, 0, null);
  expect(t.runtime.forceReclaims).toEqual(t.runtime.created);
  await t.say("skills");
  expect(settled).toBe(false);
  t.emitCloseAt(0, 0, null);

  expect(await call).toBe("skills");
  // 読み切りの後ろの force は2度目で、空になった容器には届かない
  expect(t.runtime.forceReclaims).toEqual(t.runtime.created);
});

it("root が exit しても、出力の読み切りが時間上限までに来なければ結果は無い(ADR 0201)", async () => {
  const t = setup();
  const call = t.calls.call(spec, readAll);
  await t.spawned(1);
  await t.say("half an answer");
  t.emitExitOnlyAt(0, 0, null);

  await t.clock.advance(LIMIT);

  expect(await call).toBeNull();
});


it("用途の本文は200KiBを超えるUnicodeもstdinで逐語に送りEOFにする", async () => {
  const t = setup();
  const input = `開始\n${"魚🐟\n".repeat(40000)}末尾\n\n`;
  const call = execThrough(t.calls.call, "large answer")(spec.command, ["-p"], spec.env, input);
  await t.spawned(1);
  expect(t.spawns[0]!.stdin).toBe("pipe");
  expect(t.processes[0]!.stdin.read()?.toString()).toBe(input);
  expect(t.processes[0]!.stdin.writableEnded).toBe(true);
  await t.say("answer");
  t.emitExit(0, null);
  expect(await call).toBe("answer");
});


it("本文送信中のEPIPEは成功した出力があっても失敗となり容器を回収する", async () => {
  const t = setup();
  const result = t.calls.call({ ...spec, input: "prompt" }, readAll);
  await t.spawned(1);
  await t.say("answer");
  t.processes[0]!.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  expect(await result).toBeNull();
  expect(t.runtime.forceReclaims).toHaveLength(1);
});

it.each([
  ["起こす手が投げれば", true],
  ["起こした process が error を出せば", false],
])("%s、process は生まれておらず、口は null を返す。容器は回収する(ADR 0136)", async (_, throws) => {
  const missing = Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT", syscall: "spawn claude" });
  const t = setup(undefined, undefined, throws ? () => { throw missing; } : undefined);
  const result = t.calls.call(spec, readAll);
  if (!throws) {
    await t.spawned(1);
    t.emitError(missing);
  }
  expect(await result).toBeNull();
  expect(t.runtime.forceReclaims).toEqual(t.runtime.created);
});

it("置き場を消せなくても、呼び出しの答えはそのまま返り、消せなかった dir は log が名指す", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => said.mockRestore());
  const t = setup();
  onTestFinished(() => chmodSync(t.area.path, 0o755));
  let place = "";

  const answer = await t.calls.call.inArea("tidepool-config-", async (dir) => {
    place = dir;
    chmodSync(t.area.path, 0o555);
    return "ok";
  });

  expect(answer).toBe("ok");
  expect(said.mock.calls).toEqual([[`[board-call] could not remove ${place}:`, expect.objectContaining({ code: "EACCES" })]]);
});

it.each([["解決"], ["reject"]])("置き場は worker の区画の下に呼び出しの間だけ空で在り、%s の後には無い(ADR 0354 決定1 / ADR 0477 決定4)", async (settle) => {
  const t = setup();
  let seen = "";
  const run = t.calls.call.inArea("tidepool-config-", async (dir) => {
    seen = dir;
    expect(readdirSync(dir)).toEqual([]);
    // settings の deny と env が同じ綴りになるよう実体の path で渡す(task temp と同じ)
    expect(realpathSync(dir)).toBe(dir);
    expect(dirname(dir)).toBe(t.area.path);
    if (settle === "reject") throw new Error("口が落ちた");
    return "ok";
  });
  await (settle === "reject" ? expect(run).rejects.toThrow("口が落ちた") : expect(run).resolves.toBe("ok"));
  expect(existsSync(seen)).toBe(false);
});

it("前提検査が不成立なら置き場を作らずに null を返す(ADR 0477 決定7)", async () => {
  const t = setup();
  t.area.scriptPreflight("the worker area is missing");
  const use = vi.fn();

  expect(await t.calls.call.inArea("tidepool-config-", use)).toBeNull();
  expect(await t.calls.call(spec, readAll)).toBeNull();
  expect(use).not.toHaveBeenCalled();
  expect(t.spawns).toEqual([]);
});

const NO_SPACE = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

it("区画が尽きて置き場を作れなければ、null を返して取り分に当たったと知らせる(ADR 0477 決定6)", async () => {
  const hits = vi.fn();
  const t = setup(undefined, hits);
  t.area.exhaust("disk");

  expect(await t.calls.call.inArea("tidepool-config-", async () => Promise.reject(NO_SPACE))).toBeNull();
  expect(hits).toHaveBeenCalledExactlyOnceWith({ unit: "board_call", resource: "disk", amount: t.area.amounts.disk }, expect.any(String));
});

it("worker session が走っていれば、置き場を作れなかったのはその session の当たり", async () => {
  const hits = vi.fn();
  const t = setup(undefined, hits);
  t.containers.open("7", "worker_session");
  t.area.exhaust("inodes");

  expect(await t.calls.call.inArea("tidepool-config-", async () => Promise.reject(NO_SPACE))).toBeNull();
  expect(hits).not.toHaveBeenCalled();
  expect(t.containers.observeAllotmentHit("7")).toEqual({ unit: "worker_session", resource: "inodes", amount: t.area.amounts.inodes });
});

it("区画に空きがあるときの容量切れは別の場所のもので、そのまま投げる", async () => {
  const t = setup();
  await expect(t.calls.call.inArea("tidepool-config-", async () => Promise.reject(NO_SPACE))).rejects.toBe(NO_SPACE);
});

it("区画の中の git が容量切れで落ちれば、null を返して取り分に当たったと知らせる(ADR 0477 決定6)", async () => {
  await shimGit({ fails: ["init", "fatal: cannot mkdir .git: No space left on device"] });
  const hits = vi.fn();
  const t = setup(undefined, hits);

  expect(await t.calls.call.inArea("tidepool-config-", async (dir) => git(dir, "init"))).toBeNull();
  expect(hits).toHaveBeenCalledExactlyOnceWith({ unit: "board_call", resource: "disk", amount: t.area.amounts.disk }, expect.any(String));
});

it("区画の中の git の道具の失敗は、そのまま投げる", async () => {
  const hits = vi.fn();
  const failed = new GitToolError("fatal: cannot copy the templates");
  await expect(setup(undefined, hits).calls.call.inArea("tidepool-config-", async () => Promise.reject(failed))).rejects.toBe(failed);
  expect(hits).not.toHaveBeenCalled();
});

it.each([
  ["持たない", {}],
  ["ホストの一時置き場を指す(process.env を継ぐ注文)", { TMPDIR: "/host/tmp" }],
])("`TMPDIR` を%s注文の process には、呼び出しの間だけ在る worker の区画の dir を渡す(ADR 0477 決定4)", async (_name, env) => {
  const t = setup();
  const call = t.calls.call({ ...spec, env: { ...spec.env, ...env } }, readAll);
  await t.spawned(1);
  const temp = t.spawns[0]!.env.TMPDIR!;
  expect(dirname(temp)).toBe(t.area.path);
  expect(existsSync(temp)).toBe(true);

  await t.say("answer");
  t.emitExit(0, null);
  await call;
  expect(existsSync(temp)).toBe(false);
});

it("区画の下に自分の `TMPDIR` を持つ注文は、その dir のまま走る", async () => {
  const t = setup();
  const own = `${t.area.path}/own`;
  const call = t.calls.call({ ...spec, env: { ...spec.env, TMPDIR: own } }, readAll);
  await t.spawned(1);
  expect(t.spawns[0]!.env.TMPDIR).toBe(own);
  t.emitExit(0, null);
  await call;
});

it("空きを待つ呼び出しと、待った後に断られた呼び出しは、区画に何も置かない", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  const first = t.calls.call(spec, readAll);
  const second = t.calls.call(spec, readAll);
  await t.spawned(1);
  expect(readdirSync(t.area.path)).toEqual([basename(t.spawns[0]!.env.TMPDIR!)]);

  t.versions["claude-code"] = DRIFTED;
  t.emitExitAt(0, 0, null);
  await first;
  expect(await second).toBeNull();
  expect(readdirSync(t.area.path)).toEqual([]);
});

it("置き場の中から撃つ呼び出しは、上限が1でも並んで撃っても止まらない", async () => {
  const t = setup();
  t.runtime.scriptBoardCallLimit(1);
  const nested = (name: string) =>
    t.calls.call.inArea("tidepool-neutral-", (cwd) => t.calls.call.inArea("tidepool-config-", () => t.calls.call({ ...spec, cwd }, () => () => name)));
  const calls = Promise.all([nested("first"), nested("second")]);
  for (const n of [1, 2]) {
    await t.spawned(n);
    t.emitExitAt(n - 1, 0, null);
  }

  expect(await calls).toEqual(["first", "second"]);
  expect(readdirSync(t.area.path)).toEqual([]);
});
