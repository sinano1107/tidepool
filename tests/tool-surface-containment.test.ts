import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { BoardCall } from "../src/board-call.js";
import { CLAUDE_CLI_VERSION } from "../src/claude-cli-version.js";
import {
  checkClaudeCliVersion,
  enumerateHostSkills,
  enumerateToolsThrough,
  enumerateWorkspaceSkills,
  probeClaudeHarnessCapability,
  probeToolSurfaceCapability,
  TOOL_SURFACE_PROBE_SKILLS,
} from "../src/claude-worker.js";
import type { ContainmentCapability } from "../src/containment.js";
import { ProcessContainers } from "../src/process-container.js";
import { containerHarness, FakeClock, FakeContainerRuntime, FakeWorkerArea, recordingSpawn } from "./fakes.js";
import { api, bootClaudeOn, bootTidepool, claudeSpawnOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, HOUR, makeWorkspace, queueWork, registerWork, servedQuarantineQuestion, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

/** ホストの probe が撃つ固定の面(16本 — ADR 0039 の測定の17本から `TaskOutput` を除いたもの、#1269)。agent の許可に依らず web の道具を
 *  2つとも含む(#5871)。ここでも実装を import せず独立した literal で書く。 */
const PROBE_SURFACE = [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "Skill",
  "Task",
  "WebFetch",
  "WebSearch",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
];

/** web の道具を許可していない agent の work session の面(ADR 0559)。上と同じく独立した literal。 */
const WORK_SURFACE = ["Bash", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "Skill", "Task", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TaskStop"];

/** probe の init 行の skill の欄(ADR 0501 決定2 の回答時の検査し直し): `off` を当てない対照の skill だけが載る形。 */
const { open: OPEN, closed: CLOSED } = TOOL_SURFACE_PROBE_SKILLS;
const PROBE_SKILLS = { skills: [OPEN, "simplify"], slashCommands: [OPEN, "simplify", "compact"] };

const questions = async (t: Tidepool) =>
  ((await api(t.baseUrl, "GET", "/api/tasks")).json as any[]).filter((x) => x.type === "question");

const openQuestion = async (t: Tidepool) =>
  await vi.waitFor(async () => {
    const open = await questions(t);
    expect(open).toHaveLength(1);
    return open[0];
  });

/** ping を実際に何回撃ったか数えられる seam。**memoize しない**ことが要件である
 *  (解除は「能力検査を回答時にもう一度走らせて成立する」ことで検証されるため、
 *  再実行できない検査は確認 question を受理できない — ADR 0039 決定3)。 */
function scriptedProbe(initial: ContainmentCapability) {
  let current = initial;
  let calls = 0;
  return {
    probe: async () => {
      calls += 1;
      return current;
    },
    repair: (next: ContainmentCapability) => {
      current = next;
    },
    calls: () => calls,
  };
}

const harnessCheck = (check: () => Promise<ContainmentCapability>) => async (harness: string) =>
  harness === "claude-code" ? check() : ({ available: true } as const);

// ── ping から答えへの写像(正本の側)────────────────────────────────────
//
// ADR 0039 決定3 / ADR 0108 決定1: probe は観測した面を、worker の init 行の照合
// (claude-worker.test.ts)と同じ1つの照合に通す。組み込みツールは集合の一致(過剰も
// 欠落も不成立)、MCP 軸は宣言外サーバの過剰側だけを見る。理由の正本は
// src/claude-worker.ts の照合関数の doc comment。

it("ping が観測した面が宣言どおりなら成立する", async () => {
  expect(
    await probeToolSurfaceCapability(async () => ({
      tools: PROBE_SURFACE,
      mcpServers: [],
      autoMemoryPath: null, ...PROBE_SKILLS,
    })),
  ).toEqual({ available: true });
  // init の `tools` 配列の順序は CLI の内部順であって盤面の綴り順ではない(集合の一致)
  expect(
    await probeToolSurfaceCapability(async () => ({
      tools: [...PROBE_SURFACE].reverse(),
      mcpServers: [],
      autoMemoryPath: null, ...PROBE_SKILLS,
    })),
  ).toEqual({ available: true });
});

it("`mcp__` で始まるエントリは比較対象から外す — MCP の落下を封じ込めの不成立に化けさせない", async () => {
  // MCP サーバーが繋がらなかったセッションでは verb が丸ごと消える。含めると
  // 「盤面の MCP が落ちている」が封じ込め能力の不成立に化ける。それは別の障害で
  // あり別の扱いを受けるべきである(ADR 0039 決定3)。
  const result = await probeToolSurfaceCapability(async () => ({
    tools: [...PROBE_SURFACE, "mcp__tidepool__get_current_task"],
    mcpServers: [],
    autoMemoryPath: null, ...PROBE_SKILLS,
  }));
  expect(result).toEqual({ available: true });
});

it("読める init 報告が無ければ観測不能 — 「測れなかった」は「無事」でも「破れ」でもない(ADR 0537 決定2)", async () => {
  // `defaultEnumerateSkills` と同じ形で、CLI の不在・認証の詰まり・timeout はすべて
  // null に落ちる。ここを skip にすると3つ目の問いが黙って飾りになる。
  const result = await probeToolSurfaceCapability(async () => null);
  expect(result).toMatchObject({ available: false, unobservable: true, reason: expect.stringContaining("could not") });
});

it.each([
  ["引退した版", { retired: true } as const],
  ["食い違い", { tools: ["Read"], mcpServers: [], autoMemoryPath: null, ...PROBE_SKILLS }],
  ["skill の欄が読めない報告", { tools: PROBE_SURFACE, mcpServers: [], autoMemoryPath: null, skills: null, slashCommands: null }],
])("init 報告があれば、%sは観測不能ではなく不成立(ADR 0537 決定2)", async (_, observed) => {
  expect(await probeToolSurfaceCapability(async () => observed)).toEqual({ available: false, reason: expect.any(String) });
});

it("ping は Board call の口を通り、口が答えを返さなければ(上限到達)封じ込めを観測不能に倒す(ADR 0537 決定2)", async () => {
  const spawn = recordingSpawn();
  const clock = new FakeClock();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn), new FakeWorkerArea()), clock);
  const result = probeToolSurfaceCapability(enumerateToolsThrough(boardCall));
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(1));
  // 容器の中へ、盤面が宣言する --tools と Board call の env(advisor を閉じる)で起こす
  expect(spawn.calls[0]!.command).toBe("claude");
  expect(spawn.calls[0]!.args).toContain("--tools");
  expect(spawn.calls[0]!.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");

  await clock.advance(60_000);

  expect(await result).toMatchObject({ available: false, unobservable: true });
});

