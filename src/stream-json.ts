/** The claude CLI's `--output-format stream-json` line vocabulary, in one
 *  place: every reader of these lines, live or after the fact, takes the vendor
 *  shape from here (#356), so there is one place to fix when the CLI moves, and
 *  no import cycle between the readers. */

import type { ModelSwap } from "./events.js";

/** One stream-json line, decoded once. The board reads several independent
 *  things off the worker's stdout — the result event, ADR 0039's tool surface,
 *  and ADR 0215's model swaps and refusals — and each used to re-decode the line
 *  itself, so a session paid one `JSON.parse` per concern per line on lines
 *  that can be large (a whole assistant message). Decode here, and let each
 *  reader below take the decoded object.
 *
 *  Fail-closed, as every vendor-shape read here is: a blank line, or one split
 *  mid-chunk or genuinely malformed, is simply not a line anyone can read
 *  anything from. */
export function parseStreamLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Is this the `type: "system", subtype: "init"` line — the CLI's own report of
 *  what it resolved for the session? One per session, even when the session
 *  raised subagents (measured). */
export const isInitLine = (parsed: Record<string, unknown> | null): boolean =>
  parsed !== null && parsed.type === "system" && parsed.subtype === "init";

/** The init line's string-array fields. `skills` is ADR 0025's enumeration;
 *  `agents` the subagents ADR 0354 決定2 closes by name; `tools` is the surface ADR 0039 compares against the board's
 *  Tool allowlist; `slash_commands` the spawn-time list a mid-session skill discovery's reason is worded against (ADR 0473 決定1).
 *  Fail-closed: a non-init line, or a field that isn't an array of strings,
 *  reads as "not the init report" rather than as an empty answer. */
export function readInitField(
  parsed: Record<string, unknown> | null,
  field: "skills" | "agents" | "tools" | "slash_commands",
): string[] | null {
  if (!isInitLine(parsed)) return null;
  const value = (parsed as Record<string, unknown>)[field];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return null;
  return value as string[];
}

/** The init line's `mcp_servers` — each server's name and `status` (ADR 0108 決定2 /
 *  ADR 0331 決定6). Beside `readInitField` rather than inside it: that one's contract
 *  is "a field that is an array of strings", and this field is an array of
 *  `{name, status}` objects.
 *
 *  The two readers split the field: containment maps it to names and compares only
 *  in the excess direction (ADR 0039 決定3 does not fail containment on a missing or
 *  failed server), while Worker MCP reachability reads the `tidepool` entry's status.
 *  Reading the surface at all (rather than counting `mcp__` verbs in `tools`) is what
 *  catches a server that is attached but hands out no verbs.
 *
 *  Fail-closed like every vendor-shape read here: a non-init line, a field that
 *  isn't an array, or an element without a string name or status reads as "not the
 *  init report" rather than as an empty surface. */
export function readInitMcpServers(parsed: Record<string, unknown> | null): Array<{ name: string; status: string }> | null {
  if (!isInitLine(parsed)) return null;
  const value = (parsed as Record<string, unknown>).mcp_servers;
  if (!Array.isArray(value)) return null;
  const servers = value.map((entry) => ({ name: (entry as { name?: unknown } | null)?.name, status: (entry as { status?: unknown } | null)?.status }));
  if (!servers.every(({ name, status }) => typeof name === "string" && typeof status === "string")) return null;
  return servers as Array<{ name: string; status: string }>;
}

/** The init line's `memory_paths.auto` — the host auto-memory directory the CLI
 *  loaded into this session (ADR 0156; measured 2.1.283: `memory_paths: {auto:
 *  <dir>}` while auto-memory is on, the whole field gone with
 *  `autoMemoryEnabled: false`). **Null here means closed** — the `memory_paths`
 *  key absent (a `null` value is not absence), or an object carrying only other
 *  kinds of memory — unlike the readers above, where null means "not the init
 *  report". Only `auto` is read, so a vendor adding another kind of memory does
 *  not quarantine the board.
 *
 *  A shape it cannot read is **not** closed: an `auto` that is not a string, or a
 *  `memory_paths` that is not an object, comes back as its JSON text so the caller
 *  fails it — the same fail-closed reading as `readInitMcpServers`. */
export function readInitAutoMemoryPath(parsed: Record<string, unknown> | null): string | null {
  if (!isInitLine(parsed)) return null;
  const paths = (parsed as Record<string, unknown>).memory_paths;
  if (paths === undefined) return null;
  if (paths === null || typeof paths !== "object" || Array.isArray(paths)) return JSON.stringify(paths);
  const auto = (paths as { auto?: unknown }).auto;
  if (auto === undefined) return null;
  return typeof auto === "string" ? auto : JSON.stringify(auto);
}

