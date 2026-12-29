import { createRequire } from "node:module";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { z } from "zod";
import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "./actor-id.js";
import { definitionsOf, withDefinitions } from "./board-terms.js";
import type { Cause } from "./cause.js";
import { renderTreeContext } from "./completion-records.js";
import { type Db, MEMORY_FTS_DDL, MEMORY_FTS_TOKEN_CLASS, MEMORY_FTS_TOKENIZER, MEMORY_PREPROCESS_VERSION } from "./db.js";
import { type Declaration, type Declarations, type DeclaredSight, declaredSight, type Recorded, standingCommit } from "./declarations.js";
import { getDisplayLanguage, SUPPORTED_DISPLAY_LANGUAGES } from "./display-language.js";
import { DomainError } from "./domain-error.js";
import { appendEvent, currentAttributions, type EventOrigin, type EventPayload, type EventRow, type EventRowOf, getEvent, isDecisionLogEntry, latestEventOfTask, listEvents, listEventsOfKinds, sessionOf, sessionSpawnOf, stopJudgments } from "./events.js";
import { protectedCommitSource, recordedForm } from "./github-auth.js";
import {
  attributionParts,
  completeMetaReview,
  injectedMaterial,
  inWindow,
  type MaterialPart,
  type MaterialPartRows,
  MEMORY_META_REVIEW_VERBS,
  MEMORY_REPAIR_VERBS,
  META_REVIEW_SUBJECTS,
  type MetaReviewSubject,
  type MetaReviewWindow,
  materialEvents,
  materialSection,
  metaReviewWindow,
  objectedJudgments,
  objectedRowIds,
  partEntries,
  previousMetaReviewWatermark,
  repairJudgments,
  rowSubjectSql,
} from "./meta-review.js";
import { exactProtectedBranchRef, protectedBranch } from "./pickup-predicates.js";
import { whyNotPositiveInteger } from "./positive-integer.js";
import { displayedEntries, entriesReadBefore, entriesSeenBefore, episodesOfMarkers, mergedPr } from "./precedent.js";
import type { Registry } from "./registry.js";
import { normalizeText, whyBlank } from "./required-text.js";
import { requiredTextSchema } from "./required-text-schema.js";
import { type Packed, packItems, readPosition } from "./response-budget.js";
import { type RegistryAgent, routingMaterial } from "./routing-review.js";
import { ancestorsSql, derivedWorkspace, getTask, humanStopReason, INTERVIEW_TREE_SQL, interviewTargets, lineageSubjectOf, listChildren, type MemoryProposal, metaReviewSubjectOf, type QuestionProposal, registerTask, settleQuestionAsObserved, subtreeSql, type Task, type TierRef } from "./tasks.js";
import { entryObjections, logRow, objectionsById } from "./triage.js";
import { tryRead } from "./unattended-failure.js";
import { copiedOriginalLanguage } from "./webui-rules.js";
import { buildWorkspaceResolver, resolveExecutionWorkspace, resolveUnlessDrifted, type WorkspaceConfig, type WorkspaceResolver } from "./workspace.js";

/** 無効化の理由コード(spec #586 A)。自由記述は持たない。置換と path の付け替えは後継 id
 *  必須、cause.ts の語彙の3つ(間違っていた / 陳腐化)と、人間が提案 question を reject した `rejected`(issue #620)。 */
export type InvalidationReason = "superseded" | "path_moved" | Extract<Cause, "capability" | "environment" | "requirement_change"> | "rejected";
const INVALIDATION_REASONS = ["superseded", "path_moved", "capability", "environment", "requirement_change", "rejected"] as const satisfies readonly InvalidationReason[];

/** 出所(spec #586 A): 参照とその型(decision = decision_logged の event id)。誰が保証しているかは型でなく SourceKind が言う。 */
type MemorySource = { kind: "event" | "decision"; ref: number } | { kind: "commit"; ref: string; declared_repo?: string | null; declared_commit?: string | null };

function commitCitation(ref: string, declared_repo: string | null, declared_commit: string | null): MemorySource {
  return declared_repo === null && declared_commit === null
    ? { kind: "commit", ref }
    : { kind: "commit", ref, declared_repo, declared_commit };
}

/** 出所の種別(ADR 0449 決定2): 人間が書いた・人間名義の後継なら human、AI が書き手の系譜の外の実在する記録を引けば record、
 *  書き手自身の decision か系譜が書いた記録なら inference。書いた時点で決めて保存し、承認でも移動でも変えない(sourceKind)。 */
type SourceKind = "human" | "record" | "inference";

/** エントリの欄のうち events に写すもの。同一性(id)と版は event 自身の id なので
 *  ここには持たない(移動の複製が継いだ版は memory_entry_created の payload の version が運ぶ)。 */
export interface MemoryEntryFields {
  kind: "knowledge" | "behavior" | "definition" | "exemplar";
  state: "candidate" | "approved";
  /** workspace 名。null = 盤面全体。 */
  scope: string | null;
  path: string;
  title: string;
  /** 英語の正文 —— 注入・索引・pull はこれだけを読む。 */
  text: string;
  /** 人間由来のみ: 原文の title と text の揃いと言語名(ADR 0015 四度目・五度目の精密化)。agent 由来は null。 */
  original: { title: string; text: string; language: string } | null;
  /** Behavior と Exemplar: agent 名 or null = 全員。Knowledge と Definition は常に null。 */
  addressee: string | null;
  /** definition と人間が書くエントリ(出所を添えない Behavior を含む)は null —— 出所は自身の作成 event(ADR 0083 追記4・追記5)で、
   *  id は event を書くまで決まらないので投影と再生が id から導く(sourceOf)。Exemplar は書き手を問わず事例の Episode(ADR 0153 決定1)。 */
  source: MemorySource | null;
  /** 書いた時点の出所の種別(ADR 0449 決定2)。移動・復元の複製は本文と一緒に継ぐ。 */
  source_kind: SourceKind;
  author: { activity: "worker_verb" | "human" | "rca" | "meta_review" | "board"; name: string };
  /** Exemplar のみ: 注釈の list(ADR 0153 決定1)。他の種別は持たない。 */
  annotations?: ExemplarAnnotation[];
  /** 記録(ADR 0435 決定1): workspace のエントリが書かれた時点の宣言の repo(recordedForm)。盤面全体と repo の無い宣言は null。 */
  declared_repo: string | null;
  /** 記録(ADR 0435 決定2): repo の無い宣言の下で書いたエントリの、書いた時点の保護ブランチの commit。repo を記録したエントリと盤面全体は null。 */
  declared_commit: string | null;
}

/** The board's current declarations (ADR 0435 決定1) behind its workspace resolver —— the registry's; a registry-less board's one
 *  workspace, handed to every name; none on a board with neither. The answer is for the name asked, and each name is resolved once
 *  (a resolve reads the registry): build one per operation. */
export function currentDeclarations(board: { resolveWorkspace?: WorkspaceResolver; workspace?: WorkspaceConfig }): Declarations {
  const resolve = buildWorkspaceResolver(board.resolveWorkspace, board.workspace);
  const known = new Map<string, Declaration | undefined>();
  return (name) => {
    if (!known.has(name)) {
      const declaration = resolve && resolveUnlessDrifted(resolve, name);
      known.set(name, declaration && declarationOf({ ...declaration, name }));
    }
    return known.get(name);
  };
}

export function memoryWriteDeps(declarations: Declarations, taskCommit?: (workspace: Declaration, prefix: string) => string | undefined): MemoryWriteDeps {
  return {
    declarations,
    resolveCommitCitation: (scope, sha) => {
      if (scope === null) throw new DomainError("a commit source needs a workspace; cite a board event for whole-board memory");
      const workspace = declarations(scope);
      if (workspace === undefined) throw new Error(`cannot resolve workspace ${scope} to verify commit ${sha}`);
      return protectedCommitSource(workspace, exactProtectedBranchRef(workspace), sha, taskCommit && (() => taskCommit(workspace, sha)));
    },
  };
}

/** The current declarations of a loaded `registry` (ADR 0435 決定1), each name resolved where the board places its checkouts —— for a reader
 *  that holds the registry itself (a worker's spawn, the benchmark's extractor) rather than the board's resolver. */
export function registryDeclarations(registry: Registry, workspacesDir: string): Declarations {
  return currentDeclarations({ resolveWorkspace: (name) => resolveExecutionWorkspace(registry, name ?? "", name, workspacesDir) });
}

/** A declaration's fields only —— a spawn's workspace may carry the board's recheck hooks (ADR 0378 決定7 / ADR 0399 決定3), which raise
 *  Quarantine and which a memory read must not fire. */
const declarationOf = ({ name, path, repo, branch }: Declaration): Declaration => ({ name, path, repo, branch });

/** The declarations a single reader knows: its own workspace's (ADR 0435 決定1 —— spawn injection is given the declaration it ran under). */
const declaredOnly = (declaration: Declaration | null): Declarations => {
  const own = declaration && declarationOf(declaration);
  return (name) => (own?.name === name ? own : undefined);
};

type RecordField = Exclude<keyof Recorded, "scope">;

/** 置かれるエントリの記録 —— 記録を決める口はここだけ(ADR 0435 決定1・2)。盤面全体は持たない。`kept` は同じ scope に留まって
 *  本文や承認を運ぶ前のエントリ(移動・復元・移し戻し・修正値つき承認の candidate)で、その記録のまま —— 書いた後は引き継ぎ以外で
 *  書き換えない。それ以外は置かれる scope の今の宣言の repo、repo が無ければ今の保護ブランチの commit(writtenAt)。宣言の無い名前は
 *  持たない —— registry に無い名前と、registry も既定の workspace も無い盤面(registry の無い盤面の既定の workspace は、どの名前にも
 *  その宣言を渡す)。 */
function stampedRecord(db: Db, declarations: Declarations, scope: string | null, kept?: Recorded, writer?: string): Omit<Recorded, "scope"> {
  if (scope === null) return { declared_repo: null, declared_commit: null };
  if (kept?.scope === scope) return { declared_repo: kept.declared_repo, declared_commit: kept.declared_commit };
  const declaration = declarations(scope);
  const declared_repo = declaration ? recordedForm(declaration) : null;
  return { declared_repo, declared_commit: declaration && declared_repo === null ? writtenAt(db, declaration, writer) : null };
}

/** ADR 0427 決定3: git cannot read the protected branch a memory write stands on. A human door refuses with it; for an agent, who cannot repair the
 *  named place, `runAttributed` reclaims the session (ADR 0424 決定2). */
export class ProtectedBranchUnreadableError extends DomainError {}

/** ADR 0435 決定2: a write under a repo-less `declaration` records the commit it stands on (standingCommit) —— from the fork 元 of the
 *  writer's task branch when that branch was cut in this workspace. A protected branch that does not resolve, or that git cannot read, refuses
 *  the write. */
function writtenAt(db: Db, declaration: Declaration, writer: string | undefined): string | null {
  const fork = writer === undefined ? undefined : latestEventOfTask(db, writer, "task_branch_created")?.payload;
  const read = tryRead("standingCommit", () => standingCommit(declaration, fork?.workspace === declaration.name ? fork.sha : undefined));
  if (!read.ok) {
    // Thrown on, so a transaction this runs in rolls back
    const why = read.reason instanceof Error ? read.reason.message : String(read.reason);
    throw new ProtectedBranchUnreadableError(
      `workspace ${declaration.name}'s protected branch ${protectedBranch(declaration)} cannot be read in ${declaration.path}, so a memory entry written there could not be matched to its checkout: ${why}. Repair it by hand, then write again`,
    );
  }
  const commit = read.value;
  if (commit === undefined) {
    throw new DomainError(
      `workspace ${declaration.name}'s protected branch ${protectedBranch(declaration)} does not resolve to a commit in ${declaration.path}, so a memory entry written there could not be matched to its checkout: fix the checkout or the workspace's branch, then write again`,
    );
  }
  return commit;
}

/** The target of a supersede is in the writer's sight (ADR 0435 決定1): a record another registration of its workspace wrote is not replaced
 *  from this one —— carrying it over is the human's (ADR 0435 決定3). */
function requireSupersedable(sight: DeclaredSight, row: EntryRow): void {
  if (!sight.counted(row)) {
    throw new DomainError(`memory entry ${row.id} was written under an earlier registration of workspace ${row.scope} (its record does not match the current declaration): only entries of its current registration are replaced`);
  }
}

interface MemoryEntry extends Omit<MemoryEntryFields, "source"> {
  source: MemorySource;
  /** = memory_entry_created の event id。 */
  id: number;
  /** = 承認 event の id(Knowledge と Definition は作成 event の id、移動の複製は旧から継いだ版)。candidate は null。 */
  version: number | null;
}

/** 書き手が渡す出所: 盤面の event id か commit のどちらか一方。 */
interface SourceInput {
  event_id?: number;
  commit?: string;
}

export type MemoryWriteDeps = {
  declarations: Declarations;
  resolveCommitCitation: (scope: string | null, commit: string) => ReturnType<typeof protectedCommitSource>;
};

interface EntryInput {
  scope: string | null;
  path: string;
  title: string;
  text: string;
  /** 人間が書くエントリのみ。`declared` は管理MCP の呼び手が申告した言語で、写しの一致に勝つ(ADR 0230 決定2)。 */
  original?: (NonNullable<MemoryEntryFields["original"]> & { declared?: boolean }) | null;
  source?: SourceInput;
  author: MemoryEntryFields["author"];
  /** AI の書き手の task —— event の出所の種別をその系譜で決める(sourceKind)。書き込みの記録を自分で書かない書き手(修理子)も渡す。 */
  writerTask?: string;
}

/** 出所の種別の3値の意味(ADR 0449 決定2)—— 注入の preamble と read_memory の説明が同じ文を言う。 */
export const SOURCE_KIND_MEANINGS =
  "human (a human wrote it), record (an agent cited a board record or commit from outside its own work — checkable, but not verified), " +
  "or inference (an agent's own reasoning, or records its own work wrote)";

/** 出所の種別を書いた時点で決める(ADR 0449 決定2)。新しく引用する commit は保護ブランチの履歴で決める(#4066)。 */
function sourceKind(db: Db, author: Actor, source: MemorySource | null, writerTask: string | undefined): SourceKind {
  if (author.activity === "human") return "human";
  // 出所の無い AI の Definition は書き手自身の宣言(自身の作成 event)、decision は書き手が引いた推論。meta-review の書き込みは LLM が
  // 合成した本文(畳み・統合・定義の改訂)で、継いだ出所が記録でも inference(GLOSSARY.md Memory の項)
  if (source === null || source.kind === "decision" || author.activity === "meta_review") return "inference";
  if (source.kind === "commit") return "inference";
  const event = getEvent(db, source.ref)!;
  // 人間が書いた記録は、系譜の task の上でも系譜が書いたものではない(人間の答え —— #4062)
  if (event.actor_id === HUMAN_ACTOR_ID) return "record";
  // 店の作成 event は task を持たない —— 書いた task は書き込みの記録(ADR 0252 決定2)が持つ
  const task = event.task_id ?? (event.kind === "memory_entry_created" ? bodyOrigins(db).writer(event.id) : undefined);
  // 書き手の task か記録を書いた task が分からなければ inference(fail-closed —— 系譜の外と言える根拠が無い)
  if (writerTask === undefined || task == null) return "inference";
  const under = (root: string, id: string) => db.prepare(`${subtreeSql("?")} SELECT 1 FROM subtree WHERE id = ?`).get(root, id) !== undefined;
  return under(writerTask, task) || under(task, writerTask) ? "inference" : "record";
}

function resolveSource(db: Db, source: SourceInput | undefined): MemorySource {
  if (!source || (source.event_id === undefined) === (source.commit === undefined)) {
    throw new DomainError("source must be exactly one of event_id or commit");
  }
  if (source.commit !== undefined) {
    const commit = source.commit.toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(commit)) throw new DomainError(`not a commit hash: ${source.commit}`);
    return { kind: "commit", ref: commit };
  }
  const event = getEvent(db, source.event_id!);
  if (!event) throw new DomainError(`no event ${source.event_id} on this board`);
  return { kind: event.kind === "decision_logged" ? "decision" : "event", ref: event.id };
}

/** 事例の Episode を指す出所(ADR 0153 決定1・3): decision_logged か worker_spawned の event で、decision でも型は
 *  event(書き手の推論ではなく記録を指す)。人間の Behavior の出所と Exemplar の出所が通る。 */
function citedEpisode(db: Db, eventId: number): MemorySource {
  if (!["decision_logged", "worker_spawned"].includes(getEvent(db, eventId)?.kind ?? "")) {
    throw new DomainError(`a cited episode must be a decision_logged or worker_spawned event: ${eventId}`);
  }
  return { kind: "event", ref: eventId };
}

function sourceOf(entry: MemoryEntryFields, id: number): MemorySource {
  return entry.source ?? { kind: "event", ref: id };
}

/** 後継が継げる出所: 自身の作成 event(人間が出所を添えずに書いたもの)は事例を持たないので継がない。 */
function inheritableSource(entry: MemoryEntry): MemorySource | undefined {
  return entry.source.ref === entry.id ? undefined : entry.source;
}

/** 置き換えられるエントリが1つに揃えて持つ継げる出所(kind と ref が同一 —— ADR 0162 決定3)。commit を解いた repo は比べず、
 *  先頭の記録を継ぐ(ADR 0484 決定4)。meta-review の consolidate と人間の書き込みの supersedes が共有する。 */
function sharedSource(entries: MemoryEntry[]): MemorySource | undefined {
  const [head, ...rest] = entries;
  return head && rest.every(({ source }) => source.kind === head.source.kind && source.ref === head.source.ref) ? inheritableSource(head) : undefined;
}

/** 版 = 承認 event の id。表の投影と watermark 再生が同じ1つを読む。`carried` は移動の複製が作成 event で運ぶ旧の版。 */
function versionOf(state: MemoryEntryFields["state"], createdEventId: number, carried?: number): number | null {
  return state === "approved" ? (carried ?? createdEventId) : null;
}

/** エントリ表と FTS への投影(作成・移動と rebuild の再生が共有する)。 */
function insertEntry(db: Db, id: number, entry: MemoryEntryFields, carried?: number): void {
  const source = sourceOf(entry, id);
  db.prepare(
    `INSERT INTO memory_entries (id, kind, state, scope, path, title, text, original_title, original_text, original_language,
       addressee, annotations, source_type, source_ref, source_declared_repo, source_declared_commit, source_kind, author_activity, author, version, declared_repo, declared_commit)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    entry.kind,
    entry.state,
    entry.scope,
    entry.path,
    entry.title,
    entry.text,
    entry.original?.title ?? null,
    entry.original?.text ?? null,
    entry.original?.language ?? null,
    entry.addressee,
    entry.annotations ? JSON.stringify(entry.annotations) : null,
    source.kind,
    String(source.ref),
    source.kind === "commit" ? source.declared_repo ?? null : null,
    source.kind === "commit" ? source.declared_commit ?? null : null,
    entry.source_kind,
    entry.author.activity,
    entry.author.name,
    versionOf(entry.state, id, carried),
    // 記録より前に書かれた payload は欄を持たず、記録の無い行になる(ADR 0435 決定1)
    entry.declared_repo ?? null,
    entry.declared_commit ?? null,
  );
  db.prepare("INSERT INTO memory_fts (rowid, text, title, path) VALUES (?, ?, ?, ?)").run(id, ftsText(entry.text), ftsText(entry.title), ftsText(entry.path));
}

/** 入口の path / prefix の検査と正規化(#1191): 正準等価な path は同じ枝なので NFC にして返し、以後の比較・保存はそれを使う。
 *  全角・半角は見た目が違うので畳まない(NFKC にしない)。 */
function checkedPath(path: string): string {
  path = normalizeText(path);
  if (path.split("/").some((segment) => whyBlank(segment) || normalizeText(segment) !== segment)) {
    throw new DomainError(`path must be "/"-separated non-empty segments without surrounding spaces: ${JSON.stringify(path)}`);
  }
  return path.normalize("NFC");
}

/** path が枝 branch そのものか、その配下 branch/… にあるか(`branch-x` は別の枝)。 */
const atOrUnder = (path: string, branch: string) => path === branch || path.startsWith(`${branch}/`);

/** memory_entry_created を書く唯一の口(新しい書き込み・移動・復元が共有する): event と投影を書く。 */
function placeEntry(
  db: Db,
  entry: MemoryEntryFields,
  event: { actorId: string; origin: EventOrigin; at: Date; marks: { question_id?: string; activity?: Actor["activity"]; version?: number; restored_from?: number; supersedes?: number[] } },
): number {
  const id = appendEvent(db, { taskId: null, actorId: event.actorId, origin: event.origin, payload: { kind: "memory_entry_created", entry, ...event.marks }, at: event.at });
  insertEntry(db, id, entry, event.marks.version);
  return id;
}

/** 新しい書き込みの口(ADR 0435 決定1): 書き込みの門を掛けて placeEntry へ —— 記録は渡された今の宣言から付く。`amends` は修正値つき承認の
 *  candidate で、その記録と出所の種別を継ぐ(candidate の記録は作成の時点のもの)。 */
function createEntry(
  db: Db,
  declarations: Declarations,
  fields: Omit<MemoryEntryFields, "source" | "source_kind" | RecordField> & { source?: SourceInput | MemorySource; writerTask?: string; resolveCommitCitation?: MemoryWriteDeps["resolveCommitCitation"] },
  origin: EventOrigin,
  at: Date,
  mark?: { question_id: string } | { supersedes: number[] },
  amends?: Recorded & Pick<EntryRow, "source_kind">,
  writer?: string,
): number {
  const path = checkedPath(fields.path);
  if (whyBlank(fields.title) || whyBlank(fields.text)) throw new DomainError("title and text must be non-empty");
  // board = Board call の起草(ADR 0120 決定1(b)(c))は Behavior candidate だけ
  if (fields.author.activity === "board" && fields.kind !== "behavior") throw new DomainError("a board-drafted entry can only be a behavior candidate");
  // 承認の線は「人間が文言を保証したか」(ADR 0152 決定1): AI の起草は candidate → question
  if ((fields.kind === "behavior" || fields.kind === "exemplar") && fields.state === "approved" && fields.author.activity !== "human") {
    throw new DomainError(`only a human can write an approved ${fields.kind}; others write a candidate`);
  }
  // 人間の Behavior は任意で、Exemplar は必ず出所の Episode を持つ(ADR 0153 決定1・3)
  // 修正値つき承認の Knowledge は candidate の出所も種別と揃えて継ぐ(ADR 0449 決定2)
  const mayCiteSource = (fields.kind === "behavior" && fields.author.activity === "human") || fields.kind === "exemplar" || (fields.kind === "knowledge" && amends !== undefined);
  const ownSource = fields.kind === "definition" || fields.author.activity === "human";
  const { source, writerTask, resolveCommitCitation, ...body } = fields;
  if (ownSource && !mayCiteSource && source !== undefined) throw new DomainError("a definition or a human-written knowledge entry has no source: it is the writer's own declaration");
  return db.transaction(() => {
    // 解決済みの出所(事例の引用・編集が継ぐ旧の出所)はそのまま
    const resolved = source !== undefined && "kind" in source ? source : ownSource && source === undefined ? null : resolveSource(db, source);
    const citation = body.author.activity !== "human" && resolved?.kind === "commit" && source !== undefined && !("kind" in source)
      ? requireCommitCitation(body.scope, resolved.ref, resolveCommitCitation?.(body.scope, resolved.ref))
      : undefined;
    const record = stampedRecord(db, declarations, body.scope, amends, writer);
    let canonicalSource = resolved;
    if (citation) {
      // ADR 0484 決定2・3: fork 元が保護履歴から切れても、出所には解いた checkout の記録を残す。
      const sourceRecord = writer !== undefined && record.declared_repo === null && record.declared_commit === null
        ? stampedRecord(db, declarations, body.scope)
        : record;
      canonicalSource = commitCitation(citation.oid, sourceRecord.declared_repo, sourceRecord.declared_commit);
    }
    const commitKind = citation && (citation.status === "landed" ? "record" : "inference");
    // ADR 0449 決定2: 人間の承認は文言への承認で保証ではない —— 修正値つき承認の人間名義のエントリも candidate の種別を継ぐ
    const source_kind = amends?.source_kind ?? commitKind ?? sourceKind(db, body.author, resolved, writerTask);
    const entry = { ...body, ...record, path, title: normalizeText(fields.title), text: normalizeText(fields.text), source: canonicalSource, source_kind };
    return placeEntry(db, entry, { actorId: entry.author.name, origin, at, marks: { ...mark } });
  })();
}

function requireCommitCitation(scope: string | null, commit: string, citation: ReturnType<MemoryWriteDeps["resolveCommitCitation"]> | undefined) {
  if (citation === "missing") throw new DomainError(`no commit ${commit} in ${scopeText(scope)}`);
  if (citation === undefined) throw new Error(`no commit source resolver for ${commit} in ${scopeText(scope)}`);
  return citation;
}

/** 書き込みの `supersedes`(ADR 0162 決定1・2): write で新エントリを書き、supersedes の各要素をその superseded にするのを
 *  1 transaction。approved の後継の要素は未無効化の approved だけ —— candidate を新しい文言で置き換えるのは提案 question の修正値
 *  (ADR 0152 決定3)。AI の Knowledge / Definition の candidate の後継は要素を approved に限らない —— 異議された書き込みや畳む相手は AI の candidate で
 *  ありうる。write は置き換えられるエントリ(出所を継ぐ書き込みが読む)を受け、新エントリの id を返す。supersedes は省略か1件以上 ——
 *  空配列は書く前に拒否する(#1135)。`invalidates` は要素を無効化する時: `on_write` はこの書き込みで、`on_approval` は後継の承認のとき
 *  (ADR 0449 決定7)—— それまでは後継の作成 event が置き換えを持ち、後継が視界にある読み手にだけ置き換えたように見える(readerSight)。 */
function writeSuperseding(
  db: Db,
  declarations: Declarations,
  supersedes: number[] | undefined,
  author: Actor,
  origin: EventOrigin,
  at: Date,
  write: (replaced: MemoryEntry[]) => number,
  invalidates: Invalidates = "on_write",
): { entry_id: number; event_id: number } {
  if (supersedes?.length === 0) throw new DomainError("supersedes needs at least one entry to replace; omit it to write without replacing");
  return db.transaction(() => {
    const since = memoryWatermark(db);
    const sight = declaredSight(declarations);
    const replaced = (supersedes ?? []).map((id) => {
      const row = requireLive(db, id, undefined);
      requireSupersedable(sight, row);
      return row;
    });
    const id = write(replaced.map(rowToEntry));
    const successor = requireEntry(db, id);
    if (successor.state === "approved") for (const row of replaced) requireLive(db, row.id, undefined, "approved");
    if (supersedes && invalidates === "on_write") foldInto(db, declarations, { replaces: replaced.map((row) => row.id), successor_id: id, author }, origin, at);
    else for (const row of replaced) requireReplaceable(row, successor);
    requireOneTree(db, declarations, since);
    return { entry_id: id, event_id: id };
  })();
}

/** 書き込みの supersedes の要素を無効化する時(ADR 0449 決定7)。 */
type Invalidates = "on_write" | "on_approval";

/** Knowledge / Definition の書き手が決める状態と、supersedes を無効化する時の既定(ADR 0449 決定1・7): 人間は approved で書き込みのとき、
 *  AI は candidate で後継の承認のとき。 */
function writeTerms(author: Actor): { state: MemoryEntryFields["state"]; invalidates: Invalidates } {
  return author.activity === "human" ? { state: "approved", invalidates: "on_write" } : { state: "candidate", invalidates: "on_approval" };
}

/** 重ねた1本の木の門(ADR 0178 決定2〜5): 無効化されていない盤面全体のエントリ(種別・状態・宛先を問わない)の path かその上位に、
 *  無効化されていない workspace の Definition があってはならない。操作が残す状態で見る —— エントリを置く操作の transaction の終わりに、
 *  since(操作の前の watermark)より後に置かれたエントリを片側に含む組を探す。同じ操作で畳まれた定義・一緒に動いたエントリは当たらない。
 *  組はすべて名指し、出口は操作が盤面全体のエントリを置いたかで選ぶ。workspace の Definition は今の宣言で数える行だけ(declaredSight の
 *  counted、ADR 0435 決定1)。rebuild と watermark 再生は掛けない。
 *  shortcut: 生きたエントリの自己結合を書き込みごとに走らせる。店が大きくなったら path の索引か、置いた行だけから引く形へ */
function requireOneTree(db: Db, declarations: Declarations, since: number): void {
  const { counted } = declaredSight(declarations);
  let pairs = (db
    .prepare(
      `SELECT e.id AS e_id, e.kind AS e_kind, e.path AS e_path, ef.id AS e_from,
              d.id AS d_id, d.path AS d_path, d.scope AS d_scope, d.state AS d_state, d.declared_repo AS d_repo, d.declared_commit AS d_commit, df.id AS d_from
         FROM memory_entries e JOIN memory_entries d
           ON d.kind = 'definition' AND d.scope IS NOT NULL AND d.invalidation_reason IS NULL
          AND (e.path = d.path OR substr(e.path, 1, length(d.path) + 1) = d.path || '/')
         LEFT JOIN memory_entries ef ON ef.invalidation_reason = 'path_moved' AND ef.successor_id = e.id
         LEFT JOIN memory_entries df ON df.invalidation_reason = 'path_moved' AND df.successor_id = d.id
        WHERE e.scope IS NULL AND e.invalidation_reason IS NULL AND (e.id > ? OR d.id > ?)
        ORDER BY e.id, d.id`,
    )
    .all(since, since) as Array<{
    e_id: number;
    e_kind: MemoryEntryFields["kind"];
    e_path: string;
    e_from: number | null;
    d_id: number;
    d_path: string;
    d_scope: string;
    d_state: MemoryEntryFields["state"];
    d_repo: string | null;
    d_commit: string | null;
    d_from: number | null;
  }>).filter((p) => counted({ scope: p.d_scope, declared_repo: p.d_repo, declared_commit: p.d_commit }));
  if (pairs.length === 0) return;
  // ADR 0449 決定7: 盤面全体の candidate が承認で置き換える workspace の定義は、承認まで生きていても組にしない
  const [origins, restored] = [bodyOrigins(db), restoredAs(db)];
  pairs = pairs.filter((p) => !pendingTails(db, origins, restored, p.e_id).includes(p.d_id));
  if (pairs.length === 0) return;
  // 置かれる側は巻き戻る id でなく、移動なら移動元の id で名指す
  const side = (id: number, from: number | null) => ({ id: id <= since ? id : from, existing: id <= since });
  const named: OneTreePair[] = pairs.map((p) => ({
    entry: { ...side(p.e_id, p.e_from), kind: p.e_kind, path: p.e_path },
    definition: { ...side(p.d_id, p.d_from), path: p.d_path, scope: p.d_scope },
  }));
  const hits = named.map(({ entry: e, definition: d }) => {
    const entry = e.existing
      ? `whole-board ${e.kind} entry ${e.id} at ${e.path}`
      : e.id === null
        ? `the whole-board ${e.kind} being placed at ${e.path}`
        : `whole-board ${e.kind} entry ${e.id} moving to ${e.path}`;
    const def = d.existing
      ? `workspace definition ${d.id} at ${d.path} in scope ${d.scope}`
      : d.id === null
        ? `the workspace definition being placed at ${d.path} in scope ${d.scope}`
        : `workspace definition ${d.id} moving to ${d.path} in scope ${d.scope}`;
    return `${entry} lies at or under ${def}`;
  });
  const placesWholeBoard = db.prepare("SELECT 1 FROM memory_entries WHERE scope IS NULL AND id > ?").get(since) !== undefined;
  // ADR 0449 決定1: candidate の workspace の定義は supersedes で置き換えられない(置き換えの要素は approved)—— 落とす出口だけを言う
  const exits = [
    ...(pairs.some((p) => p.d_state === "approved") ? ["write a whole-board definition at the workspace definition's path with supersedes"] : []),
    ...(pairs.some((p) => p.d_state === "candidate") ? ["invalidate the unapproved workspace definition"] : []),
    "rename the workspace branch with move_memory_branch",
  ];
  throw new OneTreeError(
    `${hits.join("; ")}: a workspace cannot define a path that holds whole-board entries at or under it — ` +
      (placesWholeBoard ? `${exits.join(", ")}, or choose another path` : "file under the branch as it is, or define a sub-branch"),
    named,
  );
}

/** 門が名指す組の片側: 今ある行(`existing`)か、この操作が置く行(`id` は null)・動かす行(`id` は移動元)。 */
interface OneTreeSide {
  id: number | null;
  existing: boolean;
  path: string;
}
export interface OneTreePair {
  entry: OneTreeSide & { kind: MemoryEntryFields["kind"] };
  definition: OneTreeSide & { scope: string };
}

/** 重ねた1本の木の門の拒否(ADR 0221): message は worker・管理MCP が読む英語の文のまま、当たった組をすべて構造で持つ。 */
export class OneTreeError extends DomainError {
  constructor(
    message: string,
    readonly pairs: OneTreePair[],
  ) {
    super(message);
  }
}

/** 申告があればその言語(ADR 0230 決定2)。無ければ、原文の title と text が置き換えられる相手のどれかと完全に一致すればその言語を継ぐ(ADR 0223 決定2)。 */
function inheritedOriginal(original: EntryInput["original"], replaced: MemoryEntry[]): MemoryEntry["original"] {
  if (!original) return null;
  const { title, text, language, declared } = original;
  return { title, text, language: declared ? language : copiedOriginalLanguage({ title, text }, replaced.map((r) => r.original), language) };
}

/** 書き込みの記録(ADR 0252 決定2・3): AI の直接適用の verb 呼び出し1回を write ごと1 transaction で走らせ、その間に店へ入った作成・
 *  無効化から行の文を組んで書き手の task に1つ追記する。返り値の event_id は記録の id —— tool 結果に載り Episode のマーカーに結ぶ。
 *  畳み・移動が内側で呼ぶ書き込みは writer を渡さないので、記録は外側の1つだけ。 */
function withWriteRecord<T extends object>(db: Db, writer: { taskId: string; agent: string }, at: Date, write: () => T): T & { event_id: number } {
  return db.transaction(() => {
    const since = memoryWatermark(db);
    const result = write();
    // 書き手の視界に無いエントリの無効化は載せず、行の文も名指さない —— 記録も視界に無いものを名指さない(ADR 0264 決定4)
    const hiddenToWriter = readerHidden(db, writer.taskId);
    const events = listEventsOfKinds(db, ["memory_entry_created", "memory_entry_invalidated"], { after: since }).filter(
      (e) => e.payload.kind !== "memory_entry_invalidated" || !hiddenToWriter.has(e.payload.entry_id),
    );
    const created = events.filter((e) => e.payload.kind === "memory_entry_created").map((e) => e.id);
    const invalidated = events.flatMap((e) => (e.payload.kind === "memory_entry_invalidated" ? [e.payload.entry_id] : []));
    const writers = bodyOrigins(db).writer;
    // 今の書き込みの作成はまだ記録に無い —— 書き手は今の writer(複製は元の行の書き手)
    const seenBy = (id: number, entry: MemoryEntryFields) => candidateSubtreeRoot(db, writers(id) ?? writer.taskId, entry);
    const payload = { kind: "memory_written" as const, line: writeLine(events, seenBy, hiddenToWriter), created, invalidated };
    return { ...result, event_id: appendEvent(db, { taskId: writer.taskId, actorId: writer.agent, origin: "worker", payload, at }) };
  })();
}

/** 書き込みの記録の行の文(ADR 0083 決定8 —— 自己申告でなく構造から): 店の event ごとに1句。移動の複製の作成は移動の句が言う。
 *  candidate の作成(復元の複製も)は、承認まで視界に入る部分木(`seenBy` —— candidateSubtreeRoot)と、承認で置き換えるエントリ(書き手に無い
 *  集合 `hidden` を除く —— ADR 0264 決定4)を言う(ADR 0449)。 */
function writeLine(events: readonly EventRow[], seenBy: (id: number, entry: MemoryEntryFields) => string | null, hidden: Set<number>): string {
  const candidate = (id: number, entry: MemoryEntryFields, supersedes: number[] = []) => {
    if (entry.state === "approved") return "";
    const root = seenBy(id, entry);
    const named = supersedes.filter((old) => !hidden.has(old));
    const replacing = named.length > 0 ? ` to replace ${named.map((old) => `#${old}`).join(", ")} once approved` : "";
    return ` as a candidate${replacing}: ${root === null ? "no task sees it until a human approves it" : `until a human approves it, only task ${root} and the tasks under it see it`}`;
  };
  const place = (entry: MemoryEntryFields) => `${entry.path} (${entry.scope ?? "whole board"})`;
  const copies = new Set(events.flatMap(({ payload: p }) => (p.kind === "memory_entry_invalidated" && p.reason === "path_moved" ? [p.successor_id] : [])));
  const entries = new Map(events.flatMap(({ id, payload: p }) => (p.kind === "memory_entry_created" ? [[id, p.entry]] : [])));
  return events
    .flatMap(({ id, payload: p }) => {
      if (p.kind === "memory_entry_created") {
        if (copies.has(id)) return [];
        return [
          p.restored_from
            ? `restored #${p.restored_from} as #${id} at ${place(p.entry)}${candidate(id, p.entry)}`
            : `wrote ${p.entry.kind} #${id} ${JSON.stringify(p.entry.title)} at ${place(p.entry)}${candidate(id, p.entry, p.supersedes)}`,
        ];
      }
      if (p.kind !== "memory_entry_invalidated") return [];
      if (p.reason === "path_moved") return [`moved #${p.entry_id} to ${place(entries.get(p.successor_id!)!)} as #${p.successor_id}`];
      if (p.reason === "superseded") return [`folded #${p.entry_id} into #${p.successor_id}`];
      return [`dropped #${p.entry_id} (${p.reason})`];
    })
    .join("; ");
}

