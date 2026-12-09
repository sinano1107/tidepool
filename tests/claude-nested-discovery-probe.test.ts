import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { claudeNestedDiscoveryProbeThrough } from "../src/claude-nested-discovery-probe.js";
import { ProcessContainers } from "../src/process-container.js";
import { containerHarness, FakeClock, FakeContainerRuntime, recordingSpawn } from "./fakes.js";

/** 入れ子の探索の probe(ADR 0473 決定3)を Board call の口越しに recordingSpawn で撃つ。 */

const lines = (...parsed: unknown[]) => `${parsed.map((line) => JSON.stringify(line)).join("\n")}\n`;
const INIT = { type: "system", subtype: "init", tools: ["Read"], slash_commands: ["simplify"] };
const read = (file: string, id = "read-1") => ({ type: "assistant", parent_tool_use_id: null, message: { model: "claude-haiku", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } });
const readResult = (id = "read-1", extra: Record<string, unknown> = {}) => ({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content: "probe", ...extra }] } });
const DISCOVERY = {
  type: "system",
  subtype: "commands_changed",
  commands: [{ name: "simplify", description: "s" }, { name: "sub:anything", description: "probe (from sub/.claude/skills) (project)" }],
};
const RESULT = { type: "result", is_error: false, result: "probe", total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } };
const AUTH_401 = { type: "result", is_error: true, api_error_status: 401, result: "Invalid API key", total_cost_usd: 0, usage: RESULT.usage };
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 1, cache_creation_tokens: 2, estimated_cost_usd: 0.02 };
const SETTING = { provider: "anthropic", model: "haiku", effort: "low" };

/** probe を1回撃ち、spawn を待って、その時点の argv と probe の dir を返す。`answer` は stdout / stderr を書いて exit させ、判定を返す。 */
async function startProbe() {
  const spawn = recordingSpawn();
  onTestFinished(spawn.removeClaudeTaskTempsAndConfigDirs);
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn)), new FakeClock());
  const result = claudeNestedDiscoveryProbeThrough(boardCall)();
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(1));
  const { cwd } = spawn.calls[0]!;
  const file = join(cwd!, "sub", "file.txt");
  const answer = async (stdout: (file: string) => string, { exitCode = 0, stderr = "" }: { exitCode?: number; stderr?: string } = {}) => {
    spawn.processes[0]!.stdout.write(stdout(file));
    if (stderr) spawn.processes[0]!.stderr.write(stderr);
    spawn.emitExit(exitCode, null);
    return result;
  };
  return { spawn, call: spawn.calls[0]!, file, result, answer };
}

it("probe は worker の姿勢と実 session と同じ sandbox の profile で、使い捨ての repo の入れ子の skill の隣の file を絶対 path で Read させ、終われば dir を消す", async () => {
  const { spawn, call, file, result } = await startProbe();
  const { command, args, cwd, env } = call;
  const after = (flag: string) => args[args.indexOf(flag) + 1]!;
  expect(command).toBe("claude");
  // ADR 0341 決定4 / #4432 仕様の補足2: worker の形 —— 姿勢のフラグが先頭に1度だけ
  expect(args.slice(0, 3)).toEqual(["--setting-sources", "project", "--strict-mcp-config"]);
  expect(after("--model")).toBe("haiku");
  // #4438 の実測: 1ターンで Read の結果が返り、知らせはその前に出る
  expect(after("--max-turns")).toBe("1");
  expect(after("--tools").split(",")).toEqual(expect.arrayContaining(["Read", "Skill"]));
  expect(after("-p")).toContain(file);
  const settings = JSON.parse(readFileSync(after("--settings"), "utf8"));
  expect(dirname(after("--settings"))).toBe(cwd);
  expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
  expect(settings.permissions.deny).toContain(`Edit(/${env.CLAUDE_CONFIG_DIR}/**)`);
  const [skill, ...more] = readdirSync(join(cwd!, "sub", ".claude", "skills"));
  expect(more).toEqual([]);
  expect(readFileSync(join(cwd!, "sub", ".claude", "skills", skill!, "SKILL.md"), "utf8")).toContain(`name: ${skill}`);
  expect(readFileSync(file, "utf8")).toBe("probe\n");
  expect(existsSync(join(cwd!, ".git"))).toBe(true);

  spawn.emitExit(0, null);
  await result;
  expect(existsSync(cwd!)).toBe(false);
});

