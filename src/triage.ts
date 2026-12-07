import {
  BOARD_ACTOR_ID,
  HUMAN_ACTOR_ID,
} from "./actor-id.js";
import { type AssigneeDeps, whyAssigneeRefused } from "./assignee.js";
import { definitionsOf, withDefinitions } from "./board-terms.js";
import type { Cause } from "./cause.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import {
  appendEvent,
  bundleName,
  currentAttributions,
  type DecisionLogEntry,
  type EventOrigin,
  getEvent,
  HUMAN_FACING_KINDS,
  isDecisionLogEntry,
  isWorkerEvent,
  listEventsOfKinds,
  parseEventRow,
  SESSION_WINDOW_KINDS,
  SKIM_TASK_SQL,
  sessionSpawnOf,
  taskDecisionLog,
} from "./events.js";
import type { MetaReviewSubject } from "./meta-review.js";
import { normalizeText, whyBlank } from "./required-text.js";
import type { GatedJudgment, InitialJudgment } from "./retrospective.js";
import {
  type BoardTask,
  derivedWorkspaceSql,
  getTask,
  isAuditSql,
  latestPosedProbe,
  lineageCarrier,
  listBoard,
  moveTask,
  passedCompletionId,
  type RecipientReason,
  type RepairType,
  raiseRecipientQuestion,
  registerTask,
  whyNoReturnDestination,
} from "./tasks.js";

export class TriageError extends Error {}

export interface TriageSession {
  id: number;
  started_at: string;
  last_activity_at: string;
  committed_at: string | null;
  closed_by: "commit" | "timeout" | null;
  timeout_notified: 0 | 1;
}

export interface TriageCommitResult {
  outcome: "closed_now" | "already_closed_by_timeout" | "no_open_session";
  closed_at: string | null;
  /** 振り分け(`task`)が作ったタスク数。開いたセッションが無ければ、登録は pickup の契機になる(ADR 0119 決定2)。 */
  created_tasks: number;
}

/** Leave a session alone this long and the watchdog closes it. */
export const TRIAGE_TIMEOUT = 30 * 60 * 1000;

/** The one open session, if any — the system is single-human, so at most one
 *  triage session is ever open. */
export function activeTriageSession(db: Db): TriageSession | undefined {
  return db
    .prepare("SELECT * FROM triage_sessions WHERE committed_at IS NULL")
    .get() as TriageSession | undefined;
}

/** Open the morning triage session. While it is open, task pickup pauses and
 *  queue application is staged until commit. Idempotent-ish: starting while a
 *  session is already open returns the open one. */
export function startTriage(db: Db, now: Date): TriageSession {
  const open = activeTriageSession(db);
  if (open) return open;
  let session: TriageSession;
  db.transaction(() => {
    const { lastInsertRowid } = db
      .prepare("INSERT INTO triage_sessions (started_at, last_activity_at) VALUES (?, ?)")
      .run(now.toISOString(), now.toISOString());
    session = db
      .prepare("SELECT * FROM triage_sessions WHERE id = ?")
      .get(Number(lastInsertRowid)) as TriageSession;
  })();
  return session!;
}

/** Every human touch (answer, objection, scratchpad, displayed entry) defers
 *  the timeout close. */
export function touchTriage(db: Db, now: Date): void {
  db.prepare(
    "UPDATE triage_sessions SET last_activity_at = ? WHERE committed_at IS NULL",
  ).run(now.toISOString());
}

/** A human triage action happened: open the session when this action belongs
 *  to the triage flow, otherwise touch and return an already-open session. */
export function triageActivity(
  db: Db,
  now: Date,
  openIfNeeded = false,
): TriageSession | undefined {
  const open = activeTriageSession(db);
  if (!open) return openIfNeeded ? startTriage(db, now) : undefined;
  touchTriage(db, now);
  return open;
}

/** Stage a task for the queue head: applied, in order, at commit. */
export function stageFrontInsert(db: Db, sessionId: number, taskId: string): void {
  db.prepare("INSERT INTO triage_front_inserts (session_id, task_id) VALUES (?, ?)").run(
    sessionId,
    taskId,
  );
}

/** The watchdog tick: close a session left alone past TRIAGE_TIMEOUT.
 *  Returns true when it closed one, so the caller can fire the immediate poll. */
export function closeStaleTriage(db: Db, now: Date, assigneeDeps: AssigneeDeps = {}): boolean {
  const open = activeTriageSession(db);
  if (!open) return false;
  if (now.getTime() - Date.parse(open.last_activity_at) < TRIAGE_TIMEOUT) return false;
  closeTriageSessionOnly(db, now, "timeout", assigneeDeps);
  return true;
}

/** Object to one log entry: the annotation is appended to the entry's task at
 *  once (abandon-safe); bundling into repair tasks happens at commit. The
 *  direction comment is mandatory — validated by the caller's schema, asserted
 *  here so the invariant cannot be bypassed. */