/** writer(書き手の task —— AI の直接適用)を渡せば書き込みの記録で包む(withWriteRecord)。人間の面は渡さない。 */
function withOptionalWriteRecord<T extends object>(db: Db, writer: string | undefined, agent: string, at: Date, write: () => T): T {
  return writer === undefined ? write() : withWriteRecord(db, { taskId: writer, agent }, at, write);
}

/** Knowledge の書き込み(spec #586 E)。ADR 0449 決定1: 人間の書き込みは書いた瞬間に approved、AI の書き込みは candidate で始まり、承認前は
 *  書き手の親の部分木の視界にだけ入る(seenCandidates)。writer は書き手の task(withOptionalWriteRecord)。`invalidates` は supersedes を
 *  無効化する時で、人間は書き込みで、AI は後継の承認のとき —— 修理子の置き換えは AI でも書き込みで(ADR 0449 決定7 の例外)。 */
export function recordKnowledge(
  db: Db,
  { declarations, resolveCommitCitation }: MemoryWriteDeps,
  input: EntryInput & { supersedes?: number[] },
  origin: EventOrigin,
  at: Date,
  writer?: string,
  invalidates: Invalidates = writeTerms(input.author).invalidates,
): { entry_id: number; event_id: number } {
  const { supersedes, ...fields } = input;
  const { state } = writeTerms(fields.author);
  // ADR 0449 決定7: 承認を待つ置き換えは後継の作成 event に残す —— 承認と、後継が視界にある読み手が読む
  const pending = invalidates === "on_approval" && supersedes !== undefined;
  return withOptionalWriteRecord(db, writer, fields.author.name, at, () =>
    writeSuperseding(
      db,
      declarations,
      supersedes,
      fields.author,
      origin,
      at,
      (replaced) =>
        createEntry(
          db,
          declarations,
          { ...fields, resolveCommitCitation, writerTask: writer ?? fields.writerTask, kind: "knowledge", state, original: inheritedOriginal(fields.original, replaced), addressee: null },
          origin,
          at,
          pending ? { supersedes } : undefined,
          undefined,
          writer,
        ),
      invalidates,
    ),
  );
}

function requireOneLine(definition: string): void {
  if (/[\r\n]/.test(definition)) throw new DomainError("a definition must be one line");
}

/** 枝の定義(spec #600 A): その枝の下に何を保存するかの1行。出所は持たない(自身の作成 event)。ADR 0449 決定1: 人間の書き込みは
 *  書いた瞬間に approved、AI の書き込みは candidate で始まり、承認前は書き手の親の部分木の視界にだけ入る。一意性は状態ごと —— 同じ枝・
 *  同じスコープに生きた approved は1つ(人間の改訂は `supersedes` に旧定義を含める)、生きた candidate も1つ。candidate は approved と
 *  並んでよく、AI の candidate はそこに生きている approved を承認で置き換える(作成 event の supersedes —— 部分木の中では candidate が、
 *  外では approved が見える、ADR 0449 決定7)。拒否が名指すのは書き手の視界にある candidate だけ(ADR 0264 決定4)。人間の面は writer を
 *  渡さない。`invalidates` は recordKnowledge と同じ(修理子の置き換えは書き込みで)。置き換えられるのは同じ path の定義だけで(畳みの線 ——
 *  foldInto)、枝の改名と統合は枝ごとの移動が持つ(ADR 0177 決定6)。meta-review は defineMemoryByMetaReview の門を通して呼ぶ。 */
export function defineMemoryBranch(
  db: Db,
  declarations: Declarations,
  input: Omit<EntryInput, "title"> & { supersedes?: number[] },
  origin: EventOrigin,
  at: Date,
  writer?: string,
  invalidates: Invalidates = writeTerms(input.author).invalidates,
): { entry_id: number; event_id: number } {
  requireOneLine(input.text);
  const { supersedes, ...rest } = input;
  const fields = { ...rest, path: checkedPath(rest.path) };
  const { state } = writeTerms(fields.author);
  return withOptionalWriteRecord(db, writer, fields.author.name, at, () =>
    writeSuperseding(
      db,
      declarations,
      supersedes,
      fields.author,
      origin,
      at,
      (replaced) => {
        // ADR 0435 決定1: 記録が今の宣言と食い違う Definition は数えも置き換えもしない —— 別の登録の記録で、合わせるのは引き継ぎと移動
        const { counted } = declaredSight(declarations);
        // ADR 0449 決定7: 書き込みで無効化する supersedes だけは数えない —— 承認を待つ置き換えの対象は承認まで生きている
        const live = (
          db.prepare("SELECT * FROM memory_entries WHERE kind = 'definition' AND invalidation_reason IS NULL AND path = ? AND scope IS ?").all(fields.path, fields.scope) as EntryRow[]
        ).filter((row) => !(invalidates === "on_write" && supersedes?.includes(row.id)) && counted(row));
        const defined = live.find((row) => row.state === state);
        if (defined && state === "approved") throw new DomainError(`branch ${fields.path} is already defined in this scope by entry ${defined.id}; revise it with supersedes`);
        if (defined) {
          // 書き手の視界(1段目)に無い candidate でも拒む —— 拒否そのものが ADR 0264 決定4 から外れ、伏せるのは id だけ(#4182 で決める)
          const seen = writer !== undefined && readerSight(db, declarations, { taskId: writer, scope: fields.scope, agent: fields.author.name }).has(defined, 1);
          throw new DomainError(`branch ${fields.path} already has an unapproved definition in this scope${seen ? ` (entry ${defined.id})` : ""}; file under the branch as it is until a human decides on it`);
        }
        // ADR 0449 決定7: 承認を待つ置き換えは後継の作成 event に —— 渡された supersedes と、並ぶ approved と、書き込みで置き換える
        // candidate が承認を待っていた置き換え(修理子の置き換えでも、承認で置き換わるものは変わらない)
        const carried = invalidates === "on_write" && replaced.length > 0 ? replaced.flatMap((row) => pendingTails(db, bodyOrigins(db), restoredAs(db), row.id)) : [];
        const pending = [...new Set([...(invalidates === "on_approval" ? (supersedes ?? []) : []), ...(state === "candidate" ? live.map((row) => row.id) : []), ...carried])];
        return createEntry(
          db,
          declarations,
          { ...fields, title: fields.text, kind: "definition", state, original: inheritedOriginal(fields.original, replaced), addressee: null },
          origin,
          at,
          pending.length > 0 ? { supersedes: pending } : undefined,
          undefined,
          writer,
        );
      },
      invalidates,
    ),
  );
}

/** meta-review の `define_memory`(ADR 0161 追記7): defineMemoryBranch に覆いの門を掛ける。Definition は宛先を持たないので
 *  門は scope だけを見る —— 別 path の定義を置き換えない線は foldMemoryEntries が両方の面に持つ(ADR 0177 決定6)。人間の面は
 *  defineMemoryBranch を直接呼ぶ。新しい本文なので、書くのと同じ transaction で承認の提案 question を立てる(ADR 0449 決定6)。 */
export function defineMemoryByMetaReview(
  db: Db,
  declarations: Declarations,
  input: Parameters<typeof defineMemoryBranch>[2],
  origin: EventOrigin,
  at: Date,
  writer: string,
): { entry_id: number; event_id: number; question_id: string } {
  requireNamed(db, writer, [{ branch: checkedPath(input.path), scope: input.scope }]);
  requireCovers(db, writer, { scope: input.scope, addressee: null }, (input.supersedes ?? []).map((id) => requireLive(db, id, undefined, "approved")));
  return db.transaction(() => {
    const written = defineMemoryBranch(db, declarations, input, origin, at, writer);
    const rationale = "Drafted with define_memory: the definition takes effect only when you approve it.";
    return { ...written, ...raiseProposal(db, writer, approvalOf(db, declarations, requireEntry(db, written.entry_id)), rationale, input.author.name, at) };
  })();
}

/** 既にある後継への畳み(ADR 0162 決定1・2): replaces(1つ以上、approved も candidate も)を successor_id の superseded にする。
 *  1 transaction。後継は approved・未無効化 —— 後継は視界に入る側でなければ置換の連鎖が行き止まる。種別の線は無効化の門(foldInto)が持つ。
 *  人間の面が直接、meta-review は foldMemory の門を通して呼ぶ。返り値の event_ids は replaces の memory_entry_invalidated。 */
export function foldMemoryEntries(
  db: Db,
  declarations: Declarations,
  input: { replaces: number[]; successor_id: number; author: Actor },
  origin: EventOrigin,
  at: Date,
): { entry_id: number; event_ids: number[] } {
  return db.transaction(() => {
    const successor = requireEntry(db, input.successor_id);
    if (successor.state !== "approved" || successor.invalidation_reason !== null) {
      throw new DomainError(`successor ${successor.id} must be an approved, non-invalidated entry`);
    }
    return foldInto(db, declarations, input, origin, at);
  })();
}

/** 畳みの本体(foldMemoryEntries と書き込みの supersedes が共有する): replaces を successor_id の superseded にする。後継の状態は
 *  問わない —— 書き込みの supersedes の後継は今書いた行で、修理子の置き換えでは candidate(ADR 0449 決定7)。組の線は requireReplaceable。 */
function foldInto(
  db: Db,
  declarations: Declarations,
  { replaces, successor_id, author }: { replaces: number[]; successor_id: number; author: Actor },
  origin: EventOrigin,
  at: Date,
): { entry_id: number; event_ids: number[] } {
  if (replaces.length === 0) throw new DomainError("a fold needs at least one entry to replace");
  const successor = requireEntry(db, successor_id);
  const sight = declaredSight(declarations);
  const rows = replaces.map((id) => requireEntry(db, id));
  for (const row of rows) {
    // ADR 0435 決定1: 畳みも置き換えと同じく、別の登録の記録を今の登録の後継へ運ばない
    requireSupersedable(sight, row);
    if (row.id === successor_id) throw new DomainError("an entry cannot be its own successor");
    requireReplaceable(row, successor);
  }
  return {
    entry_id: successor_id,
    event_ids: rows.map((row) => appendInvalidation(db, row, "superseded", successor_id, author.name, origin, at, { activity: author.activity })),
  };
}

/** 置き換えの組の門(畳みと承認を待つ置き換えが共有する): 種別の線と、Definition を別 path の Definition へは置き換えない線 —— path を跨ぐ
 *  定義の superseded は枝ごとの移動の統合だけが書く(ADR 0177 決定6)。 */
function requireReplaceable(row: EntryRow, successor: EntryRow): void {
  requireSuccessorKind(row, successor, "superseded");
  if (row.kind === "definition" && successor.kind === "definition" && row.path !== successor.path) {
    throw new DomainError(
      `definition ${row.id} at ${row.path} cannot be replaced by a definition at ${successor.path}: a definition is replaced only at its own path — merge branches with move_memory_branch and merge: true`,
    );
  }
}

/** 覆いの門(ADR 0161 決定6・追記7): meta-review の直接の畳みは、後継の scope が盤面全体か各 replaces と同じで、宛先が全員か
 *  各 replaces と同じときだけ。scope を変える畳みは移動の側で、狭める置き換えは人間の判断。 */
function requireCovers(db: Db, writer: string, successor: { scope: string | null; addressee: string | null }, replaced: EntryRow[]): void {
  for (const row of replaced) {
    requireRepairKeepsScope(db, writer, row.scope, successor.scope, `replacing memory entry ${row.id} in ${scopeText(row.scope)} with a successor in ${scopeText(successor.scope)}`);
    if (successor.scope !== null && successor.scope !== row.scope) {
      throw new DomainError(`the successor in scope ${successor.scope} does not cover memory entry ${row.id} in scope ${row.scope ?? "whole board"}: the successor must be whole-board or in the same scope`);
    }
    if (successor.addressee !== null && successor.addressee !== row.addressee) {
      throw new DomainError(`the successor addressed to ${successor.addressee} does not cover memory entry ${row.id} addressed to ${row.addressee ?? "every agent"}: the successor must address every agent or the same agent`);
    }
  }
}

/** meta-review の畳み(issue #619 / ADR 0122 決定1 / ADR 0161 決定2・6): foldMemoryEntries に meta-review の門を掛ける。
 *  後継は新しく書く Knowledge(`based_on_decision` の decision(推論)を出所に)か、既にある approved の `successor_id` のどちらか一方で、
 *  どちらも replaces を覆う(requireCovers)。新しく書く後継は candidate で誰にも届かず、replaces はその承認まで無効化しない(ADR 0449 決定6・7)。組(Knowledge → Knowledge、Behavior / Exemplar ↔)は種別の線が持ち、approved の
 *  Behavior / Exemplar は承認の線なので consolidate の提案へ回す。Definition → Definition は同じ path に限られ、覆う後継(盤面全体か
 *  同じ scope)は同じ path に並べない(ADR 0178)ので、ここでは起きない。 */
export function foldMemory(
  db: Db,
  deps: MemoryWriteDeps,
  metaReviewId: string,
  input: Partial<Omit<EntryInput, "source" | "original" | "author"> & { based_on_decision: number; successor_id: number }> & {
    replaces: number[];
    author: MemoryEntryFields["author"];
  },
  origin: EventOrigin,
  at: Date,
): { entry_id: number; event_ids: number[]; event_id: number; question_id?: string } {
  const { declarations } = deps;
  const { replaces, successor_id, author, ...draft } = input;
  if ((successor_id === undefined) === Object.values(draft).every((value) => value === undefined)) {
    throw new DomainError("fold_memory takes exactly one of successor_id (an existing approved entry) and scope, path, title, text and based_on_decision (a new knowledge entry)");
  }
  requireNamed(db, metaReviewId, replaces.map((memory_entry) => ({ memory_entry })));
  return withWriteRecord(db, { taskId: metaReviewId, agent: author.name }, at, () => {
    const replaced = replaces.map((id) => requireNotApprovedBehaviorOrExemplar(db, id));
    if (successor_id === undefined) {
      const { scope, path, title, text, based_on_decision } = draft;
      if (scope === undefined || path === undefined || title === undefined || text === undefined || based_on_decision === undefined) {
        throw new DomainError("a new knowledge entry needs scope, path, title, text and based_on_decision");
      }
      // ADR 0449 決定6・7: 新しい後継は candidate で、replaces は承認まで生きたまま(後継の作成 event が置き換えを持つ)—— その承認の提案 question を立てる
      const source = { event_id: requireDecision(db, based_on_decision, metaReviewId) };
      // ADR 0449 決定7: 畳む candidate が承認を待っていた置き換えも継ぐ —— candidate は承認されないまま消えるので、継がないと旧エントリが後継と並んで残る
      const carried = replaced
        .filter((row) => row.state === "candidate")
        .flatMap((row) => pendingTails(db, bodyOrigins(db), restoredAs(db), row.id))
        .filter((id) => requireEntry(db, id).invalidation_reason === null);
      const supersedes = [...new Set([...replaces, ...carried])];
      const successor = requireEntry(db, recordKnowledge(db, deps, { scope, path, title, text, author, source, supersedes }, origin, at).entry_id);
      requireCovers(db, metaReviewId, successor, replaced);
      const { line } = getEvent(db, based_on_decision)!.payload as Extract<EventPayload, { kind: "decision_logged" }>;
      return { entry_id: successor.id, event_ids: [], ...raiseProposal(db, metaReviewId, approvalOf(db, declarations, successor), line, author.name, at) };
    }
    requireCovers(db, metaReviewId, requireEntry(db, successor_id), replaced);
    return foldMemoryEntries(db, declarations, { replaces, successor_id, author }, origin, at);
  });
}

type Actor = MemoryEntryFields["author"];

/** 移動の本体(ADR 0162 決定4・5)。盤面が本文の側 —— title・text・原文・宛先・注釈・出所・書き手・状態・版 —— を写して新しい
 *  scope / path に複製を作り、旧を `path_moved` で複製へ指す(「本文は同じ」は申告でなくここが保証する)。複製は新規の書き込みでは
 *  ないので書き込みの門(approved の Behavior / Exemplar は人間だけ・人間の Knowledge は出所なし・注釈の再検査)を掛けない。出所が
 *  自身の宣言なら複製も自身の宣言(ADR 0162 追記)。移した者は両方の event の activity に載る。移される Definition の置き場に、
 *  一緒に移されない生きた Definition があれば衝突 —— エントリ1件の移動(merge が undefined)は畳むよう促して拒む。枝ごとの移動は
 *  merge なら衝突する各 Definition を置き場の定義の `superseded` にし(複製は作らない)、merge が無ければ衝突の組をすべて名指して
 *  拒み、merge で衝突が無くても拒む(ADR 0177 決定1〜3)。questionId は提案の承認が適用する移動の印(meta-review の産物、ADR 0151 決定3)で、
 *  その時は衝突の組が question の見せた組(onto —— 無ければ移るだけ)と違えば拒む。`kept` は複製が記録を継ぐ前のエントリ(省略は移される行)で、
 *  null は人間の引き継ぎ —— 同じ scope でも行き先の今の宣言で記録を付ける(ADR 0435 決定3)。1 transaction。 */
function moveEntries(
  db: Db,
  declarations: Declarations,
  moves: Array<{ old: EntryRow; scope: string | null; path: string; kept?: EntryRow | null; onto?: number }>,
  mover: Actor,
  origin: EventOrigin,
  at: Date,
  merge?: boolean,
  questionId?: string,
) {
  const question = questionId === undefined ? {} : { question_id: questionId };
  const by = questionId === undefined ? { activity: mover.activity } : { question_id: questionId };
  const moving = new Set(moves.map(({ old }) => old.id));
  // 衝突の判定と複製が同じ記録を見るよう、継ぐ前のエントリはここで1度だけ決める
  const planned = moves.map(({ kept, ...move }) => ({ ...move, from: kept === null ? undefined : (kept ?? move.old) }));
  return db.transaction(() => {
    const since = memoryWatermark(db);
    const into = new Map<number, number>();
    const collisions: string[] = [];
    const sight = declaredSight(declarations);
    for (const { old, scope, path, from, onto } of planned) {
      if (from !== undefined && old.scope === scope && old.path === path) throw new DomainError(`memory entry ${old.id} is already at ${path} in this scope`);
      if (old.kind !== "definition") continue;
      const defined = liveDefinitions(db, sight, { scope, ...stampedRecord(db, declarations, scope, from) }, path, old.state).find((id) => !moving.has(id));
      if (questionId !== undefined && defined !== onto) {
        throw new DomainError(
          `this question shows definition #${old.id} ${onto === undefined ? "only moving" : `replaced by #${onto}`}, but approving now would ${defined === undefined ? "only move it" : `replace it with #${defined}`}: ` +
            "reject it, or defer it so it can be proposed again with what it replaces now",
        );
      }
      if (defined === undefined) continue;
      if (merge === undefined) throw new DomainError(`branch ${path} is already defined in that scope by entry ${defined}: fold the two definitions into one instead of moving`);
      // 衝突は同じ状態どうし(liveDefinitions)—— candidate は candidate の後継になれない
      if (merge && old.state === "candidate") throw new DomainError(`definitions ${old.id} and ${defined} at ${path} are both unapproved, so neither can replace the other: invalidate one of them first`);
      into.set(old.id, defined);
      collisions.push(`definition ${old.id} onto definition ${defined} at ${path} in scope ${scope ?? "whole board"}`);
    }
    if (!merge && collisions.length > 0) {
      throw new DomainError(`the move would land ${collisions.join(", ")}: pass merge: true to fold each into the definition already there and move the rest`);
    }
    if (merge && collisions.length === 0) throw new DomainError("merge: true, but no moved definition lands on a path already defined in its scope: move without merge");
    const folded = [...into].map(([entry_id, successor_id]) => {
      invalidateMemoryEntry(db, { entry_id, reason: "superseded", successor_id }, mover.name, origin, at, by);
      return { entry_id, successor_id };
    });
    const moved = planned
      .filter(({ old }) => !into.has(old.id))
      .map(({ old: row, scope, path, from }) => {
        const old = rowToEntry(row);
        const copy = copyBody(db, declarations, old, { scope, path }, from, mover, origin, at, { ...question, ...(old.version === null ? {} : { version: old.version }) });
        invalidateMemoryEntry(db, { entry_id: old.id, reason: "path_moved", successor_id: copy }, mover.name, origin, at, by);
        return { entry_id: old.id, successor_id: copy };
      });
    requireOneTree(db, declarations, since);
    return { moved, folded };
  })();
}

/** 置き場(scope と記録)の path に生きている、同じ記録の線で同じ状態の Definition の id(移動・復元の置き場の門 —— 一意性は状態ごと、
 *  defineMemoryBranch)。置き場が今の宣言で数える行なら
 *  数える行を、そうでなければ(別の登録の記録)同じ線の行 —— 同じ repo の記録、または commit を問わず commit の記録 —— を数える。
 *  どちらでも1つの線の下に生きた Definition は1つ(ADR 0435 決定1。
 *  記録を跨いで合わせる時の衝突は引き継ぎと移動の `merge`)。 */
function liveDefinitions(db: Db, sight: DeclaredSight, place: Recorded, path: string, state: MemoryEntryFields["state"]): number[] {
  // commit の記録は、どの commit で書いたかを問わず1つの線 —— 視界の外の commit 同士は今の checkout で比べられない
  const sameLine = sight.counted(place)
    ? sight.counted
    : (row: Recorded) => row.declared_repo === place.declared_repo && (row.declared_commit === null) === (place.declared_commit === null);
  return (
    db.prepare("SELECT * FROM memory_entries WHERE kind = 'definition' AND invalidation_reason IS NULL AND path = ? AND scope IS ? AND state = ?").all(path, place.scope, state) as EntryRow[]
  ).flatMap((row) => (sameLine(row) ? [row.id] : []));
}

/** 本文の側の複製(移動と復元が共有する): 出所・書き手・状態ごと写して place に作り、写した者を作成 event の activity に載せる。
 *  `kept` は記録を継ぐ前のエントリ(stampedRecord —— 同じ scope なら継ぎ、別の workspace へは行き先の今の宣言)。mark は移動が継ぐ版か、
 *  復元の復元元。返り値は複製の id。 */
function copyBody(
  db: Db,
  declarations: Declarations,
  old: MemoryEntry,
  place: Pick<MemoryEntryFields, "scope" | "path">,
  kept: Recorded | undefined,
  actor: Actor,
  origin: EventOrigin,
  at: Date,
  mark: { version?: number; restored_from?: number; question_id?: string },
): number {
  const { id: _id, version: _version, source: _source, declared_repo: _repo, declared_commit: _commit, ...body } = old;
  const entry = { ...body, ...place, ...stampedRecord(db, declarations, place.scope, kept), source: inheritableSource(old) ?? null };
  return placeEntry(db, entry, { actorId: actor.name, origin, at, marks: { activity: actor.activity, ...mark } });
}

