/** Codex の `exec --json`(JSONL)から `worker_exited` の stream 由来の欄を作る1つの読み手(ADR 0316 決定1)。
 *  live の adapter は pipe から1行ずつ、起動時の復旧は記録済みの transcript から同じ行を食わせる。
 *  純粋: DB もファイルも触らず、`turn.failed` の読み直し(ADR 0261)は live の呼び手だけが撃つ(決定3)。 */

import { resolve } from "node:path";
import type { EventPayload, TokenUsage } from "./events.js";

/** `turn.completed.usage` のうち盤面が読む 4 欄。`cached_input_tokens` と `cache_write_input_tokens` は
 *  `input_tokens` の内数(codex-rs 0.147.0)。`reasoning_output_tokens` は読まない(#2423)。 */
interface CodexUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
}

export function readCodexUsage(value: unknown): CodexUsage | null {
  if (!value || typeof value !== "object") return null;
  const event = value as { type?: unknown; usage?: Record<string, unknown> };
  const usage = event.type === "turn.completed" ? event.usage : undefined;
  return usage &&
    [usage.input_tokens, usage.cached_input_tokens, usage.cache_write_input_tokens, usage.output_tokens].every(Number.isFinite)
    ? usage as unknown as CodexUsage
    : null;
}

/** Codex の usage を盤面の語彙に写す唯一の入口(#2410)。欄が欠けるか引き算が負なら欠測(null) ——
 *  0 で埋めず、負を 0 に丸めない(#534)。入力 0 も欠測: codex は usage の報告を受け取らないと
 *  `Usage::default()`(全欄 0)を書く(#2426)。 */
export function codexTokenUsage(value: unknown): TokenUsage | null {
  const usage = readCodexUsage(value);
  if (!usage || usage.input_tokens === 0) return null;
  const input = usage.input_tokens - usage.cached_input_tokens - usage.cache_write_input_tokens;
  return input < 0
    ? null
    : {
        input_tokens: input,
        output_tokens: usage.output_tokens,
        cache_read_tokens: usage.cached_input_tokens,
        cache_creation_tokens: usage.cache_write_input_tokens,
        estimated_cost_usd: null,
      };
}

/** ADR 0188: `turn.failed` の message を逐語で(入れ子の JSON は解かない)。`error` event は
 *  再試行のたびにも流れるので代用しない —— `turn.failed` が自分で代用している。 */
export function readTurnFailure(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const event = value as { type?: unknown; error?: { message?: unknown } };
  const message = event.type === "turn.failed" ? event.error?.message : undefined;
  return typeof message === "string" ? message : null;
}

/** ADR 0261 決定2: `turn.failed` の行か —— 行の有無だけを見て、文は読まない。 */
function isTurnFailure(value: unknown): boolean {
  return !!value && typeof value === "object" && (value as { type?: unknown }).type === "turn.failed";
}

/** ADR 0331 決定2: モデルの応答(item)か完走を見たら0ターンではない。開始や CLI の失敗だけでは数えない。 */
function isRootTurn(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const event = value as { type?: unknown; item?: { type?: unknown } };
  return event.type === "turn.completed" ||
    (["item.started", "item.updated", "item.completed"].includes(event.type as string) &&
      typeof event.item?.type === "string" && event.item.type !== "error");
}

/** ADR 0189: worker の発話は `item.completed` の `agent_message`(空の text は前の発話を残す)。 */
function readAgentMessage(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const item = (value as { type?: unknown; item?: { type?: unknown; text?: unknown } }).item;
  const completed = (value as { type?: unknown }).type === "item.completed" && item?.type === "agent_message";
  return completed && typeof item.text === "string" && item.text !== "" ? item.text : null;
}

/** JSONL の1行を読む。空行も壊れた行も null —— 逐語の transcript が残る証拠で、
 *  壊れた行は正規化した usage も認証の事実も運ばない。 */