export function raiseObjection(
  db: Db,
  entryId: number,
  comment: string,
  now: Date,
): number {
  if (whyBlank(comment)) throw new TriageError("an objection carries a direction comment");
  const entry = requireLogEntry(db, entryId);
  // ADR 0268 決定1: 受験者の答案は root の採点1本で観測する —— 採点への不服は root の行へ
  if (getTask(db, entry.task_id)?.interview_target_id != null) {
    throw new DomainError("this entry belongs to an Interview's answer task, which is judged only by the Interview's scoring — object to the Interview root's entries instead");
  }
  const open = triageActivity(db, now, true)!;
  return appendEvent(db, {
    taskId: entry.task_id,
    actorId: HUMAN_ACTOR_ID,
    origin: "webui",
    payload: { kind: "objection_raised", entry_id: entryId, comment: normalizeText(comment), session_id: open.id },
    at: now,
  });
}

/** 判断の行 —— 記憶の書き込みでも meta-review の型つきの判断でもない行。異議は work の修理子に束ねる(ADR 0272 決定1・2 / ADR 0279 決定3・4)。 */
function isDecisionRow({ payload }: DecisionLogEntry): boolean {
  return payload.kind !== "memory_written" && !(payload.kind === "decision_logged" && (payload.judgment?.kind === "memory" || payload.judgment?.kind === "routing"));
}

/** One objected log entry with every direction comment raised against it this
 *  session (objection event order) and the ids of those objection events. */
interface ObjectionPair {
  entry: DecisionLogEntry;
  comments: string[];
  objection_event_ids: number[];
}

/** A log entry as the human read it, named by its event id. */
export interface LogRow {
  id: number;
  line: string;
}

/** The one copy of a log entry for its readers (ADR 0322 追記): a decision's line, or the completion report. The judges
 *  and the drafter carry the row as is; the repair / RCA purposes, precedents, memory cases and the halted refire rows
 *  take its `line` and pair it with the id under their own wire keys (`decision_event_id`, `entry.text`). */
export function logRow(entry: DecisionLogEntry): LogRow {
  const line = entry.payload.kind === "completion_reported" ? `completion report: ${entry.payload.completion_report ?? "(no outcome recorded)"}` : entry.payload.line;
  return { id: entry.id, line };
}

/** One objection (`objection_raised`) against a log entry — a steering comment. */
interface Objection {
  id: number;
  entry_id: number;
  comment: string;
  session_id: number;
}

/** The one read of objection comments: every read of an entry's steering goes
 *  through `entryObjections` / `objectionsById`, both in objection event order
 *  (counts and id watermarks elsewhere read no comment). */
function selectObjections(db: Db, where: string, params: unknown[]): Objection[] {
  return db
    .prepare(
      `SELECT id, json_extract(payload, '$.entry_id') AS entry_id,
              json_extract(payload, '$.comment') AS comment,
              json_extract(payload, '$.session_id') AS session_id
         FROM events WHERE kind = 'objection_raised' ${where} ORDER BY id`,
    )
    .all(...params) as Objection[];
}

/** Every objection ever raised against these entries (every entry when omitted),
 *  across sessions — one query however many entries. */
export function entryObjections(db: Db, entryIds?: number[]): Objection[] {
  const where = entryIds ? `AND json_extract(payload, '$.entry_id') IN (${entryIds.map(() => "?").join(", ")})` : "";
  return selectObjections(db, where, entryIds ?? []);
}

/** Exactly these objection events against `entryId` — an attribution's
 *  `objection_event_ids`. An id that is not an objection, or is one against
 *  another entry, throws rather than dropping out of the steering. */
export function objectionsById(db: Db, entryId: number, ids: number[]): Objection[] {
  const found = new Map(selectObjections(db, `AND id IN (${ids.map(() => "?").join(", ")})`, ids).map((o) => [o.id, o]));
  return ids.map((id) => {
    const o = found.get(id);
    if (!o) throw new TriageError(`event ${id} is not an objection`);
    if (o.entry_id !== entryId) throw new TriageError(`objection ${id} is against entry ${o.entry_id}, not ${entryId}`);
    return o;
  });
}

/** Render the entry/comment pairs shared by repair and RCA tasks. Entries are
 * ordered by their own event id; comments retain objection event order.
 * `judgments` is the repair's alone (ADR 0213 決定3): each judged pair gets a
 * `board judged:` line, except `uncertain` which tells the worker nothing. RCA
 * purposes never pass it — their findings are the second round's evidence.
 * `entryIds: true` is the RCA's alone: each quote names its entry, the ids
 * `complete_rca`'s findings must cover (ADR 0278 決定3 の項目の注入). */
/** 修理子の purpose は異議された行と題を引用する —— 引用が学習器や meta-review を名指すときだけ、その語の定義を運ぶ(ADR 0438 決定3: 語を使う文が運ぶ)。 */
function repairPurpose(purpose: string): string {
  return withDefinitions(purpose, ...(/meta-review/i.test(purpose) ? (["metaReview"] as const) : []), ...(/\blearner\b/.test(purpose) ? (["learner"] as const) : []));
}