// ADR 0354 決定1: worker の形の ping / probe の process は worker と同じ CLI 状態の下で走る —— spawn の無い呼び出しは
// 呼び出しごとに dir を作り、終われば消す
it.each([
  ["workspace を cwd にする skill 列挙", (call: BoardCall) => enumerateWorkspaceSkills(call)("/workspaces/sandbox")],
  ["neutral cwd の skill 列挙", (call: BoardCall) => enumerateHostSkills(call)],
  ["tool-surface probe", (call: BoardCall) => enumerateToolsThrough(call)()],
] as const)("%s の process の env は呼び出しの間だけ在る空の config dir を名指し、credentials は空の set で host に残す", async (_, probe) => {
  const spawn = recordingSpawn();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn), new FakeWorkerArea()), new FakeClock());
  const result = probe(boardCall);
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(1));
  const { env } = spawn.calls[0]!;
  expect(readdirSync(env.CLAUDE_CONFIG_DIR!)).toEqual([]);
  expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("");

  spawn.emitExit(0, null);
  await result;
  expect(existsSync(env.CLAUDE_CONFIG_DIR!)).toBe(false);
});

it("ping が allowlist 外のツールを観測したら不成立 — 具体名が残る", async () => {
  // `TaskOutput` は 2.1.241 の形の init 行(宣言から外した名前がまだ面に有る — #1269)
  const result = await probeToolSurfaceCapability(async () => ({
    tools: [...PROBE_SURFACE, "CronCreate", "TaskOutput"],
    mcpServers: [],
    autoMemoryPath: null, ...PROBE_SKILLS,
  }));
  expect(result.available === false && result.reason).toContain("CronCreate");
  expect(result.available === false && result.reason).toContain("TaskOutput");
});

