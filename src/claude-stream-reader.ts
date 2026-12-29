/** Claude の stream-json から `worker_exited` の stream 由来の欄を作る1つの読み手(ADR 0316 決定1)。
 *  live では `WorkerSessions` が pipe から読んで adapter に渡した1行ずつを、起動時の復旧は記録済みの transcript から同じ行を食わせる。
 *  純粋: DB もファイルも触らず、帰結(quarantine・cap・行の拒否)は live の呼び手だけが撃つ(決定3)。 */

import { cliAuthFailure, isCapInterruptionEnvelope, rowRefusalCause } from "./cli-auth.js";
import type { AllowlistRefusals, ModelSwap, RowRefusalCause, WorkerStreamExitFields } from "./events.js";
import { REVIEW_BASH_WRITE_DENIALS } from "./review-bash-denials.js";
import {
  collectRefusal,
  isInitLine,
  isRootAssistant,
  readInitField,
  readModelSwap,
  readRootSyntheticLine,
} from "./stream-json.js";

type WorkerExitedUsage = WorkerStreamExitFields["usage"];

/** The stream-json CLI's own final `result` event shape (vendor-specific,
 *  hence kept private to this reader — ADR 0005) — only the fields
 *  worker_exited needs. */
interface StreamResultEvent {
  total_cost_usd: number;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
  /** Per-model breakdown, keyed by resolved model id. Optional because a result
   *  line without it must still yield usage rather than being discarded. */
  modelUsage?: unknown;
}

/** One entry of the result line's per-model breakdown, narrowed on read for
 *  `worker_exited.usage.models` (ADR 0094 決定2; the keys are vendor camelCase). */
interface ModelUsageEntry {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
}

function isModelUsageEntry(value: unknown): value is ModelUsageEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<ModelUsageEntry>;
  return [entry.inputTokens, entry.outputTokens, entry.cacheReadInputTokens, entry.cacheCreationInputTokens, entry.costUSD].every((field) => typeof field === "number");
}

/** Fail-closed like the adapter's vendor-shape handling (`checkUsage`'s
 *  try/catch in claude-worker.ts) and the quarantine-on-drift paths in
 *  `WorkerSessions` (worker-session.ts): a
 *  `result` line whose `usage`/`total_cost_usd` don't match the expected
 *  shape is treated as no result at all, never cast through blind and left
 *  to throw later inside a stdout "data" handler. */
function isStreamResultEvent(value: unknown): value is StreamResultEvent {
  if (typeof value !== "object" || value === null) return false;
  const { total_cost_usd, usage } = value as Record<string, unknown>;
  if (typeof total_cost_usd !== "number") return false;
  if (typeof usage !== "object" || usage === null) return false;
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } =
    usage as Record<string, unknown>;
  return (
    typeof input_tokens === "number" &&
    typeof output_tokens === "number" &&
    typeof cache_read_input_tokens === "number" &&
    typeof cache_creation_input_tokens === "number"
  );
}

/** The decoded-line form. A line that isn't a `result`, or one whose shape
 *  doesn't match, simply isn't one — the last *accepted* result line already
 *  seen wins. `is_error: true` is not a usage self-report either (issue
 *  #534). */
export function readResultEvent(parsed: Record<string, unknown> | null): StreamResultEvent | null {
  if (parsed === null || parsed.type !== "result") return null;
  if (parsed.is_error === true) return null;
  return isStreamResultEvent(parsed) ? parsed : null;
}

/** ADR 0188: the failure the CLI reported on an `is_error` result line, verbatim — the
 *  API error's `result` (with its status when numeric), else the CLI-side `errors`.
 *  Display only, read separately so `readResultEvent` keeps dropping these lines (#534).
 *  The last `is_error` line is kept whole, so one without text leaves null, not an earlier line's text. */
function readErrorResult(parsed: Record<string, unknown> | null): Record<string, unknown> | null {
  return parsed?.type === "result" && parsed.is_error === true ? parsed : null;
}

/** root のモデルの応答の行 —— CLI が API の失敗に合成する `<synthetic>` の行と subagent の行は数えない。
 *  1行でもあればターンが走った(ADR 0331 決定2 の0ターンの否定)。 */
function isRootTurn(parsed: Record<string, unknown> | null): parsed is Record<string, unknown> {
  return isRootAssistant(parsed) && (parsed.message as { model?: unknown } | undefined)?.model !== "<synthetic>";
}