function renderObjectionPairs(
  purposeIntro: string,
  pairs: ObjectionPair[],
  { judgments, entryIds }: { judgments?: Map<number, GatedJudgment>; entryIds?: boolean },
): string {
  return (
    `${purposeIntro}:\n\n` +
    pairs
      .slice()
      .sort((a: ObjectionPair, b: ObjectionPair) => a.entry.id - b.entry.id)
      .map((pair) => {
        const judgment = judgments?.get(pair.entry.id);
        const judged =
          judgment && judgment.cause !== "uncertain" ? `\nboard judged: ${judgment.cause} — ${judgment.evidence}` : "";
        const row = logRow(pair.entry);
        const quoted = entryIds ? `entry ${row.id}: ${row.line}` : row.line;
        return `> ${quoted}\n${pair.comments.map((comment) => `- ${comment}`).join("\n")}${judged}`;
      })
      .join("\n\n") +
    // 判定の行(board judged)は cause の値を名指す
    `\n\n${definitionsOf("objection", ...(judgments?.size ? (["attribution"] as const) : []))}`
  );
}

/** Every entry objected to in one session, grouped per entry in objection
 *  order — the one collection both the Board call (before the transaction)
 *  and the bundling (inside it) read. */
export function listObjectedEntries(db: Db, sessionId: number): ObjectionPair[] {
  const pairs = new Map<number, ObjectionPair>();
  for (const { id, comment, entry_id } of selectObjections(db, "AND json_extract(payload, '$.session_id') = ?", [sessionId])) {
    const pair = pairs.get(entry_id) ?? {
      entry: requireLogEntry(db, entry_id),
      comments: [],
      objection_event_ids: [],
    };
    pair.comments.push(comment);
    pair.objection_event_ids.push(id);
    pairs.set(entry_id, pair);
  }
  return [...pairs.values()];
}

export function recordInitialAttributionFailure(
  db: Db,
  entry: DecisionLogEntry,
  source: { objection_event_ids: number[] },
  reason: string,
  now: Date,
): void {
  appendEvent(db, {
    taskId: entry.task_id,
    actorId: BOARD_ACTOR_ID,
    origin: "board",
    payload: { kind: "objection_attribution_failed", entry_id: entry.id, objection_event_id: bundleName(source), round: "initial", reason },
    at: now,
  });
}

/** RCA を要する cause(ADR 0115 決定3、停止の帰責も同じ列 —— ADR 0310 決定4): worker か文面の書き手に落ち度がありうる側と、まだ
 *  判定できていない側。`preference` / `requirement_change` / `environment` / `memory`(ADR 0166 決定4)では
 *  self RCA の問い「なぜ自分はそう判断したか」が空である。判断の無い entry も
 *  `uncertain` と同じくこちら側(ADR 0168 決定3)。 */
export const RCA_CAUSES: readonly Cause[] = ["capability", "task_ambiguity", "missing_information", "uncertain"];

/** One RCA review, always a child of the objected or stopped task `taskId`, following its nearest fixed
 *  ancestor's workspace (ADR 0290), with the shared RCA discipline
 *  baked into `completion_criteria` (issue #15 layer 2 grilling notes: output
 *  is a diff, prose reflection is forbidden). `purpose` quotes the material — the
 *  entry/comment pairs, or the human stop and its reason (ADR 0310 決定4) — the RCA's
 *  only supplied context beyond what get_current_task (issue #29) already carries;
 *  `opened_on_event_ids` is the ids of the events it was opened on (ADR 0171 決定1). */
export function registerRcaReview(
  db: Db,
  taskId: string,
  spec: { title: string; purpose: string; opened_on_event_ids: number[]; assignee?: string },
  now: Date,
): void {
  registerTask(
    db,
    {
      type: "review",
      ...spec,
      completion_criteria:
        withDefinitions("root cause lands as a concrete diff (instruction/authority/template change) — no prose reflection.", "authority"),
      parent_id: taskId,
    },
    now,
    // 盤面の規則が立てる(ADR 0194 決定3)—— どの閉じ方でも盤面名義
    BOARD_ACTOR_ID,
    "board",
  );
}

