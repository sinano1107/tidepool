import { join } from "node:path";
import { z } from "zod";
import { readRecordFile } from "./transcript-store.js";

/** 台帳から読んだ走っている subagent(ADR 0452 決定3)。`running` が 0 のときだけ門が開く。`closed` は Claude の台帳を数えられなかったときで、
 *  盤面が見たものを名指す —— 門は閉じたまま。残りの2つは Codex のもので、`list_agents` を呼び直せば変わる(ADR 0547): `listedRunning` は
 *  最後の応答で止まっていない子の名前、`unconfirmed` は証拠になる応答が無いこと。 */
export type SubagentCount = { running: number } | { closed: string } | { listedRunning: string[] } | { unconfirmed: true };

/** Codex の台帳の dir。盤面の Codex home の下で、worker の sandbox からは書けない(ADR 0452 決定5、#4119 の実測)。
 *  worker-logs の stream と同じく盤面は消さない。 */
export function codexLedgerDir(codexHome: string): string {
  return join(codexHome, "tidepool-ledgers");
}

/** Codex の session の台帳。`sessionId` は容器の id と同じ pickup の id で、DB を作り直すと同じ値に戻る —— Codex home は DB と別に
 *  残るので、transcript と同じく task の id と組にして別の session の台帳と重ねない。 */
export function codexLedgerPath(codexHome: string, taskId: string, sessionId: number): string {
  return join(codexLedgerDir(codexHome), `${taskId}.${sessionId}.jsonl`);
}

/** 台帳の中身。無い台帳は子の操作が無かったので空。ほかの読みの失敗はそのまま投げる。 */
const readLedger = (path: string): string => readRecordFile(path) ?? "";

/** 台帳の行(hook の入力を1行1つ)を JSON の object として読む。読めない行(JSON でない・object でない)は undefined —— 読み手は
 *  飛ばさず閉じる側に読む。 */
