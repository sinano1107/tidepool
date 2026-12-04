import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeLedgerPath, claudeSubagents, codexLedgerPath, codexSubagents } from "../src/subagent-ledger.js";
import { tempDir } from "./temp-dir.js";

// ADR 0452 決定3: Codex の走っている子の数 = spawn の Post + followup の Post − SubagentStop − 走っていた子への interrupt の Post。
// 入力は #4119 の実測の台帳(codex 0.173.0、cwd を伏せ message を切り詰めたもの)。

const ledger = (name: string) => readFileSync(new URL(`fixtures/codex-ledger-${name}.jsonl`, import.meta.url), "utf8");
/** 実測の台帳の先頭 n 行。 */
const head = (name: string, n: number) => ledger(name).split("\n").slice(0, n).join("\n") + "\n";
const line = (event: Record<string, unknown>) => `${JSON.stringify({ session_id: "s", ...event })}\n`;

/** 盤面の Codex home の session の台帳に `text` を置き、盤面の読み口で数える。 */
async function count(text: string) {
  const home = await tempDir("tidepool-codex-ledger-");
  const path = codexLedgerPath(home, "task", 1);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return codexSubagents(home)("task", 1);
}

describe("Codex の台帳から走っている子を数える(ADR 0452 決定3)", () => {
  it("待たずに終えた子は走っている", async () => {
    expect(await count(ledger("B2"))).toEqual({ running: 1 });
  });

  it("待った子は走っていない", async () => {
    expect(await count(ledger("G"))).toEqual({ running: 0 });
    // spawn して待つまで(Stop の前)は走っている
    expect(await count(head("C", 4))).toEqual({ running: 1 });
  });

  it("再開した子は、再開の Post から次の Stop まで走っている", async () => {
    expect(await count(head("C", 8))).toEqual({ running: 1 });
    expect(await count(head("C", 9))).toEqual({ running: 0 });
  });

  it("走っていた子を打ち切れば走っていない —— 打ち切りに Stop は出ない", async () => {
    expect(await count(head("C", 14))).toEqual({ running: 1 });
    expect(await count(head("C", 16))).toEqual({ running: 0 });
  });

  it("起動に失敗した子(Pre だけで Post が無い)は数えない", async () => {
    expect(await count(head("C", 17))).toEqual({ running: 0 });
  });

  it("孫(agent_id 付きの子の中の event)も数える", async () => {
    expect(await count(head("C", 24))).toEqual({ running: 2 });
    expect(await count(ledger("C"))).toEqual({ running: 0 });
  });

  it("frontier の model でも、待つ・再開・打ち切りの後は走っていない", async () => {
    expect(await count(ledger("D"))).toEqual({ running: 0 });
  });

  it("wait_agent と list_agents は数に効かず、門も閉じない", async () => {
    const neutral = (tool: string, response: string) =>
      line({ hook_event_name: "PreToolUse", tool_name: tool }) + line({ hook_event_name: "PostToolUse", tool_name: tool, tool_response: response });
    expect(await count(neutral("collaborationwait_agent", '{"message":"Wait completed.","timed_out":false}'))).toEqual({ running: 0 });
    expect(await count(ledger("B2") + neutral("collaborationlist_agents", '{"agents":[]}'))).toEqual({ running: 1 });
  });

  it("台帳が無ければ子の操作が無いので 0", async () => {
    expect(await codexSubagents(await tempDir("tidepool-codex-ledger-"))("task", 1)).toEqual({ running: 0 });
  });

  it("盤面の知らない子の操作を見たら、Pre だけでも閉じる", async () => {
    expect(await count(ledger("G") + line({ hook_event_name: "PreToolUse", tool_name: "collaborationresume_agent" }))).toEqual({
      closed: "an unknown subagent operation collaborationresume_agent",
    });
  });

  it("測っていない send_message と v1 の子の操作は、知らない操作として閉じる", async () => {
    expect(await count(line({ hook_event_name: "PostToolUse", tool_name: "collaborationsend_message", tool_response: "" }))).toEqual({
      closed: "an unknown subagent operation collaborationsend_message",
    });
    expect(await count(line({ hook_event_name: "PostToolUse", tool_name: "spawn_agent", tool_response: "{}" }))).toEqual({
      closed: "an unknown subagent operation spawn_agent",
    });
  });

  it("0 未満の数は丸めずに閉じる", async () => {
    expect(await count(ledger("G") + line({ hook_event_name: "SubagentStop", agent_id: "a" }))).toEqual({
      closed: "a subagent count below zero (-1)",
    });
  });

  it("途中で 0 未満になった数は、後の spawn で戻っても閉じたまま", async () => {
    const spawned = line({ hook_event_name: "PostToolUse", tool_name: "collaborationspawn_agent", tool_response: '{"task_name":"/root/a"}' });
    expect(await count(line({ hook_event_name: "SubagentStop", agent_id: "a" }) + spawned)).toEqual({ closed: "a subagent count below zero (-1)" });
  });

  it("読めない行は飛ばさずに閉じる", async () => {
    expect(await count(ledger("B2") + '{"hook_event_name":"PostToolUse","tool_na\n')).toEqual({ closed: "an unreadable line 4 in the ledger" });
    const interrupted = line({ hook_event_name: "PostToolUse", tool_name: "collaborationinterrupt_agent", tool_response: "not json" });
    expect(await count(ledger("B2") + interrupted)).toEqual({ closed: "an unreadable line 4 in the ledger" });
  });
});

