/** The spellings the claude CLI's `--model` takes as an alias — measured on 2.1.286 by `modelUsage`
 *  reporting a different id than the pin (#1245); the CLI matches them case-insensitively. A table
 *  row is a concrete id only (ADR 0182), so the table's door rejects these. A missed alias just
 *  passes, unlike an allowlist that would reject a new model (ADR 0005). Anthropic-adapter knowledge
 *  kept in a leaf module: `claude-worker.ts` imports execution-setting.ts, so the door importing it
 *  from there would be an import cycle that breaks at module evaluation. */
const MODEL_ALIASES = new Set(["sonnet", "opus", "haiku", "fable", "best", "default", "opusplan", "sonnet[1m]", "opus[1m]", "fable[1m]"]);

export const isClaudeModelAlias = (model: string): boolean => MODEL_ALIASES.has(model.toLowerCase());

/** The concrete-id prefixes of the model families this adapter reads. */
const FAMILY_PREFIXES = ["claude-haiku-", "claude-sonnet-", "claude-opus-", "claude-fable-"];

/** `<major>[-<minor>][-<date>]` after the family prefix: minor is 1-2 digits, the date 8, so
 *  `claude-sonnet-4-20250514` is 4.0 and `claude-opus-4-1-20250805` is 4.1. */
const GENERATION = /^(\d+)(?:-(\d{1,2})(?!\d))?/;

/** The undated id `claude-<family>-<major>-<minor>` a concrete id reads as (`claude-opus-4-20250514` → `claude-opus-4-0`);
 *  undefined when the family or generation is unreadable. */
export function undatedClaudeId(model: string): string | undefined {
  const prefix = FAMILY_PREFIXES.find((p) => model.startsWith(p));
  const digits = prefix && GENERATION.exec(model.slice(prefix.length));
  return digits ? `${prefix}${Number(digits[1])}-${Number(digits[2] ?? 0)}` : undefined;
}