/** ADR 0189: root のモデルが書いた最後の空でない text。CLI が合成した `<synthetic>` の行(ADR 0188 の主語)と
 *  subagent の行は読まない。text の無い行は null —— 前の行の文を残す。 */
function readRootText(parsed: Record<string, unknown> | null): string | null {
  if (!isRootTurn(parsed)) return null;
  const message = parsed.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return null;
  const texts = message.content.filter(
    (block): block is { text: string } => block?.type === "text" && typeof block.text === "string" && block.text !== "",
  );
  return texts.at(-1)?.text ?? null;
}

function reportedError(line: Record<string, unknown> | null): string | null {
  if (line === null) return null;
  const { result, errors, api_error_status: status } = line;
  const text = (typeof result === "string" && result) || (Array.isArray(errors) ? errors.join("\n") : "");
  if (!text) return null;
  return typeof status === "number" ? `API error status ${status}: ${text}` : text;
}

/** 認証失敗(ADR 0542 決定1)。種類を持つ合成の行だけでは断定せず、result 行が来たところで判定する。 */
function isCliAuthFailure(parsed: Record<string, unknown> | null, syntheticError: unknown): boolean {
  return parsed?.type === "result" && cliAuthFailure(parsed, syntheticError) !== null;
}

/** 上限到達による中断(ADR 0104 決定2)。`isCliAuthFailure` と同じ形 — 判定は
 *  `result` envelope の構造化フィールド一点であり、stream 中の `rate_limit_event`
 *  も本文の「session limit」も根拠にしない。 */
function isCapInterruption(parsed: Record<string, unknown> | null): boolean {
  return parsed?.type === "result" && isCapInterruptionEnvelope(parsed);
}

/** 行の拒否(ADR 0184 決定3・ADR 0187 決定1)の証拠の種類。`isCapInterruption` と同じく result 行だけを
 *  読む —— 2.1.261〜2.1.284 はこの code を assistant 行にだけ載せる(#1267)。 */
function rowRefusalOf(parsed: Record<string, unknown> | null): RowRefusalCause | null {
  return parsed?.type === "result" ? rowRefusalCause(parsed) : null;
}

/** この行の、`pending` に控えた tool_use に対応する tool_result。`wanted` に当たる tool_use は `pending` に控え、結果が来たら外す。
 *  tool_use_id は親スレッドごとに照合し、subagent の結果を別の呼び出しに結び付けない。sandbox の故障と入れ子の探索の probe が共有する。 */
