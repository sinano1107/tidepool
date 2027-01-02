import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Cause } from "./cause.js";
import { HOOK_LEDGER_TOOLS, type StreamShape } from "./codex-stream-reader.js";
import type { Db } from "./db.js";
import { currentAttributions, decidedAt, type EventPayload, type EventRow, getEvent, isWorkerEvent, listEvents, recordDatedByNotes, sessionOf, sessionWindow } from "./events.js";
import { rootPrOutcome } from "./landing.js";
import { MEMORY_META_REVIEW_VERBS, MEMORY_REPAIR_VERBS, WORKER_MEMORY_VERBS } from "./meta-review.js";
import { parseStreamLine, readInitField, readInitVersion } from "./stream-json.js";
import { isCutMark, readRecordFile, TranscriptStore } from "./transcript-store.js";
import { entryObjections } from "./triage.js";

/** Precedent(前例)の投影 — 盤面の記録(events + worker transcript)から
 *  Episode を決定論的に組む(ADR 0083 決定8 / 追記 / 追記 2、issue #356)。
 *  LLM は使わない。意味付けは meta-review の仕事であって、ここの仕事ではない。 */

/** どの tool のどの引数を行動行に写すか、1箇所の表(issue #356 Key interfaces / ADR 0083 追記10)。
 *  ここに無い tool は**名前だけ**の行になる — それは欠測ではなく「引数を抽出
 *  しない」という決定である。`Task` と `Agent` は同じ subagent 起動の綴り違い
 *  (実 CLI は `Agent`、init の `tools` には `Task` が残る — ADR 0083 追記 2)。
 *  `command_execution` / `file_change` / `web_search` は Codex の item 種別で、引数は item そのものから読む。 */
const inputField = (name: string) => (input: Record<string, unknown>) => input[name];
const TOOL_ARGS: Record<string, (input: Record<string, unknown>) => unknown> = {
  Read: inputField("file_path"),
  Write: inputField("file_path"),
  Edit: inputField("file_path"),
  NotebookEdit: inputField("notebook_path"),
  Bash: inputField("command"),
  Task: inputField("description"),
  Agent: inputField("description"),
  Skill: inputField("skill"),
  WebSearch: inputField("query"),
  WebFetch: (input) => [input.url, input.prompt].filter((v) => typeof v === "string").join("\n") || null,
  command_execution: inputField("command"),
  // ADR 0559 決定6: 検索語と開いた URL を読めるようにする。1操作1行。item の `query` は表示用で複数の検索語を `<先頭> ...` に省くので、検索は action から読む。
  // 参照(ref_id)で開いたページは action に URL が無く、`results` のうち ref_id が `turnNviewM` で url を持つものが開いたページ(0.174.0 で採取)。
  // 検索の当たり(`turnNsearchM` など)は開いていないので写さず、開けなかったページの view の結果には url が無い
  web_search: (item) => {
    const action = (item.action ?? {}) as { type?: unknown; query?: unknown; queries?: unknown; url?: unknown };
    const rows: string[] = [];
    if (action.type === "search") {
      const terms = [action.query, ...(Array.isArray(action.queries) ? action.queries : [])];
      for (const term of new Set(terms)) if (typeof term === "string" && term) rows.push(`search: ${term}`);
    } else if (action.type !== "other" && item.query) rows.push(`${String(action.type)}: ${String(item.query)}`);
    for (const { ref_id, url } of (Array.isArray(item.results) ? item.results : []) as Array<{ ref_id?: unknown; url?: unknown }>) {
      if (/^turn\d+view\d+$/.test(String(ref_id)) && typeof url === "string" && url !== action.url) rows.push(`open_page: ${url}`);
    }
    return rows.join("\n") || null;
  },
  file_change: (item) =>
    Array.isArray(item.changes) ? item.changes.map((c) => (c as { path?: unknown }).path).filter((p) => typeof p === "string").join("\n") : null,
};

/** 行動行の引数の読み。Codex の版上げの適合試験も、`web_search` の行をこれで読む。 */
export function readArgs(tool: string, input: unknown): string | null {
  const value = typeof input === "object" && input !== null ? TOOL_ARGS[tool]?.(input as Record<string, unknown>) : null;
  return typeof value === "string" ? value : null;
}

/** `system` 行の subtype → 構造マーカー。`compact_boundary` は**想定の綴り**で、
 *  実物は #386 のフィクスチャにも Pi の worker-logs にも無い。外れていても
 *  未知行カウンタに出るので黙って壊れない(ADR 0083 追記 2 が版の下限による
 *  quarantine を退けたのと同じ理由 — 綴りは門ではなく観測で扱う)。 */
const STRUCTURAL_MARKER_SUBTYPE: Record<string, MarkerKind | undefined> = {
  compact_boundary: "compaction",
  vcs_state_changed: "commit",
};

/** 「知っていて捨てる」行 — 解釈しないと決めた既知の行種(ADR 0083 追記 2 決定6)。
 *  抽出表と同じ1箇所に置く(issue #356 Key interfaces)。 */
const IGNORED_TYPES = new Set(["rate_limit_event"]);
const IGNORED_SYSTEM_SUBTYPES = new Set([
  "thinking_tokens",
  "task_started",
  "task_progress",
  "task_updated",
  // ADR 0215 決定5: 差し替えは worker_exited.model_swaps が受ける。位置を読む読み手が無いのでマーカーにしない
  "model_refusal_fallback",
  // ADR 0416 決定3: 1段目の拒否の通知は worker_exited.refusals が受ける。ほかの通知も解釈しない
  "informational",
]);
/** 解釈する行種。`result` の subtype は結末の種別であって行の形ではないので
 *  type だけで見る。 */
const INTERPRETED_TYPES = new Set(["assistant", "user", "result"]);
const INTERPRETED_SYSTEM_SUBTYPES = new Set([
  "init",
  "task_notification",
  ...Object.keys(STRUCTURAL_MARKER_SUBTYPE),
]);

/** Codex の stdout の3値(ADR 0083 追記10)。解釈するのは tool 呼び出しに当たる item の `item.completed` だけ。
 *  `web_search` の item も tool 呼び出しに当たる(ADR 0559 決定6)。`item.started` は種別を問わず既知として捨てる(同じ id の `item.completed` が来る)。それ以外の観測していない
 *  行種(`item.updated`)と item 種別の `item.completed`(`reasoning` など)は未知に置く —— 出たときに形式変更の信号になる。 */
const CODEX_ACTION_ITEMS = new Set(["mcp_tool_call", "command_execution", "file_change", "collab_tool_call", "web_search"]);
const CODEX_IGNORED_TYPES = new Set(["thread.started", "turn.started", "turn.completed", "item.started", "error", "turn.failed"]);
const CODEX_IGNORED_ITEMS = new Set(["agent_message", "error"]);

export interface EpisodeAction {
  /** 行動列の中の位置(0 始まり)。マーカーはこの位置を指す。 */
  index: number;
  tool: string;
  /** `TOOL_ARGS` で抽出した引数。null は「この tool は引数を抽出しない」か「この呼び出しに写すものが無い」。Hook の台帳から足した行は `tool_input.command`(ADR 0469 決定3)。 */
  args: string | null;
  /** tool_result の `is_error === true` だけが失敗。欠落は成功(実測)。Codex は item の `status === "failed"`(ADR 0083 追記10)、
   *  Hook の台帳から足した行は常に true(ADR 0469 決定4)。 */
  failed: boolean;
  /** transcript 行への参照。派生は薄く、原文は transcript が正本(ADR 0083 追記)。Hook の台帳から足した行は `hooks:<台帳の行番号>`(ADR 0469 決定4)。 */
  transcriptRef: string;
  toolUseId: string;
  /** `parent_tool_use_id` 非 null = subagent が出した行動(#386 で実測)。 */
  subagent: boolean;
  /** subagent 起動行(`Agent` / `Task`)にだけ付く、その subagent 自身の消費
   *  ——`task_notification` 行が `tool_use_id` で結んで運ぶ(ADR 0083 追記 2 決定4)。
   *  **合算外の観測**である: 「合算は親スレッドのみ」の線は変えず、session 単位の
   *  消費は `worker_exited.usage` を正本として読む(上位の token 欄は親スレッドの通常の
   *  推論の呼び出しだけで、Claude の subagent の分は同じ `usage` の `estimated_cost_usd` と
   *  `models` に入る。Codex の subagent の消費はどこにも観測されない、ADR 0297)。行動行がトークン欄を持たない
   *  のは、assistant 行の `usage` が message 開始時のスナップショットで行動単位の
   *  消費ではないため(追記 2、実測)。 */
  subagentUsage: SubagentUsage | null;
}