/** Repair tasks per objected task, split by row kind (ADR 0272 決定1・2, reading
 *  ADR 0268 決定3 as 「行の成果の帰り先」). Every direction comment raised against
 *  the task's decision rows this session lands in one work repair's purpose, and
 *  every one against its memory-write rows — and, on a memory meta-review, its typed
 *  judgment rows, which name their object (ADR 0279 決定3) — in one `memory_repair`'s purpose, and every
 *  one against a routing meta-review's typed judgment rows in one `routing_repair`'s (ADR 0279 決定4): a task
 *  objected on both kinds gets two children, each carrying only its own group's
 *  objections. An Interview root (its probe is fixed by retry, not repair) and a
 *  task whose artifact is discarded — the task itself is cancelled, or a cancelled
 *  work ancestor sits between it and its root (ADR 0271 決定1・2) — get no work
 *  repair: it is skipped, never left to the registration floor's refusal. A
 *  subject task's (memory / routing meta-review) decision rows have no work
 *  repair either: the work type lacks the subject's verbs (ADR 0279 決定3・4), and a
 *  row naming no object (the completion row, a free-text log_decision row) gets no repair at all. The
 *  subject repairs stand whatever the parent's state.
 *  ADR 0372 決定1: 修理子の workspace は空のまま登録し、祖先から導く。
 *
 *  Before anything is registered, every objected entry the Board call judged
 *  gets that judgment written as an `objection_attributed` event (ADR 0115
 *  決定1〜2). An entry without one — close-only / timeout closes never ask, and
 *  the commit path's call can be unavailable or fail — gets no event at all:
 *  the record holds judgments only (ADR 0168 決定2). The set of causes then
 *  decides what stands beside the repair (ADR 0115 決定3): only worker entries
 *  (ADR 0437 決定2) whose
 *  cause needs an RCA (`RCA_CAUSES`) or that carry no judgment (read as
 *  `uncertain`, ADR 0168 決定3) feed the two RCA reviews below, and a task
 *  with none of them gets only the repairs that stand above. The second attribution round picks
 *  the unjudged ones up once those RCAs settle.
 *
 *  Layer 2 RCA (issue #15): in parallel, two kinds of read-only RCA review
 *  are generated as children of the objected task, same shape as layer 1's
 *  completion review:
 *
 *  - **self**, one per distinct worker who wrote an RCA-needing objected entry
 *    (GLOSSARY.md's Review — 当事者レビュー: "why did I make that call" only
 *    the worker who actually wrote the entry can answer). `assignee` is
 *    baked to that worker's id as a historical fact, not a live pointer
 *    (GLOSSARY.md's Review: "確定値であり、ポインタへの参照ではない").
 *  - **auditor**, exactly one per objected task with an RCA-needing entry,
 *    whose distance from the original judgment is its value (GLOSSARY.md's
 *    Review: 独立レビュー). `assignee` is left unset, a live
 *    reference to the board's Auditor pointer resolved fresh at pickup, not
 *    a value baked here at commit time — and, unlike an unset work
 *    assignee, pickup leaves it unset too (ADR 0233 決定3). This relies on the
 *    agent-quarantine gate (`typeAwareDefaultAgentSql`, `nextSlotTask`/
 *    `listQueue`), claude-worker.ts's spawn resolution, and mcp.ts's
 *    attribution all being type-aware — a `review` task's unset `assignee`
 *    falls back to the Auditor pointer, never `defaultAgentName` (issue #42).
 */
