import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APPROVAL_NEVER, directOnlyCodeMode, exposedToolsConfig } from "../src/codex-worker.js";
import { buildCanaryPayload, CANARY_SERVER, CANARY_TOOL, codexCanaryConfig, judgeReceived, readClaudeReceived, readCodexReceived } from "../src/reader-cap-canary.js";

/** 一時 MCP が返す CallToolResult の大きさ。 */
const resultBytes = (text: string) => Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }] }));
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

// 実 CLI の記録(2026-10-05 にこの canary の一時 MCP を通して採取、tool_use / tool_result の行だけに削った)
const CLAUDE_STREAM = fixture("reader-cap-claude-2.1.289.stream.jsonl");
const CLAUDE_MARKERS = { middle: "MIDDLE-10df15f3-df46-4d3e-b3c1-d145fae57cb4", tail: "TAIL-0d0a0668-97af-435c-b6c2-0782eafb133f" };
// Codex 0.147.0 / gpt-5.6-sol(code mode)の rollout。モデルが書いたコード(`text(r)`)の出力は中央が切り詰められ、
// 切り詰め前の本文は mcp_tool_call_end の event にだけ残る
const CODEX_ROLLOUT = fixture("reader-cap-codex-0.147.0.rollout.jsonl");
const CODEX_MARKERS = { middle: "MIDDLE-8872f510-04b6-4b39-ba8f-cc34363ecb06", tail: "TAIL-9df07b5c-5e2a-4721-bdfe-ce20c79b9bb3" };
// Codex 0.163.0 / gpt-5.6-terra が canary を直接呼んだ回(2026-12-07 にこの canary で採取、turn_context の model と
// function_call / function_call_output の行だけに削った)。目印は一時 MCP が記録したもの
const CODEX_DIRECT_ROLLOUT = fixture("reader-cap-codex-0.163.0.rollout.jsonl");
const CODEX_DIRECT_MARKERS = { middle: "MIDDLE-5aa5b0c7-7c79-4a20-aa85-e122423d1132", tail: "TAIL-b71b9953-5f8e-4f17-8730-2a2423fc4001" };

describe("canary の応答", () => {
  it("CallToolResult に包んだ大きさが盤面の予算(40,000 バイト)ちょうどの1行の JSON で、中央と末尾に目印を持つ", () => {
    const { text, middle, tail } = buildCanaryPayload();
    expect(resultBytes(text)).toBe(40_000);
    expect(text).not.toContain("\n");
    expect(() => JSON.parse(text)).not.toThrow();
    const at = text.indexOf(middle) / text.length;
    expect(at).toBeGreaterThan(0.4);
    expect(at).toBeLessThan(0.6);
    expect(text.slice(-100)).toContain(tail);
  });

  it("本文は引用符が多く、包むと実際の応答と同じく1割以上膨らむ", () => {
    const { text } = buildCanaryPayload();
    expect(resultBytes(text) - Buffer.byteLength(text)).toBeGreaterThan(Buffer.byteLength(text) / 10);
  });

  it("目印は呼び出しごとに変わる", () => {
    const first = buildCanaryPayload();
    const second = buildCanaryPayload();
    expect(second.middle).not.toBe(first.middle);
    expect(second.tail).not.toBe(first.tail);
  });
});

