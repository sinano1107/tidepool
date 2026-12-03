import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runningCodexSubagents } from "../src/subagent-ledger.js";

// ADR 0452 決定3: Codex の走っている子の数 = spawn の Post + followup の Post − SubagentStop − 走っていた子への interrupt の Post。
// 入力は #4119 の実測の台帳(codex 0.173.0、cwd を伏せ message を切り詰めたもの)。

const ledger = (name: string) => readFileSync(new URL(`fixtures/codex-ledger-${name}.jsonl`, import.meta.url), "utf8");
/** 実測の台帳の先頭 n 行。 */
const head = (name: string, n: number) => ledger(name).split("\n").slice(0, n).join("\n") + "\n";
const line = (event: Record<string, unknown>) => `${JSON.stringify({ session_id: "s", ...event })}\n`;

describe("Codex の台帳から走っている子を数える(ADR 0452 決定3)", () => {
  it("待たずに終えた子は走っている", () => {
    expect(runningCodexSubagents(ledger("B2"))).toEqual({ running: 1 });
  });

  it("待った子は走っていない", () => {
    expect(runningCodexSubagents(ledger("G"))).toEqual({ running: 0 });
    // spawn して待つまで(Stop の前)は走っている
    expect(runningCodexSubagents(head("C", 4))).toEqual({ running: 1 });
  });

  it("再開した子は、再開の Post から次の Stop まで走っている", () => {
    expect(runningCodexSubagents(head("C", 8))).toEqual({ running: 1 });
    expect(runningCodexSubagents(head("C", 9))).toEqual({ running: 0 });
  });

  it("走っていた子を打ち切れば走っていない —— 打ち切りに Stop は出ない", () => {
    expect(runningCodexSubagents(head("C", 14))).toEqual({ running: 1 });
    expect(runningCodexSubagents(head("C", 16))).toEqual({ running: 0 });
  });

  it("起動に失敗した子(Pre だけで Post が無い)は数えない", () => {
    expect(runningCodexSubagents(head("C", 17))).toEqual({ running: 0 });
  });

  it("孫(agent_id 付きの子の中の event)も数える", () => {
    expect(runningCodexSubagents(head("C", 24))).toEqual({ running: 2 });
    expect(runningCodexSubagents(ledger("C"))).toEqual({ running: 0 });
  });

  it("frontier の model でも、待つ・再開・打ち切りの後は走っていない", () => {
    expect(runningCodexSubagents(ledger("D"))).toEqual({ running: 0 });
  });

  it("wait_agent は数に効かず、門も閉じない", () => {
    const waited = line({ hook_event_name: "PreToolUse", tool_name: "collaborationwait_agent" }) +
      line({ hook_event_name: "PostToolUse", tool_name: "collaborationwait_agent", tool_response: '{"message":"Wait completed.","timed_out":false}' });
    expect(runningCodexSubagents(waited)).toEqual({ running: 0 });
  });

  it("空の台帳は子の操作が無いので 0", () => {
    expect(runningCodexSubagents("")).toEqual({ running: 0 });
  });

  it("盤面の知らない子の操作を見たら、Pre だけでも閉じる", () => {
    expect(runningCodexSubagents(ledger("G") + line({ hook_event_name: "PreToolUse", tool_name: "collaborationresume_agent" }))).toEqual({
      closed: "an unknown subagent operation collaborationresume_agent",
    });
  });

  it("0 未満の数は丸めずに閉じる", () => {
    expect(runningCodexSubagents(ledger("G") + line({ hook_event_name: "SubagentStop", agent_id: "a" }))).toEqual({
      closed: "a subagent count below zero (-1)",
    });
  });

  it("読めない行は飛ばさずに閉じる", () => {
    expect(runningCodexSubagents(ledger("B2") + '{"hook_event_name":"PostToolUse","tool_na\n')).toEqual({ closed: "an unreadable line 4 in the ledger" });
    const interrupted = line({ hook_event_name: "PostToolUse", tool_name: "collaborationinterrupt_agent", tool_response: "not json" });
    expect(runningCodexSubagents(ledger("B2") + interrupted)).toEqual({ closed: "an unreadable line 4 in the ledger" });
  });
});
