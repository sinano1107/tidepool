import { z } from "zod";
import { type BoardCallAnswer, type BoardCallSetting, type BoardCallUsage, BoardCallUsageError } from "./board-call-usage.js";
import {
  answerBoardCallEnv,
  boardCallEnvWithoutThinking,
  type ExecFn,
  emptyToolSurfaceFlags,
  pinnedModelFlags,
} from "./claude-worker.js";
import {
  CliAuthError,
  cliAuthFailure,
  isCapInterruptionEnvelope,
  RowRefusalError,
  rowRefusalCause,
} from "./cli-auth.js";
import type { ModelSwap } from "./events.js";
import { collectRefusal, parseStreamLine, readModelSwap, readRootSyntheticLine } from "./stream-json.js";

/** 答えを取りに行く Board call の system prompt(ADR 0296 決定6)。用途に依らない1つの文面で、用途ごとの指示は
 *  user prompt が持つ。翻訳は ADR 0062 決定3 の自前の文面を `systemPrompt` で渡す。Codex の runner(#2417)も
 *  同じ文面を置換の鍵に書く。 */
const BOARD_CALL_SYSTEM_PROMPT = [
  "You answer a single one-shot question from the board.",
  "Do exactly what the user message instructs, and reply with only the JSON it asks for.",
  "No tools, no follow-up turns, no prose around the JSON.",
].join(" ");

/** 答えを取りに行く Board call の1ターンのフラグ。設定の層は `execThrough` の姿勢(`answer`)が運ぶ(ADR 0341 決定2)。
 *  適合試験(ADR 0186 決定7)の Board call の形の1ターンもこれから組む —— 手で写すと、ここに足したフラグを試験が
 *  測らない(ADR 0303 決定4)。 */
export const BOARD_CALL_ONE_TURN_FLAGS = [
  "--output-format",
  "stream-json",
  "--verbose",
  // with no tools at all a second turn is structurally impossible; the
  // flag stays as the explicit statement that a single answer is what
  // this call is for, so a CLI that ever raises another turn fails loud
  "--max-turns",
  "1",
] as const;

/** One Board call that goes to **fetch an answer** (#662): the draft uses, the three retrospective uses and
 *  display-time translation all run through here. */
export interface ClaudeBoardCall {
  exec: ExecFn;
  /** names the use in error messages */
  label: string;
  /** absent → `BOARD_CALL_SYSTEM_PROMPT` */
  systemPrompt?: string;
  prompt: string;
  /** the table row the call runs on, or translation's own setting; a row refusal names its provider / model (ADR 0202 決定1) */
  setting: BoardCallSetting;
  /** false → the env also closes the model's reasoning (ADR 0062 決定2) */
  reasoning: boolean;
}

// the CLI's `result` usage (vendor-specific, kept to the Claude adapter side — ADR 0005; the
// probes in claude-cli-auth.ts read it too): the same total_cost_usd/usage shape claude-worker.ts's stream-json result event carries
export const envelopeUsageSchema = z
  .object({
    total_cost_usd: z.number(),
    usage: z.object({
      input_tokens: z.number(),
      output_tokens: z.number(),
      cache_read_input_tokens: z.number(),
      cache_creation_input_tokens: z.number(),
    }),
  })
  .transform(({ total_cost_usd, usage }): BoardCallUsage => ({
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_tokens: usage.cache_read_input_tokens,
    cache_creation_tokens: usage.cache_creation_input_tokens,
    estimated_cost_usd: total_cost_usd,
  }));

/** Safely extracts a JSON object from a CLI response (issue #25): the model
 *  is instructed to answer with bare JSON, but real-world output sometimes
 *  wraps it in a markdown fence or a sentence of prose around it — a strict
 *  JSON.parse alone would reject those instead of drafting. Falls back to
 *  parsing the trimmed text as-is when no braces are found, so a
 *  genuinely malformed response still throws (draftTask rejects → #12's 503
 *  fallback), not silently drafts garbage. The fence and the prose both sit
 *  outside the outermost braces, so the slice alone drops them — matching the
 *  fence itself broke on a ``` inside a JSON string (a translated code block,
 *  #2414). */
function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  return JSON.parse(start !== -1 && end > start ? trimmed.slice(start, end + 1) : trimmed);
}

/** 走行が行の拒否(ADR 0202 決定1)・認証失敗(ADR 0070 決定4 / ADR 0542 決定1)・上限到達による中断の 429(ADR 0104 決定2)の
 *  証拠なら投げる。非ゼロ終了の stdout もゼロ終了の stdout も通る1か所で、順は拒否が先。どれも usage があっても行を残さない
 *  (ADR 0299 決定3・追記)。 */
function throwIfTurnDidNotRun({ envelope, authFailure }: BoardCallStream, { provider, model }: BoardCallSetting): void {
  const cause = rowRefusalCause(envelope);
  if (cause) throw new RowRefusalError(provider, model, cause);
  if (authFailure !== null) {
    throw new CliAuthError(typeof envelope?.result === "string" ? envelope.result : `Claude ${authFailure}`);
  }
  if (isCapInterruptionEnvelope(envelope)) {
    const { result } = envelope as { result?: unknown };
    throw new Error(typeof result === "string" ? result : "Claude API returned 429");
  }
}