it("観測 ⊂ 期待も不成立 — 黙って不活性化した名前を挙げる(測定8)", async () => {
  const result = await probeToolSurfaceCapability(async () => ({
    tools: PROBE_SURFACE.filter((tool) => tool !== "Glob" && tool !== "TaskStop"),
    mcpServers: [],
    autoMemoryPath: null, ...PROBE_SKILLS,
  }));
  expect(result.available === false && result.reason).toContain("Glob");
  expect(result.available === false && result.reason).toContain("TaskStop");
});

it("過不足が同時に起きたら両方を挙げる(綴りの取り違えの形そのもの)", async () => {
  // `Glob` を `Globb` と書けば、期待側に `Globb` が現れ観測側から `Glob` が消える
  // ——「1本足して1本落ちた」ではなく綴りミス1つである、と読める文が要る。
  const result = await probeToolSurfaceCapability(async () => ({
    tools: [...PROBE_SURFACE.filter((tool) => tool !== "Grep"), "Bogus"],
    mcpServers: [],
    autoMemoryPath: null, ...PROBE_SKILLS,
  }));
  expect(result.available === false && result.reason).toContain("offered Bogus on top of the allowlist");
  expect(result.available === false && result.reason).toContain("named Grep but the session never got them");
});

it("空の観測は不成立 — 「測れなかった」を「無事」と読ませない(ping が失敗した null とは別の形)", async () => {
  const result = await probeToolSurfaceCapability(async () => ({
    tools: [],
    mcpServers: [],
    autoMemoryPath: null, ...PROBE_SKILLS,
  }));
  expect(result.available).toBe(false);
});

it("宣言していない MCP サーバが面にあれば不成立 — そのサーバ名が本文に載る", async () => {
  // 盤面が MCP について宣言しているのは自分が書いた `--mcp-config` と
  // `--strict-mcp-config` の2つだけなので、それ以外の名前が面にあることは
  // 「このホストの CLI が盤面の宣言を honor しなくなった」である。
  const result = await probeToolSurfaceCapability(async () => ({
    tools: PROBE_SURFACE,
    mcpServers: ["tidepool", "computer-use"],
    autoMemoryPath: null, ...PROBE_SKILLS,
  }));
  expect(result.available === false && result.reason).toContain("computer-use");
});

it("盤面が宣言した `tidepool` だけなら成立 — 実セッションの形", async () => {
  const result = await probeToolSurfaceCapability(async () => ({
    tools: PROBE_SURFACE,
    mcpServers: ["tidepool"],
    autoMemoryPath: null, ...PROBE_SKILLS,
  }));
  expect(result).toEqual({ available: true });
});

it("検査は毎回 ping を撃ち直す(memoize しない)— 解除の検証がこれに依存する", async () => {
  let calls = 0;
  const enumerate = async () => {
    calls += 1;
    return { tools: PROBE_SURFACE, mcpServers: [], autoMemoryPath: null, ...PROBE_SKILLS };
  };
  await probeToolSurfaceCapability(enumerate);
  await probeToolSurfaceCapability(enumerate);
  expect(calls).toBe(2);
});

// ── auto-memory の閉鎖(ADR 0156 決定3)────────────────────────────────
// 正本の ping は auto-memory を閉じる設定**だけ**を inline の `--settings` で運び、
// init 報告の `memory_paths.auto` の不在を期待値にする。CLI がキーを改名して設定が
// 効かなくなれば `auto` が現れ、pickup の前に不成立になる。

