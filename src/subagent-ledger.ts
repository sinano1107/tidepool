import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readRecordFile } from "./transcript-store.js";

/** 台帳から数えた走っている subagent(ADR 0452 決定3)。`closed` は数えられなかったときで、盤面が見たものを名指す —— 門は閉じたまま。 */
export type SubagentCount = { running: number } | { closed: string };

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

const unreadableLine = (line: number): SubagentCount => ({ closed: `an unreadable line ${line} in the ledger` });

/** 台帳の行(hook の入力を1行1つ)を JSON の object として読む。読めない行(JSON でない・object でない)は undefined —— 読み手は
 *  飛ばさず、その行番号で閉じる(`unreadableLine`)。 */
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

/** 式に入る子の操作の Post(v2 の道具名、#4119 の実測)。`wait_agent` は知っているが数に効かない。`list_agents` は測っていないが、
 *  rust-v0.174.0 の `core/src/tools/handlers/multi_agents_v2/list_agents.rs` で子の名前と状態を並べるだけなので数に効かない。
 *  `send_message` は宛先で決まるので表に載せない(`codexChildOperation`)。v1 の名前(`spawn_agent`・`multi_agent_v1…`)は測っていないので
 *  知らない —— 閉じる。 */
const CODEX_CHILD_OPERATIONS = new Map<unknown, "start" | "neutral" | "interrupt">([
  ["collaborationspawn_agent", "start"],
  ["collaborationfollowup_task", "start"],
  ["collaborationwait_agent", "neutral"],
  ["collaborationlist_agents", "neutral"],
  ["collaborationinterrupt_agent", "interrupt"],
]);

/** `/root` は子ではないので版を問わず中立。ほかの宛先は v2 なら queue に積むだけだが、同じ道具名の v3 では止まった子を起こす。 */
function codexChildOperation(event: Record<string, unknown>) {
  if (event.tool_name === "collaborationsend_message") {
    return (event.tool_input as { target?: unknown } | null | undefined)?.target === "/root" ? "neutral" : "send";
  }
  return CODEX_CHILD_OPERATIONS.get(event.tool_name);
}

const modelsCache = z.object({ models: z.array(z.object({ slug: z.string(), multi_agent_version: z.string().nullish() })) });

/** 子は親の版を引き継ぐので、送り手だけでなく台帳全体で v2 を確かめる(ADR 0134 決定2、ADR 0452 決定3)。 */
function usesMultiAgentV2(codexHome: string, events: ReturnType<typeof ledgerEvents>): boolean {
  try {
    const { models } = modelsCache.parse(JSON.parse(readFileSync(join(codexHome, "models_cache.json"), "utf8")));
    const versions = new Map<string, string | null | undefined>();
    for (const model of models) {
      if (versions.has(model.slug)) return false;
      versions.set(model.slug, model.multi_agent_version);
    }
    return events.every((event) => typeof event?.model === "string" && versions.get(event.model) === "v2");
  } catch {
    // CLI が上書き中でも、例外で session を回収せず門を閉じる。
    return false;
  }
}

/** Codex の走っている子の数 = spawn の Post + followup の Post − SubagentStop − 走っていた子への interrupt の Post(ADR 0452 決定3)。
 *  session の全 event を数える —— 孫の event は `agent_id` 付きで同じ台帳に来る。途中で 0 未満になれば、その時点で閉じる: 測った
 *  入れ替わりは Post が Pre の 40ms 前に並ぶものだけで(Pre は数えない)、spawn の Post は `SubagentStart` の 0.8 秒以上前に出るので
 *  (#4119)、0 未満の途中は数え違いである。知らない子の操作・読めない行も飛ばさず閉じる。 */
function runningCodexSubagents(ledger: string, codexHome: string): SubagentCount {
  let running = 0;
  let checkVersion = false;
  const events = ledgerEvents(ledger);
  const belowZero = () => ({ closed: `a subagent count below zero (${running})` });
  for (const [index, event] of events.entries()) {
    const unreadable = unreadableLine(index + 1);
    if (event === undefined) return unreadable;
    if (event.hook_event_name === "SubagentStart") continue;
    if (event.hook_event_name === "SubagentStop") {
      if (--running < 0) return belowZero();
      continue;
    }
    if (event.hook_event_name !== "PreToolUse" && event.hook_event_name !== "PostToolUse") return unreadable;
    const operation = codexChildOperation(event);
    if (operation === "send") {
      checkVersion = true;
      continue;
    }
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
    if (response?.previous_status === "running" && --running < 0) return belowZero();
  }
  if (checkVersion && !usesMultiAgentV2(codexHome, events)) {
    return { closed: "a send_message without confirmation of queue-only multi-agent v2" };
  }
  return { running };
}

/** 盤面の Codex home の下の台帳から、session の走っている子を数える口(`McpDeps.subagentLedgers` の Codex の行)。 */
export const codexSubagents = (codexHome: string) => (taskId: string, sessionId: number): SubagentCount =>
  runningCodexSubagents(readLedger(codexLedgerPath(codexHome, taskId, sessionId)), codexHome);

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
    if (event === undefined) return unreadableLine(index + 1);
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
