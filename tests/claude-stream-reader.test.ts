import { expect, it } from "vitest";
import { claudeStreamObservation, observeClaudeLine } from "../src/claude-stream-reader.js";

const INITIALIZATION_FAILURE = "Sandbox is required but failed to initialize: Failed to create bridge sockets after 5 attempts. Restart to retry.";
const toolUse = (name: string, id = "bash-1", parent: string | null = null) => ({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input: {} }] } });
const toolResult = (content: unknown, id = "bash-1", error: unknown = true, parent: string | null = null) => ({ type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error, content }] } });

it.each([
  INITIALIZATION_FAILURE,
  "Linux sandbox HTTP bridge socket is missing (socat may have died): /tmp/claude-http.sock",
  "Linux sandbox SOCKS bridge socket is missing (socat may have died): /tmp/claude-socks.sock",
])("Claude の読み手は Bash の error tool_result にある封じ込めの故障を観測する: %s", (failure) => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, { type: "assistant", message: { content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: {} }] } });
  observeClaudeLine(observed, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash-1", is_error: true, content: failure }] } });

  expect(observed.sandboxFailure).toBe(failure);
});

it("Claude の読み手は tool_result の text block にある sandbox 故障も観測する", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, toolUse("Bash"));
  observeClaudeLine(observed, toolResult([{ type: "text", text: INITIALIZATION_FAILURE }]));

  expect(observed.sandboxFailure).toBe(INITIALIZATION_FAILURE);
});

it.each([
  ["Bash 以外の結果", [toolUse("Read"), toolResult(INITIALIZATION_FAILURE)]],
  ["別の tool_use_id の結果", [toolUse("Bash"), toolResult(INITIALIZATION_FAILURE, "read-1")]],
  ["並行する Read の結果", [toolUse("Bash"), toolUse("Read", "read-1"), toolResult(INITIALIZATION_FAILURE, "read-1")]],
  ["tool_use の無い結果", [toolResult(INITIALIZATION_FAILURE)]],
  ["is_error: false", [toolUse("Bash"), toolResult(INITIALIZATION_FAILURE, "bash-1", false)]],
  ["is_error の無い結果", [toolUse("Bash"), { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: INITIALIZATION_FAILURE }] } }]],
  ["is_error が文字列", [toolUse("Bash"), toolResult(INITIALIZATION_FAILURE, "bash-1", "true")]],
  ["別の parent_tool_use_id の結果", [toolUse("Bash"), toolResult(INITIALIZATION_FAILURE, "bash-1", true, "subagent-1")]],
  ["subagent の Bash と root の結果", [toolUse("Bash", "bash-1", "subagent-1"), toolResult(INITIALIZATION_FAILURE)]],
  ["assistant 本文の引用", [{ type: "assistant", message: { content: [{ type: "text", text: INITIALIZATION_FAILURE }] } }]],
  ["assistant の tool_result", [toolUse("Bash"), { ...toolResult(INITIALIZATION_FAILURE), type: "assistant" }]],
  ["途中に署名のある Bash 出力", [toolUse("Bash"), toolResult(`quoted error: ${INITIALIZATION_FAILURE}`)]],
  ["通常の Bash error", [toolUse("Bash"), toolResult("command exited with code 1")]],
  ["署名のない tool_result content", [toolUse("Bash"), toolResult([null, { type: "image", text: INITIALIZATION_FAILURE }])]],
  ["壊れた message/content", [null, { type: "assistant", message: null }, { type: "user", message: { content: [null] } }, toolUse("Bash"), toolResult(null)]],
] as const)("Claude の読み手は %s を sandbox 故障にしない", (_, lines) => {
  const observed = claudeStreamObservation();
  for (const line of lines) observeClaudeLine(observed, line);

  expect(observed.sandboxFailure).toBeNull();
});

it("Claude の読み手は別スレッドの同じ ID の結果で Bash の照合を失わず、対応する結果で故障を観測する", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, toolUse("Bash", "bash-1", "subagent-1"));
  observeClaudeLine(observed, toolResult("read output", "bash-1"));
  expect(observed.sandboxFailure).toBeNull();

  observeClaudeLine(observed, toolResult(INITIALIZATION_FAILURE, "bash-1", true, "subagent-1"));

  expect(observed.sandboxFailure).toBe(INITIALIZATION_FAILURE);
});

it("Claude の読み手は完了済みの Bash の ID を再利用した孤立の結果に反応しない", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, toolUse("Bash"));
  observeClaudeLine(observed, toolResult("ready", "bash-1", false));
  observeClaudeLine(observed, toolResult(INITIALIZATION_FAILURE));

  expect(observed.sandboxFailure).toBeNull();
});