/** ping を Board call の口に1回通し、偽の process に init 行を書いて exit させる。 */
async function probeWithInit(init: Record<string, unknown>) {
  const spawn = recordingSpawn();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn), new FakeWorkerArea()));
  const result = probeToolSurfaceCapability(enumerateToolsThrough(boardCall));
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(1));
  spawn.processes[0]!.stdout.write(
    `${JSON.stringify({ type: "system", subtype: "init", tools: PROBE_SURFACE, mcp_servers: [], skills: PROBE_SKILLS.skills, slash_commands: PROBE_SKILLS.slashCommands, ...init })}\n`,
  );
  const { args, cwd } = spawn.calls[0]!;
  const planted = [OPEN, CLOSED].filter((name) => existsSync(join(cwd, ".claude", "skills", name, "SKILL.md")));
  spawn.emitExit(0, null);
  return { result: await result, args, planted };
}

it("ping は auto-memory を閉じる設定と言語・出力様式の固定だけを inline の --settings で運ぶ", async () => {
  const { args } = await probeWithInit({});
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
  // 期待値は独立した literal: #881 の実測で閉じた2キー(deny は書きの話で init に出ない)と、
  // #2454 の実測で flag tier が置き換えた2キー(ADR 0303 決定2)
  expect(settings).toEqual({
    autoMemoryEnabled: false,
    autoMemoryDirectory: `${homedir()}/.tidepool/claude-auto-memory`,
    language: "english",
    outputStyle: "default",
    skillOverrides: { [CLOSED]: "off" },
  });
});

// ADR 0501 決定2: 回答時の検査し直しも `off` を載せて撃つ。probe の cwd に probe 専用の skill を2つ置き、片方にだけ `off` を当てる —— 閉じた側が
// init に無いことは、対照が載っていなければ「読み込まれなかった」と区別できない
it("ping は neutral cwd に probe 専用の skill を2つ置き、off を当てた名前が init に無く対照が載れば成立", async () => {
  const { result, planted } = await probeWithInit({});
  expect(planted).toEqual([OPEN, CLOSED]);
  expect(result).toEqual({ available: true });
});

it.each([
  ["skills", { skills: [OPEN, CLOSED] }],
  ["slash_commands", { slash_commands: [OPEN, CLOSED] }],
])("off を当てた probe の skill が init の %s に残れば不成立 —— CLI が skillOverrides を落とした", async (_field, init) => {
  const { result } = await probeWithInit(init);
  expect(result.available === false && result.reason).toContain(CLOSED);
  expect(result.available === false && result.reason).toContain("skillOverrides");
});

it("対照の probe の skill が init に無ければ、閉じた側の不在は何も示さないので不成立", async () => {
  const { result } = await probeWithInit({ skills: ["simplify"], slash_commands: ["simplify"] });
  expect(result.available === false && result.reason).toContain(OPEN);
});

it("init 行の skills か slash_commands が読めなければ不成立", async () => {
  expect((await probeWithInit({ skills: undefined })).result.available).toBe(false);
  expect((await probeWithInit({ slash_commands: "x" })).result.available).toBe(false);
});

it("init 報告に memory_paths.auto が有れば不成立 — 観測した値と確かめる設定キーを言う", async () => {
  const { result } = await probeWithInit({ memory_paths: { auto: "/home/pi/.claude/projects/x/memory" } });
  expect(result.available).toBe(false);
  expect(result.available === false && result.reason).toContain("/home/pi/.claude/projects/x/memory");
  expect(result.available === false && result.reason).toContain("autoMemoryEnabled");
});

it("init 報告に memory_paths.auto が無ければ成立", async () => {
  expect((await probeWithInit({})).result).toEqual({ available: true });
});

// ADR 0186 決定6: ベンダーの最低版の門で CLI が起動を断ると、init 行は無く、result 行が理由を運ぶ。
it("init 行が無く result 行の理由が cli_version_too_old なら、引退として名指しして不成立 — 固定の版を上げよと言う", async () => {
  const spawn = recordingSpawn();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn), new FakeWorkerArea()));
  const result = probeToolSurfaceCapability(enumerateToolsThrough(boardCall));
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(1));
  spawn.processes[0]!.stdout.write(
    `${JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, startup_failure_reason: "cli_version_too_old" })}\n`,
  );
  spawn.emitExit(1, null);
  const retired = await result;
  expect(retired.available === false && retired.reason).toContain("retired");
  expect(retired.available === false && retired.reason).toContain("raise the pinned version");
});