function ledgerEvents(ledger: string): Array<Record<string, unknown> | undefined> {
  const lines = ledger.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((text) => {
    try {
      const event: unknown = JSON.parse(text);
      return typeof event === "object" && event !== null ? (event as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  });
}

/** 引数なしの `list_agents` の Post。`path_prefix` を渡した応答は一部の子しか並べないので、読み飛ばす(`null` は渡していないのと同じ)。 */
function isListAgentsAnswer(event: Record<string, unknown> | undefined): boolean {
  if (event?.hook_event_name !== "PostToolUse" || event.tool_name !== "collaborationlist_agents") return false;
  return ((event.tool_input as { path_prefix?: unknown } | null | undefined)?.path_prefix ?? null) === null;
}

const listAgentsAnswer = z.object({ tool_use_id: z.string(), tool_input: z.object({}), tool_response: z.string() });
const listAgentsResponse = z.object({ agents: z.array(z.object({ agent_name: z.string(), agent_status: z.unknown() })) });

/** `list_agents` の Post の応答が並べた agent。形の読めない Post は undefined。 */
function listedAgents(event: Record<string, unknown> | undefined) {
  try {
    const { tool_use_id, tool_response } = listAgentsAnswer.parse(event);
    return { toolUseId: tool_use_id, agents: listAgentsResponse.parse(JSON.parse(tool_response)).agents };
  } catch {
    return undefined;
  }
}

/** 終わった子の状態は、最終回答を運ぶ object になる(0.174.0 の実測、#5221)。ほかは rust-v0.174.0 の `protocol/src/protocol.rs` の
 *  `AgentStatus`。知らない状態は走っているものとして扱う。 */
function hasStopped(status: unknown): boolean {
  if (typeof status === "object" && status !== null) return "completed" in status || "errored" in status;
  return status === "interrupted" || status === "shutdown";
}

/** 子を起こさないと分かっている親の操作だけが false。知らない操作・読めない行は、子が動いたかもしれない側に倒す(ADR 0547 決定2)。 */
function mayMoveSubagent(event: Record<string, unknown> | undefined): boolean {
  if (event === undefined || "agent_id" in event) return true;
  if (event.hook_event_name !== "PreToolUse" && event.hook_event_name !== "PostToolUse") return true;
  return event.tool_name !== "collaborationwait_agent" && event.tool_name !== "collaborationlist_agents";
}

/** Codex の走っている子は、最後の引数なしの `list_agents` の応答だけから読む(ADR 0547 決定1)—— それが読めなくても前の応答には戻らない。
 *  無効にする行は応答の Post でなく Pre の後ろから探す: 間に起きた子は、応答に載っていないことがある。子が呼んだ応答は、自分の行が無効にする。 */
function runningCodexSubagents(ledger: string): SubagentCount {
  const events = ledgerEvents(ledger);
  if (events.length === 0) return { running: 0 };
  const post = events.map(isListAgentsAnswer).lastIndexOf(true);
  const listed = listedAgents(events[post]);
  if (!listed) return { unconfirmed: true };
  const pre = events.slice(0, post).findIndex((event) => event?.hook_event_name === "PreToolUse" && event.tool_use_id === listed.toolUseId);
  if (pre === -1 || events.slice(pre + 1).some(mayMoveSubagent)) return { unconfirmed: true };
  const running = listed.agents.filter((agent) => agent.agent_name !== "/root" && !hasStopped(agent.agent_status));
  return running.length > 0 ? { listedRunning: running.map((agent) => agent.agent_name) } : { running: 0 };
}

/** 盤面の Codex home の下の台帳から、session の走っている子を読む口(`McpDeps.subagentLedgers` の Codex の行)。 */
export const codexSubagents = (codexHome: string) => (taskId: string, sessionId: number): SubagentCount =>
  runningCodexSubagents(readLedger(codexLedgerPath(codexHome, taskId, sessionId)));

/** Claude の session の台帳。盤面の worker-logs の下で、worker の sandbox からは書けない(ADR 0452 決定5 —— allowWrite は workspace と
 *  task temp だけ)。stream と同じく残し、同じ dir の transcript(`<task>.<event id>.stream.jsonl`)と名前を分ける。 */
export function claudeLedgerPath(logDir: string, taskId: string, sessionId: number): string {
  return join(logDir, `${taskId}.${sessionId}.subagents.jsonl`);
}

/** Claude の走っている子 = 最後の event が `SubagentStart` の `agent_id` の数(ADR 0452 決定3)。`SendMessage` の再開は同じ `agent_id` の
 *  Start → Stop をもう1組出す(#4119 の実測)。台帳に書くのは盤面が宣言した2つの hook だけなので、ほかの event・`agent_id` の無い
 *  event・読めない行は版で出方が変わったものとして閉じる。Start の無い Stop も閉じる: Start の書き損じなので、再開の Start も同じく
 *  落ちうる —— 0 と数えて開けない(fail-closed)。 */
function runningClaudeSubagents(ledger: string): SubagentCount {
  const last = new Map<string, unknown>();
  for (const [index, event] of ledgerEvents(ledger).entries()) {
    if (event === undefined) return { closed: `an unreadable line ${index + 1} in the ledger` };
    if (event.hook_event_name !== "SubagentStart" && event.hook_event_name !== "SubagentStop") {
      return { closed: `an unknown hook event ${String(event.hook_event_name).slice(0, 100)} in the ledger` };
    }
    if (typeof event.agent_id !== "string" || event.agent_id === "") return { closed: `a subagent event without an agent_id on line ${index + 1} of the ledger` };
    if (event.hook_event_name === "SubagentStop" && last.get(event.agent_id) !== "SubagentStart") {
      return { closed: `a SubagentStop without its SubagentStart on line ${index + 1} of the ledger` };
    }
    last.set(event.agent_id, event.hook_event_name);
  }
  return { running: [...last.values()].filter((event) => event === "SubagentStart").length };
}

/** 盤面の worker-logs の下の台帳から、session の走っている子を数える口(`McpDeps.subagentLedgers` の Claude の行)。 */
export const claudeSubagents = (logDir: string) => (taskId: string, sessionId: number): SubagentCount =>
  runningClaudeSubagents(readLedger(claudeLedgerPath(logDir, taskId, sessionId)));