function bundleObjections(
  db: Db,
  sessionId: number,
  now: Date,
  judgments: Map<number, InitialJudgment>,
  origin: EventOrigin,
  assigneeDeps: AssigneeDeps,
): void {
  const byTask = new Map<string, ObjectionPair[]>();
  for (const pair of listObjectedEntries(db, sessionId)) {
    byTask.set(pair.entry.task_id, [...(byTask.get(pair.entry.task_id) ?? []), pair]);
  }
  for (const [taskId, pairs] of byTask) {
    const objected = getTask(db, taskId);
    if (!objected) continue;
    const rcaPairs: ObjectionPair[] = [];
    const acceptedJudgments = new Map<number, GatedJudgment>();
    for (const pair of pairs) {
      // ADR 0437 決定2: 帰責の対象外の行は RCA の門で未帰責として扱わない。
      if (!isWorkerEvent(pair.entry)) continue;
      const judgment = judgments.get(pair.entry.id);
      if (!judgment) {
        rcaPairs.push(pair);
        continue;
      }
      // ADR 0170 決定1: 判定が読んだ列と今の群がずれると、読んでいない異議まで帰責済みに見える(#4101)。
      const { objection_event_ids, decision_log_through, ...judged } = judgment;
      if (objection_event_ids.length !== pair.objection_event_ids.length ||
          !objection_event_ids.every((id, index) => id === pair.objection_event_ids[index])) {
        recordInitialAttributionFailure(db, pair.entry, judgment, "Objection bundle changed after the judge read it", now);
        rcaPairs.push(pair);
        continue;
      }
      acceptedJudgments.set(pair.entry.id, judged);
      if (RCA_CAUSES.includes(judged.cause)) rcaPairs.push(pair);
      // 判定の後に log が伸びていなければ、この event の id で切っても判定が読んだ範囲と同じ —— 欄を持たない(#1572)
      const grown = decision_log_through !== undefined && taskDecisionLog(db, taskId).at(-1)!.id !== decision_log_through;
      appendEvent(db, {
        taskId,
        actorId: BOARD_ACTOR_ID,
        origin: "board",
        payload: {
          kind: "objection_attributed",
          entry_id: pair.entry.id,
          objection_event_ids: pair.objection_event_ids,
          ...judged,
          round: "initial",
          ...(grown ? { decision_log_through } : {}),
        },
        at: now,
      });
    }
    const registerRepair = (type: "work" | RepairType, titlePrefix: string, rows: string, group: ObjectionPair[]): void => {
      // ADR 0459 決定1〜3: 異議の修理もほかの書き込む子と同じ担い手を読む。question の修理は人間が取る(ADR 0237 決定3)。
      const carrier = objected.type === "question" ? undefined : lineageCarrier(db, objected, type);
      const assignee = objected.type === "question" ? HUMAN_ACTOR_ID : carrier?.kind === "executor" ? carrier.name : undefined;
      const pending = {
        title: `${titlePrefix}: ${objected.title}`,
        purpose: repairPurpose(renderObjectionPairs(`objections raised against ${rows} of "${objected.title}"`, group, { judgments: acceptedJudgments })),
        completion_criteria: "every objection direction above is addressed",
      };
      const opened_on_event_ids = group.flatMap((p) => p.objection_event_ids);
      const message = whyAssigneeRefused(assigneeDeps, assignee, type);
      const reason: RecipientReason | undefined = carrier?.kind === "unexecuted" ? { not_executed: true }
        : message !== undefined && carrier?.kind === "executor" ? { name: carrier.name, message, from_lineage: true } : undefined;
      if (reason) {
        raiseRecipientQuestion(db, objected, { ...pending, objection_repair: { type, opened_on_event_ids } }, reason, HUMAN_ACTOR_ID, now, origin);
        return;
      }
      registerTask(
        db,
        {
          ...pending,
          type,
          parent_id: taskId,
          assignee,
          assignee_from_lineage: carrier?.kind === "executor" ? { name: carrier.name, ancestor_id: carrier.ancestor_id } : undefined,
          opened_on_event_ids,
        },
        now,
        HUMAN_ACTOR_ID,
        origin,
      );
    };
    // 判断の行の成果はブランチに帰り、記憶の書き込みの行の成果は記憶の店に残る(ADR 0272 決定1・2)。meta-review の型つきの判断の行は
    // 対象を名指すので主題の修理子に束ねる —— memory は書き込みの行と同じ memory_repair 1本、routing は routing_repair(ADR 0279 決定3・4)
    const judges = (pair: ObjectionPair, kind: MetaReviewSubject) => pair.entry.payload.kind === "decision_logged" && pair.entry.payload.judgment?.kind === kind;
    const judgesMemory = (pair: ObjectionPair) => judges(pair, "memory");
    const memoryRows = pairs.filter((pair) => pair.entry.kind === "memory_written" || judgesMemory(pair));
    const routingRows = pairs.filter((pair) => judges(pair, "routing"));
    const decisionRows = pairs.filter((pair) => isDecisionRow(pair.entry));
    // 判断の行の work の修理子は異議された task の子 —— その子に帰り先が無ければ立てない(ADR 0301 決定3)。
    if (decisionRows.length > 0 && whyNoReturnDestination(db, taskId) === undefined) {
      registerRepair("work", "repair", "decisions", decisionRows);
    }
    if (memoryRows.length > 0) {
      const kinds = [...(memoryRows.some((pair) => !judgesMemory(pair)) ? ["memory writes"] : []), ...(memoryRows.some(judgesMemory) ? ["memory judgments"] : [])];
      registerRepair("memory_repair", "memory repair", kinds.join(" and "), memoryRows);
    }
    if (routingRows.length > 0) registerRepair("routing_repair", "routing repair", "routing judgments", routingRows);
    if (rcaPairs.length === 0) continue;
    const byActor = new Map<string, ObjectionPair[]>();
    for (const pair of rcaPairs) {
      byActor.set(pair.entry.actor_id, [...(byActor.get(pair.entry.actor_id) ?? []), pair]);
    }
    for (const [actorId, actorPairs] of byActor) {
      registerRcaReview(
        db,
        taskId,
        {
          title: `rca (self): ${objected.title}`,
          purpose: renderObjectionPairs(`objections raised against decisions ${actorId} made on "${objected.title}"`, actorPairs, { entryIds: true }),
          opened_on_event_ids: actorPairs.flatMap((p) => p.objection_event_ids),
          assignee: actorId,
        },
        now,
      );
    }
    registerRcaReview(
      db,
      taskId,
      {
        title: `rca (auditor): ${objected.title}`,
        purpose: renderObjectionPairs(`objections raised against decisions of "${objected.title}"`, rcaPairs, { entryIds: true }),
        opened_on_event_ids: rcaPairs.flatMap((p) => p.objection_event_ids),
      },
      now,
    );
  }
}

export interface ScratchpadLine {
  id: number;
  line: string;
}

/** Jot one line on the shared scratchpad — durable at once, from any screen. */
export function addScratchpadLine(db: Db, line: string, now: Date): ScratchpadLine {
  triageActivity(db, now);
  const { lastInsertRowid } = db
    .prepare("INSERT INTO triage_scratchpad (line) VALUES (?)")
    .run(line);
  return db
    .prepare("SELECT * FROM triage_scratchpad WHERE id = ?")
    .get(Number(lastInsertRowid)) as ScratchpadLine;
}

export function listScratchpad(db: Db): ScratchpadLine[] {
  return db.prepare("SELECT * FROM triage_scratchpad ORDER BY id").all() as ScratchpadLine[];
}

export type ScratchpadDisposition = "task" | "register" | "discard";

/** The commit screen's verdict per line: an ordinary work task, a pending
 *  dump bound for Register (issue #61 — the line needs writing up, not
 *  something a worker can act on as-is), or nothing at all. */