type BoardCallStream = ReturnType<typeof readBoardCallStream>;

/** Board calls keep the last result whole, including is_error (ADR 0323 決定2); null when the stream has none. The probes in
 *  claude-cli-auth.ts read their stdout with this too. */
export function readBoardCallStream(stdout: unknown) {
  const text = typeof stdout === "string" ? stdout : Buffer.isBuffer(stdout) ? stdout.toString() : "";
  let envelope: Record<string, unknown> | null = null;
  let rootSyntheticLine: Record<string, unknown> | null = null;
  const model_swaps: ModelSwap[] = [];
  const refusals = new Map<unknown, string | null>();
  for (const line of text.split("\n")) {
    const parsed = parseStreamLine(line);
    if (parsed?.type === "result") envelope = parsed;
    rootSyntheticLine = readRootSyntheticLine(parsed) ?? rootSyntheticLine;
    const swap = readModelSwap(parsed);
    if (swap) model_swaps.push(swap);
    collectRefusal(refusals, parsed);
  }
  return { envelope, authFailure: cliAuthFailure(envelope, rootSyntheticLine?.error), model_swaps, refusals: [...refusals.values()] };
}

/** The answer as the model wrote it. */
async function runClaudeBoardCallText(call: ClaudeBoardCall): Promise<BoardCallAnswer<string>> {
  const { exec, label, systemPrompt = BOARD_CALL_SYSTEM_PROMPT, prompt, setting, reasoning } = call;
  let stdout: string;
  try {
    stdout = await exec(
      "claude",
      [
        "-p",
        "--system-prompt",
        systemPrompt,
        ...pinnedModelFlags(setting.model, setting.effort),
        ...emptyToolSurfaceFlags(),
        ...BOARD_CALL_ONE_TURN_FLAGS,
      ],
      // a Board call: no advisor, spelled explicitly (ADR 0044 / ADR 0514 決定2). Translation also closes reasoning (ADR 0062 決定2).
      reasoning ? answerBoardCallEnv() : boardCallEnvWithoutThinking(),
      prompt,
    );
  } catch (err) {
    const stream = readBoardCallStream(typeof err === "object" && err !== null && "stdout" in err ? err.stdout : undefined);
    const { envelope, model_swaps, refusals } = stream;
    throwIfTurnDidNotRun(stream, setting);
    // the CLI exits non-zero on an `is_error` result (#652): one that reported usage still ran a turn and carries it
    const usage = envelopeUsageSchema.safeParse(envelope).data;
    if (usage) throw new BoardCallUsageError((err as Error).message, setting, usage, model_swaps, refusals);
    throw err;
  }
  const stream = readBoardCallStream(stdout);
  const { envelope, model_swaps, refusals } = stream;
  throwIfTurnDidNotRun(stream, setting);
  const { is_error, result } = (envelope ?? {}) as { is_error?: unknown; result?: unknown };
  const usage = envelopeUsageSchema.safeParse(envelope).data;
  // a failure the CLI reported usage for still ran a turn: the error carries it (ADR 0299 決定3)
  const fail = (message: string) => (usage ? new BoardCallUsageError(message, setting, usage, model_swaps, refusals) : new Error(message));
  if (is_error === true) throw fail(typeof result === "string" ? result : `${label} CLI reported an error`);
  if (typeof result !== "string") throw fail(`${label} CLI response missing a string result field`);
  // an answer without usage is a broken answer, not a degraded record (ADR 0299 決定4)
  if (!usage) throw new Error(`${label} CLI response missing usage`);
  return { output: result, usage, setting, model_swaps, refusals };
}

/** The answer as the JSON object `extractJson` finds in it, validated by `schema` — the model's reply is untrusted input. */
export async function runClaudeBoardCallJson<T>(call: ClaudeBoardCall, schema: z.ZodType<T>): Promise<BoardCallAnswer<T>> {
  const { output, ...answer } = await runClaudeBoardCallText(call);
  try {
    return { output: schema.parse(extractJson(output)), ...answer };
  } catch (err) {
    throw new BoardCallUsageError((err as Error).message, call.setting, answer.usage, answer.model_swaps, answer.refusals);
  }
}

/** One text per thing the call sent, in the order sent: each was sent under its index as the id, and the answer is `{"items":[{"id","text"}]}`. A missing,
 *  duplicate or extra id fails the whole call, so a text never stands for something else (ADR 0296 決定4) — the turn still ran, so the usage rides
 *  along (ADR 0299 決定3). */
export async function runClaudeBoardCallTexts(call: ClaudeBoardCall, sent: number, text: z.ZodType<string>): Promise<BoardCallAnswer<string[]>> {
  const { output, ...answer } = await runClaudeBoardCallJson(call, z.object({ items: z.array(z.object({ id: z.number(), text })) }));
  const byId = new Map(output.items.map((item) => [item.id, item.text]));
  const ids = [...Array(sent).keys()];
  if (output.items.length !== sent || ids.some((id) => !byId.has(id))) {
    throw new BoardCallUsageError(`${call.label} answer ids do not match the fragments sent`, call.setting, answer.usage, answer.model_swaps, answer.refusals);
  }
  return { output: ids.map((id) => byId.get(id)!), ...answer };
}