/** `task_notification` が運ぶ subagent 自身の消費。CLI の綴りをそのまま持つ —
 *  盤面が別名を与えると、綴りが変わったことが観測できなくなる。 */
export interface SubagentUsage {
  total_tokens: number;
  tool_uses: number;
  duration_ms: number;
}

/** skill の呼び出し1回(ADR 0325 決定3)。届いた文は写さず、それを持つ行の参照だけを持つ —— Claude は harness が文を渡した合成 user 行で、
 *  その行が無い呼び出し(subagent の呼び出しは親の stream に文の行を出さない、固定版 2.1.286 の実測)は null。Codex は許した path を
 *  `command` に含む完了・exit 0 の `command_execution` の item id(ADR 0340 決定1・4)。 */
export interface SkillCall {
  /** `Skill` の行動行(Codex は `command_execution` の行動行)の位置(`EpisodeAction.index`)。 */
  position: number;
  name: string;
  transcriptRef: string | null;
  subagent: boolean;
}

/** 構造マーカーは `compaction` と `commit` の2つだけ(ADR 0083 追記 2 決定5 / ADR 0514 決定1)。subagent の lifecycle は
 *  行動行の `subagent` フラグで既に表現されるので重ねない。`decision` は構造ではなく判断のマーカーで、作業記録の決定・指摘・指摘への答えにも付く。`note` は
 *  メモ(`note_written`)で、作業記録の決定・指摘・指摘への答えの位置はここから決まる(ADR 0551 帰結)。`memory` は記憶の pull
 *  (`memory_pulled`)、`memory_write` は記憶の書き込みの記録(`memory_written`、ADR 0252 決定5)で、decision と同じ event id の
 *  完全一致で結ぶ(spec #586 D)。 */
export type MarkerKind = "decision" | "compaction" | "commit" | "memory" | "memory_write" | "note";

/** transcript に結べなかったマーカーが持つ欠測理由(作業記録の決定・指摘・指摘への答えでは、指すメモのもの)。「空 = 何も
 *  しなかった」と区別するために理由コードで明示する(ADR 0083 追記 2)。
 *  ヒューリスティック結合は作らないので、結合は完全一致の1種類しかない。 */
export type MarkerMissingReason =
  /** transcript のその verb(`log_decision` / memory verb / `note`)の tool_result が event id を
   *  1つも写していない = スライス A(#384)より前の盤面が書いた記録。 */
  | "no_event_id"
  /** event id は写っているが、このマーカーの event の id はその中に無い。 */
  | "unmatched";

export interface EpisodeMarker {
  kind: MarkerKind;
  /** 行動列内の位置 = そのマーカーより前にあった行動の数。
   *  `actions.slice(0, position)` が「ここまでにやったこと」。
   *  null は結べなかった decision / memory(位置を持たない)。 */
  position: number | null;
  /** `decision` / `memory` / `memory_write` / `note` マーカーが指す event の id。他の種別では null。 */
  eventId: number | null;
  missingReason: MarkerMissingReason | null;
  /** 根拠になった transcript 行。decision では event id を写した tool_result の行。 */
  transcriptRef: string | null;
}

/** 行の解釈の3値(ADR 0083 追記 2 決定6)。rate limit や thinking token の通知の
 *  ような「知っていて捨てる」行を未知に混ぜると、形式変更の信号が常時のノイズに
 *  埋もれる。 */
export interface EpisodeLineStats {
  total: number;
  interpreted: number;
  ignored: number;
  unknown: number;
  /** 未知の内訳。`type`、subtype があれば `type/subtype`。壊れた行は
   *  `unparseable`。増減が投影器の変更か CLI の変更かは、これと
   *  `cliVersion` の対で見分ける。 */
  unknownKinds: Record<string, number>;
  /** transcript か Hook の台帳が上限で切れている(ADR 0477 決定3)—— 行動列は頭の部分だけで、無い行動は「しなかった」を意味しない。
   *  切れていなければ鍵ごと無い。 */
  cut?: true;
}

/** 上限で切れた印の行なら数えて true —— 行動の読みは飛ばす。 */
function countCutMark(lines: EpisodeLineStats, line: string): boolean {
  if (!isCutMark(line)) return false;
  lines.total += 1;
  lines.ignored += 1;
  lines.cut = true;
  return true;
}

/** Episode が session の記録を全部読めているか —— 形式を読めない transcript と上限で切れた記録(ADR 0477 決定3)では、行動列を材料にしない。 */
export const readsWholeSession = ({ unrecognizedFormat, lines }: Pick<Episode, "unrecognizedFormat" | "lines">): boolean => !unrecognizedFormat && !lines.cut;

export interface Episode {
  /** 同一性キー — この session を開いた `worker_spawned` の event id。 */
  workerSpawnedEventId: number;
  taskId: string;
  actions: EpisodeAction[];
  markers: EpisodeMarker[];
  /** 版1: 当時の agent 定義(ADR 0001 の厳密な agent 版)。組み込みでは `definitionVersion` が本文の内容 hash(ADR 0270)。 */
  registryCommit: string | null;
  definitionVersion: string | null;
  /** 版2: この投影器の版。派生は作り直せるので、読み方が変われば版を上げる。 */
  extractorVersion: string;
  /** 版3: transcript を書いた CLI の版。Claude は init 行の観測値、Codex は `worker_spawned.cli_version`(ADR 0083 追記10)。 */
  cliVersion: string | null;
  /** session 単位の outcome のうち、exit の時点で確定しているもの。あとから
   *  届く事実(PR merge、異議、表示済み)は投影に焼かず読み出し時に結ぶ。 */
  exitCode: number | null;
  signal: string | null;
  /** session 単位の消費の正本への参照(`worker_exited.usage`)。行動行にも
   *  Episode にもトークンは写さない(ADR 0083 追記 2)。 */
  workerExitedEventId: number | null;
  lines: EpisodeLineStats;
  /** worker が見た skill の集合 —— Claude は init 行の `skills`(ADR 0325 決定2)、Codex は spawn 記録の `permitted`(ADR 0337 決定4)。 */
  skillsSeen: string[];
  skillCalls: SkillCall[];
  /** tool 呼び出し 0 件かつ未知行あり = この transcript は読めていない。
   *  session 単位で「無かったこと」にしないための fail-closed の印。 */
  unrecognizedFormat: boolean;
}

export interface ProjectEpisodeInput {
  transcriptLines: string[];
  /** Codex の session の Hook の台帳の行(ADR 0469 決定3)。無い台帳は undefined。Claude の投影は読まない。 */
  hookLedgerLines?: string[];
  events: EventRow[];
  workerSpawnedEventId: number;
  extractorVersion: string;
}

/** `task_notification.usage` を、3欄すべて数であるときだけ読む。欠けていれば
 *  「観測できなかった」= null で、0 とは区別する。 */
function readSubagentUsage(value: unknown): SubagentUsage | null {
  if (typeof value !== "object" || value === null) return null;
  const { total_tokens, tool_uses, duration_ms } = value as Record<string, unknown>;
  if (typeof total_tokens !== "number") return null;
  if (typeof tool_uses !== "number" || typeof duration_ms !== "number") return null;
  return { total_tokens, tool_uses, duration_ms };
}

/** 未知行を1つ数える。`type`、subtype があれば `type/subtype`、壊れた行は
 *  `unparseable`。 */
function countUnknown(lines: EpisodeLineStats, key: string): void {
  lines.unknown += 1;
  lines.unknownKinds[key] = (lines.unknownKinds[key] ?? 0) + 1;
}

/** 行の読み手が返すもの(ADR 0083 追記10)。session の窓・outcome・event id の結合は投影器が共有する。 */
interface LineReading {
  actions: EpisodeAction[];
  /** 構造マーカー(compaction / commit)。 */
  markers: EpisodeMarker[];
  /** tool 結果に写った event id → その `log_decision` / memory verb / `note` の行動の位置。 */
  loggedAt: Map<number, { position: number; transcriptRef: string }>;
  pulledAt: Map<number, { position: number; transcriptRef: string }>;
  wroteAt: Map<number, { position: number; transcriptRef: string }>;
  notedAt: Map<number, { position: number; transcriptRef: string }>;
  lines: EpisodeLineStats;
  cliVersion: string | null;
  skillsSeen: string[];
  skillCalls: SkillCall[];
  /** 行動が1つも読めず未知の行がある(`Episode.unrecognizedFormat`)。Codex は stdout の行だけで決める(ADR 0469 決定3)。 */
  unrecognizedFormat: boolean;
}