describe("読み手が受け取った本文の判定", () => {
  const markers = { middle: "MIDDLE-1", tail: "TAIL-1" };

  it("中央と末尾の目印が逐語で揃えば合格", () => {
    expect(judgeReceived('{"canary":"xxMIDDLE-1xxTAIL-1"}', [markers])).toMatchObject({ result: "合格", middle: true, tail: true });
  });

  it("中央が切り詰められて中央の目印が欠けたら、末尾が残っていても不合格", () => {
    const verdict = judgeReceived('{"canary":"xx…4000 tokens truncated…xxTAIL-1"}', [markers]);
    expect(verdict).toMatchObject({ result: "不合格", middle: false, tail: true });
    expect(verdict.detail).toContain("middle");
  });

  it("末尾の目印が欠けても不合格", () => {
    expect(judgeReceived('{"canary":"xxMIDDLE-1xx', [markers])).toMatchObject({ result: "不合格", middle: true, tail: false });
  });

  it("読み手の実行が失敗したら観測なしで、detail は CLI の stderr の最初の ERROR: 行", () => {
    const stderr = "Reading prompt from stdin...\nERROR: You've hit your usage limit. Try again at 3:00 PM.\nERROR: second\n";
    expect(judgeReceived(null, [markers], { failure: { stderr, summary: "codex exited with status 1" } })).toMatchObject({
      result: "観測なし",
      detail: "ERROR: You've hit your usage limit. Try again at 3:00 PM.",
    });
  });

  it("stderr に ERROR: 行が無い失敗は、失敗の要旨を detail に出す", () => {
    expect(judgeReceived(null, [], { failure: { stderr: "panic\n", summary: "codex exited with status 101" } })).toMatchObject({
      result: "観測なし",
      detail: "codex exited with status 101",
    });
  });

  it("Codex が canary を exec の中から呼んだ回は、目印が揃っていても観測なし —— 盤面の verb と同じ直接呼びの形を測る(ADR 0467 決定3)", () => {
    const code = "const r = await tools.mcp__canary__read_canary({}); text(JSON.stringify(r));";
    expect(judgeReceived("xxMIDDLE-1xxTAIL-1", [markers], { code })).toMatchObject({
      result: "観測なし",
      detail: "the reader called the canary from exec, not directly",
    });
  });

  it("読み手の受け取りが見つからなければ観測なし", () => {
    const verdict = judgeReceived(null, [markers]);
    expect(verdict).toMatchObject({ result: "観測なし", middle: false, tail: false });
    expect(verdict.detail).toContain("no tool result");
  });

  it("読み手が canary を一度も呼ばなければ観測なし", () => {
    expect(judgeReceived(null, [])).toMatchObject({ result: "観測なし", detail: "the reader never called the canary tool" });
  });

  it("2回呼ばれたら、最後の受け取りを最後の目印と突き合わせる", () => {
    const verdict = judgeReceived('{"canary":"xxMIDDLE-2xxTAIL-2"}', [markers, { middle: "MIDDLE-2", tail: "TAIL-2" }]);
    expect(verdict).toMatchObject({ result: "合格" });
    expect(verdict.detail).toContain("called 2 times");
  });
});

describe("Claude Code の受け取り", () => {
  it("canary の tool_use に対応する tool_result の本文を読む(ToolSearch の tool_result は読まない)", () => {
    const received = readClaudeReceived(CLAUDE_STREAM);
    expect(received?.startsWith('{"canary":"x')).toBe(true);
    expect(judgeReceived(received, [CLAUDE_MARKERS])).toMatchObject({ result: "合格" });
  });

  it("canary を呼んでいない stdout からは何も読まない", () => {
    expect(readClaudeReceived('{"type":"result","subtype":"success"}\n')).toBeNull();
  });
});

describe("Codex の受け取り", () => {
  it("canary を呼んだ exec の出力を rollout から読む(切り詰め前の本文を持つ event は読まない)", () => {
    expect(CODEX_ROLLOUT).toContain(CODEX_MARKERS.middle); // 切り詰め前の本文は rollout の別の行にある
    const { received } = readCodexReceived(CODEX_ROLLOUT);
    expect(received).toContain("tokens truncated");
    expect(received).not.toContain(CODEX_MARKERS.middle);
  });

  it("直接の MCP 呼び出し(名前空間 mcp__canary の function_call)なら function_call_output を読み、合格する", () => {
    const { received, code } = readCodexReceived(CODEX_DIRECT_ROLLOUT);
    expect(code).toBeUndefined();
    expect(judgeReceived(received, [CODEX_DIRECT_MARKERS], { code })).toMatchObject({ result: "合格", middle: true, tail: true });
  });

  it("canary を呼んでいない rollout からは何も読まない", () => {
    expect(readCodexReceived('{"type":"turn_context","payload":{"model":"gpt-5.6-sol"}}\n')).toEqual({ received: null, code: undefined });
  });
});

describe("Codex の canary の設定", () => {
  // 綴りは worker の側(tests/codex-worker.test.ts)が固定する。ここは canary の server と tool に同じ形を当てることだけ
  it("canary の名前空間を盤面の verb と同じ直接の公開に置き、その tool に同じ応答の上限を渡す(ADR 0467 決定3)", () => {
    expect(codexCanaryConfig({ command: "node", args: ["serve"] })).toEqual(
      expect.arrayContaining([directOnlyCodeMode(CANARY_SERVER), ...exposedToolsConfig(CANARY_SERVER, [CANARY_TOOL])]),
    );
  });

  it("approval は worker と同じく approval_policy で閉じる —— 0.174.0 の exec は root の --ask-for-approval を写さない(ADR 0098 決定3、#4036)", () => {
    expect(codexCanaryConfig({ command: "node", args: ["serve"] })).toContain(APPROVAL_NEVER);
  });

  it("web の検索は閉じる —— 開くのは許可のある worker だけ(ADR 0559 決定4)", () => {
    expect(codexCanaryConfig({ command: "node", args: ["serve"] })).toContain('web_search="disabled"');
  });
});