export function pairedToolResults(
  pending: Set<string>,
  parsed: Record<string, unknown> | null,
  wanted: (toolUse: { name: unknown; input: unknown }) => boolean,
): { is_error: unknown; text: string }[] {
  if (parsed?.type !== "assistant" && parsed?.type !== "user") return [];
  const content = (parsed.message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  const key = (id: string) => JSON.stringify([parsed.parent_tool_use_id ?? null, id]);
  const results: { is_error: unknown; text: string }[] = [];
  for (const block of content) {
    if (parsed.type === "assistant" && block?.type === "tool_use" && typeof block.id === "string" && wanted(block)) pending.add(key(block.id));
    if (parsed.type !== "user" || block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
    if (!pending.delete(key(block.tool_use_id))) continue;
    const resultContent: unknown = block.content;
    const text = typeof resultContent === "string" ? resultContent : Array.isArray(resultContent)
      ? resultContent.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n")
      : "";
    results.push({ is_error: block.is_error, text });
  }
  return results;
}

/** ADR 0331 帰結(#2703): bridge の故障は exit でなく、Bash の error tool_result に現れる。 */
function readSandboxFailure(observed: StreamObservation, parsed: Record<string, unknown> | null): string | null {
  for (const { is_error, text } of pairedToolResults(observed.pendingBashToolUses, parsed, ({ name }) => name === "Bash")) {
    if (is_error !== true) continue;
    if ([
      "Sandbox is required but failed to initialize",
      "Linux sandbox HTTP bridge socket is missing (socat may have died)",
      "Linux sandbox SOCKS bridge socket is missing (socat may have died)",
    ].some((prefix) => text.startsWith(prefix))) return text;
  }
  return null;
}

/** The commands a `system/commands_changed` line lists, each with its `description` verbatim (null when not a string);
 *  null for any other line, or one whose `commands` is not an array. An element without a string `name` is no command. */
export function readCommandsChanged(parsed: Record<string, unknown> | null): { name: string; description: string | null }[] | null {
  if (parsed?.type !== "system" || parsed.subtype !== "commands_changed" || !Array.isArray(parsed.commands)) return null;
  return parsed.commands
    .filter((entry): entry is { name: string; description?: unknown } => typeof entry?.name === "string")
    .map(({ name, description }) => ({ name, description: typeof description === "string" ? description : null }));
}

/** ADR 0473 決定1: init の行の後に CLI が command の一覧を変えたと知らせたら(`commands_changed`)全部発見 —— 中身(名前も文言も)は
 *  判定に使わない。名前の集合で比べる判定は CLI の名前の付け方に依り、置き換えになれば黙って見逃す。理由の文字列は init の
 *  `slash_commands` との名前の差(増えた名前は `name: description`、減った名前は `-name`)、読めなければ全 entry。init より前の行は
 *  数えない。実 session と入れ子の探索の probe が同じこれで読む。 */
function readSkillDiscovery(observed: StreamObservation, parsed: Record<string, unknown> | null): string | null {
  if (isInitLine(parsed)) {
    const slashCommands = readInitField(parsed, "slash_commands");
    observed.init = { slashCommands: slashCommands && new Set(slashCommands) };
  }
  const commands = observed.init && readCommandsChanged(parsed);
  if (!commands) return null;
  const listed = ({ name, description }: { name: string; description: string | null }) => `${name}: ${description ?? "(no description)"}`;
  const spawnTime = observed.init!.slashCommands;
  // 空の文字列は `??=` に残り、真偽で読む消費者が発見を落とすので、空にしない
  if (!spawnTime) return commands.map(listed).join("\n") || "commands_changed listing no commands";
  const now = new Set(commands.map(({ name }) => name));
  const difference = [
    ...commands.filter(({ name }) => !spawnTime.has(name)).map(listed),
    ...[...spawnTime].filter((name) => !now.has(name)).map((name) => `-${name}`),
  ];
  return difference.join("\n") || "commands_changed with no name difference from the spawn-time list";
}

/** 実 session と probe が `skillDiscovery` を載せる、Harness の封じ込めの不成立の理由。`session` は文の主語。 */
export const skillDiscoveryReason = (session: string, discovery: string) =>
  `${session} changed its command list mid-session (a commands_changed after the init line) — the Claude CLI's ` +
  `suppression of nested skill discovery under the sandbox may be off. What changed:\n${discovery}`;

/** What the stdout scan collected while the stream ran (ADR 0316 決定1: the
 *  one reader, fed live from the pipe or after the fact from the transcript).
 *  Besides the last result line and the facts the live caller acts on, the
 *  session's model swaps and refusals (ADR 0215). These are needed at exit and
 *  neither survives on the result line: the synthetic refusal lines are
 *  assistant lines, the swaps and refusal notices system lines. */
interface StreamObservation {
  /** issue #32: the latest accepted `result` line, for usage/cost at exit. */
  lastResult: StreamResultEvent | null;
  /** ADR 0097 / ADR 0104 / ADR 0184: observations only — the live caller fires
   *  their consequences (quarantine, cap, row refusal), recovery never does (ADR 0316 決定3). */
  cliAuthFailed: boolean;
  /** ADR 0542 決定1: the last root synthetic line; its `error`, when present, is the kind of failure. */
  rootSyntheticLine: Record<string, unknown> | null;
  capInterrupted: boolean;
  refusalCause: RowRefusalCause | null;
  sandboxFailure: string | null;
  pendingBashToolUses: Set<string>;
  /** ADR 0473 決定1: null until the init line, then its `slash_commands` (null when unreadable) —— only to word the
   *  first mid-session skill discovery. */
  init: { slashCommands: Set<string> | null } | null;
  skillDiscovery: string | null;
  /** ADR 0331 決定2: root のモデルの応答を1つでも観測したか —— false のまま閉じた session が0ターン。 */
  turnRan: boolean;
  /** ADR 0188 / ADR 0189: display-only transcriptions. */
  lastErrorResult: Record<string, unknown> | null;
  lastMessage: string | null;
  /** ADR 0215: `worker_exited.model_swaps` as it will be written. */
  modelSwaps: ModelSwap[];
  /** ADR 0215 / ADR 0416 決定1: `worker_exited.refusals` in stream order. A synthetic refusal line is keyed by
   *  `message.id` and counts once per id; a refusal notice has no id and gets a key of its own. */
  refusals: Map<unknown, string | null>;
  /** ADR 0490 決定3: この session に Review command allowlist があるか —— spawn の時点の床で、観測の入力。 */
  commandFloor: boolean;
  /** ADR 0490 決定2: 結果の行の `permission_denials` を `tool_use_id` ごとに —— 結果の行を1つも見なければ null。 */
  permissionDenials: Map<unknown, { tool_name?: unknown; tool_input?: { command?: unknown } }> | null;
  /** `tool_result_meta` を見た呼び出しの `tool_use_id` → CLI が規則(明示の deny)か hook で断ったと言うか。 */
  refusedByRuleOrHook: Map<unknown, boolean>;
}

type ModelBreakdown = NonNullable<WorkerExitedUsage>["models"];

/** ADR 0094 決定2: the result line's per-model breakdown carried into
 *  `worker_exited.usage.models` as observed, board vocabulary only — no
 *  attribution is inferred here.
 *
 *  Fail-closed and all-or-nothing, the same posture as `isStreamResultEvent`:
 *  `modelUsage` absent or not an object, or any single entry missing one of
 *  the five numeric fields, omits `models` entirely rather than publish a
 *  partial breakdown that would read as complete. */
function modelBreakdownFrom(result: StreamResultEvent): ModelBreakdown {
  const breakdown = result.modelUsage;
  if (typeof breakdown !== "object" || breakdown === null) return undefined;
  const models: NonNullable<ModelBreakdown> = {};
  for (const [modelId, entry] of Object.entries(breakdown as Record<string, unknown>)) {
    if (!isModelUsageEntry(entry)) return undefined;
    models[modelId] = {
      input_tokens: entry.inputTokens,
      output_tokens: entry.outputTokens,
      cache_read_tokens: entry.cacheReadInputTokens,
      cache_creation_tokens: entry.cacheCreationInputTokens,
      estimated_cost_usd: entry.costUSD,
    };
  }
  return models;
}

/** Translates the CLI's vendor-shaped result event into the board's own
 *  worker_exited usage vocabulary (ADR 0005 / issue #32): total_cost_usd
 *  becomes estimated_cost_usd, no CLI field names leak past this point.
 */
function toUsage(result: StreamResultEvent): WorkerExitedUsage {
  const models = modelBreakdownFrom(result);
  return {
    input_tokens: result.usage.input_tokens,
    output_tokens: result.usage.output_tokens,
    cache_read_tokens: result.usage.cache_read_input_tokens,
    cache_creation_tokens: result.usage.cache_creation_input_tokens,
    estimated_cost_usd: result.total_cost_usd,
    ...(models !== undefined ? { models } : {}),
  };
}

export const claudeStreamObservation = ({ commandFloor = false }: { commandFloor?: boolean } = {}): StreamObservation => ({
  lastResult: null,
  cliAuthFailed: false,
  rootSyntheticLine: null,
  capInterrupted: false,
  refusalCause: null,
  sandboxFailure: null,
  pendingBashToolUses: new Set(),
  init: null,
  skillDiscovery: null,
  turnRan: false,
  lastErrorResult: null,
  lastMessage: null,
  modelSwaps: [],
  refusals: new Map(),
  commandFloor,
  permissionDenials: null,
  refusedByRuleOrHook: new Map(),
});

/** ADR 0490 決定2: 結果の行ごとに `permission_denials` を足す —— 背景の subagent の拒否は前の結果の行にだけ載り(#4565 の実測1)、
 *  `is_error` の結果の行も配列を持つ。同じ呼び出しは1度だけ。 */
function collectPermissionDenials(observed: StreamObservation, parsed: Record<string, unknown> | null): void {
  if (parsed?.type !== "result" || !Array.isArray(parsed.permission_denials)) return;
  observed.permissionDenials ??= new Map();
  for (const denial of parsed.permission_denials as Record<string, unknown>[]) {
    if (!observed.permissionDenials.has(denial?.tool_use_id ?? {})) observed.permissionDenials.set(denial?.tool_use_id ?? {}, denial ?? {});
  }
}

/** `tool_result_meta[].refused_by`(`rule` = 明示の deny、`hook` = PreToolUse hook)の有無 —— 承認待ちの拒否は持たない(#4565 の実測2)。 */
function collectRefusedByRuleOrHook(observed: StreamObservation, parsed: Record<string, unknown> | null): void {
  if (parsed?.type !== "user" || !Array.isArray(parsed.tool_result_meta)) return;
  for (const meta of parsed.tool_result_meta as Record<string, unknown>[]) {
    if (meta?.id !== undefined) observed.refusedByRuleOrHook.set(meta.id, typeof meta.refused_by === "string");
  }
}

const WRITE_DENIAL_PREFIXES = REVIEW_BASH_WRITE_DENIALS.map((pattern) => pattern.slice("Bash(".length, -"*)".length));
/** 区切り(`;` `&&` `||` `|` 改行)で分けた部分のどれかが review の deny の前置で始まるか —— 文の途中の `rm`(`format` など)は当たらない。 */
const hitsWriteDenial = (command: string) =>
  command.split(/[;&|\n]+/).some((part) => WRITE_DENIAL_PREFIXES.some((prefix) => part.trim().startsWith(prefix)));

/** ADR 0490 決定3: 値を足せば開く拒否だけ —— Bash の拒否から、規則か hook が断ったものを除く。Bash 以外(Edit・盤面の verb)は値では開かない。
 *  分類(`tool_result_meta`)の無い拒否は、review の deny の前置を持つものだけを除く(#4565 の spec の既定)。 */
function allowlistRefusals(observed: StreamObservation): AllowlistRefusals {
  const command = observed.permissionDenials &&
    [...observed.permissionDenials].flatMap(([id, { tool_name, tool_input }]) =>
      tool_name === "Bash" && typeof tool_input?.command === "string" && !(observed.refusedByRuleOrHook.get(id) ?? hitsWriteDenial(tool_input.command))
        ? [{ subject: tool_input.command }]
        : []);
  // #4565 の実測3: sandbox が拒んだ通信先は tool の結果の文にしか出ず、構造化された欄はどの host かを言わないので、通信先の床は null のまま
  return { ...(observed.commandFloor && { command }), domain: null };
}

/** 1行の観測はここ1か所(issue #1301)。行は呼び手が1度だけ decode して渡す(see parseStreamLine)。 */
export function observeClaudeLine(observed: StreamObservation, parsed: Record<string, unknown> | null): void {
  observed.lastResult = readResultEvent(parsed) ?? observed.lastResult;
  observed.rootSyntheticLine = readRootSyntheticLine(parsed) ?? observed.rootSyntheticLine;
  observed.cliAuthFailed ||= isCliAuthFailure(parsed, observed.rootSyntheticLine?.error);
  observed.capInterrupted ||= isCapInterruption(parsed);
  observed.refusalCause ??= rowRefusalOf(parsed);
  observed.sandboxFailure ??= readSandboxFailure(observed, parsed);
  observed.skillDiscovery ??= readSkillDiscovery(observed, parsed);
  observed.turnRan ||= isRootTurn(parsed);
  observed.lastErrorResult = readErrorResult(parsed) ?? observed.lastErrorResult;
  observed.lastMessage = readRootText(parsed) ?? observed.lastMessage;
  const swap = readModelSwap(parsed);
  if (swap) observed.modelSwaps.push(swap);
  collectRefusal(observed.refusals, parsed);
  collectPermissionDenials(observed, parsed);
  collectRefusedByRuleOrHook(observed, parsed);
}

/** 観測 → `worker_exited` の stream 由来の欄。live の settle と起動時の復旧が同じこれを呼ぶ(ADR 0316 決定1)。 */
export function claudeExitFields(observed: StreamObservation): WorkerStreamExitFields {
  return {
    usage: observed.lastResult ? toUsage(observed.lastResult) : null,
    model_swaps: observed.modelSwaps,
    refusals: [...observed.refusals.values()],
    reported_error: reportedError(observed.lastErrorResult),
    last_message: observed.lastMessage,
    turn_ran: observed.turnRan,
    allowlist_refusals: allowlistRefusals(observed),
  };
}