const emptyReading = (): LineReading => ({
  actions: [],
  markers: [],
  loggedAt: new Map(),
  pulledAt: new Map(),
  wroteAt: new Map(),
  notedAt: new Map(),
  lines: { total: 0, interpreted: 0, ignored: 0, unknown: 0, unknownKinds: {} },
  cliVersion: null,
  skillsSeen: [],
  skillCalls: [],
  unrecognizedFormat: false,
});

/** 行動の応答に写った盤面発行の event id を、その行動の位置に結ぶ。tool 名で絞るのは、他の verb の応答に
 *  `event_id` が生えたときに黙って decision / memory として結ばれないようにするため。 */
function bindEventId(reading: LineReading, action: EpisodeAction, content: unknown, transcriptRef: string): void {
  const boundAt = /__log_decision$/.test(action.tool)
    ? reading.loggedAt
    : PULL_TOOL.test(action.tool)
      ? reading.pulledAt
      : WRITE_TOOL.test(action.tool)
        ? reading.wroteAt
        : /__note$/.test(action.tool)
          ? reading.notedAt
          : null;
  const eventId = boundAt && readEventId(content);
  if (boundAt && eventId !== null) boundAt.set(eventId, { position: action.index, transcriptRef });
}

/** Claude Code の stream-json の行の読み手。 */
function readClaudeLines(transcriptLines: string[]): LineReading {
  const reading = emptyReading();
  const { actions, markers, lines } = reading;
  const byToolUseId = new Map<string, EpisodeAction>();
  // skill の本文の組(ADR 0325 決定3): commandName を持つ `Skill` の結果の行の直後の合成 user 行だけ —— 並べて呼んでも結果と本文は
  // 交互に来る(固定版 2.1.286 の実測)。直後に来なければその呼び出しの本文は無い
  let awaitingBody: string | null = null;
  const bodies = new Map<string, string>();

  for (const line of transcriptLines) {
    // 行の切れ目そのもの(末尾改行が生む空文字を含む)は行ではない
    if (!line.trim() || countCutMark(lines, line)) continue;
    lines.total += 1;
    const resultBefore = awaitingBody;
    awaitingBody = null;
    const parsed = parseStreamLine(line);
    if (parsed === null) {
      countUnknown(lines, "unparseable");
      continue;
    }
    const type = String(parsed.type);
    const subtype = parsed.subtype == null ? null : String(parsed.subtype);
    // system 行だけ subtype で分かれる(result の subtype は結末の種別であって
    // 行の形ではない)。3値のどれでもない = 未知。
    const [interpreted, ignored] =
      type === "system"
        ? [INTERPRETED_SYSTEM_SUBTYPES.has(subtype ?? ""), IGNORED_SYSTEM_SUBTYPES.has(subtype ?? "")]
        : [INTERPRETED_TYPES.has(type), IGNORED_TYPES.has(type)];
    if (ignored) {
      lines.ignored += 1;
      continue;
    }
    if (!interpreted) {
      // 未知の行は数えて残す — fail-closed は行単位で、session 単位で
      // 「無かったこと」にはしない(issue #356 完了基準5)
      countUnknown(lines, subtype === null ? type : `${type}/${subtype}`);
      continue;
    }
    lines.interpreted += 1;

    const uuid = typeof parsed.uuid === "string" ? parsed.uuid : "";
    reading.cliVersion = readInitVersion(parsed) ?? reading.cliVersion;
    reading.skillsSeen = readInitField(parsed, "skills") ?? reading.skillsSeen;
    if (parsed.isSynthetic === true && resultBefore !== null) bodies.set(resultBefore, uuid);
    const structural = subtype === null ? undefined : STRUCTURAL_MARKER_SUBTYPE[subtype];
    if (type === "system" && structural) {
      markers.push({
        kind: structural,
        position: actions.length,
        eventId: null,
        missingReason: null,
        transcriptRef: uuid,
      });
      continue;
    }
    if (type === "system" && subtype === "task_notification") {
      const action = byToolUseId.get(String(parsed.tool_use_id));
      if (action) action.subagentUsage = readSubagentUsage(parsed.usage);
      continue;
    }
    const content = (parsed.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const {
        type: blockType,
        name,
        id,
        input: toolInput,
        tool_use_id,
        is_error,
      } = block as Record<string, unknown>;
      if (blockType === "tool_use" && typeof name === "string" && typeof id === "string") {
        const action: EpisodeAction = {
          index: actions.length,
          tool: name,
          args: readArgs(name, toolInput),
          failed: false,
          transcriptRef: uuid,
          toolUseId: id,
          subagent: parsed.parent_tool_use_id != null,
          subagentUsage: null,
        };
        actions.push(action);
        byToolUseId.set(id, action);
      }
      if (blockType === "tool_result" && typeof tool_use_id === "string") {
        const action = byToolUseId.get(tool_use_id);
        if (!action) continue;
        action.failed = is_error === true;
        if (typeof (parsed.tool_use_result as { commandName?: unknown } | undefined)?.commandName === "string") awaitingBody = tool_use_id;
        bindEventId(reading, action, (block as Record<string, unknown>).content, uuid);
      }
    }
  }
  reading.skillCalls = actions.flatMap(({ tool, args, failed, index, toolUseId, subagent }) =>
    tool === "Skill" && !failed && args !== null ? [{ position: index, name: args, transcriptRef: bodies.get(toolUseId) ?? null, subagent }] : [],
  );
  reading.unrecognizedFormat = actions.length === 0 && lines.unknown > 0;
  return reading;
}

/** Hook の台帳の呼び出し1つ —— `tool_use_id` でまとめた Pre と Post(Post の無い呼び出しもある、ADR 0469 決定1)。`shape` は stdout に出るときの形、
 *  `line` は最初の行の番号(1始まり)。 */
interface HookCall {
  shape: StreamShape;
  command: string;
  cwd: string;
  toolUseId: string;
  line: number;
}

/** 台帳の呼び出しのうち stdout に対応の無いものを、台帳の順で直前に stdout と対応した呼び出しの item id ごとに並べる(ADR 0469 決定3)。その前に
 *  対応が無ければ鍵は null(行動列の先頭)。照合はすべての呼び出しに同じ1つ(`HOOK_LEDGER_TOOLS` の形)で、stdout の item ごとに、前の item に
 *  結んだ呼び出しより後ろで最初の同じ呼び出しに結ぶ —— 失敗 → 直し → やり直しで、やり直しの item が落ちた1回目を取らない。後ろに無ければ前の
 *  呼び出しにも結ぶ(yield された長いコマンドは stdout で後ろに出る)。台帳の行は投影の行として3値に数える: 子の thread の行(`agent_id` の key を
 *  持つ、決定6)は既知として捨て、読めない行は飛ばさず未知に置く。 */
function droppedCalls(transcriptLines: string[], ledgerLines: string[], lines: EpisodeLineStats): Map<string | null, HookCall[]> {
  const calls: HookCall[] = [];
  const seen = new Set<string>();
  ledgerLines.forEach((text, index) => {
    if (!text.trim() || countCutMark(lines, text)) return;
    lines.total += 1;
    const row = parseStreamLine(text);
    if (row !== null && "agent_id" in row) {
      lines.ignored += 1;
      return;
    }
    const command = (row?.tool_input as { command?: unknown } | undefined)?.command;
    const { hook_event_name: event, tool_name: tool, tool_use_id: toolUseId, cwd } = row ?? {};
    if (
      (event !== "PreToolUse" && event !== "PostToolUse") ||
      typeof tool !== "string" || !Object.hasOwn(HOOK_LEDGER_TOOLS, tool) ||
      typeof toolUseId !== "string" || typeof command !== "string" || typeof cwd !== "string"
    ) {
      countUnknown(lines, "hooks/unreadable");
      return;
    }
    lines.interpreted += 1;
    if (seen.has(toolUseId)) return;
    seen.add(toolUseId);
    calls.push({ shape: HOOK_LEDGER_TOOLS[tool]!(command), command, cwd, toolUseId, line: index + 1 });
  });
  const boundTo = new Map<number, string>();
  let next = 0;
  for (const line of transcriptLines) {
    const parsed = parseStreamLine(line);
    const item = parsed?.type === "item.completed" && typeof parsed.item === "object" && parsed.item !== null ? (parsed.item as Record<string, unknown>) : null;
    if (!item) continue;
    const fits = (call: HookCall, index: number) => !boundTo.has(index) && call.shape.item === item.type && call.shape.same(item, call.command, call.cwd);
    let index = calls.findIndex((call, at) => at >= next && fits(call, at));
    if (index < 0) index = calls.findIndex(fits);
    if (index < 0) continue;
    boundTo.set(index, String(item.id));
    next = index + 1;
  }
  const dropped = new Map<string | null, HookCall[]>();
  let after: string | null = null;
  calls.forEach((call, index) => {
    const id = boundTo.get(index);
    if (id !== undefined) after = id;
    else dropped.set(after, [...(dropped.get(after) ?? []), call]);
  });
  return dropped;
}