export function parseJsonl(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** stdout の `command`(`<shell> -lc <word>`、login でなければ `-c`)の内側 —— Hook の台帳の `tool_input.command` と同じ綴り(ADR 0469 決定3・5)。
 *  word は shell の引用ごと解く: 単引用(`'\''` の連結を含む)・二重引用(`\` が escape するのは `\ " $ `` ` だけ)・escape・裸の文字。形が違えば command のまま。 */
function innerCommand(command: string): string {
  const word = /^\S+ -l?c (.+)$/s.exec(command)?.[1];
  if (word === undefined) return command;
  const token = /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)|([^'"\\\s]+)/sy;
  let inner = "";
  for (let match = token.exec(word); match !== null; match = token.lastIndex < word.length ? token.exec(word) : null) {
    inner += match[1] ?? match[2]?.replace(/\\([\\"$`])/g, "$1") ?? match[3] ?? match[4];
  }
  // 解けない word では exec が lastIndex を 0 に戻す
  return token.lastIndex === word.length ? inner : command;
}

/** Codex が表示用の command から秘密を伏せた印(`redact_secrets`)。hook には伏せる前の文が届く。 */
const REDACTED_SECRET = "[REDACTED_SECRET]";
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** パスの集合の比べられる形。パッチの見出しと `file_change` の `changes[].path` を同じ cwd で解く。 */
const pathSet = (paths: string[], cwd: string) => [...new Set(paths.map((path) => resolve(cwd, path)))].sort().join("\n");
/** 移動先(`*** Move to:`)は数えない —— 0.163.0 の `file_change` は移動を移動元の path だけで出す(上流の `core/src/apply_patch.rs` と exec の
 *  JSONL の写しが `move_path` を落とす。source の読みで、適合試験の行が照らす)。 */
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File): (.+)$/gm;

/** Hook の台帳の呼び出しが stdout に出るときの形(ADR 0469 決定3): item の種別(台帳から足した行の `tool` もこれ)と、その item が同じ呼び出しか。 */
export interface StreamShape {
  item: "command_execution" | "file_change";
  same(item: Record<string, unknown>, command: string, cwd: string): boolean;
}

const COMMAND: StreamShape = {
  item: "command_execution",
  same: (item, command) => {
    const inner = innerCommand(String(item.command));
    if (!inner.includes(REDACTED_SECRET)) return inner === command;
    return new RegExp(`^${inner.split(REDACTED_SECRET).map(escapeRegExp).join(".+?")}$`, "s").test(command);
  },
};

const PATCH: StreamShape = {
  item: "file_change",
  same: (item, command, cwd) =>
    pathSet(Array.isArray(item.changes) ? item.changes.map((change) => String((change as { path?: unknown }).path)) : [], cwd) ===
    pathSet([...command.matchAll(PATCH_HEADER)].map((match) => match[1]!), cwd),
};

/** Hook の台帳に書く道具 → その呼び出しが stdout に出る形(ADR 0469 決定1・3)。盤面の hook の matcher もこの key から作る。shell に渡した
 *  パッチは Codex が横取りして `file_change` で出す。 */
export const HOOK_LEDGER_TOOLS: Readonly<Record<string, (command: string) => StreamShape>> = {
  Bash: (command) => (command.includes("*** Begin Patch") ? PATCH : COMMAND),
  apply_patch: () => PATCH,
};

interface CodexStreamObservation {
  usage: TokenUsage | null;
  reportedError: string | null;
  lastMessage: string | null;
  /** ADR 0261 決定2: 読み直しの条件は `turn.failed` の行の有無だけ —— 文(reported_error)は読まない */
  turnFailed: boolean;
  turnRan: boolean;
}

export const codexStreamObservation = (): CodexStreamObservation => ({ usage: null, reportedError: null, lastMessage: null, turnFailed: false, turnRan: false });

export function observeCodexLine(observed: CodexStreamObservation, event: unknown): void {
  observed.usage = codexTokenUsage(event) ?? observed.usage;
  observed.reportedError = readTurnFailure(event) ?? observed.reportedError;
  observed.turnFailed ||= isTurnFailure(event);
  observed.turnRan ||= isRootTurn(event);
  observed.lastMessage = readAgentMessage(event) ?? observed.lastMessage;
}

/** 観測 → `worker_exited` の stream 由来の欄。live の settle と起動時の復旧が同じこれを呼ぶ(ADR 0316 決定1)。
 *  Codex は advisor・差し替え・拒否を観測しないので空で正規化する。 */
export function codexExitFields(
  observed: CodexStreamObservation,
): Pick<Extract<EventPayload, { kind: "worker_exited" }>, "usage" | "reported_error" | "last_message" | "model_swaps" | "refusals" | "advisor" | "turn_ran"> {
  return {
    usage: observed.usage,
    advisor: null,
    model_swaps: [],
    refusals: [],
    reported_error: observed.reportedError,
    last_message: observed.lastMessage,
    turn_ran: observed.turnRan,
  };
}