// ── 封じ込め能力の3つ目の問いとしての振る舞い(ゲートの側)──────────────

it("ツール面がずれた Claude Harness は pickup が止まり、確認 question が立つ", async () => {
  const drifted = scriptedProbe({
    available: false,
    reason: "this host's claude CLI offered CronCreate on top of the allowlist",
  });
  t = await bootTidepool({
    harnessContainment: harnessCheck(drifted.probe),
  });
  await registerWork(t, "work that must not run on a host whose tool surface drifted");

  await openQuestion(t);
  await t.clock.advance(HOUR);
  expect(t.worker.started).toEqual([]);
  // 既存の器のまま: 1択の確認型、盤面(Tidepool)名義、停止は Harness 資源だけ
  const question = await servedQuarantineQuestion(t, "harnessContainment", "claude-code");
  expect(question).toBeDefined();
  expect(question.question_items[0].options).toEqual(["repaired by hand"]);
  expect(question.purpose).toContain("CronCreate");
});

it("ツール面が成立している Claude Harness は pickup を止めない", async () => {
  const ok = scriptedProbe({ available: true });
  t = await bootTidepool({ harnessContainment: harnessCheck(ok.probe) });
  const task = await registerWork(t, "work on a host whose tool surface matches the allowlist");

  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id]));
  expect(await questions(t)).toEqual([]);
});

it("ずれたままの回答は受理されない — question は open のまま(検証つき解除)", async () => {
  const drifted = scriptedProbe({
    available: false,
    reason: "this host's claude CLI offered CronCreate on top of the allowlist",
  });
  t = await bootTidepool({
    harnessContainment: harnessCheck(drifted.probe),
  });
  const question = await openQuestion(t);

  const res = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["repaired by hand"],
  });
  expect(res.status).toBe(409);
  expect(res.json.error).toContain("claude-code Harness containment is still not established");
  expect((await questions(t))[0].status).toBe("todo");
});

it("面を直せば回答が受理され、pickup が再開する(回答時にもう一度 ping が走る)", async () => {
  const drifted = scriptedProbe({
    available: false,
    reason: "this host's claude CLI offered CronCreate on top of the allowlist",
  });
  t = await bootTidepool({
    harnessContainment: harnessCheck(drifted.probe),
  });
  const task = await registerWork(t, "work that waited for a repaired tool surface");
  const question = await openQuestion(t);
  const before = drifted.calls();

  drifted.repair({ available: true });
  const res = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["repaired by hand"],
  });
  expect(res.status).toBe(200);
  // 受理の判断は「回答が来た」ではなく「もう一度撃って成立した」に依っている
  expect(drifted.calls()).toBeGreaterThan(before);
  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id]));
});

// ADR 0501 決定2: skill の面の崩れは、ツール面の崩れと同じ止め方(強制回収 + 封じ込めの Quarantine)。崩れの形は domain の検査
// (tests/skill-overrides.test.ts)が持ち、ここは止め方だけを言う
it("worker の init 行が閉じた skill を載せていれば、その session は回収され、資源の停止で戻り、封じ込めの question が立つ", async () => {
  const ws = await makeWorkspace("skill-surface-drift");
  const booted = await bootClaudeOn(ws, {
    skillPings: {
      enumerateSkills: async () => ({ skills: ["user-skill"], agents: [], slashCommands: ["user-skill"] }),
      enumerateHostSkills: async () => ({ skills: [], agents: [], slashCommands: [] }),
    },
  });
  t = booted.t;
  const task = queueWork(t, "work whose session lists a skill the board closed", ws.name);
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(claudeSpawnOf(booted.proc, task.id)).toBeDefined());
  const index = booted.proc.processes.length - 1;
  booted.proc.processes[index]!.stdout.write(
    `${JSON.stringify({ type: "system", subtype: "init", tools: WORK_SURFACE, mcp_servers: [{ name: "tidepool", status: "connected" }], skills: ["user-skill"], slash_commands: ["user-skill"] })}\n`,
  );
  const question = await openQuestion(t);
  expect(question.question_quarantine_kind).toBe("containment");
  expect(question.purpose).toContain("user-skill");
  booted.proc.emitExitAt(index, null, "SIGKILL");
  await vi.waitFor(async () =>
    expect(((await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json as Array<{ kind: string }>).map((e) => e.kind)).toContain("session_stopped_by_resource"),
    { timeout: GIT_FIXTURE_TEST_TIMEOUT },
  );
}, GIT_FIXTURE_TEST_TIMEOUT);