/** `codex exec --json` の stdout の行の読み手(ADR 0083 追記10)。行動行は stdout を正とし、stdout が item ごと落とす呼び出し
 *  (sandbox の拒否と判定した Bash、拒まれた apply_patch)だけを Hook の台帳から足す(ADR 0469 決定3)。構造マーカーは持たない —— compaction は stdout に
 *  出ず、commit の専用 item は無い。subagent の中の行動は親 stdout に出ず、台帳の子の行も足さないので
 *  `subagent` は常に false(ADR 0469 決定6)。CLI の版は stdout に無く、`worker_spawned` の固定版の値を刻む。 */
function readCodexLines(transcriptLines: string[], hookLedgerLines: string[], spawned: Extract<EventPayload, { kind: "worker_spawned" }>): LineReading {
  // ADR 0337 決定4: init 行相当は無いので、見た集合は spawn 記録の許可(同じ spawn 設定を当てた観測で確かめた集合)
  const reading = { ...emptyReading(), cliVersion: spawned.cli_version, skillsSeen: spawned.skills.permitted };
  const { actions, lines } = reading;
  const paths = Object.entries(spawned.skills.paths ?? {});
  // ADR 0469 決定3: 台帳から足す行は stdout の行と同じ列に、読みながら置く —— 後の行の位置(マーカー・従った skill)が足した行を数える
  const dropped = droppedCalls(transcriptLines, hookLedgerLines, lines);
  // 読めていない印は stdout だけで決める —— 台帳の行と足した行は stdout が読めたかを語らない
  const ledgerUnknown = lines.unknown;
  let added = 0;
  const pushDropped = (after: string | null) => {
    for (const call of dropped.get(after) ?? []) {
      added += 1;
      actions.push({
        index: actions.length,
        tool: call.shape.item,
        args: call.command,
        // ADR 0469 決定4: exit code は hook に届かないが、stdout に無い呼び出しは失敗か終わりを観測していない
        failed: true,
        transcriptRef: `hooks:${call.line}`,
        toolUseId: call.toolUseId,
        subagent: false,
        subagentUsage: null,
      });
    }
    dropped.delete(after);
  };
  pushDropped(null);
  for (const line of transcriptLines) {
    if (!line.trim() || countCutMark(lines, line)) continue;
    lines.total += 1;
    const parsed = parseStreamLine(line);
    if (parsed === null) {
      countUnknown(lines, "unparseable");
      continue;
    }
    const type = String(parsed.type);
    const item = typeof parsed.item === "object" && parsed.item !== null ? (parsed.item as Record<string, unknown>) : null;
    const itemType = item ? String(item.type) : null;
    if (CODEX_IGNORED_TYPES.has(type) || (type === "item.completed" && CODEX_IGNORED_ITEMS.has(itemType ?? ""))) {
      lines.ignored += 1;
      continue;
    }
    if (type !== "item.completed" || !item || !CODEX_ACTION_ITEMS.has(itemType ?? "")) {
      countUnknown(lines, itemType === null ? type : `${type}/${itemType}`);
      continue;
    }
    lines.interpreted += 1;
    const tool =
      itemType === "mcp_tool_call"
        ? `mcp__${String(item.server)}__${String(item.tool)}`
        : itemType === "collab_tool_call"
          ? String(item.tool)
          : itemType!;
    const id = String(item.id);
    const action: EpisodeAction = {
      index: actions.length,
      tool,
      args: readArgs(tool, item),
      failed: item.status === "failed",
      transcriptRef: id,
      toolUseId: id,
      subagent: false,
      subagentUsage: null,
    };
    actions.push(action);
    pushDropped(id);
    bindEventId(reading, action, (item.result as { content?: unknown } | null)?.content, id);
    // ADR 0337 決定4: 従った skill は許した path を command に含む完了・exit 0 の command_execution —— 結ぶ鍵は記録の path だけ。
    // 記録は Codex が列挙した絶対 path の綴りで、worker は prompt のその綴りのまま読む(#2689 の実測)ので workspace 相対の綴りは照合しない
    // (相対の綴りは checkout の実体の path を要るが、投影の入力の記録はそれを持たない)
    if (itemType === "command_execution" && item.status === "completed" && item.exit_code === 0 && typeof item.command === "string") {
      const command = item.command;
      for (const [name, path] of paths) {
        if (command.includes(path)) reading.skillCalls.push({ position: action.index, name, transcriptRef: id, subagent: false });
      }
    }
  }
  reading.unrecognizedFormat = actions.length === added && lines.unknown > ledgerUnknown;
  return reading;
}

/** 純関数。DB もファイルシステムも触らない。フィクスチャ2本から Episode を
 *  組めることが受け入れの中心(issue #356)。行の読み手は `worker_spawned.harness` で選ぶ(ADR 0083 追記10)
 *  —— transcript の形からも Provider からも推測しない。 */
export function projectEpisode(input: ProjectEpisodeInput): Episode {
  const spawned = input.events.find((e) => e.id === input.workerSpawnedEventId);
  if (!spawned || spawned.payload.kind !== "worker_spawned" || spawned.task_id === null) {
    throw new Error(`no worker_spawned event ${input.workerSpawnedEventId}`);
  }
  const { actions, markers, loggedAt, pulledAt, wroteAt, notedAt, lines, cliVersion, skillsSeen, skillCalls, unrecognizedFormat } =
    spawned.payload.harness === "codex"
      ? readCodexLines(input.transcriptLines, input.hookLedgerLines ?? [], spawned.payload)
      : readClaudeLines(input.transcriptLines);

  // anchor が spawn 自身なら sessionOf はその session を返す(窓の外になりえない)
  const { exited, inSession } = sessionOf(input.events, spawned)!;
  const exitPayload = exited?.payload.kind === "worker_exited" ? exited.payload : null;
  const notes = boundMarkers("note", input.events, inSession, notedAt, lines.cut);
  markers.push(
    ...boundMarkers("decision", input.events.filter((e) => !recordDatedByNotes(e)), inSession, loggedAt, lines.cut),
    ...recordMarkers(input.events, inSession, notes, actions.length, lines.cut),
    ...notes,
    ...boundMarkers("memory", input.events, inSession, pulledAt, lines.cut),
    ...boundMarkers("memory_write", input.events, inSession, wroteAt, lines.cut),
  );
  // 位置順。結べなかった decision(position null)は末尾に残る — 消さないことが
  // 「空 = 何もしなかった」との区別そのもの。
  markers.sort(
    (a, b) => (a.position ?? Number.POSITIVE_INFINITY) - (b.position ?? Number.POSITIVE_INFINITY),
  );
  return {
    workerSpawnedEventId: input.workerSpawnedEventId,
    taskId: spawned.task_id,
    actions,
    markers,
    registryCommit: spawned.payload.registry_commit,
    definitionVersion: spawned.payload.definition_version,
    extractorVersion: input.extractorVersion,
    cliVersion,
    exitCode: exitPayload?.exit_code ?? null,
    signal: exitPayload?.signal ?? null,
    workerExitedEventId: exited?.id ?? null,
    lines,
    skillsSeen,
    skillCalls,
    unrecognizedFormat,
  };
}

/** 作業記録の決定・指摘・指摘への答えの位置(ADR 0551 帰結): 指すこの session のメモのうち一番遅いものの位置、無ければ行動列の終わり(session 全体が「前」)。
 *  記録は session を終える呼び出しがまとめて書くので、その呼び出しの位置は決めた時点を言わない。時点の規則は `decidedAt` の1つ。 */
function recordMarkers(events: EventRow[], inSession: (e: EventRow) => boolean, notes: readonly EpisodeMarker[], end: number, cut: boolean | undefined): EpisodeMarker[] {
  return events
    .filter((e) => recordDatedByNotes(e) && isWorkerEvent(e) && inSession(e))
    .map((e) => {
      const at = notes.find((note) => note.eventId === decidedAt(e, events, inSession));
      // 切れた記録では、行動列の終わりは session の終わりでない
      return { kind: "decision", eventId: e.id, position: at ? at.position : cut ? null : end, missingReason: at?.missingReason ?? null, transcriptRef: at?.transcriptRef ?? null };
    });
}