/** 復元元の id → 復元の複製の id(ADR 0163 追記 #1059)。正本は複製の作成 event の restored_from で、旧の行に列は持たない。
 *  一度復元した旧は再び復元できないので復元元ごとに高々1つ。 */
function restoredAs(db: Db): Map<number, number> {
  return new Map(
    (
      db
        .prepare("SELECT json_extract(payload, '$.restored_from') AS old, id FROM events WHERE kind = 'memory_entry_created' AND json_extract(payload, '$.restored_from') IS NOT NULL")
        .all() as Array<{ old: number; id: number }>
    ).map(({ old, id }) => [old, id]),
  );
}

/** 本文が同じ後継の鎖(row 自身から末尾まで): `path_moved` の後継と、restored を渡せば復元の複製(ADR 0167 決定1)。
 *  どちらの複製も旧より後の行なので鎖は閉じない。 */
function sameBodyChain(db: Db, row: EntryRow, restored?: Map<number, number>): EntryRow[] {
  const chain = [row];
  for (;;) {
    const last = chain.at(-1)!;
    const next = last.invalidation_reason === "path_moved" ? last.successor_id : restored?.get(last.id);
    if (next == null) return chain;
    chain.push(requireEntry(db, next));
  }
}

/** id の `path_moved` の鎖の末尾(id 自身か、最後に移した複製)。提案 question の pin の照合・適用(ADR 0162 決定6)と、
 *  復元が見る後継の生死が読む。 */
export function movedTail(db: Db, id: number): EntryRow {
  return sameBodyChain(db, requireEntry(db, id)).at(-1)!;
}

/** 復元(ADR 0163): 無効化済みのエントリ(4種別、状態は問わない)の本文の側を同じ scope / path に写して新エントリにする ——
 *  移動の複製と同じ形で新規の書き込みの門は掛けず、版は継がない(approved なら版は複製の作成 event)。旧の行は触らず、旧を pin して
 *  いた提案 question も戻さない。`path_moved` と一度復元した旧は複製の側を扱う(移し戻すか、落ちた複製を復元する —— 追記 #1059)
 *  ので拒み、後継が生きている間も拒む —— 後継の `path_moved` の鎖は末尾までたどる(`superseded` はたどらない)。Definition は同じ枝に同じ状態の生きた Definition があれば拒む。 */
export function restoreMemoryEntry(
  db: Db,
  declarations: Declarations,
  input: { entry_id: number; restorer: Actor },
  origin: EventOrigin,
  at: Date,
): { entry_id: number; event_id: number } {
  return db.transaction(() => {
    const since = memoryWatermark(db);
    const row = requireEntry(db, input.entry_id);
    if (row.invalidation_reason === null) throw new DomainError(`memory entry ${row.id} is not invalidated`);
    if (row.invalidation_reason === "path_moved") {
      throw new DomainError(`memory entry ${row.id} was moved to entry ${row.successor_id}: move that copy back, or restore it if it was invalidated`);
    }
    const copy = restoredAs(db).get(row.id);
    if (copy !== undefined) throw new DomainError(`memory entry ${row.id} was already restored as entry ${copy}: handle that copy instead`);
    const successor = row.successor_id === null ? undefined : movedTail(db, row.successor_id);
    if (successor && successor.invalidation_reason === null) {
      throw new DomainError(`memory entry ${row.id} was replaced by the live successor ${successor.id}: invalidate that first`);
    }
    const [defined] = row.kind === "definition" ? liveDefinitions(db, declaredSight(declarations), row, row.path, row.state) : [];
    if (defined) throw new DomainError(`branch ${row.path} is already defined in that scope by entry ${defined}: invalidate it first`);
    const old = rowToEntry(row);
    const id = copyBody(db, declarations, old, { scope: old.scope, path: old.path }, row, input.restorer, origin, at, { restored_from: old.id });
    requireOneTree(db, declarations, since);
    return { entry_id: id, event_id: id };
  })();
}

/** エントリ1件の移動(ADR 0162 決定4): 4種別の未無効化の approved か candidate を、scope(null = 盤面全体)と path へ。
 *  Definition で変えられるのは scope だけ —— path を変えると配下の leaf が旧 path に残るので枝ごとの移動へ(ADR 0176 決定7)。
 *  人間の面と meta-review の `move_memory`(moveMemoryByMetaReview)が共有する。返り値は複製。 */
export function moveMemory(
  db: Db,
  declarations: Declarations,
  input: { entry_id: number; scope: string | null; path: string; mover: Actor },
  origin: EventOrigin,
  at: Date,
): { entry_id: number; event_id: number } {
  const old = requireEntry(db, input.entry_id);
  const path = checkedPath(input.path);
  if (old.kind === "definition" && old.path !== path) {
    throw new DomainError(`memory entry ${old.id} is the definition of branch ${old.path}: move the whole branch with move_memory_branch to change its path`);
  }
  const { successor_id } = moveEntries(db, declarations, [{ old, scope: input.scope, path }], input.mover, origin, at).moved[0]!;
  return { entry_id: successor_id, event_id: successor_id };
}

/** 枝ごとの移動(ADR 0162 決定4 / ADR 0177 決定1〜5): scope(null = 盤面全体)で path が P か P/… の未無効化エントリすべてを、
 *  to_scope の to_path + 残りの path へ1 transaction で。盤面全体 → 盤面全体なら全 workspace の同じ配下も運び、それぞれ自分の scope に
 *  残す(branchRows —— それ以外は scope の完全一致)。merge は行き先に定義があるという申告で、衝突する定義は行き先の定義へ畳む(moveEntries —— 衝突は scope ごと)。
 *  record は同じ名前の孤立の名指し(recordedBranchRows)で、運ぶ行は行き先の今の宣言で記録を付け直す(ADR 0435 決定3)。
 *  無効化済みは元の置き場に残る。返り値は旧 id → 複製の id と、畳んだ定義 → 畳み先の定義。 */
export function moveMemoryBranch(
  db: Db,
  declarations: Declarations,
  input: { scope: string | null; path: string; record?: SourceRecord; to_scope: string | null; to_path: string; merge?: boolean; mover: Actor },
  origin: EventOrigin,
  at: Date,
): ReturnType<typeof moveEntries> {
  const { scope, record, to_scope, merge, mover } = input;
  const path = checkedPath(input.path);
  const to_path = checkedPath(input.to_path);
  const rows = record ? recordedBranchRows(db, declarations, scope, path, record) : movedBranchRows(db, declarations, { scope, path, to_scope });
  if (rows.length === 0) throw new DomainError(`no live memory entry at ${path} or under it in this scope${record ? ` with the record ${JSON.stringify(record)}` : ""}`);
  // 盤面全体 → 盤面全体で運ぶ workspace の行は自分の scope に残るので記録もそのまま(stampedRecord)
  const moves = rows.map((old) => ({ old, scope: old.scope === scope ? to_scope : old.scope, path: to_path + old.path.slice(path.length), ...(record && { kept: null }) }));
  return moveEntries(db, declarations, moves, mover, origin, at, merge ?? false);
}

/** 枝ごとの移動が移す行(移動と meta-review の門が同じ集合を見る): branchRows のうち今の宣言で数える行(declaredSight の counted) ——
 *  登録のある名前で記録が食い違う行は残る(ADR 0435 決定1 —— 同じ名前の孤立は人間が記録で名指す、recordedBranchRows)。宣言の無い名前の行は名指された
 *  とおりに移す(ADR 0173 決定2)。 */
function movedBranchRows(db: Db, declarations: Declarations, branch: Parameters<typeof branchRows>[1]): EntryRow[] {
  const { counted } = declaredSight(declarations);
  return branchRows(db, branch).filter(counted);
}

/** 移動元の記録の名指し(ADR 0435 決定3): 書いた時点の宣言の repo か、repo の無い宣言なら書いた時点の commit(完全一致)。 */
type SourceRecord = z.infer<typeof sourceRecordSchema>;

/** 人間が名前と記録の組で名指した枝の行(ADR 0435 決定3): scope の枝のうち記録が record の行だけ。今の登録の行は孤立でないので拒む ——
 *  記録は引き継ぎ以外で書き換えない(git が答えられない記録も拒む側)。 */
function recordedBranchRows(db: Db, declarations: Declarations, scope: string | null, path: string, record: SourceRecord): EntryRow[] {
  if (scope === null) throw new DomainError("whole-board entries carry no record: name a record only with a workspace");
  const repo = "repo" in record ? recordedForm({ path: "/", repo: record.repo }) : null;
  const rows = branchRows(db, { scope, path, to_scope: scope }).filter((row) =>
    "repo" in record ? row.declared_repo === repo : row.declared_repo === null && row.declared_commit === record.commit,
  );
  if (declarations(scope) && rows.some(declaredSight(declarations).counted)) {
    throw new DomainError(`the record ${JSON.stringify(record)} is not known to differ from the current declaration of workspace ${scope}: omit the record to move entries of its current registration`);
  }
  return rows;
}

/** 枝ごとの移動が移す行(移動と meta-review の門が同じ集合を見る): scope(完全一致)で path が P か P/… の未無効化エントリ。
 *  盤面全体 → 盤面全体で盤面全体に1件でもあれば、全 workspace の同じ配下も足す(ADR 0177 決定5)。id 順。 */
function branchRows(db: Db, { scope, path, to_scope }: { scope: string | null; path: string; to_scope: string | null }): EntryRow[] {
  const under = (db.prepare("SELECT * FROM memory_entries WHERE invalidation_reason IS NULL ORDER BY id").all() as EntryRow[]).filter((row) => atOrUnder(row.path, path));
  const own = under.filter((row) => row.scope === scope);
  return scope === null && to_scope === null && own.length > 0 ? under : own;
}

/** meta-review の `move_memory`(ADR 0176 決定1〜4): 4種別の approved / candidate を同じ scope の中で直接移せる。盤面全体へ広げる移動は
 *  提案の op move が持つ(requireSameScope、ADR 0449 決定6)。書き手は継ぎ、移した meta-review は activity に載るので自身の移動は次の周期の
 *  材料にならない(ADR 0151)。人間の面は moveMemory を直接呼ぶ。記憶の修理子も同じ関数で、門は対象で切り替わる(entryReach、ADR 0281)が、
 *  修理子は逆操作を除き scope を変えない(requireRepairKeepsScope、ADR 0285 決定2)。 */
export function moveMemoryByMetaReview(
  db: Db,
  declarations: Declarations,
  input: Parameters<typeof moveMemory>[2],
  origin: EventOrigin,
  at: Date,
  writer: string,
): { entry_id: number; event_id: number } {
  return withWriteRecord(db, { taskId: writer, agent: input.mover.name }, at, () =>
    db.transaction(() => {
      const old = requireEntry(db, input.entry_id);
      // 書き込みが移したエントリを移す前の置き場へ戻すのは逆操作なので門を掛けない(ADR 0252 決定4)
      const back =
        entryReach(db, writer, old.id) === "write" &&
        objectedWrites(db, writer)
          .flatMap((w) => w.moved.map((id) => requireEntry(db, id)))
          .some((prev) => prev.scope === input.scope && prev.path === checkedPath(input.path) && movedTail(db, prev.id).id === old.id);
      if (!back) {
        requireCurrentRegistration(declarations, old);
        requireSameScope(db, writer, old.scope, input.scope);
      }
      return moveMemory(db, declarations, input, origin, at);
    })(),
  );
}

/** meta-review の `move_memory_branch`(ADR 0176 決定1 / ADR 0177 決定5): scope の門(requireSameScope)を掛けてから、人間の面と同じ本体で
 *  移す。盤面全体へ広げる枝ごとの移動は提案の op move が持つ(ADR 0449 決定6)。記憶の修理子も同じ関数で、枝は射程(requireBranchReach)に
 *  入っていなければ拒む(ADR 0281)。 */
export function moveMemoryBranchByMetaReview(
  db: Db,
  declarations: Declarations,
  input: Omit<Parameters<typeof moveMemoryBranch>[2], "record">,
  origin: EventOrigin,
  at: Date,
  writer: string,
): ReturnType<typeof moveMemoryBranch> & { event_id: number } {
  return withWriteRecord(db, { taskId: writer, agent: input.mover.name }, at, () =>
    db.transaction(() => {
      requireBranchReach(db, writer, input.scope, checkedPath(input.path));
      requireSameScope(db, writer, input.scope, input.to_scope);
      return moveMemoryBranch(db, declarations, input, origin, at);
    })(),
  );
}

/** 別の登録の記録は meta-review が動かさない(ADR 0435 決定1)—— 盤面全体へ広げればどの workspace にも届く(移すのは人間の扉、moveMemoryBranch の record)。 */
function requireCurrentRegistration(declarations: Declarations, row: EntryRow): void {
  if (!declaredSight(declarations).counted(row)) {
    throw new DomainError(`memory entry ${row.id} was written under an earlier registration of workspace ${row.scope} (its record does not match the current declaration): a meta-review does not move it`);
  }
}

/** meta-review の直接の移動の scope の門: 同じ scope の中だけ。盤面全体へ広げる移動は人間が承認した範囲の外へ同じ文を届けるので提案へ
 *  (ADR 0449 決定6)、狭める・workspace を跨ぐ移動は人間の操作(ADR 0176 決定2)。 */
function requireSameScope(db: Db, writer: string, from: string | null, to: string | null): void {
  requireRepairKeepsScope(db, writer, from, to, `moving from ${scopeText(from)} to ${scopeText(to)}`);
  if (to === from) return;
  if (to !== null) {
    throw new DomainError(
      `a meta-review moves entries in scope ${from ?? "whole board"} only within it or to the whole board: narrowing to a workspace or moving between workspaces is the human's`,
    );
  }
  throw new DomainError(`widening from ${scopeText(from)} to the whole board takes the human's approval: propose it with propose_memory_change op move`);
}

/** 広げる移動を提案できる行の門(ADR 0176 決定3〜5): approved の Behavior / Exemplar と open な提案 question が名指すエントリ(既存の後継も
 *  数える)を1件でも含めば全体を拒み、すべて名指す。 */
function requireWidenable(db: Db, rows: EntryRow[]): void {
  const blocked = rows.flatMap((row) => {
    const questions = openProposalsPinning(db, row.id, true);
    if (questions.length > 0) return [`memory entry ${row.id} (named by open proposal question ${questions.join(", ")})`];
    if ((row.kind === "behavior" || row.kind === "exemplar") && row.state === "approved") return [`memory entry ${row.id} (an approved ${row.kind})`];
    return [];
  });
  if (blocked.length > 0) {
    throw new DomainError(`a meta-review cannot change the scope of ${blocked.join(", ")}`);
  }
}

/** 記憶の修理子の書き込みは対象の scope に留まる(ADR 0285 決定2): memory_repair の書き手なら、scope を変える移動・畳み・supersedes
 *  を、盤面全体へ広げる向きも含めて拒む。requireSameScope / requireCovers が meta-review の規則より先に見るので、修理子はそちらの拒否文に届かない。
 *  修理子でない書き手(meta-review)は門を持たない。 */
function requireRepairKeepsScope(db: Db, writer: string, from: string | null, to: string | null, act: string): void {
  if (from !== to && getTask(db, writer)?.type === "memory_repair") {
    throw new DomainError(`a memory repair keeps entries in their scope: ${act} is the human's or the meta-review's`);
  }
}

const scopeText = (scope: string | null) => (scope === null ? "the whole board" : `scope ${scope}`);

/** 修理 task の書き手(ADR 0252 決定4): 修理 task の id と agent 名。修理の書き込みも書き込みの記録になる(書き手は worker_verb)。 */
type Repairer = { taskId: string; agent: string };

/** 異議された書き込み1つがしたこと(ADR 0252 決定4): 新しく作ったエントリ、移したエントリ(`path_moved` の旧 —— 複製は旧の鎖が持つ)、
 *  落としたエントリ(それ以外の無効化)。 */
type WriteTouch = { created: number[]; moved: number[]; dropped: number[] };

const objectedRows = (db: Db, taskId: string): EventRow["payload"][] => objectedRowIds(db, taskId).flatMap((id) => getEvent(db, id)?.payload ?? []);

/** 異議された記憶の書き込み(memory_written の行)がしたこと。 */
function objectedWrites(db: Db, taskId: string): WriteTouch[] {
  return objectedRows(db, taskId).flatMap((row) => {
    if (row.kind !== "memory_written") return [];
    const moved = row.invalidated.map((id) => requireEntry(db, id)).filter((old) => old.invalidation_reason === "path_moved");
    const copies = new Set(moved.map((old) => old.successor_id));
    const movedIds = moved.map((old) => old.id);
    return [{ created: row.created.filter((id) => !copies.has(id)), moved: movedIds, dropped: row.invalidated.filter((id) => !movedIds.includes(id)) }];
  });
}

/** memory_repair が運ぶ行の種類(ADR 0281): 書き込みの行と判断の行。判断の行が無ければ書き込みの側(行の無い修理子も今どおり)。
 *  `reads` は meta-review の id 読み(read_memory_entries)を持つか —— 判断の行を運ぶか、行の主題を持つ(親の主題の読み手、ADR 0283 決定3)。
 *  MCP の登録と memoryRepairVerbs(Codex の宣言)はどちらもこの組から引く。 */
export function memoryRepairKinds(db: Db, taskId: string): { writes: boolean; judgments: boolean; reads: boolean } {
  const judgments = repairJudgments(db, taskId, "memory").length > 0;
  return {
    writes: !judgments || objectedRows(db, taskId).some((row) => row.kind === "memory_written"),
    judgments,
    reads: judgments || lineageSubjectOf(db, taskId) !== null,
  };
}

/** memory_repair の記憶の verb(ADR 0281): 書き込みの行の修理 verb、判断の行の memory meta-review の verb、両方なら名前の集合の和。
 *  行の主題を持つ修理子は運ぶ行を問わず meta-review の id 読みを持つ(ADR 0283 決定3)。
 *  Codex の `enabled_tools` が読み、MCP の登録は memoryRepairKinds で同じ組を登録する。 */
export function memoryRepairVerbs(db: Db, taskId: string): string[] {
  const { writes, judgments, reads } = memoryRepairKinds(db, taskId);
  return [...new Set([...(writes ? MEMORY_REPAIR_VERBS : []), ...(judgments ? MEMORY_META_REVIEW_VERBS : []), ...(reads ? ["read_memory_entries"] : [])])];
}

/** ids と、そこから後に移された複製(`path_moved` の鎖の先)。 */
const withMovedCopies = (db: Db, ids: number[]) => ids.flatMap((id) => sameBodyChain(db, requireEntry(db, id)).map((row) => row.id));

/** 修理の書き込み1回: 書き込みの記録で包み、異議された書き込みが無ければ拒む。 */
function repairWrite<T extends object>(db: Db, repairer: Repairer, at: Date, write: (writes: WriteTouch[]) => T): T & { event_id: number } {
  return withWriteRecord(db, repairer, at, () => {
    const writes = objectedWrites(db, repairer.taskId);
    if (writes.length === 0) throw new DomainError("memory repair verbs are only for a repair task opened on an objection to a memory write");
    return write(writes);
  });
}

/** 対象が reach(異議された書き込みがしたことのうち、その操作が戻せるもの)に入っていることを確かめて行を返す。 */
function requireReach(db: Db, entryId: number, reach: number[], refusal: string): EntryRow {
  if (!reach.includes(entryId)) throw new DomainError(`memory entry ${entryId} ${refusal}`);
  return requireEntry(db, entryId);
}

/** 異議された書き込みが触ったエントリすべて(ADR 0252 決定4): 作った・移したエントリ(と、その後に移された複製)と落としたエントリ。 */
const touchedEntries = (db: Db, taskId: string) =>
  objectedWrites(db, taskId).flatMap((w) => [...withMovedCopies(db, w.created), ...withMovedCopies(db, w.moved), ...w.dropped]);

/** 置き換えが受けるのは、異議された書き込みが触ったエントリすべて。 */
const requireTouched = (db: Db, repairer: Repairer, entryId: number) =>
  requireReach(db, entryId, touchedEntries(db, repairer.taskId), "was not touched by the objected memory write: a repair changes only the entries that write created, invalidated or moved");

const repairActor = (repairer: Repairer): Actor => ({ activity: "worker_verb", name: repairer.agent });

/** 異議された判断の行が名指すエントリ(と、その後に移された複製)と枝。 */
function namedObjects(db: Db, taskId: string) {
  const judged = repairJudgments(db, taskId, "memory");
  return {
    entries: withMovedCopies(db, judged.flatMap((item) => ("memory_entry" in item ? [item.memory_entry] : []))),
    branches: judged.flatMap((item) => ("branch" in item ? [item] : [])),
  };
}

/** 判断の行が名指す枝の射程(ADR 0285 決定1): 名指された (path, scope) そのもの —— 盤面全体の枝は (path, 盤面全体) が名指されたときだけ。 */
const namesBranch = (named: ReturnType<typeof namedObjects>, path: string, scope: string | null) =>
  named.branches.some((b) => b.branch === path && b.scope === scope);

/** 同じ操作の verb の門が掛ける規則(ADR 0281 決定1): memory_repair の書き手なら、対象が異議された書き込みの射程にあれば修理の規則
 *  (write)、異議された判断の行が名指せば meta-review の規則(judgment)、どちらにも無ければ対象を名指して拒む。2つの射程は互いに素
 *  なので順は結果を変えない。修理子でない書き手(meta-review —— 主題の門は MCP の登録が持つ)は射程を持たない(meta)。 */
type Reach = "write" | "judgment" | "meta";

function entryReach(db: Db, writer: string, entryId: number): Reach {
  if (getTask(db, writer)?.type !== "memory_repair") return "meta";
  if (touchedEntries(db, writer).includes(entryId)) return "write";
  if (namedObjects(db, writer).entries.includes(entryId)) return "judgment";
  throw new DomainError(`memory entry ${entryId} was neither touched by the objected memory write nor named by the objected judgment: a memory repair changes only those`);
}

/** 判断の側にしかない verb(define_memory / fold_memory / propose_memory_change)の門(ADR 0281 決定4): memory_repair の書き手なら、
 *  対象は異議された判断の行が名指すものだけ —— 書き込みの射程には広げない。それ以外の書き手(meta-review)は門を持たない。 */
function requireNamed(db: Db, writer: string, items: MemoryJudgmentItem[]): void {
  if (getTask(db, writer)?.type !== "memory_repair") return;
  const named = namedObjects(db, writer);
  const outside = items.find((item) => ("memory_entry" in item ? !named.entries.includes(item.memory_entry) : !namesBranch(named, item.branch, item.scope)));
  if (outside) throw new DomainError(`${itemName(outside)} is not named by the objected judgment: a memory repair defines, folds and proposes only what that judgment names`);
}

/** 枝の射程の門(ADR 0281 決定2): memory_repair の書き手なら、書き込みが path に Definition を作った、または path かその下へエントリを
 *  移した(同じ scope)枝か、判断の行が名指す (path, scope) そのものの枝(namesBranch、ADR 0285 決定1)だけを通す ——
 *  配下に触っていない leaf があっても枝ごと動く。どちらの射程でも規則は同じ(scope の門)なので、どちらかだけを確かめる。修理子でない
 *  書き手(meta-review)は門を持たない。 */
function requireBranchReach(db: Db, writer: string, scope: string | null, path: string): void {
  if (getTask(db, writer)?.type !== "memory_repair") return;
  const writes = objectedWrites(db, writer);
  const into = [
    ...writes.flatMap((w) => w.created.map((id) => requireEntry(db, id))).filter((row) => row.kind === "definition" && row.path === path),
    ...writes.flatMap((w) => w.moved.map((id) => requireEntry(db, requireEntry(db, id).successor_id!))).filter((row) => atOrUnder(row.path, path)),
  ];
  if (into.some((row) => row.scope === scope) || namesBranch(namedObjects(db, writer), path, scope)) return;
  throw new DomainError(
    `${itemName({ branch: path, scope })} was neither defined nor moved into by the objected memory write, nor named by the objected judgment: a memory repair moves only those branches`,
  );
}

/** 逆操作 —— 書き込みが落としたエントリの復元(ADR 0163 の門はそのまま: 後継が生きている間は拒む)。 */
export function repairRestore(db: Db, declarations: Declarations, repairer: Repairer, input: { entry_id: number }, at: Date): { entry_id: number; event_id: number } {
  return repairWrite(db, repairer, at, (writes) => {
    requireReach(db, input.entry_id, writes.flatMap((w) => w.dropped), "was not invalidated by the objected memory write: a repair restores only an entry that write dropped");
    return restoreMemoryEntry(db, declarations, { entry_id: input.entry_id, restorer: repairActor(repairer) }, "worker", at);
  });
}

/** 枝ごとの移し戻し(逆操作、門は掛けない): 異議された書き込みが移したエントリのうち、今 scope の path かその配下に生きている複製を、
 *  定義も含めてそれぞれの書き込みの前の scope / path へ1 transaction で戻す。後から枝に入ったエントリは動かさない。盤面全体の枝では、
 *  書き込みが scope を変えずに運んだ workspace のエントリも戻す。 */
export function repairMoveBranchBack(db: Db, declarations: Declarations, repairer: Repairer, input: { scope: string | null; path: string }, at: Date): { moved: number; event_id: number } {
  return repairWrite(db, repairer, at, (writes) => {
    const path = checkedPath(input.path);
    const moves = writes
      .flatMap((w) => w.moved.map((id) => requireEntry(db, id)))
      .flatMap((old) => {
        const tail = movedTail(db, old.id);
        const here = tail.invalidation_reason === null && atOrUnder(tail.path, path) && (tail.scope === input.scope || (input.scope === null && tail.scope === old.scope));
        // 移し戻しは書き込みの前の置き場へ —— 記録も前のまま(ADR 0435 決定1)
        return here ? [{ old: tail, scope: old.scope, path: old.path, kept: old }] : [];
      });
    if (moves.length === 0) throw new DomainError(`the objected memory write moved no entry that now lives at ${path} or under it in this scope`);
    return { moved: moveEntries(db, declarations, moves, repairActor(repairer), "worker", at).moved.length };
  });
}

/** 置き換え: Knowledge / Definition だけを同じ scope / path の新しい本文に(出所の規則は worker の record_knowledge と同じ)。
 *  Behavior / Exemplar の本文を AI が変える経路は candidate → question のまま。 */
export function repairReplace(
  db: Db,
  deps: MemoryWriteDeps,
  repairer: Repairer,
  input: { entry_id: number; title?: string; text: string; source?: SourceInput },
  at: Date,
): { entry_id: number; event_id: number } {
  return repairWrite(db, repairer, at, () => {
    const row = requireTouched(db, repairer, input.entry_id);
    const { title, text, source } = input;
    // 書き込みの記録は repairWrite が書くので writer は渡さず、出所の種別の系譜だけ渡す(ADR 0449 決定2)
    const fields = { scope: row.scope, path: row.path, text, supersedes: [row.id], author: repairActor(repairer), writerTask: repairer.taskId };
    if (row.kind === "knowledge") {
      if (title === undefined) throw new DomainError("replacing a knowledge entry needs a title");
      // ADR 0449 決定7: 人間が異議を打った文は承認まで残さない —— 旧はその場で無効化し、後継は修理子の親(異議された task)の部分木の視界に入る candidate
      return recordKnowledge(db, deps, { ...fields, title, source }, "worker", at, undefined, "on_write");
    }
    if (row.kind !== "definition") throw new DomainError(`memory entry ${row.id} is a ${row.kind}: only knowledge entries and definitions are replaced here`);
    if (title !== undefined || source !== undefined) throw new DomainError("a definition takes neither a title nor a source: it is one line, the writer's own declaration");
    // ADR 0449 決定7 の例外は Definition も同じ
    return defineMemoryBranch(db, deps.declarations, fields, "worker", at, undefined, "on_write");
  });
}

/** LLM が合成した本文の出所 = 書き手が log_decision で書いた推論(meta-review の畳みと統合、RCA の Knowledge —— ADR 0115 追記)。
 *  書き手は呼んだ task で引く(events.task_id —— ADR 0120 決定1(a))。他 task の decision だと由来の連鎖が別の task に着地する。 */
export function requireDecision(db: Db, eventId: number, taskId: string): number {
  const event = getEvent(db, eventId);
  if (event?.kind !== "decision_logged") throw new DomainError(`event ${eventId} is not a logged decision`);
  if (event.task_id !== taskId) throw new DomainError(`event ${eventId} is not a decision of this task`);
  return eventId;
}

/** 人間の面(settings の HTTP / 管理MCP)の書き込み欄(spec #586 F)。workspace は null = 盤面全体、
 *  original_title / original_text は人間の原文で、original_language はその申告(管理MCP は原文を送るなら必須、WebUI は送らない
 *  —— ADR 0230)。申告が無ければ写しの一致か表示言語(ADR 0223 決定2)。出所欄は Behavior(任意)と Exemplar(supersedes の揃った出所を継ぐときだけ省ける)だけが持つ(ADR 0083 追記5 / ADR 0153 決定3)。 */