// ADR 0452 決定3: Claude の子は、agent_id ごとの最後の event が SubagentStart なら走っている。入力は #4119 の実測の台帳(Claude Code
// 2.1.335、hook の stdin のうち SubagentStart / SubagentStop の行。cwd と transcript の path を伏せたもの)。A と E は盤面の spawn で
// 子を待ったもの、S は素の `-p` で子を待ってから `SendMessage` で再開して待ったもの。待たない子の台帳は測っていない —— 実測の行の
// 先頭(Stop の前)で代える。
const claudeLedger = (name: string) => readFileSync(new URL(`fixtures/claude-ledger-${name}.jsonl`, import.meta.url), "utf8");
const claudeHead = (name: string, n: number) => claudeLedger(name).split("\n").slice(0, n).join("\n") + "\n";

/** 盤面の worker-logs の session の台帳に `text` を置き、盤面の読み口で数える。 */
async function countClaude(text: string) {
  const logDir = await tempDir("tidepool-claude-ledger-");
  writeFileSync(claudeLedgerPath(logDir, "task", 1), text);
  return claudeSubagents(logDir)("task", 1);
}

describe("Claude の台帳から走っている子を数える(ADR 0452 決定3)", () => {
  it("待った子は走っていない", async () => {
    expect(await countClaude(claudeLedger("A"))).toEqual({ running: 0 });
    expect(await countClaude(claudeLedger("E"))).toEqual({ running: 0 });
  });

  it("待たない子(Start の後に Stop が無い)は走っている", async () => {
    expect(await countClaude(claudeHead("A", 1))).toEqual({ running: 1 });
  });

  it("SendMessage で再開した子は、同じ agent_id の次の Start から Stop まで走っている", async () => {
    expect(await countClaude(claudeHead("S", 3))).toEqual({ running: 1 });
    expect(await countClaude(claudeLedger("S"))).toEqual({ running: 0 });
  });

  it("session の全 event を agent_id ごとに数える", async () => {
    expect(await countClaude(claudeHead("A", 1) + claudeHead("S", 3))).toEqual({ running: 2 });
    expect(await countClaude(claudeLedger("A") + claudeHead("S", 3))).toEqual({ running: 1 });
  });

  it("台帳が無ければ子が居ないので 0", async () => {
    expect(await claudeSubagents(await tempDir("tidepool-claude-ledger-"))("task", 1)).toEqual({ running: 0 });
  });

  it("読めない行は飛ばさずに閉じる —— hook が JSON として読めなかった入力は文字列の行として書かれる", async () => {
    expect(await countClaude(claudeLedger("A") + '{"hook_event_name":"SubagentSt\n')).toEqual({ closed: "an unreadable line 3 in the ledger" });
    expect(await countClaude(`${JSON.stringify("not json")}\n`)).toEqual({ closed: "an unreadable line 1 in the ledger" });
  });

  it("盤面が宣言していない event は、版で出方が変わったものとして閉じる", async () => {
    expect(await countClaude(claudeLedger("A") + line({ hook_event_name: "SubagentResume", agent_id: "a" }))).toEqual({
      closed: "an unknown hook event SubagentResume in the ledger",
    });
  });

  it("agent_id の無い event は、どの子のものか分からないので閉じる", async () => {
    expect(await countClaude(line({ hook_event_name: "SubagentStart", agent_type: "general-purpose" }))).toEqual({
      closed: "a subagent event without an agent_id on line 1 of the ledger",
    });
  });
});