// ADR 0472 決定2 / ADR 0501 決定1・2: withheld の command は off で閉じ、init の `slash_commands` に残れば止める。同梱の ping の `slash_commands` に
// だけ在る組み込みの command は、off を当てても消えないので数えない —— 盤面が spawn の列挙から組み込みを引いて検査に渡しているかをここで言う
it.each([
  ["withheld の command が slash_commands に残れば、封じ込めの question が立つ", ["compact", "grp:inner"], true],
  ["off に入った組み込みの command が残っても止めない", ["compact"], false],
] as const)("%s", async (_, slashCommands, stops) => {
  const ws = await makeWorkspace("skill-surface-commands");
  mkdirSync(join(ws.path, ".claude", "commands", "grp"), { recursive: true });
  // 鍵の外の `allowed-tools` を持つ command 2本 —— 1本は組み込みと同じ名前
  commitWork(ws.path, ".claude/commands/grp/inner.md", "---\nallowed-tools: Bash\n---\nbody\n");
  commitWork(ws.path, ".claude/commands/compact.md", "---\nallowed-tools: Bash\n---\nbody\n");
  const booted = await bootClaudeOn(ws, {
    skillPings: {
      enumerateSkills: async () => ({ skills: [], agents: [], slashCommands: ["grp:inner", "compact"] }),
      enumerateHostSkills: async () => ({ skills: [], agents: [], slashCommands: ["compact"] }),
    },
  });
  t = booted.t;
  const task = queueWork(t, "work whose session keeps a command the board closed", ws.name);
  await t.clock.advance(HOUR);
  await vi.waitFor(() => expect(claudeSpawnOf(booted.proc, task.id)).toBeDefined());
  booted.proc.processes.at(-1)!.stdout.write(
    `${JSON.stringify({ type: "system", subtype: "init", tools: WORK_SURFACE, mcp_servers: [{ name: "tidepool", status: "connected" }], skills: [], slash_commands: slashCommands })}\n`,
  );
  if (stops) {
    const question = await openQuestion(t);
    expect(question.question_quarantine_kind).toBe("containment");
    expect(question.purpose).toContain("grp:inner");
  } else {
    await new Promise((resolve) => setImmediate(resolve));
    expect(await questions(t)).toEqual([]);
  }
}, GIT_FIXTURE_TEST_TIMEOUT);

// ADR 0559: session の道具の一覧・許可・hook・説明文・記録・init 行の照合が、1つの規則のこの session の出力を読んでいるかの対応づけだけを言う。
// 規則の表は tests/web-tools.test.ts
const webGrantMd = (line: string) => `---\nversion: 1.0.0\nauthority: standard\nprovider: anthropic\nskills:\n  - "*"\ndescription: d\n${line}---\np\n`;