/** この session の `decision_logged`(decision)/ `memory_pulled`(memory)などを、盤面が
 *  発行した event id の**完全一致**で行動列に結ぶ(ADR 0083 追記 2 — ヒューリスティック
 *  結合は作らない)。出現順や文言では結ばない: フィクスチャの events 6 と 7 は文言が
 *  完全に同一である。 */
function boundMarkers(
  kind: "decision" | "memory" | "memory_write" | "note",
  events: EventRow[],
  inSession: (e: EventRow) => boolean,
  boundAt: Map<number, { position: number; transcriptRef: string }>,
  /** 切れた先に結ぶ行があったかもしれないので、欠けの理由を言わない(`lines.cut` が言う)。 */
  cut: boolean | undefined,
): EpisodeMarker[] {
  const eventKind = ({ decision: "decision_logged", memory: "memory_pulled", memory_write: "memory_written", note: "note_written" } as const)[kind];
  return events
    .filter((e) => e.kind === eventKind && isWorkerEvent(e) && inSession(e))
    .map((e) => {
      const hit = boundAt.get(e.id);
      return {
        kind,
        position: hit?.position ?? null,
        eventId: e.id,
        missingReason: hit || cut ? null : boundAt.size === 0 ? "no_event_id" : "unmatched",
        transcriptRef: hit?.transcriptRef ?? null,
      };
    });
}

/** `log_decision` / memory verb / `note` の tool_result に写った盤面発行の event id(スライス A /
 *  #384、spec #586 D)。応答は text ブロックの中の JSON 文字列という二重の包みで届くので、
 *  そこまで剥がす。 */
function readEventId(content: unknown): number | null {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const { type, text } = block as Record<string, unknown>;
    if (type !== "text" || typeof text !== "string") continue;
    try {
      const body = JSON.parse(text) as { event_id?: unknown };
      if (typeof body.event_id === "number") return body.event_id;
    } catch {
      // 応答が JSON でない = 結合キーは写っていない
    }
  }
  return null;
}

/** memory マーカーに結ぶ tool = `memory_pulled` を書く verb すべて(MCP の tool 名は verb 名)。verb を足すと
 *  `satisfies` がここへの追加を型で強いる。 */
const PULL_VERBS = {
  browse_memory: true,
  search_memory: true,
  search_memory_entries: true,
  read_memory: true,
  read_memory_entries: true,
  list_memory_candidates: true,
  list_memory_entries: true,
  list_memory_proposals: true,
  list_precedents: true,
  list_memory_branches: true,
} satisfies Record<Extract<EventPayload, { kind: "memory_pulled" }>["verb"], true>;
const PULL_TOOL = new RegExp(`__(${Object.keys(PULL_VERBS).join("|")})$`);

/** memory_write マーカーに結ぶ tool = 記憶の verb のうち pull でないもの(worker・RCA・meta-review・修理 task の直接適用、ADR 0252)。
 *  書き込みの記録を返さない verb(提案)は event_id を写さないので結ばれない。 */
const WRITE_TOOL = new RegExp(
  `__(${[...WORKER_MEMORY_VERBS, ...MEMORY_META_REVIEW_VERBS, ...MEMORY_REPAIR_VERBS, "propose_from_material"].filter((verb) => !(verb in PULL_VERBS)).join("|")})$`,
);

/** 投影器の版(ADR 0083 追記 2 決定7)。読み方を変えたらここを上げる — 派生表は
 *  記録から何度でも作り直せるので、古い版の Episode を消す必要はない。 */
export const EXTRACTOR_VERSION = "14";

/** 投影待ちの session(issue #2570): transcript を開いた時点から、その投影が決着する(行を書いた・書かなかった・throw した)まで立つ印。
 *  停止の帰責の門はこの間開かない。開いた書き込みストリームはこのプロセスにしか無いので in-memory —— 再起動で消えてよい。
 *  鍵は盤面(db)ごとの spawn の event id —— 1 process に盤面が複数立つテストで event id が重ならないように。 */
const pendingProjections = new WeakMap<Db, Set<number>>();

/** `WorkerSessions` が transcript を開いた直後に立てる。 */
export function markProjectionPending(db: Db, workerSpawnedEventId: number): void {
  let pending = pendingProjections.get(db);
  if (!pending) pendingProjections.set(db, (pending = new Set()));
  pending.add(workerSpawnedEventId);
}

export function projectionPending(db: Db, workerSpawnedEventId: number): boolean {
  return pendingProjections.get(db)?.has(workerSpawnedEventId) ?? false;
}

/** worker session の終了処理(`WorkerSessions`)から呼ぶ(issue #356 / ADR 0083 追記10)。呼ぶのは **worker_exited を書いたあと**
 *  —— でなければ exit / usage 参照が投影に入らない。投影は transcript の**書き込みストリームが閉じたあと** ——
 *  stdout は pipe なので読み切り(child の "close")の時点でもファイルが flush 済みとは限らない。
 *  ADR 0344 決定1: close の後も投影を session の束の手として runner に渡し、失敗した手と残りを持つ。 */
export function projectWhenTranscriptCloses(
  db: Db,
  stream: { readonly closed: boolean; once(event: "close", listener: () => void): unknown },
  opts: { workerSpawnedEventId: number; transcriptPath: string; taskId: string },
  execute: (project: () => void) => unknown,
): unknown {
  const project = () => {
    try {
      projectAndPersist(db, opts);
    } finally {
      pendingProjections.get(db)?.delete(opts.workerSpawnedEventId);
    }
  };
  if (stream.closed) return execute(project);
  stream.once("close", () => { execute(project); });
}

/** 1つの worker session を投影して派生表に書く。同じ session を同じ投影器の版で
 *  二度書くことはない(`UNIQUE (worker_spawned_event_id, extractor_version)`)—
 *  戻り値は書いた episode の id、既にあるか投影できなかったときは null。 */