it("probe の file の Read が結果を返し、実 session と同じ検出が何も見なければ成立し、CLI が報告した使用量を返す", async () => {
  const { answer } = await startProbe();
  expect(await answer((file) => lines(INIT, read(file), readResult(), RESULT))).toEqual({ available: true, boardCall: { setting: SETTING, usage: USAGE } });
});

it.each([
  ["予算の上限", "error_max_budget_usd"],
  ["ターンの上限(1ターンでの普通の終わり方、#4438 の実測)", "error_max_turns"],
])("%sで is_error に終わっても、probe の file の Read が結果を返していれば成立し使用量を返す", async (_, subtype) => {
  const { answer } = await startProbe();
  const capped = { ...RESULT, is_error: true, subtype, result: undefined };
  expect(await answer((file) => lines(INIT, read(file), readResult(), capped), { exitCode: 1 })).toEqual({ available: true, boardCall: { setting: SETTING, usage: USAGE } });
});

it("init の後に commands_changed が出たら gate が外れている不成立で、spawn 時の一覧との名前の差を載せ、使用量は返す", async () => {
  const { answer } = await startProbe();
  const verdict = await answer((file) => lines(INIT, read(file), DISCOVERY, readResult(), RESULT));
  expect(verdict).toMatchObject({ available: false, boardCall: { setting: SETTING, usage: USAGE } });
  expect(verdict.available === false && verdict.reason).toMatch(/suppression of nested skill discovery under the sandbox may be off/);
  expect(verdict.available === false && verdict.reason).toContain("sub:anything: probe (from sub/.claude/skills) (project)");
});

it("1ターンで commands_changed が Read の結果より前に出て error_max_turns に終わった session(#4438 の sandbox 無しの実測の順)は gate が外れている不成立", async () => {
  const { answer } = await startProbe();
  const capped = { ...RESULT, is_error: true, subtype: "error_max_turns", result: undefined };
  const verdict = await answer((file) => lines(INIT, read(file), DISCOVERY, readResult(), capped), { exitCode: 1 });
  expect(verdict).toMatchObject({ available: false, boardCall: { setting: SETTING, usage: USAGE } });
  expect(verdict.available === false && verdict.reason).toMatch(/suppression of nested skill discovery under the sandbox may be off/);
});

it.each([
  ["Read の無い session", () => lines(INIT, RESULT), "the model made no Read call of"],
  ["別の file の Read が結果を返した session", () => lines(INIT, read("/elsewhere/file.txt"), readResult(), RESULT), "the model made no Read call of"],
  ["Read の結果の無い session", (file: string) => lines(INIT, read(file)), "returned no result"],
  ["Read が error に終わった session", (file: string) => lines(INIT, read(file), readResult("read-1", { is_error: true, content: "File does not exist." }), RESULT), "failed: File does not exist."],
  ["401 で終わった session", () => lines(INIT, AUTH_401), "API error status 401: Invalid API key"],
])("%s は gate と区別できる不成立で、その理由と CLI の exit code をそのまま載せる", async (_, stdout, cause) => {
  const { answer } = await startProbe();
  const verdict = await answer(stdout, { exitCode: 1 });
  expect(verdict.available).toBe(false);
  expect(verdict.available === false && verdict.reason).toContain(cause);
  expect(verdict.available === false && verdict.reason).toContain("exited with code 1");
  expect(verdict.available === false && verdict.reason).toMatch(/could not test/);
  expect(verdict.available === false && verdict.reason).not.toMatch(/may be off/);
});

it("stderr にだけ書いて死んだ CLI は、その stderr の末尾を理由に載せる", async () => {
  const { answer } = await startProbe();
  const verdict = await answer(() => "", { exitCode: 1, stderr: "Error: sandbox dependencies are missing\n" });
  expect(verdict.available === false && verdict.reason).toContain("stderr tail:\nError: sandbox dependencies are missing");
  expect(verdict.available === false && verdict.reason).toMatch(/could not test/);
});

it("走らなかった session(spawn の失敗)は gate と区別できる不成立", async () => {
  const { spawn, result } = await startProbe();
  spawn.emitError(Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT", syscall: "spawn claude" }));
  const verdict = await result;
  expect(verdict.available === false && verdict.reason).toMatch(/could not test.*did not run/);
  expect(verdict.boardCall).toBeUndefined();
});

it("401 の session は使用量の行を返さない(ADR 0299 追記)", async () => {
  const { answer } = await startProbe();
  expect((await answer(() => lines(INIT, AUTH_401), { exitCode: 1 })).boardCall).toBeUndefined();
});