it.each([
  {
    name: "許可のある agent の、allowed_domains のある workspace", grant: "web_tools: true\n", domains: ["docs.example.com", "*.example.org"],
    tools: [...WORK_SURFACE, "WebFetch", "WebSearch"], allowed: ["mcp__tidepool", "WebSearch", "WebFetch(domain:docs.example.com)", "WebFetch(domain:*.example.org)"],
    told: "the web fetch tool opens only pages on these domains: docs.example.com, *.example.org.", hooked: ["mcp__tidepool__.*", "WebFetch"], hidden: undefined,
    reported: [...WORK_SURFACE, "WebSearch"], observed: "the allowlist named WebFetch",
  },
  {
    name: "許可のある agent の、allowed_domains の無い workspace", grant: "web_tools: true\n", domains: [],
    tools: [...WORK_SURFACE, "WebSearch"], allowed: ["mcp__tidepool", "WebSearch"],
    told: "the web search tool", hooked: ["mcp__tidepool__.*"], hidden: { tools: ["fetch"], reason: "no_accepted_destination" },
    reported: [...WORK_SURFACE, "WebFetch", "WebSearch"], observed: "it offered WebFetch",
  },
  {
    name: "許可の無い agent の、allowed_domains のある workspace", grant: "", domains: ["docs.example.com"],
    tools: WORK_SURFACE, allowed: ["mcp__tidepool"],
    told: "This session may reach only: docs.example.com.", hooked: ["mcp__tidepool__.*"], hidden: undefined,
    reported: [...WORK_SURFACE, "WebSearch"], observed: "it offered WebSearch",
  },
])("$name の session は規則どおりの道具・許可・hook・説明文・伏せた記録で起き、init 行がそれと違えば封じ込めの不成立になる", async ({ grant, domains, tools, allowed, told, hooked, hidden, reported, observed }) => {
  const ws = await makeWorkspace("web-grant");
  const booted = await bootClaudeOn(ws, {
    registryFiles: {
      "agents/deckhand.md": webGrantMd(grant),
      "workspaces.yaml": `${ws.name}:\n  path: ${JSON.stringify(ws.path)}\n  allowed_domains: ${JSON.stringify(domains)}\n`,
    },
  });
  t = booted.t;
  const task = queueWork(t, "looks something up", ws.name);
  await t.clock.advance(HOUR);
  const { args } = await vi.waitFor(() => {
    const call = claudeSpawnOf(booted.proc, task.id);
    expect(call).toBeDefined();
    return call!;
  });
  const names = (flag: string) => args[args.indexOf(flag) + 1]!.split(",").sort();
  expect(names("--tools")).toEqual([...tools].sort());
  expect(names("--allowedTools")).toEqual([...allowed].sort());
  expect(readFileSync(args[args.indexOf("--append-system-prompt-file") + 1]!, "utf8")).toContain(told);
  const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
  expect(settings.hooks.PreToolUse.map(({ matcher }: { matcher: string }) => matcher)).toEqual(hooked);
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json as Array<{ kind: string; payload: { web_tools_hidden?: object } }>;
  expect(events.find((event) => event.kind === "worker_spawned")!.payload.web_tools_hidden).toEqual(hidden);

  const init = (surface: readonly string[]) =>
    `${JSON.stringify({ type: "system", subtype: "init", tools: surface, mcp_servers: [{ name: "tidepool", status: "connected" }], skills: [], slash_commands: [] })}\n`;
  booted.proc.processes.at(-1)!.stdout.write(init(reported));
  const question = await openQuestion(t);
  expect(question.question_quarantine_kind).toBe("containment");
  expect(question.purpose).toContain(observed);
}, GIT_FIXTURE_TEST_TIMEOUT);

it("fs 半分が不成立ならツール面の ping は撃たない — 安い順に引く", async () => {
  // 実 CLI を1本起こす検査なので、手前の半分で答えが出ているなら撃たない。
  const ok = scriptedProbe({ available: true });
  const sandbox: ContainmentCapability = {
    available: false,
    reason: "bwrap could not create a sandbox",
  };
  t = await bootTidepool({
    harnessContainment: harnessCheck(async () => {
      return sandbox.available ? ok.probe() : sandbox;
    }),
  });
  await openQuestion(t);
  expect(ok.calls()).toBe(0);
});

// ── 版の一致(ADR 0186 決定2・5)──────────────────────────────────────