function applyScratchpad(
  db: Db,
  dispositions: Array<{ id: number; disposition: ScratchpadDisposition }>,
  now: Date,
): number {
  const lines = new Map(listScratchpad(db).map((l) => [l.id, l]));
  let created = 0;
  const consume = db.prepare("DELETE FROM triage_scratchpad WHERE id = ?");
  for (const { id, disposition } of dispositions) {
    const line = lines.get(id);
    if (!line) continue;
    // every disposition consumes the line; undisposed lines stay on the
    // board-wide scratchpad for a future triage
    consume.run(id);
    if (disposition === "discard") continue;
    if (disposition === "register") {
      db.prepare("INSERT INTO pending_dumps (line, created_at) VALUES (?, ?)").run(
        line.line,
        now.toISOString(),
      );
      continue;
    }
    created++;
    registerTask(
      db,
      { type: "work", title: line.line, purpose: "raised on the triage scratchpad", completion_criteria: "the line above is resolved" },
      now,
      HUMAN_ACTOR_ID,
      "webui",
    );
  }
  return created;
}

export interface PendingDump {
  id: number;
  line: string;
  created_at: string;
}

/** Register's pending-dump queue (issue #61): lines dispositioned `register`
 *  at triage commit, waiting to be picked, drafted, confirmed, and either
 *  registered or discarded. Durable across restart — plain table read, no
 *  session involved. */
export function listPendingDumps(db: Db): PendingDump[] {
  return db.prepare("SELECT * FROM pending_dumps ORDER BY id").all() as PendingDump[];
}

/** Consumes one pending dump — called either after a task is registered from
 *  its line or on an explicit discard; both remove the row the same way, so
 *  the line is never double-consumed and never silently reappears. */
export function consumePendingDump(db: Db, id: number): void {
  db.prepare("DELETE FROM pending_dumps WHERE id = ?").run(id);
}

/** An event id that must point at a decision-log entry (a human-facing kind). */
export function requireLogEntry(db: Db, entryId: number): DecisionLogEntry {
  const entry = getEvent(db, entryId);
  if (!isDecisionLogEntry(entry)) throw new TriageError(`event ${entryId} is not a decision-log entry`);
  return entry;
}

/** Record that these log entries were actually put in front of the human.
 *  An entry never displayed is unobserved — neither approved nor rejected —
 *  so the objection-rate denominator counts only what flows through here. */
export function recordDisplayedEntries(db: Db, entryIds: number[], now: Date): void {
  const open = activeTriageSession(db);
  db.transaction(() => {
    if (open) touchTriage(db, now);
    for (const entryId of entryIds) {
      const entry = requireLogEntry(db, entryId);
      appendEvent(db, {
        taskId: entry.task_id,
        actorId: HUMAN_ACTOR_ID,
        origin: "webui",
        payload: {
          kind: "log_entry_displayed",
          entry_id: entryId,
          ...(open && { session_id: open.id }),
        },
        at: now,
      });
    }
  })();
}

/** Tasks an open session has staged for the queue head, in staging order. */
export function stagedFrontInserts(db: Db, sessionId: number): string[] {
  const rows = db
    .prepare("SELECT task_id FROM triage_front_inserts WHERE session_id = ? ORDER BY id")
    .all(sessionId) as Array<{ task_id: string }>;
  return rows.map((r) => r.task_id);
}

export type PreviewTask = BoardTask & { front_inserted: boolean };

/** The S3 staged-queue preview: the queue as commit will leave it — this
 *  session's front-inserts on top (highlighted), the rest in live order. The
 *  live queue itself stays untouched until commit. */
export function triagePreview(
  db: Db,
  sessionId: number | undefined,
  defaultAgentName?: string,
  auditorName?: string,
  interviewerName?: string,
): PreviewTask[] {
  const staged = sessionId === undefined ? [] : stagedFrontInserts(db, sessionId);
  const queue = listBoard(db, defaultAgentName, auditorName, interviewerName).filter(
    (task) => task.status === "todo" || task.status === "blocked",
  );
  const fronts = staged
    .map((id) => queue.find((task) => task.id === id))
    .filter((task): task is BoardTask => task !== undefined)
    .map((task) => ({ ...task, front_inserted: true }));
  const rest = queue
    .filter((task) => !staged.includes(task.id))
    .map((task) => ({ ...task, front_inserted: false }));
  return [...fronts, ...rest];
}

/** Apply the steering held by one session and record who closed it.
 *  Callers own the transaction so Commit can include scratchpad dispositions.
 *  `judgments` is what the Board call answered per objected entry (gathered
 *  before this transaction); a worker entry without one is bundled unattributed. */
function closeTriageSession(
  db: Db,
  open: TriageSession,
  now: Date,
  closedBy: "commit" | "timeout",
  judgments: Map<number, InitialJudgment>,
  assigneeDeps: AssigneeDeps,
): void {
  // タイムアウトは盤面の watchdog が起こす(ADR 0194 決定4)
  const origin = closedBy === "timeout" ? "board" : "webui";
  bundleObjections(db, open.id, now, judgments, origin, assigneeDeps);
  // apply in reverse staging order so the first-staged task ends up on top
  for (const taskId of stagedFrontInserts(db, open.id).reverse()) {
    const task = getTask(db, taskId);
    if (task && task.status === "todo") moveTask(db, task, null, now, HUMAN_ACTOR_ID, origin);
  }
  db.prepare("UPDATE triage_sessions SET committed_at = ?, closed_by = ? WHERE id = ?").run(
    now.toISOString(),
    closedBy,
    open.id,
  );
}