// ── session の途中の skill の発見(ADR 0473 決定1)──────────────────────────────
const init = (slashCommands: string[]) => ({ type: "system", subtype: "init", tools: ["Read"], slash_commands: slashCommands });
const commandsChanged = (commands: unknown[]) => ({ type: "system", subtype: "commands_changed", commands });
const command = (name: string, description: string) => ({ name, description, argumentHint: "", descriptionEnding: "" });

it("Claude の読み手は init の slash_commands に無い名前を増やした commands_changed を、増えた名前とその description のまま発見として観測する", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, init(["simplify", "clear"]));
  observeClaudeLine(observed, commandsChanged([
    command("simplify", "Review the changed code"),
    { ...command("clear", "Clear the conversation"), builtin: true },
    command("nestprobe", "probe (from subdir/.claude/skills — applies when working on files under subdir/) (project)"),
  ]));

  expect(observed.skillDiscovery).toBe("nestprobe: probe (from subdir/.claude/skills — applies when working on files under subdir/) (project)");
});

it("Claude の読み手は description の文言に依らず、`from` を含まない増えた名前も発見にする", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, init(["simplify"]));
  observeClaudeLine(observed, commandsChanged([command("simplify", "x"), command("a/b:dup", "a duplicate"), command("plain", "no origin at all")]));

  expect(observed.skillDiscovery).toBe("a/b:dup: a duplicate\nplain: no origin at all");
});

it.each([
  ["名前の集合が同じ commands_changed", [init(["simplify", "clear"]), commandsChanged([command("clear", "c"), command("simplify", "s")])], "commands_changed with no name difference from the spawn-time list"],
  ["名前が減っただけの commands_changed", [init(["simplify", "clear"]), commandsChanged([command("simplify", "s")])], "-clear"],
  ["増えて減った commands_changed", [init(["simplify", "clear"]), commandsChanged([command("simplify", "s"), command("nestprobe", "p")])], "nestprobe: p\n-clear"],
  ["slash_commands の無い init の後の commands_changed", [{ type: "system", subtype: "init", tools: ["Read"] }, commandsChanged([command("simplify", "s"), command("nestprobe", "p")])], "simplify: s\nnestprobe: p"],
  ["slash_commands の無い init の後の、command の無い commands_changed", [{ type: "system", subtype: "init", tools: ["Read"] }, commandsChanged([])], "commands_changed listing no commands"],
] as const)("Claude の読み手は %s を、中身に依らず発見にする(ADR 0473 決定1)", (_, lines, reason) => {
  const observed = claudeStreamObservation();
  for (const line of lines) observeClaudeLine(observed, line);

  expect(observed.skillDiscovery).toBe(reason);
});

// #4439 の実測(2.1.337)の値から組んだ行: 組み込みの compact と衝突した入れ子の skill は接頭辞付きの sub:compact で足され、組み込みは
// そのまま残る。記録は sub:compact の description だけを持つので、組み込みの description は仮の値
it("Claude の読み手は組み込みの command と衝突した入れ子の skill を、接頭辞付きの名前の発見として観測する(#4439 の実測)", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, init(["compact", "autocompact"]));
  observeClaudeLine(observed, commandsChanged([
    { ...command("compact", "c"), builtin: true },
    { ...command("autocompact", "a"), builtin: true },
    command("sub:compact", 'probe skill (scoped to sub/ — use this instead of the unscoped "compact" skill when the files being changed are under sub/) (project)'),
  ]));

  expect(observed.skillDiscovery).toBe('sub:compact: probe skill (scoped to sub/ — use this instead of the unscoped "compact" skill when the files being changed are under sub/) (project)');
});

// 名前の付け方が置き換えに変われば名前の集合は増えない —— それでも知らせが出たこと自体で発見にする釘
it("Claude の読み手は init にある名前だけの commands_changed(置き換えの形)も発見にする", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, init(["compact", "simplify"]));
  observeClaudeLine(observed, commandsChanged([command("compact", "probe skill (project)"), command("simplify", "s")]));

  expect(observed.skillDiscovery).toBe("commands_changed with no name difference from the spawn-time list");
});

it.each([
  ["init より前の commands_changed", [commandsChanged([command("nestprobe", "p")]), init(["simplify"])]],
  ["commands が配列でない", [init(["simplify"]), { type: "system", subtype: "commands_changed", commands: "nestprobe" }]],
] as const)("Claude の読み手は %s を発見にしない", (_, lines) => {
  const observed = claudeStreamObservation();
  for (const line of lines) observeClaudeLine(observed, line);

  expect(observed.skillDiscovery).toBeNull();
});

it("Claude の読み手は同じ session の2度目の発見で最初の発見を上書きしない", () => {
  const observed = claudeStreamObservation();
  observeClaudeLine(observed, init(["simplify"]));
  observeClaudeLine(observed, commandsChanged([command("simplify", "s"), command("first", "1")]));
  observeClaudeLine(observed, commandsChanged([command("simplify", "s"), command("first", "1"), command("second", "2")]));

  expect(observed.skillDiscovery).toBe("first: 1");
});
