import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 台帳から数えた走っている subagent(ADR 0452 決定3)。`closed` は数えられなかったときで、盤面が見たものを名指す —— 門は閉じたまま。 */
export type SubagentCount = { running: number } | { closed: string };

/** Codex の session の台帳。盤面の Codex home の下で、worker の sandbox からは書けない(ADR 0452 決定5、#4119 の実測)。
 *  worker-logs の stream と同じく盤面は消さない。`sessionId` は容器の id と同じ pickup の id で、DB を作り直すと同じ値に戻る ——
 *  Codex home は DB と別に残るので、transcript と同じく task の id と組にして別の session の台帳と重ねない。 */
export function codexLedgerPath(codexHome: string, taskId: string, sessionId: number | string): string {
  return join(codexHome, "tidepool-ledgers", `${taskId}.${sessionId}.jsonl`);
}

/** 台帳の中身。無い台帳は子の操作が無かったので空。ほかの読みの失敗はそのまま投げる。 */
export function readLedger(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** 式に入る子の操作の Post(v2 の道具名、#4119 の実測)。`wait_agent` は知っているが数に効かない。v1 の名前は観測されていないので知らない。 */
const CODEX_CHILD_OPERATIONS = new Map<unknown, "start" | "neutral" | "interrupt">([
  ["collaborationspawn_agent", "start"],
  ["collaborationfollowup_task", "start"],
  ["collaborationwait_agent", "neutral"],
  ["collaborationinterrupt_agent", "interrupt"],
]);

/** Codex の走っている子の数 = spawn の Post + followup の Post − SubagentStop − 走っていた子への interrupt の Post(ADR 0452 決定3)。
 *  session の全 event を数える —— 孫の event は `agent_id` 付きで同じ台帳に来る。hook は並行に起動されて行の順が入れ替わりうるので、
 *  0 未満かは全体の和で見る。知らない子の操作・0 未満・読めない行は飛ばさず閉じる。 */
export function runningCodexSubagents(ledger: string): SubagentCount {
  const lines = ledger.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let running = 0;
  for (const [index, text] of lines.entries()) {
    const unreadable = { closed: `an unreadable line ${index + 1} in the ledger` };
    let event: { hook_event_name?: unknown; tool_name?: unknown; tool_response?: unknown };
    try {
      event = JSON.parse(text);
    } catch {
      return unreadable;
    }
    if (event?.hook_event_name === "SubagentStart") continue;
    if (event?.hook_event_name === "SubagentStop") {
      running -= 1;
      continue;
    }
    if (event?.hook_event_name !== "PreToolUse" && event?.hook_event_name !== "PostToolUse") return unreadable;
    const operation = CODEX_CHILD_OPERATIONS.get(event.tool_name);
    if (operation === undefined) return { closed: `an unknown subagent operation ${String(event.tool_name).slice(0, 100)}` };
    if (event.hook_event_name === "PreToolUse" || operation === "neutral") continue;
    if (operation === "start") {
      running += 1;
      continue;
    }
    // interrupt の応答は JSON の文字列(`"{\"previous_status\":\"running\"}"`)
    let response: { previous_status?: unknown };
    try {
      response = JSON.parse(event.tool_response as string);
    } catch {
      return unreadable;
    }
    if (response?.previous_status === "running") running -= 1;
  }
  return running < 0 ? { closed: `a subagent count below zero (${running})` } : { running };
}

/** 盤面の Codex home の下の台帳から、session の走っている子を数える口(`McpDeps.subagentLedgers` の Codex の行)。 */
export const codexSubagents = (codexHome: string) => (taskId: string, sessionId: number): SubagentCount =>
  runningCodexSubagents(readLedger(codexLedgerPath(codexHome, taskId, sessionId)));