/** Close a live session without performing the rest of the Triage terminal —
 *  the close-only door and the timeout watchdog. Neither asks the Board call
 *  (spec #563): objections to worker entries are bundled unattributed and get
 *  RCAs (ADR 0168 決定2). Other entries get only the applicable repair (ADR 0437 決定2). */
export function closeTriageSessionOnly(
  db: Db,
  now: Date,
  closedBy: "commit" | "timeout",
  assigneeDeps: AssigneeDeps = {},
): TriageCommitResult {
  const open = activeTriageSession(db);
  if (!open) return { outcome: "no_open_session", closed_at: null, created_tasks: 0 };
  db.transaction(() => closeTriageSession(db, open, now, closedBy, new Map(), assigneeDeps))();
  return { outcome: "closed_now", closed_at: now.toISOString(), created_tasks: 0 };
}

/** End the Triage: apply scratchpad dispositions and close a live session.
 *  When the caller waited for the judge, `sessionId` identifies the session
 *  it asked about even if the Board call returned no judgments. */
export function commitTriage(
  db: Db,
  now: Date,
  scratchpad: Array<{ id: number; disposition: ScratchpadDisposition }> = [],
  judgments: Map<number, InitialJudgment> = new Map(),
  assigneeDeps: AssigneeDeps = {},
  sessionId?: number,
): TriageCommitResult {
  const targetTimedOut = sessionId !== undefined && judgments.size > 0 && db.prepare(
    "SELECT 1 FROM triage_sessions WHERE id = ? AND closed_by = 'timeout'",
  ).get(sessionId);
  // ADR 0405 決定3: timeout で判定を捨てた事実は、振り分けや通知が失敗しても残す。
  if (targetTimedOut) {
    for (const [entryId, judgment] of judgments) {
      recordInitialAttributionFailure(db, requireLogEntry(db, entryId), judgment, "Triage session closed by timeout while waiting for the judge", now);
    }
  }

  return db.transaction((): TriageCommitResult => {
    const open = activeTriageSession(db);
    const created_tasks = applyScratchpad(db, scratchpad, now);
    if (open && (sessionId === undefined || open.id === sessionId)) {
      closeTriageSession(db, open, now, "commit", judgments, assigneeDeps);
      return { outcome: "closed_now", closed_at: now.toISOString(), created_tasks };
    }

    // ADR 0065 決定3: 待った commit は、別の session の timeout 通知を消費しない(#4101)。
    const timedOut = db.prepare(
      `SELECT id, committed_at, timeout_notified FROM triage_sessions
       WHERE closed_by = 'timeout' AND (id = @id OR (@id IS NULL AND timeout_notified = 0))
       ORDER BY id DESC LIMIT 1`,
    ).get({ id: sessionId ?? null }) as Pick<TriageSession, "id" | "committed_at" | "timeout_notified"> | undefined;
    if (!timedOut || timedOut.timeout_notified) {
      return { outcome: "no_open_session", closed_at: null, created_tasks };
    }
    db.prepare("UPDATE triage_sessions SET timeout_notified = 1 WHERE id = ?").run(timedOut.id);
    return { outcome: "already_closed_by_timeout", closed_at: timedOut.committed_at, created_tasks };
  })();
}

/** A log entry annotated with its resolved workspace name (issue #44): the
 *  event's own task's `workspace` (written at pickup, ADR 0233), or the
 *  board's default when the task carries none — a task never picked up,
 *  resolved at read time and never stamped onto the event itself. Also carries every objection
 *  ever raised against the entry (ADR 0085) — the annotation is a fact of
 *  the entry, not a session's state, so bundled and still commit-pending
 *  objections both ride along. `session_id` is the sole fact the read model
 *  hands the caller for telling the two apart (against the current open
 *  session, if any); `at` and who raised it are deliberately left out
 *  (issue #371). The entry's current attribution `cause` (and its `wrong_memory_entries`, ADR 0166) — the last
 *  objection bundle's judgment (ADR 0170) — is joined at read time from append-only
 *  `objection_attributed` events (ADR 0115). */