/** 固定の版の正本(ADR 0186 決定5)。実装の定数を import せず、ファイルから読む —
 *  一致の it が、門の期待する版がこの1か所であることも言う。 */
const PINNED = CLAUDE_CLI_VERSION;

it("版が固定の版と違えば、ツール面の probe を撃たずに不成立", async () => {
  const enumerate = vi.fn(async () => ({ tools: PROBE_SURFACE, mcpServers: [], autoMemoryPath: null, ...PROBE_SKILLS }));
  const result = await probeClaudeHarnessCapability(async () => "2.1.290 (Claude Code)", enumerate);
  expect(enumerate).not.toHaveBeenCalled();
  expect(result.available).toBe(false);
});

it("版が固定の版と一致すれば、ツール面の probe を撃ち、その答えがそのまま返る", async () => {
  const enumerate = vi.fn(async () => ({ tools: [...PROBE_SURFACE, "CronCreate"], mcpServers: [], autoMemoryPath: null, ...PROBE_SKILLS }));
  const result = await probeClaudeHarnessCapability(async () => `${PINNED} (Claude Code)`, enumerate);
  expect(enumerate).toHaveBeenCalledTimes(1);
  expect(result.available === false && result.reason).toContain("CronCreate");
});

it("Claude の版の照合は `claude --version` の先頭の語と固定の版の完全一致 — 一致すれば成立", async () => {
  expect(await checkClaudeCliVersion(async () => `${PINNED} (Claude Code)\n`)).toEqual({ available: true });
  expect(await checkClaudeCliVersion(async () => `\n ${PINNED} (Claude Code)\n`)).toEqual({ available: true });
});

it("Claude の版が一致しなければ観測不能ではなく不成立 — 理由は期待した版・観測した版・入れるコマンドを言う(ADR 0537 決定2)", async () => {
  const result = await checkClaudeCliVersion(async () => `${PINNED}.1 (Claude Code)`);
  expect(result).toEqual({ available: false, reason: expect.any(String) });
  const reason = result.available === false ? result.reason : "";
  expect(reason).toContain(`${PINNED}.1`);
  expect(reason).toContain(`claude install ${PINNED}`);
  expect(reason).toContain(`npm install -g @anthropic-ai/claude-code@${PINNED}`);
});

// どの終わり方がどちらに数えられるかの表は unobserved.test.ts
const run = async (command: string, args: string[]) => (await promisify(execFile)(command, args)).stdout;

it.each([
  ["空", async () => "", "exited normally and printed nothing"],
  ["0 以外の exit", () => run(process.execPath, ["-e", "process.exit(3)"]), "exited 3"],
])("`claude --version` の読みが %s なら観測不能 — 理由は何が起きたかと入れるコマンドを言う(ADR 0537 追記 #5522)", async (_, read, happened) => {
  const result = await checkClaudeCliVersion(read);
  expect(result).toEqual({ available: false, unobservable: true, reason: expect.stringContaining(`\`claude --version\` ${happened}`) });
  const reason = result.available === false ? result.reason : "";
  expect(reason).toContain(`claude install ${PINNED}`);
  expect(reason).toContain(`npm install -g @anthropic-ai/claude-code@${PINNED}`);
});

it("`claude --version` の CLI が入っていなければ(ENOENT)観測不能ではなく不成立(ADR 0537 追記 #5522)", async () => {
  expect(await checkClaudeCliVersion(() => run("tidepool-no-such-binary", ["--version"]))).toEqual({ available: false, reason: expect.stringContaining("ENOENT") });
});

it("`claude --version` を起こす手が同期で投げても、reject と同じく不成立", async () => {
  const result = await checkClaudeCliVersion(() => {
    throw new Error("the read is broken");
  });
  expect(result.available === false && result.reason).toContain("`claude --version` is unreadable (Error: the read is broken)");
});

it("`claude --version` の空でない出力が版として読めなければ、観測不能ではなく不成立", async () => {
  expect(await checkClaudeCliVersion(async () => "Welcome to Claude Code!\n")).toEqual({ available: false, reason: expect.stringContaining("Welcome") });
});