/** The init line's `output_style` — the style the CLI resolved across the settings tiers (ADR 0303 決定4). */
export function readInitOutputStyle(parsed: Record<string, unknown> | null): string | null {
  if (!isInitLine(parsed)) return null;
  const style = (parsed as Record<string, unknown>).output_style;
  return typeof style === "string" ? style : null;
}

/** The init line's `claude_code_version` — the version of the CLI that wrote
 *  this transcript (ADR 0083 追記 2 の「版は3つ」の3本目). Null for a session
 *  whose init line predates the field: the projector records the absence
 *  rather than guessing, because this stamp is the only thing that separates
 *  "the projector changed" from "the CLI changed" when unknown-line counts
 *  move. Never a gate on running the session (ADR 0083 追記 2 / ADR 0042). */
export function readInitVersion(parsed: Record<string, unknown> | null): string | null {
  if (!isInitLine(parsed)) return null;
  const version = (parsed as Record<string, unknown>).claude_code_version;
  return typeof version === "string" ? version : null;
}

/** `system/model_refusal_fallback` 行の差し替え(ADR 0215 決定2)。判定は `subtype` 1点で、欄は逐語 ——
 *  文字列でない欄は null(`scope` は schema の2値以外を null)。`direction` は読まない。 */
export function readModelSwap(parsed: Record<string, unknown> | null): ModelSwap | null {
  if (parsed?.type !== "system" || parsed.subtype !== "model_refusal_fallback") return null;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const { original_model, fallback_model, scope, api_refusal_category } = parsed;
  return {
    from: text(original_model),
    to: text(fallback_model),
    scope: scope === "session" || scope === "local" ? scope : null,
    category: text(api_refusal_category),
  };
}

/** root のモデルの assistant 行か —— subagent の行は `parent_tool_use_id` を持つ。 */
export function isRootAssistant(parsed: Record<string, unknown> | null): parsed is Record<string, unknown> {
  return parsed?.type === "assistant" && parsed.parent_tool_use_id == null;
}

/** CLI が合成した root の assistant 行(`message.model: "<synthetic>"`)、そうでない行は null。行の `error` は、あれば失敗の種類(ADR 0542 決定1)。
 *  `error` の無い行も返す —— 前の合成の行の種類を後の行が置き換える。 */
export function readRootSyntheticLine(parsed: Record<string, unknown> | null): Record<string, unknown> | null {
  return isRootAssistant(parsed) && (parsed.message as { model?: unknown } | undefined)?.model === "<synthetic>" ? parsed : null;
}

/** 差し替え先が無いまま終わった拒否に CLI が合成する root の assistant 行(`message.model: "<synthetic>"`)の拒否
 *  (ADR 0215 決定3 / ADR 0416 決定2)。固定版 2.1.286 の binary の読みで、実物は未観測(#1614)。
 *  `id` は `message.id`。`category` は `stop_details.category` の逐語で、無ければ null。
 *  同じ model で続いた1段目の拒否はこの行に現れない —— `isRefusalNotice` が読む。 */
function readRootRefusal(parsed: Record<string, unknown> | null): { id: unknown; category: string | null } | null {
  if (!isRootAssistant(parsed)) return null;
  const message = parsed.message as { id?: unknown; stop_reason?: unknown; stop_details?: { category?: unknown } } | undefined;
  if (message?.stop_reason !== "refusal") return null;
  const category = message.stop_details?.category;
  return { id: message.id, category: typeof category === "string" ? category : null };
}

/** 1段目の拒否(同じ model で続いた拒否)の CLI の通知の行か(ADR 0416 決定1)。拒否された応答は stream に流れず、分類も載らない。
 *  `informational` は拒否と無関係の通知にも使われるので、`level` と CLI の定数の文の末尾で読む(先頭は model の表示名で変わる)。 */
function isRefusalNotice(parsed: Record<string, unknown> | null): boolean {
  return (
    parsed?.type === "system" &&
    parsed.subtype === "informational" &&
    parsed.level === "notice" &&
    typeof parsed.content === "string" &&
    parsed.content.endsWith("safeguards stopped the response above · continuing once with that noted")
  );
}

/** 1行の root の拒否を `refusals` に出た順で足す(ADR 0215 決定3 / ADR 0416 決定1・2)。worker session と答えを取りに行く
 *  Board call が同じこれで数える。読み終えた `[...refusals.values()]` が記録の `refusals`。 */
export function collectRefusal(refusals: Map<unknown, string | null>, parsed: Record<string, unknown> | null): void {
  const refusal = readRootRefusal(parsed);
  if (refusal && !refusals.has(refusal.id)) refusals.set(refusal.id, refusal.category);
  // 通知は message.id を持たず1行が1件 —— 行ごとに新しい鍵を置き、重複として除かれないようにする
  if (isRefusalNotice(parsed)) refusals.set({}, null);
}