export interface LogEntry extends DecisionLogEntry {
  workspace: string | null;
  objections: { comment: string; session_id: number }[];
  cause: Cause | null;
  /** 今の判定(`currentAttributions`)が `memory` のとき名指された entry の id 列(ADR 0166 決定6)。他の cause・未帰責のエントリは null。 */
  wrong_memory_entries: number[] | null;
  /** 今の判定の evidence —— 人間の面の異議注釈に出す(ADR 0213 決定4)。未帰責のエントリは null。 */
  evidence: string | null;
  /** エントリを含む worker session の `worker_spawned` の id(case 描画の `sessionOf` と同じ窓、`sessionSpawnOf`)。窓の外なら null。 */
  worker_spawned_event_id: number | null;
  /** Interview のグループ(ADR 0273 決定10、ADR 0268 決定6 の印の昇格): root と監査 review の行だけが運ぶ —— 鍵は root の id、見出しは
   *  最新の出題の題(出題前は root の題)と実環境の名前。受験者の行は一覧に出ない(ADR 0268 決定1)。 */
  interview: { root_id: string; title: string; workspace: string | null } | null;
  /** 異議しても work の修理子が立たない行か(ADR 0301 決定6): 判断の行で、task を親として読んで帰り先が無い。triage 画面の予告が読む。 */
  no_work_repair: boolean;
  /** task の行が持つ報告の完了の行か(`passedCompletionId`、ADR 0466 決定6)—— task の行の通した完了の展開はこの行にだけ付く。 */
  passed_completion: boolean;
}

export function listLog(db: Db, defaultWorkspaceName?: string): LogEntry[] {
  const placeholders = HUMAN_FACING_KINDS.map(() => "?").join(", ");
  // an inner join is safe here only because every HUMAN_FACING_KIND is
  // task-scoped (asserted against BOARD_SCOPED_KINDS next to HUMAN_FACING_KINDS) and tasks are never deleted
  // (append-only) — no log entry can end up orphaned, so this can never
  // silently drop one. 受験者の行は流し読みに出さない —— root の history と task の面では読める(ADR 0268 決定1)
  const rows = db
    .prepare(
      `SELECT events.*, COALESCE(${derivedWorkspaceSql("tasks")}, ?) AS workspace,
              CASE WHEN tasks.type = 'interview' THEN tasks.id
                   WHEN ${isAuditSql("tasks.id")} THEN tasks.parent_id END AS interview_root_id
         FROM events JOIN tasks ON tasks.id = events.task_id
        WHERE events.kind IN (${placeholders}) AND ${SKIM_TASK_SQL} ORDER BY events.id`,
    )
    .all(defaultWorkspaceName ?? null, ...HUMAN_FACING_KINDS)
    .map((r) => parseEventRow<{ workspace: string | null; interview_root_id: string | null }>(r));
  // a second, flat query rather than N+1 per entry — grouped in JS below
  const objectionsByEntry = new Map<number, { comment: string; session_id: number }[]>();
  for (const o of entryObjections(db)) {
    const list = objectionsByEntry.get(o.entry_id) ?? [];
    list.push({ comment: o.comment, session_id: o.session_id });
    objectionsByEntry.set(o.entry_id, list);
  }
  const attributions = currentAttributions(db);
  // session の窓を切るのに要るのは `SESSION_WINDOW_KINDS` だけ。窓の規則は task で絞るので盤面全体を1回で引いて渡す
  // shortcut: エントリ数 × session 数の走査。盤面が育って一覧が重くなったら task ごとに束ねる
  const sessionEvents = listEventsOfKinds(db, SESSION_WINDOW_KINDS);
  // Interview ごとに1回だけ引く —— 同じ root の行は同じグループ
  const groups = new Map<string, NonNullable<LogEntry["interview"]>>();
  // task ごとに1回だけ系譜を読む
  const withoutDestination = new Map<string, boolean>();
  const noDestination = (taskId: string) => {
    if (!withoutDestination.has(taskId)) withoutDestination.set(taskId, whyNoReturnDestination(db, taskId) !== undefined);
    return withoutDestination.get(taskId)!;
  };
  // task ごとに1回だけ引く
  const passedIds = new Map<string, number | undefined>();
  const passedId = (taskId: string) => {
    if (!passedIds.has(taskId)) passedIds.set(taskId, passedCompletionId(db, getTask(db, taskId)!));
    return passedIds.get(taskId);
  };
  const interviewGroup = (rootId: string) => {
    let group = groups.get(rootId);
    if (!group) {
      const root = getTask(db, rootId)!;
      group = { root_id: rootId, title: latestPosedProbe(db, rootId)?.probe.title ?? root.title, workspace: root.workspace ?? defaultWorkspaceName ?? null };
      groups.set(rootId, group);
    }
    return group;
  };
  return rows.flatMap(({ interview_root_id, ...entry }) => {
    if (!isDecisionLogEntry(entry)) return []; // SQL で kind を絞り済み —— 型の絞り込みのためだけ
    const attribution = attributions.get(entry.id);
    return {
      ...entry,
      interview: interview_root_id ? interviewGroup(interview_root_id) : null,
      no_work_repair: isDecisionRow(entry) && noDestination(entry.task_id),
      passed_completion: entry.payload.kind === "completion_reported" && passedId(entry.task_id) === entry.id,
      objections: objectionsByEntry.get(entry.id) ?? [],
      cause: attribution?.cause ?? null,
      wrong_memory_entries: attribution?.wrong_memory_entries ?? null,
      evidence: attribution?.evidence ?? null,
      worker_spawned_event_id: isWorkerEvent(entry) ? sessionSpawnOf(sessionEvents, entry)?.id ?? null : null,
    };
  });
}