const originalLanguageSchema = z.enum(SUPPORTED_DISPLAY_LANGUAGES).optional();
const humanEntryFields = {
  workspace: requiredTextSchema.nullable(),
  path: requiredTextSchema,
  text: requiredTextSchema,
  original_text: z.string().optional(),
  original_language: originalLanguageSchema,
  /** 新エントリが置き換える approved のエントリ(ADR 0162 決定1)。 */
  supersedes: z.array(z.number().int().positive()).optional(),
};
/** 人間の書き込みの4 schema(Knowledge・Definition・Behavior・Exemplar)は、無いキー(Exemplar の original_* を含む)を黙って捨てず断るため、それぞれ明示的に strict(issue #1771)。 */
export const humanKnowledgeSchema = z.object({ ...humanEntryFields, title: requiredTextSchema, original_title: z.string().optional() }).strict();
export const humanDefinitionSchema = z.object(humanEntryFields).strict();
/** Behavior は Knowledge の欄 + 宛先(null = 全員)と任意の出所の Episode(ADR 0152 / ADR 0153 決定3)。 */
export const humanBehaviorSchema = humanKnowledgeSchema.extend({
  addressee: requiredTextSchema.nullable(),
  source_event_id: z.number().int().positive().optional(),
}).strict();
/** Exemplar の anchor が結べる case 描画の欄(ADR 0153 決定3 / ADR 0453 決定4)。schema・検査・verb の説明はこれから引く。 */
export const ANCHOR_FIELDS = ["decision", "steering", "tree_context", "completion_report"] as const;
/** Exemplar の注釈(ADR 0153 決定1・3)。anchor は case 描画の欄に結ぶ —— `whole` か、欄(ANCHOR_FIELDS)とその逐語部分文字列(tree_context は記録全体の描画、ADR 0453 決定4)。text は英語の正文、original は人間の原文で、original_language はその申告(注釈ごと —— ADR 0230)。 */
export const exemplarAnnotationSchema = z.object({
  anchor: z.union([z.literal("whole"), z.object({ field: z.enum(ANCHOR_FIELDS), quote: requiredTextSchema })]),
  polarity: z.enum(["imitate", "avoid"]),
  text: requiredTextSchema,
  original: z.string().transform(normalizeText).optional(),
  original_language: originalLanguageSchema,
});
type ExemplarAnnotation = Omit<z.infer<typeof exemplarAnnotationSchema>, "original" | "original_language"> & { original?: { text: string; language: string } };
/** meta-review の consolidate の注釈: 原文は人間のものなので持たない(渡されたら黙って捨てず断る)。 */
export const metaReviewAnnotationSchema = exemplarAnnotationSchema.omit({ original: true, original_language: true }).strict();
/** Exemplar は Behavior の置き場・title・宛先・supersedes・出所の Episode + 注釈の list。英語の title の原文は持たない。出所は
 *  supersedes の揃った出所を継ぐときだけ省ける(recordExemplar)。 */
export const humanExemplarSchema = humanBehaviorSchema.pick({ workspace: true, path: true, title: true, addressee: true, supersedes: true, source_event_id: true }).extend({
  annotations: z.array(exemplarAnnotationSchema),
}).strict();

/** memory の提案の approve に添える修正値(ADR 0152 決定2): 文言と宛先と Exemplar の注釈 list。置き場(path / scope)は動かさない。
 *  扉は形だけを見る —— candidate の種別ごとの拒否(Exemplar に text・原文、Behavior に注釈)は approveMemoryProposal が持つ。 */
const memoryAmendmentSchema = humanBehaviorSchema
  .pick({ title: true, text: true, addressee: true, original_title: true, original_text: true, original_language: true })
  .extend({ annotations: z.array(exemplarAnnotationSchema) })
  .partial()
  .strict()
  .refine((amendment) => Object.keys(amendment).length > 0, { message: "name at least one field" });
export type MemoryAmendment = z.infer<typeof memoryAmendmentSchema>;