export function projectAndPersist(
  db: Db,
  opts: { workerSpawnedEventId: number; transcriptPath: string },
): number | null {
  const spawned = getEvent(db, opts.workerSpawnedEventId);
  if (!spawned || spawned.payload.kind !== "worker_spawned" || spawned.task_id === null) return null;
  // 投影器の入力は既存の task 単位の read API そのまま(issue #356 の「events 側の read API を新設しない」)
  const events = listEvents(db, spawned.task_id);
  // process を1つも持たなかった session には Episode が無い(ADR 0316 決定4 / #2633)—— 明示の backfill がここで止まる(起動時の復旧は呼ぶ前に飛ばす)
  if (sessionWindow(events, spawned).neverRan) return null;
  const transcript = readRecordFile(opts.transcriptPath);
  if (transcript === null) throw new Error(`there is no transcript at ${opts.transcriptPath}`);
  const episode = projectEpisode({
    transcriptLines: transcript.split("\n"),
    // ADR 0469 決定2: 台帳は transcript の隣(transcript の置き場はどの呼び手も記録の dir の `<task>.<event id>.stream.jsonl`)
    hookLedgerLines: new TranscriptStore(dirname(opts.transcriptPath)).readHookLedger(spawned.task_id, spawned.id) ?? undefined,
    events,
    workerSpawnedEventId: opts.workerSpawnedEventId,
    extractorVersion: EXTRACTOR_VERSION,
  });
  const workspace = (
    db.prepare("SELECT workspace FROM tasks WHERE id = ?").get(spawned.task_id) as
      | { workspace: string | null }
      | undefined
  )?.workspace;
  // episode 行だけが入って行動行が入らない状態になると、冪等キーだけ埋まって
  // 投影のやり直しが永久に塞がれる — 表は1つのトランザクションで書く
  return db.transaction(() => {
    const { changes, lastInsertRowid } = db
      .prepare(
        `INSERT INTO episodes (worker_spawned_event_id, extractor_version, task_id, workspace, agent,
           registry_commit, definition_version, cli_version,
           exit_code, signal, worker_exited_event_id, lines, unrecognized_format, skills_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (worker_spawned_event_id, extractor_version) DO NOTHING`,
      )
      .run(
        episode.workerSpawnedEventId,
        EXTRACTOR_VERSION,
        episode.taskId,
        workspace ?? null,
        spawned.actor_id,
        episode.registryCommit,
        episode.definitionVersion,
        episode.cliVersion,
        episode.exitCode,
        episode.signal,
        episode.workerExitedEventId,
        JSON.stringify(episode.lines),
        Number(episode.unrecognizedFormat),
        JSON.stringify(episode.skillsSeen),
      );
    if (changes === 0) return null;
    const episodeId = Number(lastInsertRowid);
    const insertAction = db.prepare(
      `INSERT INTO episode_actions (episode_id, idx, tool, args, failed, transcript_ref, tool_use_id,
         subagent, subagent_usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const a of episode.actions) {
      insertAction.run(
        episodeId,
        a.index,
        a.tool,
        a.args,
        Number(a.failed),
        a.transcriptRef,
        a.toolUseId,
        Number(a.subagent),
        a.subagentUsage ? JSON.stringify(a.subagentUsage) : null,
      );
    }
    const insertMarker = db.prepare(
      `INSERT INTO episode_markers (episode_id, seq, kind, position, event_id, missing_reason, transcript_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    episode.markers.forEach((m, seq) => {
      insertMarker.run(episodeId, seq, m.kind, m.position, m.eventId, m.missingReason, m.transcriptRef);
    });
    const insertSkillCall = db.prepare(
      "INSERT INTO episode_skill_calls (episode_id, seq, position, name, transcript_ref, subagent) VALUES (?, ?, ?, ?, ?, ?)",
    );
    episode.skillCalls.forEach((c, seq) => {
      insertSkillCall.run(episodeId, seq, c.position, c.name, c.transcriptRef, Number(c.subagent));
    });
    return episodeId;
  })();
}

/** D より前に位置を持つ memory マーカーが指す pull(spec #586 D)。D がこの Episode で位置を
 *  持たなければ null。 */
function pullsBefore(
  episode: Pick<Episode, "markers">,
  events: readonly EventRow[],
  decisionEventId: number,
) {
  // 判断の行は decision か記憶の書き込み(ADR 0252 決定5)
  const decision = episode.markers.find((m) => (m.kind === "decision" || m.kind === "memory_write") && m.eventId === decisionEventId);
  if (decision?.position == null) return null;
  const pulls = new Set(
    episode.markers
      .filter((m) => m.kind === "memory" && m.position !== null && m.position < decision.position!)
      .map((m) => m.eventId),
  );
  return events.flatMap((e) => (e.payload.kind === "memory_pulled" && pulls.has(e.id) ? [e.payload] : []));
}

/** 判事と self RCA に渡す、従った skill の行1つ(ADR 0325 決定3)。`position` が null = 異議された行を行動列に置けず、呼び出しを全部渡した印。
 *  `tool` / `args` は出所の行動で、行動列の欄と同じ(ADR 0340 決定2)。`text` はその呼び出しで worker に届いた文で、skill の文面との一致は
 *  主張しない(ADR 0340 決定1)—— Claude では harness が渡した文(`Base directory` の見出しを除く —— path はベンダーの綴り)、Codex では
 *  その行の `aggregated_output`(ADR 0337 決定4)で、transcript に無ければ null。 */
export interface FollowedSkill extends Pick<EpisodeAction, "tool" | "args"> {
  name: string;
  position: number | null;
  text: string | null;
}

/** `spawned` の session を transcript の書かれたところまで読んでその場で投影する(ADR 0325 決定5)。記録が読めなければ null。 */
// shortcut: 異議された行ごと・self RCA の spawn ごとに transcript 全体を読んで投影し直し、skillsFollowed が本文のためにもう1度 parse する。
// 長い transcript で commit が重くなったら、session ごとに1回の投影を呼び手で共有する
export function projectSession(recordDir: string | undefined, events: EventRow[], spawned: EventRow): { episode: Episode; lines: string[] } | null {
  const store = recordDir === undefined ? null : new TranscriptStore(recordDir);
  const lines = store?.readStream(spawned.task_id!, spawned.id);
  if (!store || !lines) return null;
  const hookLedgerLines = store.readHookLedger(spawned.task_id!, spawned.id) ?? undefined;
  return { episode: projectEpisode({ transcriptLines: lines, hookLedgerLines, events, workerSpawnedEventId: spawned.id, extractorVersion: EXTRACTOR_VERSION }), lines };
}

/** `anchor` の行より前に従った skill(ADR 0325 決定3、`memory_read` と同じ線): 判断の行と指摘は decision、記憶の書き込みの行は memory_write の
 *  マーカーで切り、完了の行と停止は session の全部。マーカーの位置が置けない行は全部を position null で返す。届いた文は `lines` から読む。 */
export function skillsFollowed(episode: Pick<Episode, "actions" | "skillCalls" | "markers">, lines: string[] | null, anchor: Pick<EventRow, "id" | "kind">): FollowedSkill[] {
  const all = anchor.kind === "completion_reported" || anchor.kind === "session_stopped_by_human";
  // 判断の行の decision / 記憶の書き込みの行の memory_write マーカーは、その行の event id で引ける(他の種別の行はマーカーを持たない)
  const cut = all ? Number.POSITIVE_INFINITY : episode.markers.find((m) => m.eventId === anchor.id)?.position ?? null;
  const texts = new Map<string, string>();
  for (const line of lines ?? []) {
    const parsed = parseStreamLine(line);
    const text = (parsed?.message as { content?: Array<{ text?: unknown }> } | undefined)?.content?.[0]?.text;
    if (parsed?.isSynthetic === true && typeof parsed.uuid === "string" && typeof text === "string") texts.set(parsed.uuid, text.replace(/^Base directory for this skill: [^\n]*\n\n/, ""));
    // ADR 0340 決定1: Codex の届いた文はその行の出力
    const item = parsed?.type === "item.completed" ? (parsed.item as { type?: unknown; id?: unknown; aggregated_output?: unknown } | undefined) : undefined;
    if (item?.type === "command_execution" && typeof item.id === "string" && typeof item.aggregated_output === "string") texts.set(item.id, item.aggregated_output);
  }
  return episode.skillCalls
    .filter((c) => cut === null || c.position < cut)
    .map((c) => {
      // ADR 0340 決定2: 出所は読み手向けの position が null でも、呼び出しの内部の位置で引ける
      const { tool, args } = episode.actions[c.position]!;
      return { name: c.name, position: cut === null ? null : c.position, tool, args, text: (c.transcriptRef && texts.get(c.transcriptRef)) ?? null };
    });
}

const sortedIds = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);

/** 「decision D より前に読んだ記憶」= read(spec #586 D / ADR 0083 決定10・追記6): D より前の pull のうち readPulls が read と
 *  数える id(昇順)。注入や browse / search で見ただけの id は含まない(それは seen)。自己申告の列は持たない。D がこの
 *  Episode で位置を持たなければ null(「何も読まなかった」と混ぜない)。 */
export function entriesReadBefore(
  episode: Pick<Episode, "markers" | "workerSpawnedEventId">,
  events: readonly EventRow[],
  decisionEventId: number,
): number[] | null {
  const pulls = pullsBefore(episode, events, decisionEventId);
  if (pulls === null) return null;
  return sortedIds(readPulls(events, episode.workerSpawnedEventId, pulls));
}

/** read の数え方の正本(帰責の入力と Precedent が共有): `read_memory` が返した id と、`read_memory_entries` が返した id のうち
 *  その session(worker_spawned の event id)の memory_injected —— meta-review では指針の節 —— に載っていたもの(ADR 0279 決定2)。
 *  材料の節・一覧・検索の id は seen にとどまる。 */
export function readPulls(
  events: readonly EventRow[],
  workerSpawnedEventId: number,
  pulls: ReadonlyArray<Extract<EventPayload, { kind: "memory_pulled" }>>,
): number[] {
  const injected = new Set(
    events.flatMap(({ payload: p }) => (p.kind === "memory_injected" && p.worker_spawned_event_id === workerSpawnedEventId ? p.entries.map((e) => e.id) : [])),
  );
  return pulls.flatMap((p) =>
    p.verb === "read_memory" ? p.returned_ids : p.verb === "read_memory_entries" ? p.returned_ids.filter((id) => injected.has(id)) : [],
  );
}

type MemoryMaterial = Extract<EventPayload, { kind: "meta_review_material_injected"; subject: "memory" }>;
type MaterialPart = { [K in keyof MemoryMaterial]: MemoryMaterial[K] extends unknown[] ? K : never }[keyof MemoryMaterial];
/** 材料の節(主題 memory)の部分ごとに、seen に数えるエントリの id。部分を足すと `satisfies` がここでの判断を型で強いる。 */
const MATERIAL_ENTRY_IDS = {
  changed_memory_entry_ids: (m) => m.changed_memory_entry_ids,
  candidates: (m) => m.candidates,
  precedents: () => [],
  precedent_memory_entry_ids: (m) => m.precedent_memory_entry_ids,
  // 停止の行はエントリの id を直に持たない —— wrong_memory_entries は Items を経て数える(ADR 0312 決定7)
  stop_attributed_event_ids: () => [],
  proposals: () => [],
  proposal_memory_entry_ids: (m) => m.proposal_memory_entry_ids,
  branch_definition_ids: (m) => m.branch_definition_ids,
  // 項目は verb の鍵の列で、id を持つのはエントリの項目だけ(枝の項目は持たない)
  items: (m) => m.items.flatMap((item) => ("memory_entry" in item ? [item.memory_entry] : [])),
} satisfies Record<MaterialPart, (material: MemoryMaterial) => readonly number[]>;

/** 「decision D より前に見た記憶」= seen(ADR 0083 追記6、seen ⊇ read): この session の spawn 注入
 *  (`memory_injected` と `meta_review_material_injected` のエントリ —— 主題 memory は停止の帰責を除く部分と項目のうちエントリの項目、主題 routing は異議つき判断の部分 ——
 *  worker_spawned の event id で結ぶ)の id と、D より前の全 verb の pull が返した id の和集合(昇順)。
 *  D がこの Episode で位置を持たなければ null。 */
export function entriesSeenBefore(
  episode: Pick<Episode, "markers" | "workerSpawnedEventId">,
  events: readonly EventRow[],
  decisionEventId: number,
): number[] | null {
  const pulls = pullsBefore(episode, events, decisionEventId);
  if (pulls === null) return null;
  const spawned = episode.workerSpawnedEventId;
  const injected = events.flatMap(({ payload: p }) =>
    p.kind === "memory_injected" && p.worker_spawned_event_id === spawned
      ? p.entries.map((entry) => entry.id)
      : p.kind === "meta_review_material_injected" && p.worker_spawned_event_id === spawned
        ? p.subject === "memory"
          ? Object.values(MATERIAL_ENTRY_IDS).flatMap((ids) => ids(p))
          : p.precedent_memory_entry_ids
        : [],
  );
  return sortedIds([...injected, ...pulls.flatMap((p) => p.returned_ids)]);
}

/** 読み出し時に結ぶ outcome を持つマーカー。表示済み・異議は投影のあとに届く
 *  ので派生表には焼かない(ADR 0083 決定7: 正の信号は「表示済み・異議なし」から
 *  機械導出する — 分母は Displayed)。 */
type DecisionOutcome = Pick<StoredMarker, "displayed" | "objections" | "cause" | "wrong_memory_entries">;

export interface StoredMarker extends EpisodeMarker {
  displayed: boolean;
  objections: string[];
  cause: Cause | null;
  /** 今の判定(最後の異議群の判定、ADR 0170)が `memory` のとき名指された entry の id 列(ADR 0166 決定5)。他は null。 */
  wrong_memory_entries: number[] | null;
}

export interface StoredEpisode extends Omit<Episode, "markers"> {
  workspace: string | null;
  agent: string;
  markers: StoredMarker[];
  /** 盤面が merge した / merge 済みと観測した PR(ADR 0079 決定4)。投影のあとに
   *  届く事実なので読み出し時に結ぶ。 */
  prMerged: number | null;
}

/** Precedent の内部読み口(issue #356 完了基準4)— (workspace, agent) で Episode を
 *  時系列に返す。「ある decision までの行動」は保存時の決定ではなく、マーカーの
 *  `position` で `actions` を切る読み出し時のスライスである(ADR 0083 追記)。 */
export function listEpisodes(
  db: Db,
  /** `workerSpawnedEventId` は1 session(worker_spawned の event id)の Episode だけ(停止の帰責の行動列、ADR 0310 決定2)。 */
  filter: { workspace?: string; agent?: string; workerSpawnedEventId?: number },
): StoredEpisode[] {
  // 版で絞るのは、同じ session を新しい投影器で読み直したときに古い Episode が
  // 二重に返らないため。読む版は常に今の投影器の版(古い版の行は残ってよい)。
  const where: string[] = ["extractor_version = ?"];
  const params: unknown[] = [EXTRACTOR_VERSION];
  if (filter.workspace !== undefined) {
    where.push("workspace = ?");
    params.push(filter.workspace);
  }
  if (filter.agent !== undefined) {
    where.push("agent = ?");
    params.push(filter.agent);
  }
  if (filter.workerSpawnedEventId !== undefined) {
    where.push("worker_spawned_event_id = ?");
    params.push(filter.workerSpawnedEventId);
  }
  // 時系列 = session を開いた worker_spawned の event id 順(events は append-only)
  const rows = db
    .prepare(
      `SELECT * FROM episodes WHERE ${where.join(" AND ")} ORDER BY worker_spawned_event_id`,
    )
    .all(...params) as EpisodeRow[];
  if (rows.length === 0) return [];

  const actionRows = db
    .prepare(
      `SELECT * FROM episode_actions WHERE episode_id IN (${rows.map(() => "?").join(", ")}) ORDER BY episode_id, idx`,
    )
    .all(...rows.map((r) => r.id)) as ActionRow[];
  const markerRows = db
    .prepare(
      `SELECT * FROM episode_markers WHERE episode_id IN (${rows.map(() => "?").join(", ")}) ORDER BY episode_id, seq`,
    )
    .all(...rows.map((r) => r.id)) as MarkerRow[];
  const skillCallRows = db
    .prepare(
      `SELECT * FROM episode_skill_calls WHERE episode_id IN (${rows.map(() => "?").join(", ")}) ORDER BY episode_id, seq`,
    )
    .all(...rows.map((r) => r.id)) as SkillCallRow[];
  const decisions = decisionOutcomes(db, markerRows);

  return rows.map((row) => ({
    workerSpawnedEventId: row.worker_spawned_event_id,
    taskId: row.task_id,
    workspace: row.workspace,
    agent: row.agent,
    registryCommit: row.registry_commit,
    definitionVersion: row.definition_version,
    extractorVersion: row.extractor_version,
    cliVersion: row.cli_version,
    exitCode: row.exit_code,
    signal: row.signal,
    workerExitedEventId: row.worker_exited_event_id,
    lines: JSON.parse(row.lines) as EpisodeLineStats,
    unrecognizedFormat: row.unrecognized_format === 1,
    skillsSeen: JSON.parse(row.skills_seen) as string[],
    skillCalls: skillCallRows
      .filter((c) => c.episode_id === row.id)
      .map((c) => ({ position: c.position, name: c.name, transcriptRef: c.transcript_ref, subagent: c.subagent === 1 })),
    prMerged: mergedPr(db, row.task_id),
    actions: actionRows
      .filter((a) => a.episode_id === row.id)
      .map((a) => ({
        index: a.idx,
        tool: a.tool,
        args: a.args,
        failed: a.failed === 1,
        transcriptRef: a.transcript_ref,
        toolUseId: a.tool_use_id,
        subagent: a.subagent === 1,
        subagentUsage: a.subagent_usage ? (JSON.parse(a.subagent_usage) as SubagentUsage) : null,
      })),
    markers: markerRows
      .filter((m) => m.episode_id === row.id)
      .map((m) => ({
        kind: m.kind,
        position: m.position,
        eventId: m.event_id,
        missingReason: m.missing_reason,
        transcriptRef: m.transcript_ref,
        ...(decisions.get(m.event_id ?? -1) ?? noOutcome()),
      })),
  }));
}

/** どの投影器の版でも、この session の Episode 行があるか(ADR 0315 決定4 —— 版を上げた再投影は明示の backfill の仕事)。 */
export function hasEpisodeOfAnyVersion(db: Db, workerSpawnedEventId: number): boolean {
  return db.prepare("SELECT 1 FROM episodes WHERE worker_spawned_event_id = ?").get(workerSpawnedEventId) !== undefined;
}

/** 1 session の一番新しい Episode 行。人間に見せる読みは投影器の版を問わない —— 起動時の復旧は、どれかの版の Episode がある session を投影し直さない(ADR 0315 決定4)。 */
function newestEpisode(db: Db, workerSpawnedEventId: number) {
  return db.prepare("SELECT id, lines, unrecognized_format FROM episodes WHERE worker_spawned_event_id = ? ORDER BY id DESC LIMIT 1").get(workerSpawnedEventId) as
    | Pick<EpisodeRow, "id" | "lines" | "unrecognized_format">
    | undefined;
}

/** 1 session の行動の数(メモを書いた呼び出しは、メモとして数えるので除く)と、行動列が読めているか。行動を1行ずつは読まない。episode 行が無ければ undefined。 */
export function episodeActionCount(db: Db, workerSpawnedEventId: number): { count: number; cut: boolean; unrecognizedFormat: boolean } | undefined {
  const episode = newestEpisode(db, workerSpawnedEventId);
  if (!episode) return undefined;
  const count = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM episode_actions WHERE episode_id = @id)
            - (SELECT COUNT(*) FROM episode_markers WHERE episode_id = @id AND kind = 'note' AND position IS NOT NULL)`,
    )
    .pluck()
    .get({ id: episode.id }) as number;
  return { count, cut: (JSON.parse(episode.lines) as EpisodeLineStats).cut === true, unrecognizedFormat: episode.unrecognized_format === 1 };
}

/** 1 session の行動と、transcript に結べたメモの event の id → それを書いた行動の位置。`episodeActionCount` と同じ Episode を読む。 */
export function episodeActionsAndNotes(db: Db, workerSpawnedEventId: number): { actions: Array<Pick<EpisodeAction, "index" | "tool" | "args" | "failed">>; notes: Map<number, number> } {
  const id = newestEpisode(db, workerSpawnedEventId)?.id ?? null;
  const actions = db.prepare("SELECT idx, tool, args, failed FROM episode_actions WHERE episode_id = ? ORDER BY idx").all(id) as Array<Pick<ActionRow, "idx" | "tool" | "args" | "failed">>;
  const notes = db.prepare("SELECT event_id, position FROM episode_markers WHERE episode_id = ? AND kind = 'note' AND position IS NOT NULL").all(id) as Array<{ event_id: number; position: number }>;
  return {
    actions: actions.map(({ idx, tool, args, failed }) => ({ index: idx, tool, args, failed: failed === 1 })),
    notes: new Map(notes.map(({ event_id, position }) => [event_id, position])),
  };
}

/** 1 session の行動列マーカーの種別だけを順に返す(配分評価の入力、ADR 0111
 *  決定4)。episode 行が無ければ null —— 投影前の session を「マーカーが1つも無かった」と混ぜない。上限で切れた記録も null:
 *  数えれば、切れた先の compaction と commit を「無かった」と言う(ADR 0477 決定3)。 */
export function episodeMarkerKinds(db: Db, workerSpawnedEventId: number): MarkerKind[] | null {
  const episode = db
    .prepare("SELECT id, lines FROM episodes WHERE worker_spawned_event_id = ? AND extractor_version = ?")
    .get(workerSpawnedEventId, EXTRACTOR_VERSION) as { id: number; lines: string } | undefined;
  if (!episode || (JSON.parse(episode.lines) as EpisodeLineStats).cut) return null;
  return (
    db
      .prepare("SELECT kind FROM episode_markers WHERE episode_id = ? ORDER BY seq")
      .all(episode.id) as { kind: MarkerKind }[]
  ).map((m) => m.kind);
}

/** 判断・記憶の書き込みのマーカーの event id ごとの Episode(今の投影器の版) —— `ids` のマーカーを持つ session だけを読む。 */
export function episodesOfMarkers(db: Db, ids: readonly number[]): Map<number, StoredEpisode> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare(
      `SELECT m.event_id, e.worker_spawned_event_id FROM episode_markers m JOIN episodes e ON e.id = m.episode_id
        WHERE e.extractor_version = ? AND m.kind IN ('decision', 'memory_write') AND m.event_id IN (${ids.map(() => "?").join(", ")})`,
    )
    .all(EXTRACTOR_VERSION, ...ids) as Array<{ event_id: number; worker_spawned_event_id: number }>;
  const episodes = new Map<number, StoredEpisode>();
  for (const spawn of new Set(rows.map((r) => r.worker_spawned_event_id))) {
    for (const episode of listEpisodes(db, { workerSpawnedEventId: spawn })) episodes.set(spawn, episode);
  }
  return new Map(rows.flatMap((r) => (episodes.has(r.worker_spawned_event_id) ? [[r.event_id, episodes.get(r.worker_spawned_event_id)!] as const] : [])));
}

/** merge 済みの PR —— 盤面の merge と merge の観測の両方(ADR 0079 決定4)。根の PR の決着の1本の読みで読む(ADR 0265 決定2)。 */
export function mergedPr(db: Db, taskId: string): number | null {
  const outcome = rootPrOutcome(db, taskId);
  return outcome?.state === "MERGED" ? outcome.prNumber : null;
}

/** 表示済み(異議の分母、ADR 0083 決定7)の log entry —— `ids` のうち `log_entry_displayed` を持つもの。 */
export function displayedEntries(db: Db, ids: readonly number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const rows = db
    .prepare(
      `SELECT json_extract(payload, '$.entry_id') AS entry_id FROM events
        WHERE kind = 'log_entry_displayed' AND json_extract(payload, '$.entry_id') IN (${ids.map(() => "?").join(", ")})`,
    )
    .all(...ids) as Array<{ entry_id: number }>;
  return new Set(rows.map((r) => r.entry_id));
}

/** decision 以外のマーカーの outcome。`decisionOutcomes` が decision の初期値にも使い、events の行で上書きする。
 *  `objections` は積まれるので、共有せず毎回新しく作る。 */
const noOutcome = (): DecisionOutcome => ({ displayed: false, objections: [], cause: null, wrong_memory_entries: null });

/** decision マーカーの outcome — 表示済み(異議の分母)と異議の本文。会話の読みと
 *  同じ形で `entry_id` で引く: エントリを指す id であって task_id ではないので、
 *  同じタスクかどうかは仮定しない。 */
function decisionOutcomes(db: Db, markerRows: MarkerRow[]): Map<number, DecisionOutcome> {
  const ids = [...new Set(markerRows.map((m) => m.event_id).filter((id) => id !== null))];
  const out = new Map<number, DecisionOutcome>();
  if (ids.length === 0) return out;
  for (const id of ids) out.set(id, noOutcome());
  for (const o of entryObjections(db, ids)) out.get(o.entry_id)!.objections.push(o.comment);
  for (const id of displayedEntries(db, ids)) out.get(id)!.displayed = true;
  // cause は entry の今の判定 —— 最後の異議群の判定(ADR 0170 決定2)
  for (const [entryId, { cause, wrong_memory_entries }] of currentAttributions(db, ids)) Object.assign(out.get(entryId)!, { cause, wrong_memory_entries });
  return out;
}

interface EpisodeRow {
  id: number;
  worker_spawned_event_id: number;
  extractor_version: string;
  task_id: string;
  workspace: string | null;
  agent: string;
  registry_commit: string | null;
  definition_version: string | null;
  cli_version: string | null;
  exit_code: number | null;
  signal: string | null;
  worker_exited_event_id: number | null;
  lines: string;
  unrecognized_format: number;
  skills_seen: string;
}

interface ActionRow {
  episode_id: number;
  idx: number;
  tool: string;
  args: string | null;
  failed: number;
  transcript_ref: string;
  tool_use_id: string;
  subagent: number;
  subagent_usage: string | null;
}

interface SkillCallRow {
  episode_id: number;
  position: number;
  name: string;
  transcript_ref: string | null;
  subagent: number;
}

interface MarkerRow {
  episode_id: number;
  seq: number;
  kind: MarkerKind;
  position: number | null;
  event_id: number | null;
  missing_reason: MarkerMissingReason | null;
  transcript_ref: string | null;
}

/** `<taskId>.<worker_spawned event id>.stream.jsonl`(issue #379)。Episode の
 *  同一性キーはファイル名から取るので、この形でない transcript は走査しない。 */
const SESSION_TRANSCRIPT = /^[^.]+\.(\d+)\.stream\.jsonl$/;

/** worker-logs を全部走査して投影する明示の backfill。冪等 — 同じ session を
 *  同じ投影器の版で二度は作らない。
 *
 *  event id をファイル名に持たない旧形式(`<taskId>.stream.jsonl`)は投影せず、
 *  数えて報告するだけ(ADR 0083 追記 2): 対象になる記録はスライス A(#384)より
 *  前に開発用の盤面が書いた transcript だけで、同一性キーが無い以上ヒューリス
 *  ティックで結ぶしかなく、その線は撤回されている。 */
export function backfillEpisodes(db: Db, logDir: string): { projected: number; skipped: number } {
  let projected = 0;
  let skipped = 0;
  for (const name of readdirSync(logDir).sort()) {
    if (!name.endsWith(".stream.jsonl")) continue;
    const match = SESSION_TRANSCRIPT.exec(name);
    if (!match) {
      skipped += 1;
      continue;
    }
    const id = projectAndPersist(db, {
      workerSpawnedEventId: Number(match[1]),
      transcriptPath: join(logDir, name),
    });
    if (id !== null) projected += 1;
  }
  return { projected, skipped };
}
