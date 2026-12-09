import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { claudeSkillDiscoveryProbeThrough, SKILL_DISCOVERY_PROBE_SKILL, skillDiscoveryProbeVerdict } from "../src/claude-skill-discovery-probe.js";
import { ProcessContainers } from "../src/process-container.js";
import { containerHarness, FakeClock, FakeContainerRuntime, recordingSpawn } from "./fakes.js";

/** 入れ子の探索の probe(ADR 0473 決定3)の stream の判定。 */
const lines = (...parsed: unknown[]) => parsed.map((line) => JSON.stringify(line)).join("\n");
const INIT = { type: "system", subtype: "init", tools: ["Read"], slash_commands: ["simplify"] };
const READ = { type: "assistant", parent_tool_use_id: null, message: { model: "claude-haiku", content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "sub/file.txt" } }] } };
const READ_RESULT = { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "read-1", content: "probe" }] } };
const DISCOVERY = {
  type: "system",
  subtype: "commands_changed",
  commands: [{ name: "simplify", description: "s" }, { name: SKILL_DISCOVERY_PROBE_SKILL, description: "probe (from sub/.claude/skills) (project)" }],
};
const RESULT = { type: "result", is_error: false, result: "probe", total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 } };
const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 1, cache_creation_tokens: 2, estimated_cost_usd: 0.02 };
const SETTING = { provider: "anthropic", model: "haiku", effort: "low" };

it("Read の結果が出て probe の skill が発見されなければ成立し、CLI が報告した使用量を返す", () => {
  expect(skillDiscoveryProbeVerdict(lines(INIT, READ, READ_RESULT, RESULT))).toEqual({ available: true, boardCall: { setting: SETTING, usage: USAGE } });
});

it("予算の上限で is_error に終わっても、Read の結果が出ていれば成立し使用量を返す", () => {
  const capped = { ...RESULT, is_error: true, subtype: "error_max_budget_usd", result: undefined };
  expect(skillDiscoveryProbeVerdict(lines(INIT, READ, READ_RESULT, capped))).toEqual({ available: true, boardCall: { setting: SETTING, usage: USAGE } });
});

it("probe の skill が commands_changed に現れたら gate が外れている不成立で、使用量は返す", () => {
  const verdict = skillDiscoveryProbeVerdict(lines(INIT, READ, DISCOVERY, READ_RESULT, RESULT));
  expect(verdict).toMatchObject({ available: false, boardCall: { setting: SETTING, usage: USAGE } });
  expect(verdict.available === false && verdict.reason).toMatch(/suppression of nested skill discovery is off/);
  expect(verdict.available === false && verdict.reason).toContain("probe (from sub/.claude/skills) (project)");
});

it.each([
  ["Read の無い session", lines(INIT, RESULT), "the model made no Read call"],
  ["Read の結果の無い session", lines(INIT, READ), "the model made no Read call"],
  ["Read が error に終わった session", lines(INIT, READ, { ...READ_RESULT, message: { content: [{ type: "tool_result", tool_use_id: "read-1", is_error: true, content: "File does not exist." }] } }, RESULT), "File does not exist."],
  ["401 で終わった session", lines(INIT, { type: "result", is_error: true, api_error_status: 401, result: "Invalid API key", total_cost_usd: 0, usage: RESULT.usage }), "API error status 401: Invalid API key"],
  ["走らなかった session", null, "did not run"],
])("%s は gate と区別できる不成立で、その理由をそのまま載せる", (_, stdout, cause) => {
  const verdict = skillDiscoveryProbeVerdict(stdout);
  expect(verdict.available).toBe(false);
  expect(verdict.available === false && verdict.reason).toContain(cause);
  expect(verdict.available === false && verdict.reason).toMatch(/could not test/);
  expect(verdict.available === false && verdict.reason).not.toMatch(/is off/);
});

it("probe は worker の姿勢と実 session と同じ sandbox の profile で、使い捨ての repo の入れ子の skill の隣の file を Read させる1回を撃つ", async () => {
  const spawn = recordingSpawn();
  const { boardCall } = containerHarness(new ProcessContainers(new FakeContainerRuntime(spawn.spawn)), new FakeClock());
  const result = claudeSkillDiscoveryProbeThrough(boardCall)();
  await vi.waitFor(() => expect(spawn.calls).toHaveLength(1));
  const { command, args, cwd, env } = spawn.calls[0]!;
  const after = (flag: string) => args[args.indexOf(flag) + 1]!;
  expect(command).toBe("claude");
  // ADR 0341 決定4 / #4432 仕様の補足2: worker の形 —— 姿勢のフラグが先頭に1度だけ
  expect(args.slice(0, 3)).toEqual(["--setting-sources", "project", "--strict-mcp-config"]);
  expect(after("--model")).toBe("haiku");
  expect(after("--tools").split(",")).toEqual(expect.arrayContaining(["Read", "Skill"]));
  expect(after("-p")).toContain("sub/file.txt");
  const settings = JSON.parse(readFileSync(after("--settings"), "utf8"));
  expect(dirname(after("--settings"))).toBe(cwd);
  expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true });
  expect(settings.permissions.deny).toContain(`Edit(/${env.CLAUDE_CONFIG_DIR}/**)`);
  expect(readFileSync(join(cwd!, "sub", ".claude", "skills", SKILL_DISCOVERY_PROBE_SKILL, "SKILL.md"), "utf8")).toContain(`name: ${SKILL_DISCOVERY_PROBE_SKILL}`);
  expect(existsSync(join(cwd!, "sub", "file.txt"))).toBe(true);
  expect(existsSync(join(cwd!, ".git"))).toBe(true);

  spawn.processes[0]!.stdout.write(`${lines(INIT, READ, READ_RESULT, RESULT)}\n`);
  spawn.emitExit(0, null);
  expect(await result).toEqual({ available: true, boardCall: { setting: SETTING, usage: USAGE } });
  expect(existsSync(cwd!)).toBe(false);
});

it("401 の session は使用量の行を返さない(ADR 0299 追記)", () => {
  const verdict = skillDiscoveryProbeVerdict(lines(INIT, { type: "result", is_error: true, api_error_status: 401, result: "x", total_cost_usd: 0, usage: RESULT.usage }));
  expect(verdict.boardCall).toBeUndefined();
});