/** 回答の `amendment` の検査。schema 違反は DomainError(扉は形を緩く受ける)。 */
export function parseMemoryAmendment(input: unknown): MemoryAmendment {
  const parsed = memoryAmendmentSchema.safeParse(input);
  if (!parsed.success) throw new DomainError(`a memory amendment takes title, text, addressee, original_title + original_text + original_language and annotations, nothing else: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  return parsed.data;
}

/** meta-review の invalidate_memory は後継なしで落とすだけ(ADR 0161 決定2): 後継 id は黙って捨てず断る。置き換えは畳みと
 *  定義の supersedes、置き場の変更は移動(`path_moved` を書くのは移動だけ)が持つ。 */
export const metaReviewInvalidationSchema = z.object({ reason: z.enum(INVALIDATION_REASONS).exclude(["superseded", "path_moved"]) }).strict();
/** 人間の面の無効化(ADR 0161 決定4)と提案の invalidate op の理由: meta-review と同じく後継なしで落とすだけで、`rejected` は
 *  提案 question の reject と meta-review の candidate の引退(issue #954)だけが書く。 */
export const invalidationSchema = metaReviewInvalidationSchema.extend({ reason: metaReviewInvalidationSchema.shape.reason.exclude(["rejected"]) });
/** 人間の面の移動(ADR 0162 決定4)。workspace null = 盤面全体。エントリ1件は移動先(口が entry_id を足す)、枝ごとは移動元と移動先と
 *  統合の申告 merge(ADR 0177 決定2)。record は移動元の同じ名前の孤立を名指す記録(ADR 0435 決定3)。 */
export const memoryMoveSchema = z.object({ workspace: humanEntryFields.workspace, path: requiredTextSchema });
const sourceRecordSchema = z.union([z.object({ repo: requiredTextSchema }).strict(), z.object({ commit: requiredTextSchema }).strict()]);
export const memoryBranchMoveSchema = z.object({
  workspace: humanEntryFields.workspace,
  path: requiredTextSchema,
  record: sourceRecordSchema.optional(),
  to_workspace: humanEntryFields.workspace,
  to_path: requiredTextSchema,
  merge: z.boolean().optional(),
});
/** 人間の面の既にある後継への畳み(ADR 0162 決定1)。 */
export const memoryFoldSchema = z.object({ replaces: z.array(z.number().int().positive()), successor_id: z.number().superRefine((value, ctx) => {
  const reason = whyNotPositiveInteger(value);
  if (reason) ctx.addIssue({ code: "custom", message: reason });
}) });

/** 一覧の絞り込み(HTTP の query と管理MCP が共有)。workspace は完全一致、board_wide は盤面全体だけ。 */
export const memoryListFilterSchema = z.object({
  workspace: requiredTextSchema.optional(),
  kind: z.enum(["knowledge", "behavior", "definition", "exemplar"]).optional(),
  state: z.enum(["candidate", "approved", "invalidated"]).optional(),
  path: z.string().optional(),
});

/** 人間の面(settings の HTTP / 管理MCP)の書き手・移した者。 */
export const HUMAN_AUTHOR = { activity: "human", name: HUMAN_ACTOR_ID } as const satisfies Actor;

/** 原文は title と text の揃いで持つか持たないか。英語の title を持たない Definition は、英語側と
 *  同じく原文も title = text(ADR 0015 五度目の精密化)。 */
export function humanEntryInput<T extends { workspace: string | null; original_title?: string; original_text?: string; original_language?: string }>(
  db: Db,
  { workspace, original_title, original_text, original_language, ...rest }: T,
) {
  const originalTitle = normalizeText(("title" in rest ? original_title : original_text) ?? "");
  const originalText = normalizeText(original_text ?? "");
  if (!originalTitle !== !originalText) throw new DomainError("an original needs both its title and its text");
  if (original_language && !originalText) throw new DomainError("original_language declares the language of an original: send it only with the original");
  return {
    ...rest,
    scope: workspace,
    original: originalTitle && originalText ? { title: originalTitle, text: originalText, language: original_language ?? getDisplayLanguage(db), declared: original_language !== undefined } : null,
    author: HUMAN_AUTHOR,
  };
}

/** worker の verb の Memory のスコープ = task の workspace に固定。走った task の列(pickup が埋める)、null なら盤面の
 *  既定を継ぐ。worker の verb(read verb も同じ helper を通るので込みで)と Board call の起草は null に解決されるなら
 *  拒否する(issue #623)。meta-review の専用 verb はここを通らず引数の scope を使う(ADR 0122 決定1)。 */
export function memoryScope(board: { workspace?: { name: string } }, task: Pick<Task, "workspace">): string {
  const scope = task.workspace ?? board.workspace?.name ?? null;
  if (scope === null) throw new DomainError("memory verbs need a task workspace — this board has none configured");
  return scope;
}

/** Behavior の candidate(spec #586 G の #358 向け seam)。宛先は agent 名 or null = 全員。
 *  承認は question を経由するので、ここでは作らない。 */
export function createBehaviorCandidate(
  db: Db,
  { declarations, resolveCommitCitation }: MemoryWriteDeps,
  input: EntryInput & { addressee: string | null },
  origin: EventOrigin,
  at: Date,
): { entry_id: number; event_id: number } {
  return db.transaction(() => {
    const since = memoryWatermark(db);
    const id = createEntry(db, declarations, { ...input, resolveCommitCitation, kind: "behavior", state: "candidate", original: null }, origin, at);
    requireOneTree(db, declarations, since);
    return { entry_id: id, event_id: id };
  })();
}

/** 人間が書く Behavior(ADR 0152 決定3・4): 書いた時点で approved。出所は任意で事例の Episode(decision_logged か
 *  worker_spawned の event、ADR 0153 決定3)。渡さなければ `supersedes` の出所が1つに揃うとき(1件の編集も)それを継ぎ
 *  (RCA 起草の帰責 event も —— case は編集後も引ける)、揃わなければ自身の作成 event(ADR 0162 決定3)。
 *  `amends` は修正値つき approve の candidate(approveMemoryProposal だけが渡す): 出所の継ぎ方は1件の編集と同じで、無効化は呼び手が持つ。 */
export function recordBehavior(
  db: Db,
  declarations: Declarations,
  input: Omit<EntryInput, "source"> & { addressee: string | null; source_event_id?: number; supersedes?: number[] },
  origin: EventOrigin,
  at: Date,
  mark?: { question_id: string },
  amends?: EntryRow,
): { entry_id: number; event_id: number } {
  const { source_event_id, supersedes, ...fields } = input;
  const cited = source_event_id === undefined ? undefined : citedEpisode(db, source_event_id);
  return writeSuperseding(db, declarations, supersedes, fields.author, origin, at, (replaced) => {
    const source = cited ?? sharedSource(amends ? [rowToEntry(amends)] : replaced);
    return createEntry(db, declarations, { ...fields, source, kind: "behavior", state: "approved", original: inheritedOriginal(fields.original, replaced) }, origin, at, mark, amends);
  });
}

/** Exemplar の注釈の検査(人間の write と meta-review の consolidate が共有、ADR 0153 決定3)。各 anchor の quote は書く時点の
 *  出所の case 描画のその欄に逐語で含まれなければ拒否する(欄は不変の記録なので以後も一致する)。case を描けない出所
 *  (commit・推論の decision)は事例にならない。形の検査も domain が持つ(扉は形を緩く受けてよい)。text は注釈の英語 text の
 *  連結 —— FTS・注入・既存の読み手はそれを読む。 */
function checkedAnnotations<T extends z.infer<typeof metaReviewAnnotationSchema>>(
  db: Db,
  source: MemorySource,
  raw: unknown,
  schema: z.ZodType<T>,
): { annotations: T[]; text: string } {
  const parsed = z.array(schema).min(1).safeParse(raw);
  if (!parsed.success) {
    throw new DomainError(`an exemplar needs at least one annotation, each with an anchor, a polarity and a non-empty text: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const rendered = renderCase(db, source);
  if (!rendered) throw new DomainError(`an exemplar's source must be a case the board can render: ${source.kind} ${source.ref}`);
  const { tree_context, completion_report } = rendered;
  const fieldTexts: Record<(typeof ANCHOR_FIELDS)[number], Array<string | null>> =
    "decisions" in rendered
      ? { decision: rendered.decisions, steering: [], tree_context: [tree_context], completion_report: [completion_report] }
      : { decision: [rendered.decision], steering: rendered.steering, tree_context: [tree_context], completion_report: [completion_report] };
  for (const { anchor } of parsed.data) {
    if (anchor !== "whole" && !fieldTexts[anchor.field].some((text) => text?.includes(anchor.quote))) {
      throw new DomainError(`the quote is not verbatim in the case's ${anchor.field}: ${JSON.stringify(anchor.quote)}`);
    }
  }
  return { annotations: parsed.data, text: parsed.data.map((a) => a.text).join("\n") };
}

/** 人間が書く Exemplar(ADR 0153 決定1・3): 書いた時点で approved。出所は事例の Episode(必須)で、渡さなければ `supersedes` の
 *  揃った出所を継ぐ(RCA 起草の帰責 event は事例に選べないので、それを出所に持つ approved の書き直しはこれだけが言える)。
 *  `amends` は注釈の修正値つき approve の candidate(approveMemoryProposal だけが渡す): 出所は candidate のものを継ぎ、無効化は呼び手が持つ。 */
export function recordExemplar(
  db: Db,
  declarations: Declarations,
  input: Omit<EntryInput, "text" | "source" | "original"> & { addressee: string | null; source_event_id?: number; supersedes?: number[]; annotations: unknown },
  origin: EventOrigin,
  at: Date,
  mark?: { question_id: string },
  amends?: EntryRow,
): { entry_id: number; event_id: number } {
  const { source_event_id, supersedes, annotations: raw, ...fields } = input;
  return writeSuperseding(db, declarations, supersedes, fields.author, origin, at, (replaced) => {
    const source = amends ? rowToEntry(amends).source : source_event_id !== undefined ? citedEpisode(db, source_event_id) : sharedSource(replaced);
    if (!source) throw new DomainError("an exemplar needs source_event_id, or supersedes whose entries share one source: it keeps that as its case");
    const { annotations: checked, text } = checkedAnnotations(db, source, raw, exemplarAnnotationSchema);
    const language = getDisplayLanguage(db);
    const annotationLanguage = (originalText: string) =>
      copiedOriginalLanguage({ text: originalText }, replaced.flatMap((r) => r.annotations ?? []).map((a) => a.original), language);
    const annotations = checked.map(({ original, original_language, ...annotation }) => {
      if (original_language && !original) throw new DomainError("an annotation's original_language declares the language of its original: send it only with the original");
      return original ? { ...annotation, original: { text: original, language: original_language ?? annotationLanguage(original) } } : annotation;
    });
    return createEntry(db, declarations, { ...fields, kind: "exemplar", state: "approved", text, original: null, annotations, source }, origin, at, mark, amends);
  });
}

/** 人間の面の case preview(ADR 0153 決定3): 事例に選べる event の描画。anchor の quote はここから選ぶ。帰責 event は
 *  選べないが RCA 起草から継いだ Exemplar の candidate の出所で、その注釈の修正値(issue #950)の anchor を選ぶために描く
 *  —— 決定に解かず帰責そのものを描く(steering はその帰責の分だけ、checkedAnnotations が照らすのと同じ描画)。 */
export function previewCase(db: Db, eventId: number): MemoryCase {
  return previewCaseWithLineIds(db, eventId).rendered;
}

/** previewCase に、steering か decisions の各行の event id を同じ順で添える —— 管理MCP の preview_case の続きの鍵(issue #1399)。 */
export function previewCaseWithLineIds(db: Db, eventId: number): { rendered: MemoryCase; lineIds: number[] } {
  if (getEvent(db, eventId)?.kind !== "objection_attributed") citedEpisode(db, eventId);
  const keyed = renderCaseWithLineIds(db, { kind: "event", ref: eventId });
  if (!keyed) throw new DomainError(`event ${eventId} is not a case the board can render`);
  return keyed;
}

function requireEntry(db: Db, id: number): EntryRow {
  const row = db.prepare("SELECT * FROM memory_entries WHERE id = ?").get(id) as EntryRow | undefined;
  if (!row) throw new DomainError(`no memory entry ${id}`);
  return row;
}

/** 無効化(削除は無い)。人間 / meta-review の判断で、エントリは approved 集合から外れる。
 *  mark は meta-review の産物の印(ADR 0151 決定3): 回答が刻む無効化は question_id、書き込みが刻む無効化は書き手の activity。
 *  返り値は memory_entry_invalidated の event id。 */
export function invalidateMemoryEntry(
  db: Db,
  input: { entry_id: number; reason: InvalidationReason; successor_id?: number },
  actorId: string,
  origin: EventOrigin,
  at: Date,
  mark?: { question_id: string } | { activity: MemoryEntryFields["author"]["activity"] },
): number {
  const { entry_id, reason, successor_id } = input;
  if (!INVALIDATION_REASONS.includes(reason)) throw new DomainError(`unknown invalidation reason: ${reason}`);
  if ((reason === "superseded" || reason === "path_moved") !== (successor_id !== undefined)) {
    throw new DomainError("a successor id is required for superseded / path_moved and only for them");
  }
  if (successor_id === entry_id) throw new DomainError("an entry cannot be its own successor");
  return db.transaction(() => {
    const replaced = requireEntry(db, entry_id);
    if (successor_id !== undefined && replaced.invalidation_reason === null) {
      const successor = requireEntry(db, successor_id);
      requireSuccessorKind(replaced, successor, reason);
      // 後継は注入に届く側でなければ置換の連鎖が行き止まる。移動の複製は旧の状態のまま(candidate は candidate、ADR 0162 決定5)
      const state = reason === "path_moved" ? replaced.state : "approved";
      if (successor.state !== state || successor.invalidation_reason !== null) {
        throw new DomainError(`successor ${successor_id} must be ${state === "approved" ? "an approved" : "a candidate"}, non-invalidated entry`);
      }
    }
    return appendInvalidation(db, replaced, reason, successor_id ?? null, actorId, origin, at, mark);
  })();
}

/** 無効化の書き込み(門を通った後): 行と memory_entry_invalidated を書き、pin する提案 question を陳腐化させる。無効化は高々1度。 */
function appendInvalidation(
  db: Db,
  replaced: EntryRow,
  reason: InvalidationReason,
  successorId: number | null,
  actorId: string,
  origin: EventOrigin,
  at: Date,
  mark?: { question_id: string } | { activity: MemoryEntryFields["author"]["activity"] },
): number {
  const entry_id = replaced.id;
  if (replaced.invalidation_reason !== null) throw new DomainError(`memory entry ${entry_id} is already invalidated`);
  markInvalidated(db, entry_id, reason, successorId);
  const eventId = appendEvent(db, {
    taskId: null,
    actorId,
    origin,
    payload: { kind: "memory_entry_invalidated", entry_id, reason, successor_id: successorId, ...mark },
    at,
  });
  // pin の陳腐化(ADR 0120 決定4): この entry を pin する open な提案 question を観測で決着させる。回答中の question は
  // answerQuestion が先に done にしているので、reject や承認の superseded が自分自身を決着させることは無い。移動は本文が
  // 同じなので決着させない —— pin は複製へたどる(ADR 0162 決定6)
  if (reason !== "path_moved") {
    for (const id of openProposalsPinning(db, entry_id, true)) {
      settleQuestionAsObserved(db, id, { kind: "memory_proposal_stale", question_id: id, entry_id, observed_event_id: eventId }, at);
    }
  }
  return eventId;
}

/** 種別の線(ADR 0161 決定1): Behavior ↔ Exemplar は superseded で互いに、それ以外は同じ種別だけ。 */
function requireSuccessorKind(replaced: EntryRow, successor: EntryRow, reason: InvalidationReason): void {
  const bothBehaviorOrExemplar = [replaced.kind, successor.kind].every((kind) => kind === "behavior" || kind === "exemplar");
  if (replaced.kind !== successor.kind && !(reason === "superseded" && bothBehaviorOrExemplar)) {
    throw new DomainError(`${replaced.kind} entry ${replaced.id} cannot be ${reason} by ${successor.kind} entry ${successor.id}`);
  }
}

/** meta-review が直接落とせるエントリ(ADR 0160 決定1): approved の Behavior / Exemplar は承認の線なので提案へ回す。
 *  無効化済みは提案にも回せないので先に断る。 */
function requireNotApprovedBehaviorOrExemplar(db: Db, id: number): EntryRow {
  const row = requireEntry(db, id);
  if (row.invalidation_reason !== null) throw new DomainError(`memory entry ${row.id} is already invalidated`);
  if ((row.kind === "behavior" || row.kind === "exemplar") && row.state === "approved") throw new DomainError(`memory entry ${row.id} is an approved ${row.kind}: propose it instead`);
  return row;
}

/** meta-review の無効化(ADR 0122 決定1 / ADR 0160 決定1 / ADR 0161 決定2): 後継なしで落とすだけ —— 置き換えは `fold_memory`・
 *  `define_memory` の supersedes・`moveMemory`・`moveMemoryBranch` が持つ。`rejected` は承認すべきでないと判断した candidate(種別は問わない)だけの引退(issue #954)。
 *  writer は meta-review か記憶の修理子の task で(門は entryReach、ADR 0281)、返り値はその書き込みの記録の id。 */
export function invalidateMemoryByMetaReview(
  db: Db,
  input: Parameters<typeof invalidateMemoryEntry>[1],
  actorId: string,
  origin: EventOrigin,
  at: Date,
  writer: string,
): number {
  if (input.reason === "superseded" || input.reason === "path_moved") {
    throw new DomainError(`invalidate_memory does not take ${input.reason}: replace with fold_memory, define_memory's supersedes, move_memory or move_memory_branch`);
  }
  return withWriteRecord(db, { taskId: writer, agent: actorId }, at, () => {
    const reach = entryReach(db, writer, input.entry_id);
    // 書き込みの射程は逆操作: 作ったエントリ(その後に移された複製も)だけを門なしで落とす。移動の複製は移し戻しで戻す(ADR 0252 決定4)
    const row =
      reach === "write"
        ? requireReach(db, input.entry_id, objectedWrites(db, writer).flatMap((w) => withMovedCopies(db, w.created)), "was not created by the objected memory write: a repair drops only an entry that write created — move a moved entry back instead")
        : requireNotApprovedBehaviorOrExemplar(db, input.entry_id);
    // rejected の門はどちらの射程にも掛ける —— 書き込みの射程にも candidate は入りうる(ADR 0281 帰結)
    if (input.reason === "rejected" && row.state !== "candidate") throw new DomainError(`rejected retires only a candidate; memory entry ${row.id} is not one`);
    return { event_id: invalidateMemoryEntry(db, input, actorId, origin, at, { activity: reach === "meta" ? "meta_review" : "worker_verb" }) };
  }).event_id;
}

/** この entry を pin する open な提案 question の id(陳腐化の hook と、同じ entry への二重提案の拒否が読む)。既存の後継は
 *  陳腐化の hook だけが数える(ADR 0160 決定3)。pin は `path_moved` の鎖の末尾で見る —— 移す前の id を pin する question も
 *  複製を pin している(ADR 0162 決定6)。 */
function openProposalsPinning(db: Db, entryId: number, successors: boolean): string[] {
  const open = db
    .prepare("SELECT id, question_proposal FROM tasks WHERE status = 'todo' AND json_extract(question_proposal, '$.kind') = 'memory'")
    .all() as Array<{ id: string; question_proposal: string }>;
  return open
    .filter(({ question_proposal }) => pinnedIds(JSON.parse(question_proposal) as MemoryProposal, successors).some((id) => movedTail(db, id).id === entryId))
    .map(({ id }) => id);
}

/** 提案が名指す entry の id(candidate・invalidate の target・移すエントリ・既存の後継 —— 後継は successors のときだけ)。 */
function namedIds(proposal: MemoryProposal, successors: boolean): number[] {
  if ("candidate_id" in proposal) return [proposal.candidate_id];
  if (proposal.op === "invalidate") return [proposal.target.id];
  if (proposal.op === "move") return proposal.moves.map(({ id }) => id);
  return successors ? [proposal.successor.id] : [];
}

/** 提案が pin した entry の id: 名指す entry(namedIds)と replaces。 */
const pinnedIds = (proposal: MemoryProposal, successors: boolean): number[] => [...namedIds(proposal, successors), ...proposal.replaces.map(({ id }) => id)];

/** 提案 question の移動の注釈(ADR 0162 決定6): 移された pin ごとに旧 id と末尾の id・path・scope。pin と detail は見せた時点の
 *  まま焼いてあるので、今の置き場は読むときにここで引く(承認 question の `approval` 注釈と同じ位置、issue #757)。 */
export function movedPins(db: Db, proposal: QuestionProposal<TierRef> | null): Array<{ id: number; tail_id: number; path: string; scope: string | null }> {
  if (proposal?.kind !== "memory") return [];
  return pinnedIds(proposal, true).flatMap((id) => {
    const tail = movedTail(db, id);
    return tail.id === id ? [] : [{ id, tail_id: tail.id, path: tail.path, scope: tail.scope }];
  });
}

/** pin 検査(ADR 0120 決定4): candidate が未無効化の candidate(4種別のどれでも —— ADR 0449 決定4。invalidate op は target、既存の後継の
 *  consolidate は後継の版が一致し未無効化)で、replaces の版が現在と一致し未無効化。各 pin は `path_moved` の鎖の末尾で
 *  照合し(ADR 0162 決定6)、返した末尾(名指す entry と replaces の id)へ適用する。
 *  approve も reject も、見せた状態に対してだけ適用する。op move の named は moves と同じ順、それ以外は1件。 */
function assertProposalFresh(db: Db, proposal: MemoryProposal): { named: [EntryRow, ...EntryRow[]]; replaced: number[] } {
  const pin = ({ id, version }: { id: number; version: number | null }) => ({ row: movedTail(db, id), version });
  // candidate は版を持たない —— version null の一致が「まだ candidate」を言う
  const named = (
    "candidate_id" in proposal ? [{ id: proposal.candidate_id, version: null }] : proposal.op === "invalidate" ? [proposal.target] : proposal.op === "move" ? proposal.moves : [proposal.successor]
  ).map(pin);
  const replaced = proposal.replaces.map(pin);
  if ([...named, ...replaced].some(({ row, version }) => row.version !== version || row.invalidation_reason !== null)) {
    throw new DomainError("this proposal is stale: a memory entry it names changed since it was proposed");
  }
  return { named: named.map(({ row }) => row) as [EntryRow, ...EntryRow[]], replaced: replaced.map(({ row }) => row.id) };
}

/** candidate の承認が無効化する旧エントリ(ADR 0449 決定7)。Behavior / Exemplar の置き換えは提案の replaces が持つので空。AI の Knowledge /
 *  Definition は、作成 event が持つ置き換えの今の生きた行と、Definition なら今その枝に並ぶ approved の定義 —— candidate より後に来たもの
 *  (人間の定義・復元・移動)も数えるので、承認の後も枝の approved の定義は1つ。書き込みの時に掛からなかった置き換えの門をここで掛ける。
 *  一木の門は掛けない —— candidate も置いた時に見ていて、その時に外した組(承認で置き換える定義)はこの承認が消す。 */
function approvalReplaces(db: Db, declarations: Declarations, candidate: EntryRow): EntryRow[] {
  if (candidate.kind === "behavior" || candidate.kind === "exemplar") return [];
  const sight = declaredSight(declarations);
  const beside = candidate.kind === "definition" ? liveDefinitions(db, sight, candidate, candidate.path, "approved") : [];
  const rows = [...new Set([...pendingTails(db, bodyOrigins(db), restoredAs(db), candidate.id), ...beside])]
    .map((id) => requireEntry(db, id))
    .filter((row) => row.invalidation_reason === null);
  for (const row of rows) {
    requireSupersedable(sight, row);
    requireReplaceable(row, candidate);
  }
  return rows;
}

function markApproved(db: Db, id: number, version: number): void {
  db.prepare("UPDATE memory_entries SET state = 'approved', version = ? WHERE id = ?").run(version, id);
}

/** 記憶の承認の export(spec #615 A / issue #620 / ADR 0449 決定4): pin 検査(assertProposalFresh)→ memory_entry_approved(版 = この event の id)→ replaces を candidate を後継とする superseded で
 *  無効化、を1 transaction。承認は人間の回答なので人間名義。返り値は memory_entry_approved の event id。
 *  invalidate op(issue #621)は target を理由コードで後継なしに無効化し、その memory_entry_invalidated の event id を返す。
 *  既存の後継の consolidate(ADR 0160 決定2)は replaces をその後継の superseded にし、後継の id を返す。
 *  修正値つき(ADR 0152 決定2・4)は candidate を approved にせず、人間名義の approved エントリ(欠けた欄は candidate の値)を作って
 *  candidate と replaces をそれの superseded にし、新エントリの id を返す。pin の照合は元の前提のまま。出所は recordBehavior の
 *  編集と同じ規則で candidate から継ぐ(`amends`)。AI の Knowledge / Definition は、今の承認が無効化するもの(approvalReplaces)に question が
 *  見せていないものがあれば拒む —— 人間が承認したのは見せた置き換えだけ。
 *  move op(ADR 0449 決定6)は見せたエントリを盤面全体へ移し、最初の複製の id を返す。定義の置き換えが見せた組と違えば同じく拒む(moveEntries)。 */
export function approveMemoryProposal(
  db: Db,
  declarations: Declarations,
  proposal: MemoryProposal,
  questionId: string,
  origin: EventOrigin,
  at: Date,
  amendment?: MemoryAmendment,
): number {
  const mark = { question_id: questionId };
  return db.transaction(() => {
    const { named: rows, replaced } = assertProposalFresh(db, proposal);
    const [named] = rows;
    const supersede = (ids: number[], successor_id: number) => {
      for (const id of ids) invalidateMemoryEntry(db, { entry_id: id, reason: "superseded", successor_id }, HUMAN_ACTOR_ID, origin, at, mark);
    };
    if (!("candidate_id" in proposal)) {
      // 文言を承認しないので修正値を持たない(ADR 0152 決定2 / ADR 0160)—— 扉の外から呼ばれても黙って捨てず断る
      if (amendment) throw new DomainError("a proposal without a candidate takes no amendment: approve or reject it as proposed");
      if (proposal.op === "move") {
        // 移すのは question が見せたエントリだけ —— 提案の後に枝に入ったエントリは workspace に残る
        const moves = proposal.moves.map(({ path, onto }, i) => ({ old: rows[i]!, scope: null, path, onto: onto === undefined ? undefined : movedTail(db, onto).id }));
        const { moved, folded } = moveEntries(db, declarations, moves, HUMAN_AUTHOR, origin, at, proposal.merge, questionId);
        return [...moved, ...folded][0]!.successor_id;
      }
      if (proposal.op === "invalidate") return invalidateMemoryEntry(db, { entry_id: named.id, reason: proposal.reason }, HUMAN_ACTOR_ID, origin, at, mark);
      supersede(replaced, named.id);
      return named.id;
    }
    const unseen = approvalReplaces(db, declarations, named).filter((row) => !replaced.includes(row.id));
    if (unseen.length > 0) {
      throw new DomainError(
        `approving entry ${named.id} would replace ${unseen.map((row) => `#${row.id}`).join(", ")}, which this question does not show: reject it, or defer it so it can be proposed again with what it replaces now`,
      );
    }
    if (amendment) {
      const { addressee = named.addressee, title = named.title, text, annotations, ...original } = amendment;
      let entry_id: number;
      if (named.kind === "knowledge" || named.kind === "definition") {
        entry_id = amendKnowledgeOrDefinition(db, declarations, named, amendment, origin, at, mark);
      } else if (named.kind === "exemplar") {
        // text は注釈の英語 text の連結で、英語の title の原文は持たない(ADR 0153 決定1)—— 黙って捨てず断る
        if (text !== undefined || Object.keys(original).length > 0) throw new DomainError("an exemplar amendment takes title, addressee and annotations: its text is derived from the annotations");
        const fields = { scope: named.scope, path: named.path, title, addressee, author: HUMAN_AUTHOR, annotations: annotations ?? rowToEntry(named).annotations };
        entry_id = recordExemplar(db, declarations, fields, origin, at, mark, named).entry_id;
      } else {
        if (annotations !== undefined) throw new DomainError("only an exemplar amendment takes annotations");
        const input = humanEntryInput(db, { workspace: named.scope, path: named.path, title, text: text ?? named.text, ...original });
        entry_id = recordBehavior(db, declarations, { ...input, addressee }, origin, at, mark, named).entry_id;
      }
      supersede([named.id, ...replaced], entry_id);
      return entry_id;
    }
    const eventId = appendEvent(db, {
      taskId: null,
      actorId: HUMAN_ACTOR_ID,
      origin,
      payload: { kind: "memory_entry_approved", entry_id: named.id, question_id: questionId, replaced: proposal.replaces },
      at,
    });
    markApproved(db, named.id, eventId);
    supersede(replaced, named.id);
    return eventId;
  })();
}

/** 修正値つき承認の人間名義の Knowledge / Definition: candidate と同じ置き場に、出所と種別を継いで書く。同じ path・scope の書き込みなので
 *  一木の門は candidate を置いた時の答えのまま。返り値は新エントリの id で、無効化は呼び手が持つ。 */
function amendKnowledgeOrDefinition(db: Db, declarations: Declarations, named: EntryRow, amendment: MemoryAmendment, origin: EventOrigin, at: Date, mark: { question_id: string }): number {
  const { addressee, annotations, title, text = named.text, ...original } = amendment;
  if (annotations !== undefined || addressee != null) throw new DomainError(`a ${named.kind} amendment takes no annotations and no addressee: the entry reaches every agent`);
  const place = { workspace: named.scope, path: named.path, text };
  const definition = named.kind === "definition";
  if (definition) {
    if (title !== undefined || original.original_title !== undefined) throw new DomainError("a definition amendment takes text and its original, not a title: it is one line");
    requireOneLine(text);
  }
  const input = humanEntryInput(db, definition ? { ...place, ...original } : { ...place, ...original, title: title ?? named.title });
  const fields = { ...input, original: inheritedOriginal(input.original, []), title: definition ? text : (title ?? named.title), kind: named.kind, state: "approved" as const, addressee: null };
  return createEntry(db, declarations, { ...fields, source: definition ? undefined : inheritableSource(rowToEntry(named)) }, origin, at, mark, named);
}

/** 提案の reject(spec #615 F): 同じ pin 検査の後、candidate を持つ approve / consolidate は candidate だけを `rejected` で無効化し
 *  (承認で置き換えるはずだった replaces は残る)、invalidate・move と既存の後継の consolidate は何もしない。必須の comment の門は回答の側(`needsComment`、ADR 0179 決定4)。 */
export function rejectMemoryProposal(db: Db, proposal: MemoryProposal, questionId: string, origin: EventOrigin, at: Date): void {
  const { named: [named] } = assertProposalFresh(db, proposal);
  if ("candidate_id" in proposal) invalidateMemoryEntry(db, { entry_id: named.id, reason: "rejected" }, HUMAN_ACTOR_ID, origin, at, { question_id: questionId });
}

/** 無効化されていない kinds(省略 = 種別を問わない)のどれかで、state を渡せばその state の entry(提案が名指す entry と、書き込みの supersedes)。
 *  無効化済みの id は、本文が同じ鎖の末尾(過去の提案の一覧の relocated と同じ)を名指して拒む(ADR 0222 決定5)。 */
function requireLive(db: Db, id: number, kinds: Array<MemoryEntryFields["kind"]> | undefined, state?: MemoryEntryFields["state"]): EntryRow {
  const row = requireEntry(db, id);
  if ((kinds && !kinds.includes(row.kind)) || row.invalidation_reason !== null || (state !== undefined && row.state !== state)) {
    const tail = sameBodyChain(db, row, restoredAs(db)).at(-1)!;
    const lives = tail.id === id ? "" : `: it now lives as entry ${tail.id}${tail.invalidation_reason === null ? "" : `, which is invalidated too (${tail.invalidation_reason})`}`;
    throw new DomainError(`memory entry ${id} is not a non-invalidated ${kinds?.join(" or ") ?? "entry"}${state ? ` in state ${state}` : ""}${lives}`);
  }
  return row;
}

/** op ごとの欄。worker MCP の入力は平たい object のまま(判別共用体を top-level に置いた schema を worker harness が
 *  受けるかは確かめていない)なので、必須と越境はここで引く。 */
const PROPOSAL_FIELDS = {
  approve: ["candidate_id"],
  consolidate: ["text", "successor_id", "candidate_id", "replaces", "based_on_decision"],
  invalidate: ["target_id", "reason"],
  move: ["move"],
} as const;

/** 提案 question の detail の出所の行(ADR 0449 決定8): 値と種別と、commit なら解いた記録。 */
const sourceLines = (row: EntryRow): string[] => [
  `Source: ${row.source_type} ${row.source_ref} (${row.source_kind})`,
  ...(row.source_declared_repo === null ? [] : [`Source repository: ${row.source_declared_repo}`]),
  ...(row.source_declared_commit === null ? [] : [`Source workspace record: ${row.source_declared_commit}`]),
];

/** 提案 question の detail の Exemplar の注釈(issue #954)。 */
const annotationLines = (row: EntryRow): string[] => [
  "Annotations:",
  ...rowToEntry(row).annotations!.map(({ anchor, polarity, text }) => `- ${polarity} (${anchor === "whole" ? "whole" : `${anchor.field}: ${JSON.stringify(anchor.quote)}`}): ${text}`),
];

/** 提案 question の detail の Behavior と Exemplar の case(issue #954 / ADR 0449 決定8): worker の read_memory と同じ case 描画。
 *  出所が事例に辿れない Behavior は、読み手も case を受け取らないので行を持たない。 */
function caseLines(db: Db, row: EntryRow): string[] {
  const rendered = caseForKind(db, row.kind, rowToEntry(row).source);
  if (!rendered) return [];
  return [
    "Case:",
    ...("decisions" in rendered
      ? ["Decisions:", ...rendered.decisions.map((decision) => `- ${decision}`)]
      : [`Decision: ${rendered.decision}`, ...rendered.steering.map((steering) => `Steering: ${steering}`)]),
    `Tree context: ${rendered.tree_context ?? "(none)"}`,
    `Completion report: ${rendered.completion_report ?? "(none)"}`,
  ];
}

/** 置き換えるエントリの行 —— どの workspace・宛先から広がるかを人間が見られるように対象ごとに載せる。 */
const replacingLines = (rows: Array<Pick<EntryRow, "id" | "scope" | "addressee" | "text">>) =>
  rows.map((row) => `#${row.id} (scope: ${row.scope ?? "whole board"}, addressee: ${row.addressee ?? "every agent"}): ${row.text}`);

/** 立てる提案: question に焼く提案と、detail の見出しと、本文を見せるエントリ。枝ごとの移動は見出しが全エントリを見せ、shown は無く枝の path を subject に持つ。 */
type ProposalDraft = { proposal: MemoryProposal; heading: string[] } & ({ shown: EntryRow } | { shown: null; subject: string });

/** 盤面全体へ広げる移動の提案(ADR 0449 決定6)。移動は1度適用して巻き戻し、承認できない移動(定義の衝突・一木の門など)を人間に見せる前に
 *  拒む。範囲の規則は直接の移動が持っていたもののまま(ADR 0176 決定3〜5・7)。 */
function wideningOf(db: Db, declarations: Declarations, writer: string, input: WideningInput, at: Date): ProposalDraft {
  const { entry_id, branch, merge } = input;
  if ((entry_id === undefined) === (branch === undefined)) throw new DomainError("op move takes exactly one of move.entry_id and move.branch");
  if (merge !== undefined && !branch) throw new DomainError("move.merge is for a branch: one entry has nothing to merge");
  const to_path = checkedPath(input.to_path);
  const entry = entry_id === undefined ? null : requireLive(db, entry_id, undefined);
  const from = entry ? entry.scope : branch!.scope;
  const path = entry ? entry.path : checkedPath(branch!.path);
  if (from === null) throw new DomainError("op move widens workspace entries to the whole board: move a whole-board entry or branch directly");
  requireRepairKeepsScope(db, writer, from, null, `moving from ${scopeText(from)} to ${scopeText(null)}`);
  const rows = entry ? [entry] : movedBranchRows(db, declarations, { scope: from, path, to_scope: null });
  if (rows.length === 0) throw new DomainError(`no live memory entry at ${path} or under it in this scope`);
  for (const row of rows) requireCurrentRegistration(declarations, row);
  if (entry?.kind === "definition" && path !== to_path) {
    throw new DomainError(`memory entry ${entry.id} is the definition of branch ${path}: widen the whole branch (move.branch) to change its path`);
  }
  requireWidenable(db, rows);
  const moves = rows.map((old) => ({ old, scope: null, path: to_path + old.path.slice(path.length) }));
  const flag = entry ? undefined : (merge ?? false);
  const { folded } = rolledBack(db, () => moveEntries(db, declarations, moves, HUMAN_AUTHOR, "worker", at, flag));
  const into = new Map(folded.map(({ entry_id, successor_id }) => [entry_id, requireEntry(db, successor_id)]));
  const pins = moves.map(({ old, path }) => ({ id: old.id, version: old.version, path, ...(into.has(old.id) && { onto: into.get(old.id)!.id }) }));
  const proposal: MemoryProposal = { kind: "memory", op: "move", moves: pins, ...(flag !== undefined && { merge: flag }), replaces: [] };
  if (entry) return { proposal, heading: [`Widen ${entry.state} ${entry.kind} #${entry.id} from ${scopeText(from)} to the whole board, at ${to_path}. Its text and state stay the same.`], shown: entry };
  const lines = moves.flatMap(({ old, path }) => {
    const kept = into.get(old.id);
    const wording = old.kind === "definition" ? old.text : `${old.title}: ${old.text}`;
    return [
      `#${old.id} (${old.state} ${old.kind}, addressee: ${old.addressee ?? "every agent"}) ${kept ? `at ${old.path} is replaced by whole-board definition #${kept.id} (${kept.text})` : `${old.path} → ${path}`}: ${wording}`,
      // ADR 0449 決定8 が出すのは承認後に読み手が受け取るもの —— 畳まれる定義は届かないので持たない。Exemplar の detail は
      // issue #4068 が今どおりと決め、もっと出すかは issue #5558 で未決
      ...(kept || old.kind === "exemplar" ? [] : [...sourceLines(old), ...caseLines(db, old)]),
    ];
  });
  return { proposal, heading: [`Widen branch ${path} from ${scopeText(from)} to the whole board, at ${to_path}. Texts and states stay the same:`, ...lines], shown: null, subject: path };
}

/** rolledBack が transaction を巻き戻すためだけに投げる合図。 */
class RollBackSignal extends Error {}

/** 書き込みを1度適用した結果を読み、何も残さず巻き戻す。 */
function rolledBack<T>(db: Db, write: () => T): T {
  let result: T;
  try {
    db.transaction(() => {
      result = write();
      throw new RollBackSignal();
    })();
  } catch (err) {
    if (!(err instanceof RollBackSignal)) throw err;
  }
  return result!;
}

/** op move の入力: 1件(entry_id)か枝ごと(branch)を盤面全体の to_path へ。merge は枝ごとの移動の統合の申告(ADR 0177 決定2)。 */
type WideningInput = { entry_id?: number; branch?: { scope: string | null; path: string }; to_path: string; merge?: boolean };

/** candidate 単体の承認の提案。AI の Knowledge / Definition なら、承認が無効化する旧エントリ(approvalReplaces)を pin して見せる。 */
function approvalOf(db: Db, declarations: Declarations, candidate: EntryRow): ProposalDraft {
  const replaced = approvalReplaces(db, declarations, candidate);
  const approve = `Approve ${candidate.kind} candidate #${candidate.id} as worded`;
  return {
    proposal: { kind: "memory", op: "approve", candidate_id: candidate.id, replaces: replaced.map(({ id, version }) => ({ id, version })) },
    heading: replaced.length === 0 ? [`${approve}.`] : [`${approve}, replacing:`, ...replacingLines(replaced)],
    shown: candidate,
  };
}

/** 提案 question を1件立てる。 */
function raiseProposal(db: Db, metaReviewId: string, draft: ProposalDraft, rationale: string, actorId: string, now: Date): { question_id: string } {
  const { proposal, heading, shown } = draft;
  // 承認は無効化ではないので陳腐化の hook に掛からない —— pin する entry が別の提案にも pin されていると、片方の承認後に
  // もう片方が人間の reject 待ちで周期を止める(ADR 0120 退けた案)。提案の時点で断る。既存の後継は置き換えられないので数えない
  // —— A→R と B→R は両立する(ADR 0160 決定3)
  for (const id of pinnedIds(proposal, false)) {
    if (openProposalsPinning(db, id, false).length > 0) throw new DomainError(`memory entry ${id} is already in an open proposal question`);
  }
  const body = shown === null ? [] : [
    `Scope: ${shown.scope ?? "whole board"}`,
    `Path: ${shown.path}`,
    `Addressee: ${shown.addressee ?? "every agent"}`,
    `Title: ${shown.title}`,
    ...(shown.kind === "exemplar" ? annotationLines(shown) : [...sourceLines(shown), "candidate_id" in proposal ? "New text:" : "Text:", shown.text]),
    ...caseLines(db, shown),
  ];
  const detail = [
    ...heading,
    ...body,
    "",
    "While this question is open, the next memory meta-review is not registered; if you cannot decide yet, answer defer with a comment.",
  ].join("\n");
  const title = `${{ approve: "Approve", consolidate: "Consolidate", invalidate: "Invalidate", move: "Widen" }[proposal.op]} memory: ${draft.shown === null ? draft.subject : draft.shown.title}`;
  const question = registerTask(
    db,
    {
      type: "question",
      title,
      purpose: rationale,
      completion_criteria: "a human answer is recorded",
      parent_id: metaReviewId,
      question: [{ title, detail, options: ["approve", "reject", "defer"], recommendation: "approve" }],
      question_kind: { kind: "proposal", proposal },
    },
    now,
    actorId,
    "worker",
  );
  return { question_id: question.id };
}

/** 提案 verb(spec #615 E / issue #620・#621): meta-review の子に提案 question を1件立て、pin を焼いて question の id を返す。
 *  consolidate の新 candidate と question は1 transaction。 */
export function proposeMemoryChange(
  db: Db,
  declarations: Declarations,
  metaReviewId: string,
  input: {
    op: "approve" | "consolidate" | "invalidate" | "move";
    rationale: string;
    move?: WideningInput;
    /** approve の candidate、または consolidate の後継に名指す既存の candidate(text の代わり、ADR 0174 決定1)。 */
    candidate_id?: number;
    /** kind 省略 = behavior。exemplar は text を持たず注釈を持つ(text は注釈から導く)。 */
    text?: { scope: string | null; path: string; title: string; text?: string; addressee: string | null; kind?: "behavior" | "exemplar"; annotations?: unknown };
    /** 既存の approved の Behavior / Exemplar を後継に名指す(text の代わり、ADR 0160 決定2)。replaces は approved だけ(ADR 0161 決定5)。 */
    successor_id?: number;
    replaces?: number[];
    based_on_decision?: number;
    target_id?: number;
    reason?: Extract<MemoryProposal, { op: "invalidate" }>["reason"];
  },
  actorId: string,
  now: Date,
): { question_id: string } {
  const need = <T>(value: T | undefined, field: string): T => {
    if (value === undefined) throw new DomainError(`op ${input.op} needs ${field}`);
    return value;
  };
  // 今の op の欄に無い欄は黙って捨てず断る —— 捨てると meta-review は統合したつもりで承認の question が立つ
  const own: readonly string[] = PROPOSAL_FIELDS[input.op];
  const stray = [...new Set(Object.values(PROPOSAL_FIELDS).flat())].filter((f) => !own.includes(f) && input[f] !== undefined);
  if (stray.length > 0) throw new DomainError(`op ${input.op} does not take ${stray.join(", ")}`);
  // 提案が変えるエントリ(承認の candidate・失効の target・統合の replaces)—— 後継は行き先なので数えない。広げる移動は修理子には開かない(wideningOf)
  const changed = input.op === "approve" ? [input.candidate_id] : input.op === "invalidate" ? [input.target_id] : (input.replaces ?? []);
  requireNamed(db, metaReviewId, changed.flatMap((memory_entry) => (memory_entry === undefined ? [] : [{ memory_entry }])));
  return db.transaction(() => {
    if (input.op === "move") return raiseProposal(db, metaReviewId, wideningOf(db, declarations, metaReviewId, need(input.move, "move"), now), input.rationale, actorId, now);
    const since = memoryWatermark(db);
    let proposal: MemoryProposal;
    let heading: string[];
    let shown: EntryRow;
    if (input.op === "consolidate") {
      const sight = declaredSight(declarations);
      const replaced = [...new Set(need(input.replaces, "replaces"))].map((id) => {
        const row = requireLive(db, id, ["behavior", "exemplar"]);
        requireSupersedable(sight, row);
        return rowToEntry(row);
      });
      if (replaced.length === 0) throw new DomainError("a consolidation needs at least one entry to replace");
      if ([input.text, input.successor_id, input.candidate_id].filter((v) => v !== undefined).length !== 1) {
        throw new DomainError(
          "op consolidate takes exactly one of text (a new candidate), successor_id (an existing approved entry) and candidate_id (an existing candidate)",
        );
      }
      const pins = replaced.map(({ id, version }) => ({ id, version }));
      const replacing = replacingLines(replaced);
      // 新しい entry を書かないので、出所にする推論は要らない
      if (input.text === undefined && input.based_on_decision !== undefined) {
        throw new DomainError("a consolidation into an existing entry writes no entry, so it takes no based_on_decision");
      }
      const existing = input.candidate_id ?? input.successor_id;
      if (pins.some(({ id }) => id === existing)) throw new DomainError(`successor ${existing} cannot be one of the entries it replaces`);
      if (input.candidate_id !== undefined) {
        // 陳腐化・defer で閉じた提案の再提案の形(ADR 0174 決定1)。replaces の門は text の形と同じで、approved 限定は掛けない
        const candidate = requireLive(db, input.candidate_id, ["behavior", "exemplar"], "candidate");
        // Exemplar は出所が case なので、text の形の起草と同じく replaces がその出所を共有する
        if (candidate.kind === "exemplar" && !sharedSource([rowToEntry(candidate), ...replaced])) {
          throw new DomainError(`an exemplar consolidation needs replaces that share candidate ${candidate.id}'s source: the exemplar keeps it as its case`);
        }
        proposal = { kind: "memory", op: "consolidate", candidate_id: candidate.id, replaces: pins };
        shown = candidate;
        heading = [`Consolidate into existing ${candidate.kind} candidate #${candidate.id}, replacing:`, ...replacing];
      } else if (input.successor_id !== undefined) {
        const successor = requireLive(db, input.successor_id, ["behavior", "exemplar"], "approved");
        // candidate を既にある approved へ寄せるのは fold_memory だけ(ADR 0161 決定5)
        const candidate = replaced.find((row) => row.state !== "approved");
        if (candidate) throw new DomainError(`memory entry ${candidate.id} is a candidate: fold it into ${successor.id} with fold_memory's successor_id instead`);
        proposal = { kind: "memory", op: "consolidate", successor: { id: successor.id, version: successor.version! }, replaces: pins };
        shown = successor;
        heading = [`Consolidate into existing ${successor.kind} #${successor.id}, replacing:`, ...replacing];
      } else {
        const decision = requireDecision(db, need(input.based_on_decision, "based_on_decision"), metaReviewId);
        const { kind = "behavior", text, annotations, ...draft } = need(input.text, "text");
        // replaces が1つの出所を共有するなら新 candidate はそれを継ぐ(rule ↔ case の関係を共有 Episode から導ける)。揃わなければ
        // meta-review の推論のまま
        const shared = sharedSource(replaced);
        const author = { activity: "meta_review" as const, name: actorId };
        let created: number;
        if (kind === "exemplar") {
          // text は注釈の英語 text から導く —— 渡されたら黙って捨てず断る
          if (text !== undefined) throw new DomainError("an exemplar's text is derived from its annotations: do not pass text");
          if (!shared) throw new DomainError("an exemplar consolidation needs replaces that share one source: the exemplar keeps it as its case");
          const checked = checkedAnnotations(db, shared, annotations, metaReviewAnnotationSchema);
          created = createEntry(db, declarations, { ...draft, ...checked, kind, state: "candidate", original: null, source: shared, author }, "worker", now);
        } else {
          if (annotations !== undefined) throw new DomainError("only an exemplar takes annotations");
          const source = shared ?? { event_id: decision };
          created = createEntry(db, declarations, { ...draft, text: need(text, "text.text"), kind, state: "candidate", original: null, source, author }, "worker", now);
        }
        proposal = { kind: "memory", op: "consolidate", candidate_id: created, replaces: pins };
        shown = requireEntry(db, created);
        heading = [`Consolidate into new ${kind} candidate #${created}, replacing:`, ...replacing];
      }
    } else if (input.op === "invalidate") {
      shown = requireLive(db, need(input.target_id, "target_id"), ["behavior", "exemplar"], "approved");
      const reason = need(input.reason, "reason");
      proposal = { kind: "memory", op: "invalidate", target: { id: shown.id, version: shown.version! }, reason, replaces: [] };
      heading = [`Invalidate approved ${shown.kind} #${shown.id} (reason: ${reason}).`];
    } else {
      // 前に置き換えようとした entry が生きていても断らない —— 残すかは meta-review の選択(ADR 0174 決定3)
      shown = requireLive(db, need(input.candidate_id, "candidate_id"), undefined, "candidate");
      ({ proposal, heading } = approvalOf(db, declarations, shown));
    }
    requireOneTree(db, declarations, since);
    return raiseProposal(db, metaReviewId, { proposal, heading, shown }, input.rationale, actorId, now);
  })();
}

function markInvalidated(db: Db, id: number, reason: InvalidationReason, successorId: number | null): void {
  db.prepare("UPDATE memory_entries SET invalidation_reason = ?, successor_id = ? WHERE id = ?").run(reason, successorId, id);
}

interface EntryRow {
  id: number;
  kind: MemoryEntryFields["kind"];
  state: MemoryEntryFields["state"];
  scope: string | null;
  path: string;
  title: string;
  text: string;
  original_title: string | null;
  original_text: string | null;
  original_language: string | null;
  addressee: string | null;
  annotations: string | null;
  source_type: MemorySource["kind"];
  source_ref: string;
  source_declared_repo: string | null;
  source_declared_commit: string | null;
  source_kind: SourceKind;
  author_activity: MemoryEntryFields["author"]["activity"];
  author: string;
  version: number | null;
  invalidation_reason: InvalidationReason | null;
  successor_id: number | null;
  declared_repo: string | null;
  declared_commit: string | null;
}

function rowToEntry(row: EntryRow): MemoryEntry {
  return {
    id: row.id,
    kind: row.kind,
    state: row.state,
    scope: row.scope,
    path: row.path,
    title: row.title,
    text: row.text,
    original: row.original_text === null ? null : { title: row.original_title!, text: row.original_text, language: row.original_language! },
    addressee: row.addressee,
    source:
      row.source_type === "commit"
        ? commitCitation(row.source_ref, row.source_declared_repo, row.source_declared_commit)
        : { kind: row.source_type, ref: Number(row.source_ref) },
    source_kind: row.source_kind,
    author: { activity: row.author_activity, name: row.author },
    ...(row.annotations === null ? {} : { annotations: JSON.parse(row.annotations) as ExemplarAnnotation[] }),
    version: row.version,
    declared_repo: row.declared_repo,
    declared_commit: row.declared_commit,
  };
}

/** 店を変える memory 系 event の種別。watermark(snapshot 識別子)と再生が同じ列を読む。 */
const STORE_EVENT_KINDS = ["memory_entry_created", "memory_entry_approved", "memory_entry_invalidated"] as const;

/** 店を変える memory 系 events(id 順)。watermark の再生と rebuild が同じ列を読む。 */
const storeEvents = (db: Db, watermark?: number) => listEventsOfKinds(db, STORE_EVENT_KINDS, { upTo: watermark });

/** approved かつ無効化されていないエントリ(id 順)。`watermark`(memory 系 event の id)を
 *  渡すと、その時点までの events を再生して当時の集合を返す —— 表は投影なので、指定が
 *  無ければ表を読む。 */
export function approvedMemoryEntries(db: Db, watermark?: number): MemoryEntry[] {
  if (watermark !== undefined) {
    const entries = new Map<number, MemoryEntry>();
    for (const { id, payload: event } of storeEvents(db, watermark)) {
      if (event.kind === "memory_entry_created") {
        entries.set(id, { ...event.entry, id, source: sourceOf(event.entry, id), version: versionOf(event.entry.state, id, event.version) });
      } else if (event.kind === "memory_entry_approved") {
        const entry = entries.get(event.entry_id);
        if (entry) entries.set(event.entry_id, { ...entry, state: "approved", version: id });
      } else {
        entries.delete(event.entry_id);
      }
    }
    return [...entries.values()].filter((entry) => entry.state === "approved");
  }
  return (
    db
      .prepare("SELECT * FROM memory_entries WHERE state = 'approved' AND invalidation_reason IS NULL ORDER BY id")
      .all() as EntryRow[]
  ).map(rowToEntry);
}

/** 無効化の書き手(ADR 0159 決定2): memory_entry_invalidated の印そのまま —— 回答なら question、書き込みなら書き手の activity、
 *  印の無い無効化(settings タブ / 管理MCP の直接の無効化)は event の worker。 */
type InvalidatedBy = { question_id: string } | { activity: MemoryEntryFields["author"]["activity"] } | { worker: string };

/** 人間の面の一覧(spec #586 F): candidate・無効化済みも出す(id 順)。
 *  scope は完全一致(null = 盤面全体、省略 = すべて)、state の invalidated は無効化済み、
 *  approved / candidate は無効化されていないもの。path はその枝と配下 P/…(#1209)。人間の面は hidden を渡さない。meta-review の
 *  読み口は hidden(readerHidden)を除き、行をその読み手から見た形(seenRow)にして絞る(ADR 0264 決定2・4)。 */
export function listMemoryEntries(
  db: Db,
  filter: { scope?: string | null; kind?: MemoryEntryFields["kind"]; state?: MemoryEntryFields["state"] | "invalidated"; path?: string },
  hidden = new Set<number>(),
): Array<
  MemoryEntry & {
    invalidation_reason: InvalidationReason | null;
    successor_id: number | null;
    invalidated_by: InvalidatedBy | null;
    restored_as: number | null;
    /** superseded でこの行を後継に指す id(ADR 0162 の畳みの跡)。列は持たず読むときに引く。 */
    replaced_ids: number[];
    cause: Cause | null;
  }
> {
  const { scope, kind, state } = filter;
  const path = filter.path === undefined ? undefined : checkedPath(filter.path);
  // エントリの無効化は高々1度(invalidateMemoryEntry の門)なので entry_id で引ける。印は event が正本で列は持たない
  const invalidatedBy = new Map(
    listEventsOfKinds(db, ["memory_entry_invalidated"]).map(({ actor_id, payload: { entry_id, question_id, activity } }) =>
      [entry_id, question_id ? { question_id } : activity ? { activity } : { worker: actor_id }] as const,
    ),
  );
  const restored = restoredAs(db);
  // cause = 出所 event が帰責(objection_attributed、または停止の帰責 stop_attributed —— 初回でも第2回でも)のときのその cause(spec #615 G / ADR 0310 決定4)
  const rows = (
    db
      .prepare(
        `SELECT m.*, json_extract(e.payload, '$.cause') AS cause FROM memory_entries m
         LEFT JOIN events e ON m.source_type = 'event' AND e.id = CAST(m.source_ref AS INTEGER) AND e.kind IN ('objection_attributed', 'stop_attributed')
        ORDER BY m.id`,
      )
      .all() as Array<EntryRow & { cause: Cause | null }>
  )
    .filter((row) => !hidden.has(row.id))
    .map((row) => seenRow(db, hidden, row));
  // 絞り込みの前に引く —— 置き換えられた行は無効化済みで、approved の絞り込みでは落ちる
  const replacedIds = new Map<number, number[]>();
  for (const row of rows) {
    if (row.invalidation_reason === "superseded") replacedIds.set(row.successor_id!, [...(replacedIds.get(row.successor_id!) ?? []), row.id]);
  }
  return rows
    .filter(
      (row) =>
        (scope === undefined || row.scope === scope) &&
        (kind === undefined || row.kind === kind) &&
        (path === undefined || atOrUnder(row.path, path)) &&
        (state === undefined || (state === "invalidated" ? row.invalidation_reason !== null : row.invalidation_reason === null && row.state === state)),
    )
    .map((row) => ({
      ...rowToEntry(row),
      invalidation_reason: row.invalidation_reason,
      successor_id: row.successor_id,
      invalidated_by: row.invalidation_reason === null ? null : (invalidatedBy.get(row.id) ?? null),
      restored_as: restored.get(row.id) ?? null,
      replaced_ids: replacedIds.get(row.id) ?? [],
      cause: row.cause,
    }));
}

/** CJK の連なり = Script_Extensions が Han / Hiragana / Katakana / Hangul で、一般カテゴリが文字・数字・結合文字 M の字
 *  (#1180)。M は tokenizer が直前の字と同じ語に入れるので、連なりも切らない(切ると `한〮abc` の U+302E が索引では `〮abc`
 *  の語頭に付き、query では語を割って自身の text に当たらない、#1205)。
 *  scx だけだと 、。「」・〜 や ㈱ など句読点・記号(P / S)も入って bigram に混ざるので、それらは連なりを切り、
 *  前処理後もそのまま残って unicode61 の区切りになる。字クラスは MEMORY_FTS_TOKEN_CLASS を共有する(その Co と . - _ には
 *  CJK_SCRIPT に入る字が無いので、文字・数字・M に絞ったのと同じ一致になる、#1638)。捕獲グループは ftsQuery の split が
 *  連なりを結果に残すためにある(外すと CJK の語が query から消える)。 */
const CJK_SCRIPT = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]`;
const CJK_RUN = new RegExp(String.raw`((?:(?=${MEMORY_FTS_TOKEN_CLASS})${CJK_SCRIPT})+)`, "gu");
/** query の語の切れ目 = 空白と、CJK_RUN から外した CJK の句読点・記号(`注入（src/memory.ts）、drift。` の `drift` も
 *  識別子と別の語になる)。CJK_RUN と文字集合を共有するので、片方だけ字種が変わることはない。 */
const QUERY_BREAK = new RegExp(String.raw`(?:\s|(?!${MEMORY_FTS_TOKEN_CLASS})${CJK_SCRIPT})+`, "u");

/** 索引と query の共通の正規化(#1189 / #1192)。query は語に割る前に通すので、語の割り方は正規化の後の字で決まる。
 *  まず全角・半角形 U+FF01–FFEE の連なりだけを NFKC で畳む(`ｶﾞｲﾄﾞ` と `ガイド`、`ｔｉｄｅｐｏｏｌ` と `tidepool`、`０１２０`
 *  と `0120` が同じ語になる)。NFKC 全体にしないのは `…` が tokenchars の `...` に開いて `wait…done` が `wait` にも
 *  `done` にも当たらなくなるから。この範囲で tokenchars を含む形になるのは `－` `．` `＿` だけで、ASCII で書いたのと同じ語に
 *  なる。次に NFC(NFD の `カ` + U+3099 と `ガ`、ハングルの字母と音節、互換漢字 U+FA19 と U+795E が同じ語になる)。NFC を
 *  畳みの後に置くのは、孤立した `ﾞ` `ﾟ` が開いた結合文字を前の字と合成させるため(query は語ごとにもう一度通るので、1度で
 *  形が定まらないと `かﾞいど` の leaf が自分の text で当たらない)。揃えるのは FTS に渡す投影だけで、保存する正文・title・
 *  path は書き換えない。 */
function ftsNormalize(value: string): string {
  return value.replace(/[\uFF01-\uFFEE]+/g, (run) => run.normalize("NFKC")).normalize("NFC");
}

/** ftsText が落とす . - _ の連なり(説明は ftsText)。 */
const EDGE_PUNCT = new RegExp(String.raw`(?<!${MEMORY_FTS_TOKEN_CLASS})[._-]+|[._-]+(?!${MEMORY_FTS_TOKEN_CLASS})`, "gu");

/** 索引と query の共通の前処理(spec #586 B / #606 / #608 / #610 / #1180)。まず ftsNormalize で正規化する。次に CJK の
 *  連なりを重なりつきの2文字語に割り(LWC 式)空白で囲む。unicode61 は CJK を語に切らない。1文字の連なりはそのまま。
 *  長音符 ー は Script=Common なので Script_Extensions で拾う(拾わないと「サーバ」が割れて当たらない)。その後で . - _ の
 *  連なりを、連なりの外側の隣が unicode61 の token にならない文字(空白・文字列の端・`)` `"` などの記号)のとき連なりごと
 *  落とす(tokenchars なので文末の `narrow.)` が `narrow` に当たらない。語中は `foo__bar` のような連なりも残す)。
 *  EDGE_PUNCT は結合文字 M(Mc / Mn / Me)を token になる隣として扱い、tokenizer も categories で M を直前の字と同じ語に
 *  入れる(`a` + U+030D + `-b` も `कि.foo` も1語、#1200 / #1205)ので、M について両者は同じ集合を見る。正規表現が token と
 *  みなすのに tokenizer が語を切る字は無い(字クラスは MEMORY_FTS_TOKEN_CLASS、tests/memory-schema.test.ts が全コードポイントで
 *  確かめる)。
 *  bigram が先なので、CJK に接した `東京.csv` の `.` も隣が空白になって落ちる。 */
function ftsText(value: string): string {
  return ftsNormalize(value)
    .replace(CJK_RUN, (run) => {
      const chars = [...run];
      const grams = chars.length === 1 ? chars : chars.slice(1).map((char, i) => chars[i] + char);
      return ` ${grams.join(" ")} `;
    })
    .replace(EDGE_PUNCT, "");
}

/** pull の読み手: 帰属 task、そのスコープ(workspace 名 / null = 盤面全体)、agent 名(宛先)。 */
interface MemoryReader {
  taskId: string;
  scope: string | null;
  agent: string;
}

/** search の候補が返らなかった理由(spec #586 D)。関連度の閾値は持たない(ADR 0083
 *  決定9)ので「関連度で切った」は FTS だけでは起きず、型にも置かない。スコープ外・
 *  candidate・受験者に無いもの(readerHidden)は候補になる前の絞り込み。`response_budget` は見えるが、この応答には予算で入らず、続きに回った候補(ADR 0195)。 */
export type MemoryDropReason = "addressee" | "invalidated" | "response_budget";

/** snapshot 識別子 = 店を変える memory 系 event の最大 id(approvedMemoryEntries が再生する種別)。 */
function memoryWatermark(db: Db): number {
  return (
    db
      .prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE kind IN (${STORE_EVENT_KINDS.map(() => "?").join(", ")})`)
      .get(...STORE_EVENT_KINDS) as { id: number }
  ).id;
}

/** 詰める間の event id の仮の値(ADR 0195): id は記録してからでないと分からず、記録する id は詰めてからでないと分からない。
 *  どの event id より桁が多いので、記録の後に recordPull が本物へ差し替えても応答は縮むだけで予算を超えない。 */
const PENDING_EVENT_ID = { event_id: Number.MAX_SAFE_INTEGER };

/** pull 1回 = memory_pulled 1つ(task 帰属)。event id を結果に載せ、投影器がそれを
 *  memory マーカーに結ぶ。続き(next)の呼び出しも1回の pull で、その応答で返した id だけを記録する(ADR 0195)。 */
function recordPull<T>(
  db: Db,
  reader: Pick<MemoryReader, "taskId" | "agent">,
  pull: Omit<Extract<EventPayload, { kind: "memory_pulled" }>, "kind" | "watermark">,
  result: T,
  at: Date,
): T & { event_id: number } {
  const event_id = appendEvent(db, {
    taskId: reader.taskId,
    actorId: reader.agent,
    origin: "worker",
    payload: { kind: "memory_pulled", ...pull, watermark: memoryWatermark(db) },
    at,
  });
  return { ...result, event_id };
}

/** query から落とす英語の stopword(#606、大文字小文字を区別しない)。落とすのは query 側だけで、
 *  索引には残す。日本語は bigram で語に割れないので対象外。not / no は AND の意味を変えるので入れない。 */
const STOPWORDS = new Set(
  `a an the
   about above after at before below by down for from in into of off on onto out over through to under up with without
   am are be been being is was were
   and but if nor or so than that then
   he her him his i it its me my our she their them they this those these us we what which who you your
   as can do does did has have had will would should could may might must`
    .trim()
    .split(/\s+/),
);

/** 語の端の、索引で token にならない字の連なり(字クラスは MEMORY_FTS_TOKEN_CLASS、Co だけ・M だけの語も残す、#1723)。
 *  クラスの . - _ は端に残らない —— ftsText が token の字に挟まれない . - _ の連なりを既に落としている。 */
const NON_TOKEN_EDGE = new RegExp(String.raw`^(?:(?!${MEMORY_FTS_TOKEN_CLASS})[^])+|(?:(?!${MEMORY_FTS_TOKEN_CLASS})[^])+$`, "gu");

/** query を前処理して stopword を落とし、語ごとに引用符で囲む(識別子の / . - を FTS の構文として
 *  読ませない)。語は空白と CJK の句読点・記号(、。「」 など)と、CJK の連なりとそれ以外の境目で割る(`src/memory.tsの注入`
 *  の識別子も独立の語、#1178 / #1180)。CJK の連なりは bigram の1 phrase のまま(隣接を保ち、`東京都` は「京都と東京」に
 *  当たらない)。語に割る前に query 全体を ftsNormalize にかける(割った後だと、NFD の `Việt` が CJK の連なりに入る U+0323
 *  で先に割れて NFC の leaf に当たらない、#1189)。語は既定で AND、注入は OR で繋ぐ。残る語が無ければ null。 */
function ftsQuery(query: string, join: " " | " OR " = " "): string | null {
  const terms = ftsNormalize(query)
    .split(QUERY_BREAK)
    .flatMap((word) => word.split(CJK_RUN))
    .map((word) => ftsText(word).trim())
    // 語の端の token にならない字を除いて見る(`it,` も FTS には `it` として届く。記号だけの語は消える)。stopword は M を
    // 除いて照らす(NFC で合成されない `it` + U+0301 も remove_diacritics で索引の `it` に当たる)
    .filter((term) => {
      const word = term.toLowerCase().replace(NON_TOKEN_EDGE, "");
      return word !== "" && !STOPWORDS.has(word.replace(/\p{M}/gu, ""));
    });
  return terms.length === 0 ? null : terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(join);
}

/** 採点者の印の欄(ADR 0264 決定6): 受験者の視界に無いエントリなら true。読み手が Interview の root のときだけある。 */
type ExamineeMark = { not_shown_to_examinees?: boolean };

/** 読み手の視界(ADR 0264 決定2、GLOSSARY.md「視界」): 読み手ごとの1本の述語で、条件の正本はここだけ。層は3段で、行が N 段目の
 *  視界にある(has)のは 1〜N 段目の条件をすべて満たすとき —— 1段目 approved か読み手の視界に承認前から入る candidate(seenCandidates)・scope・読み手に無い集合(readerHidden)、
 *  2段目 宛先、3段目 未無効化(liveTo)。INDEX と注入は3段目、read は2段目(無効化の鎖はそこからたどる)、search の候補は1段目から
 *  Definition を除いたもの。dropReason は1段目にある行が3段目に無い理由で、欠く層の深い方(無効化が宛先に勝つ)。mark は採点者の印
 *  (ADR 0264 決定6)で、読み手が Interview の root のときだけ欄を持つ。読み手に無い集合は呼び出しごとに1度だけ組む。 */
function readerSight(db: Db, declarations: Declarations, reader: MemoryReader) {
  const hidden = readerHidden(db, reader.taskId);
  // 読み手が Interview の root なら、受験者の視界に無い集合。それ以外の読み手には欄ごと出さない
  const hiddenFromExaminees = interviewTargets(db, reader.taskId) === null ? null : examineeHidden(db);
  // ADR 0435 決定1: workspace の行は記録が読み手の今の宣言と一致するときだけ
  const { inSight: declared } = declaredSight(declarations);
  const origins = bodyOrigins(db);
  const candidates = seenCandidates(db, reader.taskId, origins);
  const base = (row: EntryRow) => (row.state === "approved" || candidates.has(row.id)) && (row.scope === null || row.scope === reader.scope) && declared(row) && !hidden.has(row.id);
  const replacedBy = pendingReplacements(db, candidates, origins, base);
  const addressed = (row: EntryRow) => row.addressee === null || row.addressee === reader.agent;
  const live = (row: EntryRow) => liveTo(db, hidden, row) && !replacedBy.has(row.id);
  const layers = [base, addressed, live];
  return {
    scope: reader.scope,
    has: (row: EntryRow, layer: 1 | 2 | 3) => layers.slice(0, layer).every((inLayer) => inLayer(row)),
    dropReason: (row: EntryRow): MemoryDropReason | null => (!live(row) ? "invalidated" : !addressed(row) ? "addressee" : null),
    seen: (row: EntryRow) =>
      row.invalidation_reason === null && replacedBy.has(row.id) ? { ...row, invalidation_reason: "superseded" as const, successor_id: replacedBy.get(row.id)! } : seenRow(db, hidden, row),
    mark: (row: EntryRow): ExamineeMark => (hiddenFromExaminees === null ? {} : { not_shown_to_examinees: hiddenFromExaminees.has(row.id) }),
    // ADR 0449 決定3: 視界にある candidate は未承認であることと書いた task を見せる
    unapproved: (row: EntryRow): string | undefined => (candidates.has(row.id) ? `unapproved, written by task ${candidates.get(row.id)}` : undefined),
  };
}

type ReaderSight = ReturnType<typeof readerSight>;

/** 本文が同じ複製(移動・復元)をたどった元の行(origin)と、その書き手の task(writer —— 作った書き込みの記録 memory_written の task、
 *  ADR 0252 決定2)。移した者・復元した者は書き手ではない。人間の書き込みは記録を持たないので writer は undefined。 */
function bodyOrigins(db: Db) {
  const earlier = new Map([...restoredAs(db)].map(([old, copy]) => [copy, old]));
  for (const { id, successor_id } of db.prepare("SELECT id, successor_id FROM memory_entries WHERE invalidation_reason = 'path_moved'").all() as Array<{ id: number; successor_id: number }>) {
    earlier.set(successor_id, id);
  }
  const writers = new Map(
    (db.prepare("SELECT c.value AS id, e.task_id AS writer FROM events e, json_each(e.payload, '$.created') c WHERE e.kind = 'memory_written'").all() as Array<{ id: number; writer: string }>).map(
      ({ id, writer }) => [id, writer],
    ),
  );
  const origin = (id: number): number => {
    for (let prev = earlier.get(id); prev !== undefined; prev = earlier.get(id)) id = prev;
    return id;
  };
  return { origin, writer: (id: number) => writers.get(origin(id)) };
}

type BodyOrigins = ReturnType<typeof bodyOrigins>;

/** ADR 0449 決定1: 承認前の candidate が視界に入る部分木の根 —— AI の Knowledge / Definition の candidate なら書き手の親、書き手が根なら書き手。親は
 *  parent_id だけで、分解元(origin_task_id)は数えない —— 分解元つきの根は自身の部分木(ADR 0384)。親を持たない meta-review の書き込みと、
 *  それ以外の candidate(Behavior / Exemplar —— 承認 question が門)は null で、誰の視界にも入らない。読み手の側(seenCandidates)と書き込みの
 *  記録の行の文が共有する。 */
function candidateSubtreeRoot(db: Db, writer: string, entry: { kind: MemoryEntryFields["kind"]; state: MemoryEntryFields["state"]; author: Actor }): string | null {
  if (entry.state !== "candidate" || (entry.kind !== "knowledge" && entry.kind !== "definition") || entry.author.activity === "meta_review") return null;
  const task = getTask(db, writer);
  return task ? (task.parent_id ?? task.id) : null;
}

/** 読み手(task)の視界に承認前から入る candidate → 書いた task(ADR 0449 決定1): candidateSubtreeRoot の部分木に読み手が居るもの ——
 *  読み手自身か祖先がその根。
 *  shortcut: 読みのたびに書き込みの記録と複製の鎖を全件引く。店が大きくなったら書き手を投影の列に持つ */
function seenCandidates(db: Db, taskId: string, origins: BodyOrigins): Map<number, string> {
  const rows = (db.prepare("SELECT * FROM memory_entries WHERE state = 'candidate'").all() as EntryRow[]).map(rowToEntry);
  if (rows.length === 0) return new Map();
  const lineage = new Set(db.prepare(`${ancestorsSql("?")} SELECT id FROM ancestors WHERE id IS NOT NULL`).pluck().all(taskId) as string[]).add(taskId);
  return new Map(
    rows.flatMap((entry) => {
      const writer = origins.writer(entry.id);
      const root = writer === undefined ? null : candidateSubtreeRoot(db, writer, entry);
      return root !== null && lineage.has(root) ? [[entry.id, writer!] as const] : [];
    }),
  );
}

/** 読み手の視界の1段目にある生きた candidate が承認を待って置き換えるエントリ → その candidate(ADR 0449 決定7): 置き換えは candidate の
 *  元の行の作成 event が持ち(移した・復元した candidate も継ぐ)、置き換えられる側は移動・復元の鎖の末尾で見る。その読み手には置き換えが
 *  起きたように見え、candidate が視界に無い読み手(読み手に無い集合の candidate を含む —— ADR 0264 決定4)には起きていない。 */
function pendingReplacements(db: Db, candidates: Map<number, string>, origins: BodyOrigins, inSight: (row: EntryRow) => boolean): Map<number, number> {
  const replacedBy = new Map<number, number>();
  const restored = restoredAs(db);
  for (const id of candidates.keys()) {
    const row = requireEntry(db, id);
    if (row.invalidation_reason !== null || !inSight(row)) continue;
    for (const old of pendingTails(db, origins, restored, id)) replacedBy.set(old, id);
  }
  return replacedBy;
}

/** candidate(id —— 移した・復元した複製も元の行の作成 event で)が承認を待って置き換えるエントリの今の行(移動・復元の鎖の末尾)。 */
function pendingTails(db: Db, origins: BodyOrigins, restored: Map<number, number>, id: number): number[] {
  return pendingSupersedes(db, origins.origin(id)).map((old) => sameBodyChain(db, requireEntry(db, old), restored).at(-1)!.id);
}

/** candidate の作成 event が持つ、承認を待つ置き換え(ADR 0449 決定7)。 */
function pendingSupersedes(db: Db, id: number): number[] {
  const created = getEvent(db, id);
  return created?.payload.kind === "memory_entry_created" ? (created.payload.supersedes ?? []) : [];
}

/** id から hidden(読み手に無い集合)の後継を飛ばした、読み手に見える最初の後継(id 自身を含む)。hidden の行で鎖が尽きれば null。 */
function seenSuccessor(db: Db, hidden: Set<number>, id: number | null): number | null {
  let next = id;
  while (next !== null && hidden.has(next)) next = requireEntry(db, next).successor_id;
  return next;
}

type Invalidation = Pick<EntryRow, "invalidation_reason" | "successor_id">;

/** 視界の3段目(未無効化)の正本: 無効化されていないか、後継が hidden にあってその先に読み手に見える後継が無い —— 読み手の視界に
 *  無い後継による無効化は、その読み手には起きていない(ADR 0264 決定4)。hidden の後継のその後(生死・落ちたこと)は問わない。
 *  読みの門・定義の門・meta-review の読み口(seenRow)が読む。 */
function liveTo(db: Db, hidden: Set<number>, row: Invalidation): boolean {
  return row.invalidation_reason === null || (row.successor_id !== null && hidden.has(row.successor_id) && seenSuccessor(db, hidden, row.successor_id) === null);
}

/** 読み手(hidden)から見た行: 無効化が起きていなければ(liveTo)生きた行に、起きていれば後継を読み手に見える最初の後継に。 */
function seenRow<T extends EntryRow>(db: Db, hidden: Set<number>, row: T): T {
  if (row.invalidation_reason === null) return row;
  return liveTo(db, hidden, row) ? { ...row, invalidation_reason: null, successor_id: null } : { ...row, successor_id: seenSuccessor(db, hidden, row.successor_id) };
}

/** FTS に当たった行(順位順)のうち視界の1段目にあるもの。SQL は FTS の照合と粗い前絞り(scope)だけ —— 状態は述語が持つ(candidate も入る、ADR 0449 決定1)。Definition は
 *  当てない —— worker に届くのは INDEX だけで、search の候補にも注入の関連 leaf にもならない(ADR 0083 追記7)。宛先と無効化は
 *  ここで落とさない —— search はそれを候補の落ちた理由として残す。 */
function rankedEntries(db: Db, match: string, sight: ReaderSight): EntryRow[] {
  return (
    db
      .prepare(
        `SELECT e.* FROM memory_fts JOIN memory_entries e ON e.id = memory_fts.rowid
          WHERE memory_fts MATCH ? AND (e.scope IS NULL OR e.scope = ?)
          ORDER BY memory_fts.rank, e.id`,
      )
      .all(match, sight.scope) as EntryRow[]
  ).filter((row) => row.kind !== "definition" && sight.has(row, 1));
}

/** 読み手(task)に無いエントリ。視界の1段目(readerSight)の条件なので、落とした理由にも omitted にも dropped にも出ない。
 *  受験者(pin の子)は記憶を書かない(ADR 0268 決定2)ので、無い集合を持つのは受験者だけ —— どの Interview でも、root と
 *  root の下の memory_repair(再異議の鎖も、ADR 0272 帰結)が書いたものと、書き手を問わず出所の event の task が木の task であるもの(帰責 `objection_attributed` はその
 *  entry_id が指す判断ログの行の task で見る。出所が commit のものは当たらない)、どれも本文が同じ後継(移動の複製・復元の複製)を
 *  含む(ADR 0264 決定3)。書いた task は作った書き込みの記録(ADR 0252)の task で引く。meta-review が畳んだ後継は出所が
 *  meta-review の decision なので当たらない。他の読み手には空。 */
function readerHidden(db: Db, taskId: string): Set<number> {
  return getTask(db, taskId)?.interview_target_id == null ? new Set() : examineeHidden(db);
}

/** 受験者の視界に無い集合(ADR 0264 決定3)とその本文が同じ後継(移動・復元の複製)—— どの受験者にも共通。readerHidden と採点者の印
 *  (readerSight)が使う。root の下の memory_repair(再異議の鎖も)の書き込みは root の書き込みと同じ側(ADR 0272 帰結)。 */
function examineeHidden(db: Db): Set<number> {
  const rows = db
    .prepare(
      `${subtreeSql("task_id FROM interview_targets", "c.type = 'memory_repair'")}
       SELECT c.value AS id FROM events e, json_each(e.payload, '$.created') c
        WHERE e.kind = 'memory_written' AND e.task_id IN (SELECT id FROM subtree)
       UNION
       SELECT m.id FROM memory_entries m JOIN events s ON s.id = CAST(m.source_ref AS INTEGER)
         JOIN events o ON o.id = IIF(s.kind = 'objection_attributed', json_extract(s.payload, '$.entry_id'), s.id)
        WHERE m.source_type != 'commit' AND o.task_id IN (${INTERVIEW_TREE_SQL})`,
    )
    .all() as Array<{ id: number }>;
  if (rows.length === 0) return new Set();
  const restored = restoredAs(db);
  return new Set(rows.flatMap(({ id }) => sameBodyChain(db, requireEntry(db, id), restored).map((row) => row.id)));
}

/** 順位は FTS の rank のみ(ADR 0083 決定9)。
 *  shortcut: stream は FTS の1本なのでその順位そのもの。埋め込み stream(#589)が来たら
 *  ここで RRF(k = 60)融合する。 */
export function searchMemory(
  db: Db,
  declarations: Declarations,
  reader: MemoryReader,
  input: { query?: string; next?: string },
  at: Date,
): Packed<{ results: Array<{ id: number; title: string; path: string } & ExamineeMark>; event_id: number }> {
  const read = readPosition("search_memory", input);
  if (read.args.query === undefined) throw new DomainError("pass query, or next from a previous search_memory");
  const match = ftsQuery(read.args.query);
  if (match === null) throw new DomainError("query has no searchable terms: it is empty or only stopwords");
  return db.transaction(() => {
    const sight = readerSight(db, declarations, reader);
    const hits = rankedEntries(db, match, sight);
    const visible = hits.filter((row) => sight.has(row, 3)).map((row) => ({ id: row.id, title: row.title, path: row.path, ...sight.mark(row) }));
    const packed = packItems(read, "results", visible, {}, { every: PENDING_EVENT_ID }) as ReturnType<typeof searchMemory>;
    const returned = new Set(packed.results.map((r) => r.id));
    // 前の応答で返したヒットは外す —— それらは前の応答の pull に dropped: null で残っている
    const earlier = new Set(visible.slice(0, Math.max(0, visible.findIndex((r) => r.id === read.at))).map((r) => r.id));
    const recorded = hits.filter((row) => !earlier.has(row.id)).map((row) => ({
      id: row.id,
      dropped: sight.dropReason(row) ?? (returned.has(row.id) ? null : ("response_budget" as const)),
    }));
    return recordPull(db, reader, { verb: "search_memory", input: read.args, returned_ids: [...returned], hits: recorded }, packed, at);
  })();
}

/** meta-review の scope を通した検索(ADR 0180 決定3): 全 scope・全宛先の Knowledge / Behavior / Exemplar を語の OR で引き、
 *  FTS の順位 → id の順にポインタで返す。 */
export function searchMemoryEntries(db: Db, reader: Pick<MemoryReader, "taskId" | "agent">, input: { query?: string; like?: number; next?: string }, at: Date) {
  const read = readPosition("search_memory_entries", input);
  const args = read.args;
  if ((args.query === undefined) === (args.like === undefined)) throw new DomainError("search_memory_entries takes exactly one of query and like, or next alone");
  return db.transaction(() => {
    const restored = restoredAs(db);
    // like の行と本文が同じ鎖(両向き)は末尾が一致する
    const tailOf = (row: EntryRow) => sameBodyChain(db, row, restored).at(-1)!.id;
    const hidden = readerHidden(db, reader.taskId);
    // 視界の外の like は存在しない id と同じに断る —— 存在を知らせない
    if (args.like !== undefined && hidden.has(args.like)) throw new DomainError(`no memory entry ${args.like}`);
    const like = args.like === undefined ? undefined : requireEntry(db, args.like);
    const match = ftsQuery(like ? `${like.title}\n${like.text}` : args.query!, " OR ");
    if (match === null) throw new DomainError("query has no searchable terms: it is empty or only stopwords");
    const likeTail = like && tailOf(like);
    const hits = (db
      .prepare(
        `SELECT e.* FROM memory_fts JOIN memory_entries e ON e.id = memory_fts.rowid
          WHERE memory_fts MATCH ? AND e.kind != 'definition'
          ORDER BY memory_fts.rank, e.id`,
      )
      .all(match) as EntryRow[])
      .filter((row) => !hidden.has(row.id) && (likeTail === undefined || tailOf(row) !== likeTail))
      // 置き換えられた行は後継が代表する —— 読み手から見て(seenRow)後継の無い行だけ
      .map((row) => seenRow(db, hidden, row))
      .filter((row) => row.successor_id === null);
    const results = hits.map(({ id, kind, state, scope, path, title, addressee, invalidation_reason }) => ({ id, kind, state, scope, path, title, addressee, invalidation_reason }));
    const packed = packItems(read, "results", results, {}, { every: PENDING_EVENT_ID }) as Packed<{ results: typeof results; event_id: number }>;
    return recordPull(db, reader, { verb: "search_memory_entries", input: args, returned_ids: packed.results.map((r) => r.id) }, packed, at);
  })();
}

/** INDEX(browse と注入)の行(spec #586 B): 視界の3段目(readerSight)を id 順に。SQL は粗い前絞り(scope)だけ。 */
function visibleEntries(db: Db, sight: ReaderSight): EntryRow[] {
  return (
    db.prepare("SELECT * FROM memory_entries WHERE scope IS NULL OR scope = ? ORDER BY id").all(sight.scope) as EntryRow[]
  ).filter((row) => sight.has(row, 3));
}

/** INDEX の枝: prefix の path と、その path に置かれた定義(門が盤面全体のエントリの path に workspace の定義を置かせない、ADR 0178。
 *  approved と視界にある candidate が並べば candidate)。null = 未定義。 */
interface IndexBranch {
  name: string;
  definition: EntryRow | null;
}

/** 派生の INDEX(ADR 0083 追記3・追記4): prefix の直下の子 —— 1段深い sub-prefix(定義の path
 *  自身も枝を作る)と、path が prefix そのものの leaf(定義は leaf に数えない)。prefix 無し =
 *  最上位(深さ1)。保存しない。browse と注入が共有する。 */
function indexChildren(entries: EntryRow[], prefix: string): Array<IndexBranch | EntryRow> {
  const below = prefix === "" ? entries : entries.filter((e) => e.path.startsWith(`${prefix}/`));
  const depth = prefix === "" ? 1 : prefix.split("/").length + 1;
  return [
    ...[...new Set(below.map((e) => e.path.split("/").slice(0, depth).join("/")))]
      .sort()
      // 視界にある candidate の定義は部分木の中で並ぶ approved に勝つ —— 部分木は candidate を見る(#4064 の受け入れ条件)。candidate より
      // 後に書かれた approved とも同じで、承認のときの衝突は #4067 が決める
      .map((name) => {
        const defs = entries.filter((e) => e.kind === "definition" && e.path === name);
        return { name, definition: defs.find((e) => e.state === "candidate") ?? defs[0] ?? null };
      }),
    ...entries.filter((e) => e.path === prefix && e.kind !== "definition"),
  ];
}

const isBranch = (child: IndexBranch | EntryRow): child is IndexBranch => "name" in child;

export function browseMemory(
  db: Db,
  declarations: Declarations,
  reader: MemoryReader,
  input: { prefix?: string; next?: string },
  at: Date,
): Packed<{
  children: Array<{ name: string; definition: string | null; approval?: string } & ExamineeMark>;
  entries: Array<{ id: number; title: string } & ExamineeMark>;
  event_id: number;
}> {
  const read = readPosition("browse_memory", input);
  const prefix = read.args.prefix ? checkedPath(read.args.prefix) : "";
  return db.transaction(() => {
    // 枝の後に leaf の順で1列に詰め、枝は children・leaf は entries に置く。枝の境目の鍵は名前(path)、leaf は id
    const sight = readerSight(db, declarations, reader);
    const children = indexChildren(visibleEntries(db, sight), prefix).map((child) =>
      isBranch(child)
        ? { name: child.name, definition: child.definition?.text ?? null, ...(child.definition && { approval: sight.unapproved(child.definition), ...sight.mark(child.definition) }) }
        : { id: child.id, title: child.title, ...sight.mark(child) },
    );
    const packed = packItems(read, ["children", "entries"], children, {}, {
      keyOf: (child) => ("name" in child ? child.name : child.id),
      listOf: (child) => ("name" in child ? "children" : "entries"),
      every: PENDING_EVENT_ID,
    }) as ReturnType<typeof browseMemory>;
    return recordPull(db, reader, { verb: "browse_memory", input: read.args, returned_ids: packed.entries.map((e) => e.id) }, packed, at);
  })();
}

/** 枝の一覧(ADR 0122 追記 #1209): approved・未無効化のエントリ(4種別・全 scope・宛先を問わない)の path とすべての上位の prefix を
 *  1枝1行、木の順(親の直後に配下、同じ階層は segment の名前順)で。行はその path の Definition と、その path か配下にエントリ
 *  (Definition も)を持つ scope(null = 盤面全体)。件数・未定義の印・leaf は載せない。人間の面はこのまま(hidden は空)、meta-review は
 *  readerHidden を除いてその読み手から見た生死で数え(listMemoryEntries、ADR 0264 決定2・4)、pullMemoryBranches が原文を落とす。 */
export function listMemoryBranches(db: Db, hidden = new Set<number>()) {
  const entries = listMemoryEntries(db, { state: "approved" }, hidden);
  const paths = new Set(entries.flatMap((e) => e.path.split("/").map((_, i, segments) => segments.slice(0, i + 1).join("/"))));
  const bySegments = (a: string, b: string) => {
    const [x, y] = [a.split("/"), b.split("/")];
    const i = x.findIndex((segment, j) => segment !== y[j]);
    return i === -1 ? x.length - y.length : y[i] === undefined || x[i]! > y[i]! ? 1 : -1;
  };
  return [...paths].sort(bySegments).map((path) => ({
    path,
    definitions: entries.filter((e) => e.kind === "definition" && e.path === path).map(({ id, scope, text, original }) => ({ id, scope, text, original })),
    scopes: [...new Set(entries.filter((e) => atOrUnder(e.path, path)).map((e) => e.scope))],
  }));
}

const withoutOriginal = <T extends { original?: unknown; original_language?: unknown }>({ original: _, original_language: _l, ...rest }: T) => rest;

/** meta-review の枝の一覧: 木の順に応答予算と続き(next)で返す(ADR 0195、境目の鍵は path)。返した id はその応答の行の Definition の id。
 *  Definition の原文は人間の面にだけ残す(一覧と同じ線、#1052)。 */
export function pullMemoryBranches(db: Db, reader: Pick<MemoryReader, "taskId" | "agent">, input: { next?: string }, at: Date) {
  const read = readPosition("list_memory_branches", input);
  return db.transaction(() => {
    const rows = metaReviewBranches(db, readerHidden(db, reader.taskId));
    const packed = packItems(read, "branches", rows, {}, { keyOf: (row) => row.path, every: PENDING_EVENT_ID }) as Packed<{ branches: typeof rows; event_id: number }>;
    const returned_ids = packed.branches.flatMap((row) => row.definitions.map((d) => d.id));
    return recordPull(db, reader, { verb: "list_memory_branches", input: read.args, returned_ids }, packed, at);
  })();
}

const metaReviewBranches = (db: Db, hidden: Set<number>) => listMemoryBranches(db, hidden).map((row) => ({ ...row, definitions: row.definitions.map(withoutOriginal) }));

type ListedEntry = ReturnType<typeof listMemoryEntries>[number];

/** meta-review の読み口の行: エントリの原文と Exemplar の注釈の原文は人間の面と正本にだけ残す(#1052 / ADR 0122 追記 #1225)。 */
function metaReviewRow<T extends ListedEntry>(entry: T) {
  const { annotations, ...rest } = withoutOriginal(entry);
  return { ...rest, annotations: annotations?.map(withoutOriginal) };
}

type MemoryListInput = Parameters<typeof listMemoryEntries>[1] & { include_invalidated?: boolean };

/** meta-review の一覧2つ(issue #619): 人間の面と同じ一覧を verb ごとに絞り、応答予算と続き(next)で返す(ADR 0195)。scope・宛先では
 *  絞らない(両方を見る必要があるのは workspace を跨いで構造を見る人間と meta-review だけ —— ADR 0178 決定8)。 */
export function pullMemoryList(
  db: Db,
  reader: Pick<MemoryReader, "taskId" | "agent">,
  verb: "list_memory_candidates" | "list_memory_entries",
  input: MemoryListInput & { next?: string },
  at: Date,
) {
  const read = readPosition<MemoryListInput>(verb, input);
  return db.transaction(() => {
    const rows = memoryListRows(db, verb, read.args, verb === "list_memory_entries" ? readerHidden(db, reader.taskId) : undefined);
    const packed = packItems(read, "entries", rows, {}, { every: PENDING_EVENT_ID }) as Packed<{ entries: typeof rows; event_id: number }>;
    return recordPull(db, reader, { verb, input: read.args, returned_ids: packed.entries.map((e) => e.id) }, packed, at);
  })();
}

/** 一覧2つの行(meta-review の行の形)。pull と材料の節の candidate の部分が共有する。list_memory_entries は人間の面の一覧から
 *  hidden(readerHidden)を除く(ADR 0264 決定2)。 */
function memoryListRows(db: Db, verb: Parameters<typeof pullMemoryList>[2], input: MemoryListInput, hidden = new Set<number>()) {
  // 過去の提案の読み物(ADR 0152 決定2): 後継の文言を載せる —— 人間名義の後継なら修正つきで承認された candidate
  // (か、修正つきの統合に置き換えられた candidate)
  const withSuccessor = (e: ListedEntry, all: ListedEntry[]) => {
    const next = e.successor_id === null ? undefined : all.find((s) => s.id === e.successor_id);
    return next ? { ...e, successor: { title: next.title, text: next.text, addressee: next.addressee, author: next.author } } : e;
  };
  const entries =
    verb === "list_memory_entries"
      ? listMemoryEntries(db, input, hidden)
      : ((all) =>
          all
            .filter((e) => e.state === "candidate" && (input.kind === undefined || e.kind === input.kind) && (input.include_invalidated || e.invalidation_reason === null))
            .map((e) => withSuccessor(e, all)))(listMemoryEntries(db, {}));
  return entries.map(metaReviewRow);
}

/** list_memory_proposals(ADR 0159 決定1): 過去の memory 提案 —— 提案、回答(question_answered の答え・修正値・コメント)、
 *  陳腐化の決着(memory_proposal_stale)。`listRoutingProposals` と同じく提案の表は持たず question と event から組み、全期間を
 *  応答予算と続き(next)で pull に載せる(境目の鍵は提案の question id)。invalidate の提案の reject は記憶の側に跡を残さないので、ここだけが読み口になる。
 *  返した id は各提案が名指す entry(candidate か invalidate の target か既存の後継)。 */
export function pullMemoryProposals(db: Db, reader: Pick<MemoryReader, "taskId" | "agent">, input: { next?: string }, at: Date) {
  const read = readPosition("list_memory_proposals", input);
  return db.transaction(() => {
    const rows = memoryProposalRows(db);
    const packed = packItems(read, "proposals", rows, {}, { keyOf: (row) => row.question_id, every: PENDING_EVENT_ID }) as Packed<{ proposals: typeof rows; event_id: number }>;
    return recordPull(db, reader, { verb: "list_memory_proposals", input: read.args, returned_ids: proposalEntryIds(packed.proposals) }, packed, at);
  })();
}

/** list_memory_proposals の行が名指すエントリ(candidate か invalidate の target か既存の後継)の、本文が同じ鎖の末尾(ADR 0222 決定4)。
 *  pull と材料の節の記録が同じ id を数える。 */
const proposalEntryIds = (rows: ReturnType<typeof memoryProposalRows>) => [
  ...new Set(
    rows.flatMap(({ proposal, relocated }) => namedIds(proposal, true).map((named) => relocated.find(({ id }) => id === named)?.tail_id ?? named)),
  ),
];

/** list_memory_proposals の行。window を渡すと、回答か陳腐化の event がその窓 `(after, upTo]` にある提案だけ
 *  (材料の節の決着した提案、ADR 0180 決定2)。 */
function memoryProposalRows(db: Db, window?: MetaReviewWindow) {
  const rows = db
    .prepare(
      `SELECT t.id, t.question_proposal,
         (SELECT payload FROM events WHERE task_id = t.id AND kind = 'question_answered') AS answered,
         (SELECT payload FROM events WHERE task_id = t.id AND kind = 'memory_proposal_stale') AS stale,
         (SELECT MAX(id) FROM events WHERE task_id = t.id AND kind IN ('question_answered', 'memory_proposal_stale')) AS settled_id
       FROM tasks t WHERE json_extract(t.question_proposal, '$.kind') = 'memory' ORDER BY t.rowid`,
    )
    .all() as Array<{ id: string; question_proposal: string; answered: string | null; stale: string | null; settled_id: number | null }>;
  const restored = restoredAs(db);
  return rows
    .filter(({ settled_id }) => !window || inWindow(settled_id, window))
    .map((row) => {
      const proposal = JSON.parse(row.question_proposal) as MemoryProposal;
      const answered = row.answered === null ? null : (JSON.parse(row.answered) as Extract<EventPayload, { kind: "question_answered" }>);
      const stale = row.stale === null ? null : (JSON.parse(row.stale) as Extract<EventPayload, { kind: "memory_proposal_stale" }>);
      return {
        question_id: row.id,
        proposal,
        // pin した本文の今の居場所(ADR 0222 決定2・3): 人間の面の moved と違い、復元の複製もたどり末尾の生死を見せる
        relocated: pinnedIds(proposal, true).flatMap((id) => {
          const tail = sameBodyChain(db, requireEntry(db, id), restored).at(-1)!;
          return tail.id === id ? [] : [{ id, tail_id: tail.id, path: tail.path, scope: tail.scope, invalidation_reason: tail.invalidation_reason }];
        }),
        answer: answered?.answers[0]?.answer ?? null,
        // 人間の原文(original_* と注釈の original・original_language)は人間の面と正本の event にだけ残す —— 一覧2 verb と同じ側(#1173 / ADR 0122 追記 #1225)
        amendment: answered?.amendment
          ? (({ original_title: _t, original_text: _x, original_language: _l, annotations, ...rest }) => ({ ...rest, annotations: annotations?.map(withoutOriginal) }))(answered.amendment as MemoryAmendment)
          : null,
        comment: answered?.comment ?? null,
        observed: stale && { entry_id: stale.entry_id, observed_event_id: stale.observed_event_id },
      };
    });
}

/** meta-review の Precedent の読み口(issue #619): 異議つきの log entry の行(precedentRows)を cause・outcome と、その行より前に
 *  読んだ / 見た記憶つきで返す。既定の `since_watermark` は読み手と同主題の前回の meta-review 登録の
 *  watermark で、異議の帰責の event がそれより後の行だけを返す —— 古い行への新しい帰責も材料である。 */
export function listPrecedents(
  db: Db,
  reader: Pick<MemoryReader, "taskId" | "agent">,
  input: { since_watermark?: number; next?: string },
  at: Date,
) {
  const read = readPosition("list_precedents", input);
  return db.transaction(() => {
    const since = read.args.since_watermark ?? previousMetaReviewWatermark(db, reader.taskId);
    // 読み手の主題も祖先から読む —— 主題の修理子は親の主題の行を読む(ADR 0279 決定6)
    const rows = precedentRows(db, { after: since }, lineageSubjectOf(db, reader.taskId));
    // 境目の鍵は行の log entry の event id(異議つきの entry 1つに1行)
    const packed = packItems(read, "precedents", rows, {}, { keyOf: (p) => p.decision_event_id, every: PENDING_EVENT_ID }) as Packed<{ precedents: typeof rows; event_id: number }>;
    return recordPull(db, reader, { verb: "list_precedents", input: read.args, returned_ids: precedentEntryIds(packed.precedents) }, packed, at);
  })();
}

/** list_precedents の行より前に読んだ / 見た記憶。pull と材料の節の記録が同じ id を数える。 */
const precedentEntryIds = (rows: ReturnType<typeof precedentRows>) => [...new Set(rows.flatMap((p) => [...(p.memory_entries_read ?? []), ...(p.memory_entries_seen ?? [])]))];

/** list_precedents の行: 異議の帰責(`objection_attributed`)が窓 `(after, upTo]` にある log entry —— 帰責の無い異議は cause も
 *  wrong_memory_entries も持たないので載らない(ADR 0312 決定5)。行は Episode のマーカーでなく帰責 event から選び、異議を打てる4種
 *  (判断・完了・前提破れ・記憶の書き込み)のどれでも載る(ADR 0312 追記・ADR 0252 追記)。Episode は読んだ / 見た記憶にだけ使い、
 *  マーカーの位置が無ければその2欄は null、session の spawn が無ければ spawn の id と agent も null(停止の行と同じ)。行の判定は窓の
 *  上限までの最新(ADR 0312 決定6)で、verb は上限を持たず、材料の節は読み手の登録の watermark を上限にする(ADR 0180 決定2)。行は
 *  task の主題(lineageSubjectOf)が読み手の主題と同じものだけ —— 主題の無い行(worker・work の修理子)は memory の読み手に載り、
 *  主題の無い読み手(Interview の root)は全件(ADR 0279 決定6)。主題つきの読み手の述語は材料の組(META_REVIEW_SUBJECTS[主題].material)
 *  そのもの —— memory の読み手には cause memory の他主題の行も載る(ADR 0312 決定4)。 */
function precedentRows(db: Db, window: MetaReviewWindow, readerSubject: MetaReviewSubject | null) {
  const objection_attributed = readerSubject === null ? { where: rowSubjectSql(null) } : META_REVIEW_SUBJECTS[readerSubject].material.objection_attributed;
  const objected = [...new Set(materialEvents(db, { objection_attributed }, window).map((e) => e.payload.entry_id))].sort((a, b) => a - b);
  const judged = currentAttributions(db, objected, window.upTo);
  const displayed = displayedEntries(db, objected);
  const episodes = episodesOfMarkers(db, objected);
  return objected.flatMap((id) => {
    const entry = getEvent(db, id);
    if (!isDecisionLogEntry(entry)) return [];
    const events = listEvents(db, entry.task_id);
    // 完了は Episode の投影と同じ読み(sessionOf)
    const session = sessionOf(events, entry);
    const spawned = session?.spawned;
    const completed = session?.completed?.payload;
    const episode = episodes.get(id);
    const task = getTask(db, entry.task_id);
    return [{
      task_id: entry.task_id,
      // 人間の分解の判断は pickup 前の task にも付き、異議の帰責を受ける —— 空の列は導出で読む(ADR 0372 決定1)
      workspace: task ? derivedWorkspace(db, task) : null,
      agent: spawned?.actor_id ?? null,
      worker_spawned_event_id: spawned?.id ?? null,
      decision_event_id: id,
      line: logRow(entry).line,
      displayed: displayed.has(id),
      objections: entryObjections(db, [id]).map((o) => o.comment),
      cause: judged.get(id)?.cause ?? null,
      wrong_memory_entries: judged.get(id)?.wrong_memory_entries ?? null,
      completed: completed ? { completion_report: completed.completion_report, tree_context_present: completed.tree_context !== null } : null,
      pr_merged: mergedPr(db, entry.task_id),
      memory_entries_read: episode ? entriesReadBefore(episode, events, id) : null,
      memory_entries_seen: episode ? entriesSeenBefore(episode, events, id) : null,
    }];
  });
}

/** case 描画(ADR 0153 決定3): 出所の decision なら本文・steering(event 順。帰責が出所ならその帰責の異議だけ、
 *  decision を直接指すなら entry への全異議)・
 *  Episode の木の文脈(保存した欄名で描く、ADR 0453 決定4)と完了報告、出所の session なら decision 列・木の文脈・完了報告(停止の帰責が出所なら止められた session のそれに停止の行)。transcript は含まない。 */
type MemoryCase =
  | { decision: string; steering: string[]; tree_context: string | null; completion_report: string | null; human_stop?: { reason: string } }
  | { decisions: string[]; tree_context: string | null; completion_report: string | null; human_stop?: { reason: string } };

/** 出所から case を描く。帰責 event は異議された entry へ辿る。事例に辿れない出所(commit、自身の作成
 *  event など)は null。decision 種別の出所は書き手(meta-review)自身の推論で事例ではないので null —— RCA / Board call の
 *  起草の出所は帰責 event(issue #954)。木の文脈 / 完了報告 / decision 列は Episode の投影表でなく、anchor を含む session の窓
 *  (`sessionOf`)の events から読む —— Harness にも投影の有無にも依らない(issue #960)。 */
function renderCase(db: Db, source: MemorySource): MemoryCase | null {
  return renderCaseWithLineIds(db, source)?.rendered ?? null;
}

/** case を持つ kind なら renderCase、ほかは null。提案 question は読み手が受け取る case を出す(ADR 0449 決定8)ので、条件はここだけに置く。 */
function caseForKind(db: Db, kind: EntryRow["kind"], source: MemorySource): MemoryCase | null {
  return kind === "behavior" || kind === "exemplar" ? renderCase(db, source) : null;
}

/** renderCase に、steering か decisions の各行の event id(`decision_logged` か `objection_raised`)を同じ順で添える。 */
function renderCaseWithLineIds(db: Db, source: MemorySource): { rendered: MemoryCase; lineIds: number[] } | null {
  if (source.kind !== "event") return null;
  const event = getEvent(db, source.ref);
  // 停止の帰責が出所なら、止められた session の decision 列 + 停止の行(行動列は描かない、ADR 0310 決定5)
  const stopped = event?.payload.kind === "stop_attributed" ? getEvent(db, event.payload.stop_event_id) : undefined;
  const sessionAnchor = event?.payload.kind === "worker_spawned" ? event : stopped;
  if (sessionAnchor) {
    const session = caseSession(db, sessionAnchor);
    const decisions = session.events.filter(isDecisionLogEntry).filter((e) => e.kind === "decision_logged");
    return {
      rendered: {
        decisions: decisions.map((e) => logRow(e).line), tree_context: session.tree_context, completion_report: session.completion_report,
        ...humanStopLine(db, stopped?.payload),
      },
      lineIds: decisions.map((e) => e.id),
    };
  }
  const entryId = event?.payload.kind === "objection_attributed" ? event.payload.entry_id : source.ref;
  const entry = getEvent(db, entryId);
  if (!isDecisionLogEntry(entry)) return null;
  // 帰責が出所なら、その帰責が入力に使った steering だけ(AttributionInput.steering と同じ列、#958)
  const steering =
    event?.payload.kind === "objection_attributed"
      ? objectionsById(db, entryId, event.payload.objection_event_ids)
      : entryObjections(db, [entryId]);
  const { tree_context, completion_report, stopped: sessionStop } = caseSession(db, entry);
  const stop = event?.payload.kind === "objection_attributed" ? sessionStop?.payload : undefined;
  return {
    rendered: {
      decision: logRow(entry).line, steering: steering.map((s) => s.comment), tree_context, completion_report,
      ...humanStopLine(db, stop),
    },
    lineIds: steering.map((s) => s.id),
  };
}

/** case の停止の行(ADR 0308 決定3): 停止 event なら理由つきで、それ以外は欄が無い。 */
const humanStopLine = (db: Db, stop: EventRow["payload"] | undefined) =>
  stop?.kind === "session_stopped_by_human" ? { human_stop: { reason: humanStopReason(db, stop) } } : {};

/** anchor を含む worker session(`sessionOf`)の events(id 順)と、その窓の完了の木の文脈 / 完了報告と人間の停止 ——
 *  窓の外(session 無しに書かれた entry)なら空。 */
function caseSession(
  db: Db,
  anchor: EventRow,
): { events: EventRow[]; tree_context: string | null; completion_report: string | null; stopped?: EventRowOf<"session_stopped_by_human"> } {
  const empty = { events: [], tree_context: null, completion_report: null };
  if (anchor.task_id === null) return empty;
  const events = listEvents(db, anchor.task_id);
  const session = sessionOf(events, anchor);
  if (!session) return empty;
  const completed = session.completed?.payload;
  return {
    events: events.filter(session.inSession),
    // ADR 0466 決定1: その session が書いた木の文脈 —— task の行は止まっている間は空で、rework を挟めば別の session の中身になる
    tree_context: renderTreeContext(completed?.tree_context ?? null),
    completion_report: completed?.completion_report ?? null,
    stopped: session.stopped,
  };
}

/** id で本文を読む(ADR 0167)。無効化済みの id は本文が同じ後継(`path_moved` の鎖・復元の複製)を見える行の内側でたどり、
 *  末尾の本文に requested_id(求めた旧 id)を添える —— 同じ行は1件で、自身を求めた id が勝つ。末尾が無効化済みなら本文は返さず
 *  dropped に末尾の理由と、見える後継を載せる。見えない id(スコープ・宛先・candidate・受験者に無いもの・存在しない)は黙って落とす。case は
 *  Behavior と Exemplar が、annotations は Exemplar が持つ。 */
export function readMemory(
  db: Db,
  declarations: Declarations,
  reader: MemoryReader,
  input: { ids?: number[]; next?: string },
  at: Date,
): Packed<
  {
    entries: Array<{
      id: number;
      requested_id?: number;
      title: string;
      path: string;
      text: string;
      source: MemorySource;
      source_kind: SourceKind;
      case: MemoryCase | null;
      annotations?: Array<Omit<ExemplarAnnotation, "original">>;
      /** 届いた candidate だけ(ADR 0449 決定3)。 */
      approval?: string;
    } & ExamineeMark>;
    event_id: number;
  },
  { dropped: Array<{ id: number; reason: InvalidationReason; successor: number | null }> }
> {
  const read = readPosition("read_memory", input);
  const ids = read.args.ids;
  if (!ids?.length) throw new DomainError("pass ids, or next from a previous read_memory");
  return db.transaction(() => {
    const restored = restoredAs(db);
    // read の視界は2段目(ADR 0167 決定3、無効化を問わない): 求めた id・たどる鎖・落とした行の後継を同じ段で見る
    const sight = readerSight(db, declarations, reader);
    const found = new Map<number, { row: EntryRow; requested_id?: number }>();
    const dropped: Array<{ id: number; reason: InvalidationReason; successor: number | null }> = [];
    for (const id of new Set(ids)) {
      const row = db.prepare("SELECT * FROM memory_entries WHERE id = ?").get(id) as EntryRow | undefined;
      if (!row || !sight.has(row, 2)) continue;
      const chain = sameBodyChain(db, row, restored);
      const cut = chain.findIndex((link) => !sight.has(link, 2));
      const tail = (cut === -1 ? chain : chain.slice(0, cut)).at(-1)!;
      if (sight.has(tail, 3)) {
        if (tail.id === id) found.set(id, { row: tail });
        else if (!found.has(tail.id)) found.set(tail.id, { row: tail, requested_id: id });
        continue;
      }
      const { invalidation_reason, successor_id } = sight.seen(tail);
      const successor = successor_id === null ? undefined : requireEntry(db, successor_id);
      dropped.push({ id, reason: invalidation_reason!, successor: successor && sight.has(successor, 2) ? successor.id : null });
    }
    const entries = [...found.values()]
      .sort((a, b) => a.row.id - b.row.id)
      .map(({ row, requested_id }) => {
        const { id, kind, title, path, text, source, annotations } = rowToEntry(row);
        return {
          id,
          requested_id,
          title,
          path,
          text,
          source,
          source_kind: row.source_kind,
          case: caseForKind(db, kind, source),
          // 原文は人間の面のもの —— worker には英語の正文だけ(ADR 0015)
          annotations: annotations?.map(withoutOriginal),
          approval: sight.unapproved(row),
          ...sight.mark(row),
        };
      });
    const packed = packItems(read, "entries", entries, { dropped }, { every: PENDING_EVENT_ID }) as ReturnType<typeof readMemory>;
    return recordPull(
      db,
      reader,
      { verb: "read_memory", input: read.args, returned_ids: packed.entries.map((e) => e.id), dropped: packed.dropped ?? [] },
      packed,
      at,
    );
  })();
}

/** meta-review の id 読み(ADR 0122 追記 #1225): 一覧と同じ行(全 scope・全宛先・全状態)に readMemory と同じ case を足す。
 *  本文が同じ鎖は視界で切らず末尾までたどって requested_id を添え(末尾が無効化済みでも返す)、それ以外の無効化は行そのものを
 *  返す。同じ行は1件で自身を求めた id が勝つ(readMemory と同じ)。存在しない id は missing。 */
export function readMemoryEntries(db: Db, reader: Pick<MemoryReader, "taskId" | "agent">, input: { ids?: number[]; next?: string }, at: Date) {
  const read = readPosition("read_memory_entries", input);
  const ids = read.args.ids;
  if (!ids?.length) throw new DomainError("pass ids, or next from a previous read_memory_entries");
  return db.transaction(() => {
    const restored = restoredAs(db);
    const hidden = readerHidden(db, reader.taskId);
    const found = new Map<number, number | undefined>();
    const missing: number[] = [];
    for (const id of new Set(ids)) {
      // 視界の外は missing にも載せず黙って落とす(存在を知らせない)。見える行の鎖が視界の外へ続くことは無い —— 移動・復元の
      // 複製を作るのは人間・meta-review・修理 task で、受験者は記憶を書かない(ADR 0268 決定2)
      if (hidden.has(id)) continue;
      const row = db.prepare("SELECT * FROM memory_entries WHERE id = ?").get(id) as EntryRow | undefined;
      if (!row) {
        missing.push(id);
        continue;
      }
      const tail = sameBodyChain(db, row, restored).at(-1)!;
      if (tail.id === id) found.set(id, undefined);
      else if (!found.has(tail.id)) found.set(tail.id, id);
    }
    // shortcut: 一覧を全件材料化して id で引く —— コストは #1056
    const listed = new Map(listMemoryEntries(db, {}, hidden).map((e) => [e.id, e]));
    const entries = [...found]
      .sort(([a], [b]) => a - b)
      .map(([id, requested_id]) => {
        const entry = listed.get(id)!;
        return { ...metaReviewRow(entry), requested_id, case: caseForKind(db, entry.kind, entry.source) };
      });
    const packed = packItems(read, "entries", entries, { missing }, { every: PENDING_EVENT_ID }) as Packed<{ entries: typeof entries; event_id: number }, { missing: number[] }>;
    return recordPull(db, reader, { verb: "read_memory_entries", input: read.args, returned_ids: packed.entries.map((e) => e.id) }, packed, at);
  })();
}

export const TOKENIZER = { id: "gpt-tokenizer/o200k_base", version: (createRequire(import.meta.url)("gpt-tokenizer/package.json") as { version: string }).version };

const INJECTION_PREAMBLE =
  "Board memory for this workspace. Browse deeper with browse_memory and find more with search_memory. " +
  "An entry marked unapproved was written by an agent on related work and no human has approved it yet: weigh it as that agent's claim. " +
  `An entry's source says who vouches for it: ${SOURCE_KIND_MEANINGS}. Each index ` +
  "line is a branch and its definition — what is filed under it, or (undefined) — and a closing line, when " +
  "present, counts the relevant entries omitted and the depth the index is shown to; browse or search for the " +
  "rest. Relevant entries are pointers ranked by relevance, without their text: read the ones that bear on " +
  `your task with read_memory before acting. ${definitionsOf("definition")}`;

/** 関連 leaf を何で引くか(ADR 0175 決定5)。無ければ訳す対象外で、task の原語で引く。 */
export type InjectionQuery = NonNullable<Extract<EventPayload, { kind: "memory_injected" }>["query"]>;

/** task の title / purpose / 完了基準を1つの文面に(ADR 0175 決定2): 翻訳の元と、原語で引く query の両方。
 *  同じ文面なので翻訳の cache の鍵が揃う。 */
export function injectionQueryText(task: Pick<Task, "title" | "purpose" | "completion_criteria">): string {
  return `${task.title}\n${task.purpose}\n${task.completion_criteria}`;
}

type MemoryInjection = {
  query?: InjectionQuery;
  /** null = 視界にエントリが無い(節を出さない)。 */
  section: string | null;
  watermark: number;
  /** 出した定義(INDEX の順)と関連 leaf(順位順)。版は届いた candidate では null(未承認、ADR 0449)。 */
  entries: Array<{ id: number; version: number | null }>;
  tokens: number;
  /** 出した INDEX の深さと木の全深さ(最上位 = 1、節が無ければ 0)。 */
  index_depth: number;
  index_max_depth: number;
  /** 上限で落とした関連 leaf の件数(印と同じ数)。 */
  omitted: number;
};

/** spawn 注入の節(provider 非依存): 行の主題を持つ task(meta-review と、親の主題の読み手である主題の修理子・RCA とその子孫)には
 *  指針の節(metaReviewGuidance)、他の task には INDEX と関連 leaf(memoryIndex)。meta-review に INDEX を組まないのは、INDEX が案内する
 *  pull verb がその接続に無いから(ADR 0122 決定2、ADR 0279 決定2 / ADR 0283 決定1・3)。 */
export function buildMemoryInjection(
  db: Db,
  task: Pick<Task, "id" | "title" | "purpose" | "completion_criteria">,
  workspace: Declaration | null,
  agent: string,
  query?: InjectionQuery,
): MemoryInjection {
  return lineageSubjectOf(db, task.id) === null ? memoryIndex(db, task, workspace, agent, query) : metaReviewGuidance(db, task.id, agent);
}

/** spawn の注入が Memory 節を組む読み手か —— 行の主題を持たず(buildMemoryInjection の分岐)、INDEX の視界(indexSight —— memoryIndex と同じ)に
 *  記憶がある(memoryIndex は視界が空なら節を組まない)。引数は buildMemoryInjection と同じ。search_memory の説明が節を指すか(ADR 0438 決定1)がここを読む。 */
export function injectsMemoryIndex(db: Db, task: Pick<Task, "id">, workspace: Declaration | null, agent: string): boolean {
  return lineageSubjectOf(db, task.id) === null && visibleEntries(db, indexSight(db, task.id, workspace, agent)).length > 0;
}

/** INDEX の読み手の視界: 走る workspace の宣言だけを見て、scope はその名前(無ければ盤面全体)。memoryIndex と injectsMemoryIndex が読む。 */
function indexSight(db: Db, taskId: string, workspace: Declaration | null, agent: string): ReaderSight {
  return readerSight(db, declaredOnly(workspace), { taskId, scope: workspace?.name ?? null, agent });
}

const GUIDANCE_PREAMBLE = withDefinitions(
  "Approved board-wide behaviors and exemplars addressed to you. Read the ones that bear on your judgments with " +
    "read_memory_entries before acting on them.",
  "behavior",
  "exemplar",
);

/** 主題つきの meta-review の指針の節(ADR 0279 決定2): 盤面全体(scope null)の読み手の視界の3段目にある approved な Behavior /
 *  Exemplar(走る agent 宛てか全員宛て)を id 順に、本文なしの行で。上限は worker の注入と同じ盤面設定で、行を下から落とす。 */
function metaReviewGuidance(db: Db, taskId: string, agent: string): MemoryInjection {
  return db.transaction(() => {
    const watermark = memoryWatermark(db);
    const rows = visibleEntries(db, readerSight(db, declaredOnly(null), { taskId, scope: null, agent })).filter((row) => row.kind === "behavior" || row.kind === "exemplar");
    const render = (shown: EntryRow[]) => {
      const omitted = rows.length - shown.length;
      return [
        "## Guidance",
        "",
        GUIDANCE_PREAMBLE,
        "",
        ...shown.map((row) => `- #${row.id} ${row.kind} ${row.title} (path: ${row.path})`),
        ...(omitted > 0 ? ["", `${omitted} ${omitted === 1 ? "entry" : "entries"} omitted`] : []),
      ].join("\n");
    };
    const cap = readMemorySettings(db).injection_token_cap;
    let shown = rows;
    let section = render(shown);
    let tokens = countTokens(section);
    while (shown.length > 0 && tokens > cap) {
      shown = shown.slice(0, -1);
      section = render(shown);
      tokens = countTokens(section);
    }
    return {
      section: shown.length === 0 ? null : section,
      watermark,
      entries: shown.map((row) => ({ id: row.id, version: row.version })),
      tokens: shown.length === 0 ? 0 : tokens,
      index_depth: 0,
      index_max_depth: 0,
      omitted: rows.length - shown.length,
    };
  })();
}

/** spawn 注入の節(spec #586 C / #600 C、provider 非依存): 全階層の定義つき INDEX + 関連 leaf の
 *  ポインタ(title・path・出所の種別、本文は運ばない —— 読むのは read_memory だけ、#604)を上限内に
 *  組む。関連度の query は渡された英語の view(ADR 0175)、無ければ task の title + purpose + completion criteria
 *  の語の OR で、順位は search と同じ FTS の rank。削り順は固定 —— 関連 leaf を順位の下から1件ずつ → INDEX を深い階層から1段ずつ。
 *  最上位 INDEX はそれだけで上限を超えても残す(枝が無いと pull で降りられない)。Board call の起草も INDEX を
 *  ここから組む —— 主題つきの task の行なら scope null の視界で(ADR 0279 決定1)。 */
export function memoryIndex(
  db: Db,
  task: Pick<Task, "id" | "title" | "purpose" | "completion_criteria">,
  workspace: Declaration | null,
  agent: string,
  query?: InjectionQuery,
): MemoryInjection {
  return db.transaction(() => {
    const watermark = memoryWatermark(db);
    const none = { query, section: null, watermark, entries: [], tokens: 0, index_depth: 0, index_max_depth: 0, omitted: 0 };
    const sight = indexSight(db, task.id, workspace, agent);
    const visible = visibleEntries(db, sight);
    if (visible.length === 0) return none;
    const tree = (prefix: string, depth: number): Array<IndexBranch & { depth: number }> =>
      indexChildren(visible, prefix)
        .filter(isBranch)
        .flatMap((branch) => [{ ...branch, depth }, ...tree(branch.name, depth + 1)]);
    const branches = tree("", 1);
    // ADR 0449 決定3: 視界にある candidate(定義も leaf も)は未承認であることと書いた task を見せる
    const markText = (row: EntryRow | null) => {
      const unapproved = row && sight.unapproved(row);
      return `${row && sight.mark(row).not_shown_to_examinees ? " — not shown to examinees" : ""}${unapproved ? ` — ${unapproved}` : ""}`;
    };
    const maxDepth = Math.max(...branches.map((b) => b.depth));
    // 語が残らなければ(空 / stopword だけ)関連 leaf は無い。spawn は落とさない
    const match = ftsQuery(query && "view" in query ? query.view : injectionQueryText(task), " OR ");
    const relevant =
      match === null
        ? []
        : rankedEntries(db, match, sight).filter((row) => sight.has(row, 3));
    const render = (shown: EntryRow[], depth: number) => {
      const omitted = relevant.length - shown.length;
      const omissionNote = [
        ...(omitted > 0 ? [`${omitted} relevant ${omitted === 1 ? "entry" : "entries"} omitted`] : []),
        ...(depth < maxDepth ? [`index shown to depth ${depth} of ${maxDepth}`] : []),
      ].join("; ");
      return [
        "## Memory",
        "",
        INJECTION_PREAMBLE,
        "",
        "### Index",
        "",
        ...branches
          .filter((b) => b.depth <= depth)
          .map((b) => `${"  ".repeat(b.depth - 1)}- ${b.name.split("/").at(-1)}/ — ${b.definition?.text ?? "(undefined)"}${markText(b.definition)}`),
        ...(shown.length === 0
          ? []
          : [
              "",
              "### Relevant entries",
              "",
              ...shown.map((row) => `- #${row.id} ${row.title} (path: ${row.path}, source: ${row.source_kind})${markText(row)}`),
            ]),
        ...(omissionNote === "" ? [] : ["", omissionNote]),
      ].join("\n");
    };
    const cap = readMemorySettings(db).injection_token_cap;
    let leaves = relevant;
    let depth = maxDepth;
    let section = render(leaves, depth);
    let tokens = countTokens(section);
    while (tokens > cap && (leaves.length > 0 || depth > 1)) {
      if (leaves.length > 0) leaves = leaves.slice(0, -1);
      else depth--;
      section = render(leaves, depth);
      tokens = countTokens(section);
    }
    const definitions = branches.flatMap((b) => (b.depth <= depth && b.definition ? [b.definition] : []));
    return {
      query,
      section,
      watermark,
      entries: [...definitions, ...leaves].map((row) => ({ id: row.id, version: row.version })),
      tokens,
      index_depth: depth,
      index_max_depth: maxDepth,
      omitted: relevant.length - leaves.length,
    };
  })();
}

/** spawn 直後の注入記録(task 帰属、worker_spawned の直後に `WorkerSessions` が書く)。 */
export function recordMemoryInjection(
  db: Db,
  taskId: string,
  agent: string,
  workerSpawnedEventId: number,
  injection: MemoryInjection,
  at: Date,
): number {
  const { section: _, ...recorded } = injection;
  return appendEvent(db, {
    taskId,
    actorId: agent,
    origin: "board",
    payload: {
      kind: "memory_injected",
      worker_spawned_event_id: workerSpawnedEventId,
      ...recorded,
      tokenizer: TOKENIZER.id,
      tokenizer_version: TOKENIZER.version,
    },
    at,
  });
}

/** 材料の節の店の変更(ADR 0180 決定1): 窓の中に作成か無効化の材料の event(meta-review 自身の産物は除く —— due と同じ述語)が
 *  あるエントリを、本文が同じ鎖の末尾の行1つにまとめ、材料になった変更を添える。移動の `path_moved` は本文の変更でないので数えない。
 *  candidate の行は candidate の部分が持つので載せない。hidden(readerHidden)も載せない(ADR 0264 決定2)。 */
function storeChanges(db: Db, window: MetaReviewWindow, hidden: Set<number>) {
  const restored = restoredAs(db);
  const changes = new Map<number, Set<"created" | "invalidated">>();
  const { memory_entry_created, memory_entry_invalidated } = META_REVIEW_SUBJECTS.memory.material;
  for (const { id, payload } of materialEvents(db, { memory_entry_created, memory_entry_invalidated }, window)) {
    const created = payload.kind === "memory_entry_created";
    if (!created && payload.reason === "path_moved") continue;
    const row = requireEntry(db, created ? id : payload.entry_id);
    // 読み手の視界に無い後継による無効化は起きていない(ADR 0264 決定4)
    if (!created && liveTo(db, hidden, row)) continue;
    const tail = sameBodyChain(db, row, restored).at(-1)!;
    changes.set(tail.id, (changes.get(tail.id) ?? new Set()).add(created ? "created" : "invalidated"));
  }
  return listMemoryEntries(db, {}, hidden)
    .filter((entry) => changes.has(entry.id) && entry.state !== "candidate")
    .map((entry) => ({ ...metaReviewRow(entry), changes: (["created", "invalidated"] as const).filter((c) => changes.get(entry.id)!.has(c)) }));
}

/** 材料の節の停止の帰責(ADR 0312 決定7): 窓に材料の `stop_attributed` がある停止ごとに、窓の上限までの最新の判定(同じ停止では後の
 *  判定が有効、ADR 0310 決定4)で1行 —— 初回が前の窓・第2回が今の窓なら今の窓に載る。行は Episode に依らず event から組み、読んだ / 見た
 *  記憶の集合は載せない。`attribution_event_id` は行の判定の event(材料の記録が数える)。 */
function stopRows(db: Db, window: Required<MetaReviewWindow>, subject: MetaReviewSubject) {
  const { stop_attributed } = META_REVIEW_SUBJECTS[subject].material;
  const stops = new Map(materialEvents(db, { stop_attributed }, window).map((e) => [e.payload.stop_event_id, e.task_id!]));
  return [...stops].map(([stopId, taskId]) => {
    const events = listEvents(db, taskId).filter((e) => e.id <= window.upTo);
    const { id, payload } = stopJudgments(events).get(stopId)!;
    const stop = events.find((e) => e.id === stopId) as EventRowOf<"session_stopped_by_human">;
    const spawned = sessionSpawnOf(events, stop);
    const row = {
      task_id: taskId,
      workspace: getTask(db, taskId)?.workspace ?? null,
      agent: spawned?.actor_id ?? null,
      worker_spawned_event_id: spawned?.id ?? null,
      stop_event_id: stopId,
      reason: humanStopReason(db, stop.payload),
      cause: payload.cause,
      evidence: payload.evidence,
      wrong_memory_entries: payload.wrong_memory_entries,
      round: payload.round,
    };
    return { attribution_event_id: id, row };
  });
}

/** meta-review の材料の節(ADR 0180 決定2・追記 #1239、provider 非依存): 読み手の窓 `(前回, 今回]` の材料を、主題ごとの部分に
 *  それぞれの読み口と同じ行で組む。上限は置かない。meta-review でなければ null。`declarations` は盤面の今の宣言(routing の材料は記録が
 *  食い違う session を載せない、ADR 0435 決定1)。`agents` は registry の agent 一覧(routing の agent の項目を agent_tier が届くものに絞る)。 */
export function buildMetaReviewMaterial(db: Db, taskId: string, declarations: Declarations, agents?: readonly RegistryAgent[]) {
  const subject = metaReviewSubjectOf(db, taskId); // 自身の列: 問いは「この task は meta-review か」で、行の主題ではない(ADR 0283 決定1)
  if (subject === null) return null;
  return db.transaction(() => {
    const window = metaReviewWindow(db, taskId);
    const material = subject === "routing" ? routingMaterial(db, declarations, window, precedentRows(db, window, "routing"), stopRows(db, window, "routing"), agents) : memoryMaterial(db, window, readerHidden(db, taskId));
    return { ...material, previous_watermark: window.after, material_watermark: window.upTo, tokens: countTokens(material.section) };
  })();
}

/** routing meta-review の読み手の窓の異議つき判断 —— 完了の verb が項目を計算し直すときに渡す(routing-review.ts は memory.ts を import しない)。 */
export const routingPrecedents = (db: Db, reviewId: string) => precedentRows(db, metaReviewWindow(db, reviewId), "routing");

/** memory の読み口の6つの部分: 店の変更・生きている candidate・異議つき判断・停止の帰責・決着した提案・枝の一覧。店の変更と枝の一覧は hidden
 *  (readerHidden)を載せない(ADR 0264 決定2)。 */
const memoryReads = (db: Db, window: Required<MetaReviewWindow>, hidden: Set<number>) => ({
  store_changes: storeChanges(db, window, hidden),
  candidates: memoryListRows(db, "list_memory_candidates", {}),
  precedents: precedentRows(db, window, "memory"),
  stops: stopRows(db, window, "memory"),
  proposals: memoryProposalRows(db, window),
  branches: metaReviewBranches(db, hidden),
});

/** memory の7つの部分: 読み口の6つと、それらから導く判断を要する項目。 */
function memoryMaterial(db: Db, window: Required<MetaReviewWindow>, hidden: Set<number>) {
  const read = memoryReads(db, window, hidden);
  const parts = { ...read, items: judgmentItems(db, window, read) };
  // 材料の kind が描く部分(ADR 0312 決定1): kind を足して部分を書かなければ、ここで compile が落ちる
  const material = {
    "Store changes": [
      "Rows of list_memory_entries whose entry was created or invalidated in this window, except by a memory meta-review or by the answer to its " +
        "proposal; changes says which. A moved or restored entry is shown as its latest copy. Candidates are in the next part.",
      parts.store_changes,
      "no store changes",
    ],
    ...attributionParts(parts.precedents, parts.stops),
  } satisfies Record<MaterialPart<"memory">, MaterialPartRows>;
  // 材料の部分は写像から描く —— 書いた部分を節に並べ忘れられない(店の変更の次に candidate、残りは写像の順)
  const { "Store changes": storeChangesPart, ...attributions } = material;
  const section = materialSection("memory", window, [
    ["Store changes", ...storeChangesPart],
    ["Live candidates", "Rows of list_memory_candidates: every candidate not invalidated, whenever it was drafted.", parts.candidates, "no live candidates"],
    ...partEntries(attributions),
    ["Settled proposals", withDefinitions("Rows of list_memory_proposals answered or settled as stale in this window.", "settled"), parts.proposals, "no settled proposals"],
    ["Branches", withDefinitions("Rows of list_memory_branches: the whole tree.", "definition"), parts.branches, "no branches"],
    [
      "Items to judge",
      "The items this cycle needs a judgment on, keyed as complete_memory_review takes them: candidates drafted in this window, the candidates " +
        "and entries named by the settled proposals and by the objected decisions and the stops attributed with cause memory, the store changes, the branches that hold " +
        "entries without a Definition in their scope or whole-board — one item per scope that lacks one, keyed by path and scope (null = the " +
        "whole board), or a single whole-board item when whole-board entries sit at or under the path — and the entries and branches named " +
        "by the judgments of the objected decisions — a branch if an entry of its scope that is not invalidated (candidates included) sits " +
        "at or under the path, even a path not in Branches. Every entry is listed only while its latest copy is still live. Act on each " +
        "item, or pass it to " +
        "complete_memory_review as left as is.",
      parts.items,
      "no items to judge",
    ],
  ]);
  return { subject: "memory" as const, section, parts };
}

/** memory meta-review の判断を要する項目(ADR 0278 決定5): エントリは id、枝は path と scope(null は盤面全体、ADR 0282 決定2)で、
 *  complete_memory_review の鍵と同じ形。 */
export type MemoryJudgmentItem = { memory_entry: number } | { branch: string; scope: string | null };

/** id の本文が同じ鎖の末尾の id(移動・復元の複製をたどる)。 */
const bodyTail = (db: Db, restored: Map<number, number>, id: number) => sameBodyChain(db, requireEntry(db, id), restored).at(-1)!.id;

/** 判断を要する項目を材料の部分から導く(ADR 0278 決定5): 残高でなく窓で切る —— 窓で起草された生きている candidate、窓で決着した提案が
 *  名指す candidate / 置き換え / 失効の対象、cause memory の異議つき判断と停止の帰責が名指すエントリ、店の変更(どれも本文が同じ鎖の末尾で、それが
 *  無効化されていないものだけ —— 無効化済みには届く verb が無い、ADR 0286 決定1)。枝は配下にエントリを持ち、その scope の Definition
 *  も盤面全体の Definition も無い scope ごとの (path, scope) —— ただし path かその下に盤面全体のエントリ(一木の門と同じ集合)があれば
 *  (path, 盤面全体) の1つだけ(ADR 0282 決定2・3)。異議つき判断のうち前の memory meta-review の判断の行が名指すエントリ(鎖の末尾が
 *  生きているもの)と (path, scope)(その scope の無効化されていないエントリが candidate も含め path かその下にあるもの —— 枝の一覧に
 *  無い path でも、鍵は名指されたまま)も載る(ADR 0279 決定5 / ADR 0284)。 */
function judgmentItems(db: Db, window: Required<MetaReviewWindow>, parts: ReturnType<typeof memoryReads>): MemoryJudgmentItem[] {
  const restored = restoredAs(db);
  const liveTail = (id: number) => {
    const tail = bodyTail(db, restored, id);
    return requireEntry(db, tail).invalidation_reason === null ? [tail] : [];
  };
  const objected = objectedJudgments(db, parts.precedents, "memory");
  const entries = new Set([
    ...parts.candidates.flatMap(({ id }) => (inWindow(id, window) ? [id] : [])),
    ...parts.proposals.flatMap(({ proposal }) => pinnedIds(proposal, false).flatMap(liveTail)),
    ...[...parts.precedents, ...parts.stops.map((s) => s.row)].flatMap(({ cause, wrong_memory_entries }) => (cause === "memory" ? (wrong_memory_entries ?? []).flatMap(liveTail) : [])),
    ...parts.store_changes.flatMap(({ id }) => liveTail(id)),
    ...objected.flatMap((j) => ("memory_entry" in j ? liveTail(j.memory_entry) : [])),
  ]);
  // 再掲の生死は approved の木でなく、その scope の無効化されていないエントリ(candidate も)が path かその下にあるか(ADR 0284 決定1)。
  // その scope にエントリの無い枝は、その scope の配下だったエントリの移動の鎖の末尾から今の (path, scope) を引く(エントリが鎖の末尾で
  // 名指されるのと同じ)—— 盤面全体へ広げられていれば盤面全体
  const live = (path: string, scope: string | null) => branchRows(db, { scope, path, to_scope: scope }).length > 0;
  const moved = db.prepare("SELECT * FROM memory_entries WHERE invalidation_reason = 'path_moved'").all() as EntryRow[];
  const objectedBranches = objected.flatMap((j) => {
    if (!("branch" in j)) return [];
    if (live(j.branch, j.scope)) return [j];
    return moved.flatMap((row) => {
      if (row.scope !== j.scope || !atOrUnder(row.path, j.branch)) return [];
      const rest = row.path.slice(j.branch.length);
      const now = sameBodyChain(db, row, restored).at(-1)!;
      const branch = now.path.slice(0, now.path.length - rest.length);
      return now.path.endsWith(rest) && live(branch, now.scope) ? [{ branch, scope: now.scope }] : [];
    });
  });
  const wholeBoard = (db.prepare("SELECT path FROM memory_entries WHERE scope IS NULL AND invalidation_reason IS NULL").all() as Array<{ path: string }>).map((row) => row.path);
  const tree = parts.branches.map(({ path }) => path);
  const branches = parts.branches.flatMap(({ path, definitions, scopes }) => {
    const undefinedIn = scopes.filter((scope) => !definitions.some((d) => d.scope === null || d.scope === scope));
    const structural = undefinedIn.length > 0 && wholeBoard.some((p) => atOrUnder(p, path)) ? [null] : undefinedIn;
    const again = objectedBranches.flatMap((o) => (o.branch === path ? [o.scope] : []));
    return [...new Set([...structural, ...again])].map((scope) => ({ branch: path, scope }));
  });
  // 木に無い path(配下が candidate だけ)の再掲は木の後に
  const offTree = new Map(objectedBranches.filter((o) => !tree.includes(o.branch)).map((o) => [itemName(o), { branch: o.branch, scope: o.scope }]));
  return [...[...entries].sort((a, b) => a - b).map((memory_entry) => ({ memory_entry })), ...branches, ...offTree.values()];
}

/** 読み手の窓の判断を要する項目を今の店で計算し直す —— 完了の verb は注入した一覧の絞り込みにだけ使う(ADR 0278 追記4)。 */
function memoryJudgmentItems(db: Db, reviewId: string): MemoryJudgmentItem[] {
  const window = metaReviewWindow(db, reviewId);
  return judgmentItems(db, window, memoryReads(db, window, readerHidden(db, reviewId)));
}

/** この review の行為が判断済みにする項目(ADR 0278 決定3): 記憶の書き込みの行が作った・無効化したエントリと、提案 question が
 *  名指す candidate / 置き換え / 失効の対象(どれも元の id と本文が同じ鎖の末尾)。枝は (path, scope) で(ADR 0282 決定4)、作った
 *  Definition の (path, scope) —— 盤面全体の Definition は同じ path のどの scope も覆う —— と、動いた行の移動元・移動先の (path, scope)
 *  (盤面全体の改名が連れて行った workspace の行も、ADR 0177 決定5)。祖先の枝の移動は覆わない —— 枝の欠陥が残る。 */
function actedOn(db: Db, reviewId: string) {
  const restored = restoredAs(db);
  const writes = listEvents(db, reviewId).flatMap(({ payload }) => (payload.kind === "memory_written" ? [payload] : []));
  const proposals = listChildren(db, reviewId).flatMap(({ question_proposal }) => (question_proposal?.kind === "memory" ? [question_proposal] : []));
  const proposed = proposals.flatMap((proposal) => pinnedIds(proposal, false));
  // 新しい後継への畳みは replaces を無効化せず後継の作成 event に残す(ADR 0449 決定7)—— 畳んだ判断は行為済み
  const replacing = writes.flatMap((w) => w.created.flatMap((id) => pendingSupersedes(db, id)));
  const entries = new Set([...writes.flatMap((w) => [...w.created, ...w.invalidated]), ...replacing, ...proposed].flatMap((id) => [id, bodyTail(db, restored, id)]));
  const branch = (row: EntryRow) => itemName({ branch: row.path, scope: row.scope });
  const defined = new Set(writes.flatMap((w) => w.created).map((id) => requireEntry(db, id)).filter((row) => row.kind === "definition").map(branch));
  const moved = new Set([
    ...writes
      .flatMap((w) => w.invalidated)
      .map((id) => requireEntry(db, id))
      .filter((row) => row.invalidation_reason === "path_moved")
      .flatMap((row) => [branch(row), branch(requireEntry(db, row.successor_id!))]),
    // 広げる移動は提案なので、行が動く前でも行為済み(ADR 0449 決定6)
    ...proposals.flatMap((p) => ("moves" in p ? p.moves.flatMap(({ id, path }) => [branch(requireEntry(db, id)), itemName({ branch: path, scope: null })]) : [])),
  ]);
  return (item: MemoryJudgmentItem) =>
    "memory_entry" in item ? entries.has(item.memory_entry) : [itemName(item), itemName({ ...item, scope: null })].some((name) => defined.has(name)) || moved.has(itemName(item));
}

const itemName = (item: MemoryJudgmentItem) =>
  "memory_entry" in item ? `memory entry #${item.memory_entry}` : `branch ${item.branch} ${item.scope === null ? "in the whole board" : `in scope ${item.scope}`}`;

/** memory meta-review の完了(ADR 0278 決定2〜5・追記4): 注入した一覧のうち、今も項目で、この review の行為が判断済みにしていない
 *  ものに left_as_is が要る(骨格は completeMetaReview)。誰かが無効化したエントリは、いつ無効化されたかを問わず今の計算が項目から
 *  落とす(ADR 0286 決定2)。 */
export function completeMemoryReview(
  db: Db,
  review: Task,
  input: { judgments: Array<MemoryJudgmentItem & { reason?: string }>; completion_report?: string },
  actorId: string,
  now: Date,
  origin: EventOrigin,
): Task {
  // 自身の列: 問いは「この task は meta-review か」で、行の主題ではない(ADR 0283 決定1)
  if (review.meta_review_subject !== "memory") throw new DomainError("only a memory meta-review completes with complete_memory_review");
  const record = injectedMaterial(db, review.id, "memory");
  const covers = actedOn(db, review.id);
  const open = memoryJudgmentItems(db, review.id).filter((item) => !covers(item));
  return completeMetaReview(
    db,
    review,
    input,
    { injected: record.items, open },
    { key: itemName, label: itemName, kind: "memory", value: "left_as_is", object: (item) => item },
    actorId,
    now,
    origin,
  );
}

/** 材料の節の記録(task 帰属、memory_injected の直後に `WorkerSessions` が書く): 両端の watermark、部分ごとに載せた id、memory は注入した
 *  Items to judge(verb の鍵の列)、token 量。 */
export function recordMetaReviewMaterial(
  db: Db,
  taskId: string,
  agent: string,
  workerSpawnedEventId: number,
  material: NonNullable<ReturnType<typeof buildMetaReviewMaterial>>,
  at: Date,
): number {
  const { previous_watermark, material_watermark, tokens } = material;
  const common = {
    kind: "meta_review_material_injected",
    worker_spawned_event_id: workerSpawnedEventId,
    previous_watermark,
    material_watermark,
    tokens,
    tokenizer: TOKENIZER.id,
    tokenizer_version: TOKENIZER.version,
  } as const;
  return appendEvent(db, {
    taskId,
    actorId: agent,
    origin: "board",
    payload:
      material.subject === "routing"
        ? {
            ...common,
            subject: "routing",
            shadow: material.parts.shadow.map((row) => row.id),
            shadow_rows: material.parts.shadow_rows,
            shadow_rows_multi_candidate: material.parts.shadow_rows_multi_candidate,
            allocation_review_event_ids: material.parts.allocations.counted,
            // 部分に載せた初観測と種の event を、最初に現れた順に名指す
            cell_event_ids: material.parts.cells.flatMap((c) => [...(c.first_observed_event_id !== null ? [c.first_observed_event_id] : []), ...c.seeds.map((s) => s.event_id)]),
            closed_sessions: material.parts.closed_sessions,
            row_change_event_ids: material.parts.rows.map((r) => r.event_id),
            precedents: material.parts.precedents.map((p) => p.decision_event_id),
            precedent_memory_entry_ids: precedentEntryIds(material.parts.precedents),
            stop_attributed_event_ids: material.parts.stops.map((s) => s.attribution_event_id),
            proposals: material.parts.proposals.map((p) => p.question_id),
            items: material.parts.items,
          }
        : {
            ...common,
            subject: "memory",
            changed_memory_entry_ids: material.parts.store_changes.map((e) => e.id),
            candidates: material.parts.candidates.map((e) => e.id),
            precedents: material.parts.precedents.map((p) => p.decision_event_id),
            precedent_memory_entry_ids: precedentEntryIds(material.parts.precedents),
            stop_attributed_event_ids: material.parts.stops.map((s) => s.attribution_event_id),
            proposals: material.parts.proposals.map((p) => p.question_id),
            proposal_memory_entry_ids: proposalEntryIds(material.parts.proposals),
            branch_definition_ids: material.parts.branches.flatMap((b) => b.definitions.map((d) => d.id)),
            items: material.parts.items,
          },
    at,
  });
}

/** 注入上限の既定(spec #586 C)。上限は ADR 0083 決定10 が置いた唯一のノブ。 */
const DEFAULT_INJECTION_TOKEN_CAP = 2000;

export const memorySettingsChangeSchema = z.object({ injection_token_cap: z.number().superRefine((value, ctx) => {
  const reason = whyNotPositiveInteger(value);
  if (reason) ctx.addIssue({ code: "custom", message: reason });
}) });
type MemorySettings = { injection_token_cap: number };

export function readMemorySettings(db: Db): MemorySettings {
  const row = db.prepare("SELECT injection_token_cap FROM memory_defaults WHERE id = 1").get() as { injection_token_cap: number | null } | undefined;
  return { injection_token_cap: row?.injection_token_cap ?? DEFAULT_INJECTION_TOKEN_CAP };
}

/** 設定を書き、盤面スコープの操作イベントとして経路つきで残す(applyExecutionSettingsChange と
 *  同じ形)。返り値は memory_settings_changed の event id。 */
export function changeMemorySettings(
  db: Db,
  change: z.infer<typeof memorySettingsChangeSchema>,
  origin: EventOrigin,
  at: Date,
): number {
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO memory_defaults (id, injection_token_cap) VALUES (1, @injection_token_cap)
       ON CONFLICT(id) DO UPDATE SET injection_token_cap = excluded.injection_token_cap`,
    ).run(change);
    return appendEvent(db, {
      taskId: null,
      actorId: HUMAN_ACTOR_ID,
      origin,
      payload: { kind: "memory_settings_changed", ...readMemorySettings(db) },
      at,
    });
  })();
}


/** rebuild(spec #586 G): エントリ表と FTS を消し、memory 系 events を再生して作り直し、
 *  索引の版を今の版に刻む。無効化済みの行(理由コード・後継 id)も再生で戻る。 */
export function rebuildMemoryIndex(db: Db, actorId: string, origin: EventOrigin, at: Date): number {
  return db.transaction(() => {
    db.exec(`DELETE FROM memory_entries; DROP TABLE memory_fts; ${MEMORY_FTS_DDL};`);
    for (const { id, payload: event } of storeEvents(db)) {
      if (event.kind === "memory_entry_created") insertEntry(db, id, event.entry, event.version);
      else if (event.kind === "memory_entry_approved") markApproved(db, event.entry_id, id);
      else markInvalidated(db, event.entry_id, event.reason, event.successor_id);
    }
    db.prepare("UPDATE memory_index_version SET tokenizer = ?, preprocess_version = ?").run(MEMORY_FTS_TOKENIZER, MEMORY_PREPROCESS_VERSION);
    return appendEvent(db, {
      taskId: null,
      actorId,
      origin,
      payload: { kind: "memory_index_rebuilt", tokenizer: MEMORY_FTS_TOKENIZER, preprocess_version: MEMORY_PREPROCESS_VERSION },
      at,
    });
  })();
}

/** boot 時の照合: 店に刻まれた索引の版が今の版と違えば rebuild する。返り値は
 *  memory_index_rebuilt の event id、一致していれば null。 */
export function ensureMemoryIndex(db: Db, at: Date): number | null {
  const stored = db.prepare("SELECT tokenizer, preprocess_version FROM memory_index_version").get() as {
    tokenizer: string;
    preprocess_version: string;
  };
  if (stored.tokenizer === MEMORY_FTS_TOKENIZER && stored.preprocess_version === MEMORY_PREPROCESS_VERSION) return null;
  return rebuildMemoryIndex(db, BOARD_ACTOR_ID, "board", at);
}
