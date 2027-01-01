import { HUMAN_ACTOR_ID } from "./actor-id.js";
import { allowlistRefusalSummary } from "./allowlist-refusals.js";
import type { InstructionFilesReverted } from "./completion-records.js";
import type { Db } from "./db.js";
import { type EventKind, type EventOrigin, type EventRow, type EventRowOf, getEvent, hideCheckoutLocationsIn, isObjectableEntry, isWorkerEvent, latestEventOfTask, listEvents, OBJECTABLE_KINDS, type ObjectableEntry, passedCompletionId, SESSION_WINDOW_KINDS, sessionSpawnOf, sessionWindow } from "./events.js";
import { settledByObservation, stillToLand } from "./landing.js";
import { episodeActionCount, listEpisodes, projectionPending } from "./precedent.js";
import { questionKindOf } from "./question-kind.js";
import type { CompletionRecord, DecisionRecord, FactRecord, FindingRecord } from "./task-log.js";
import { logRow, sessionNoteRows } from "./task-log-rows.js";
import { isSettled } from "./task-status.js";
import { type CommitSubjects, carriesOwnWork, getTask, isLandingQuestion, latestPosedProbe, namedTaskOf, prTitleOf, type QuestionItem, revertedAfter, type SessionCutBy, sessionCutShort, type Task } from "./tasks.js";
import { activeTriageSession, type EntryAnnotations, entryAnnotator } from "./triage.js";
import type { AllowlistRefusalSummary, ConversationNote, ConversationSession, ConversationStep, ObjectionStatus, SettledMark } from "./wire-contract.js";
import { buildWorkspaceResolver, commitSubjects, type WorkspaceConfig } from "./workspace.js";

/** 会話の読みが使う依存。`workspace` と `resolveWorkspace` は commit の題を読む場所の解決。 */
export type ConversationReadDeps = { db: Db; workspace?: WorkspaceConfig; resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig };

/** 着地の結果。`nothing_to_land` のほかは `LandingState` の語。 */
type LandingResult = "merged" | "merge_observed" | "close_observed" | "nothing_to_land" | "landed" | "dropped" | "workspace_deleted" | "branch_lost";

/** 完了に、読む時に添える欄。`instruction_files_reverted_by_board` は、盤面がその完了の後に戻した指示の file(ADR 0466 決定9)。`commits` はその完了までに task のブランチに載った commit の題で、work だけ —— null は読めなかった。 */
type CompletionMarks = { passed_completion: boolean; allowlist_refusals: AllowlistRefusalSummary | null; commits?: string[] | null; instruction_files_reverted_by_board?: InstructionFilesReverted };

/** 異議を打てる1件(ADR 0552 決定12): 作業記録の決定・指摘・完了と、1行のまま残る行。`line` は盤面の告知・続行の判断・人間が分解した理由・まだ移って
 *  いない種類の行。 */
type ObjectableContent = Omit<EntryAnnotations, "objections"> & { objections: Array<EntryAnnotations["objections"][number] & { status: ObjectionStatus }> } &
  (
    | ({ kind: "decision" } & DecisionRecord)
    | ({ kind: "finding" } & FindingRecord)
    | ({ kind: "completion" } & CompletionMarks & (CompletionRecord | { line: string }))
    | { kind: "line" | "premise_breach"; line: string }
    | { kind: "memory_write"; line: string; created: number[]; invalidated: number[] }
  );

/** 読むだけの1件(ADR 0552 決定9): 判明、質問と回答、着地の結果・取りやめ・途中で終わった session を言う盤面の行。 */
type ReadOnlyContent =
  | ({ kind: "fact" } & Omit<FactRecord, "name"> & Pick<EntryAnnotations, "worker_spawned_event_id">)
  /** `worker_spawned_event_id` は質問を出した session。盤面が出した質問では null。 */
  | ({ kind: "question"; title: string; context: string; items: QuestionItem[]; status: Task["status"]; worker_spawned_event_id: number | null } & SettledMark)
  | { kind: "answer"; answers: string[]; comment?: string }
  | { kind: "landing"; result: LandingResult; pr_number?: number }
  | { kind: "cancelled"; reason: string | null; question_id?: string }
  | { kind: "session_ended"; by: SessionCutBy; reason?: string; worker_spawned_event_id: number };

/** 記録が指すメモを、id だけでなく本文ごと持つ形。 */
type WithNotes<Content> = Content extends unknown ? Omit<Content, "notes"> & { notes?: ConversationNote[] } : never;

/** 会話の1件 —— ADR 0552 決定4 の発言の元の記録。`id` は event の id。`unread` は `unreadEntries` の答えで、読むだけの1件はいつも偽。 */
export type ConversationEntry = { id: number; created_at: string; task_id: string; actor_id: string; unread: boolean } & WithNotes<ObjectableContent | ReadOnlyContent>;

/** 着地の判断待ち(人間が答える着地の question が開いている)、終了(もう進まない)、進行中(残り全部)。一覧の並びの順(ADR 0552 決定3)。 */
const STATES = ["landing_decision", "ended", "in_progress"] as const;

/** 会話の一覧の1件(ADR 0552 決定3)。中身の読みも同じ欄を先頭に持つ。 */
export interface ConversationSummary {
  /** 根の task の id。 */
  id: string;
  title: string;
  type: Task["type"];
  workspace: string | null;
  state: (typeof STATES)[number];
  /** 着地の question のほかに、答えを待つ question が開いている。 */
  waiting_for_answer: boolean;
  /** 根の task が取りやめられた。 */
  cancelled: boolean;
  /** 根の task 自身の、通した完了の結論。まだ無ければ null。 */
  conclusion: string | null;
  /** 未読の件数。`entries` が全部で、残りはその内訳 —— 0件の種類は欄が無い(「無かった」と読ませない、決定3)。 */
  unread: { entries: number; decisions?: number; findings?: number; cautions?: number };
  last_activity_at: string;
}

/** 会話に居る task → その会話の根(ADR 0552 決定1)。親をたどり、受験者は Interview の root へ、親を持たずに task を名指す question は名指す task へ上がる。
 *  上がった先が question で終わるものは、どの根にも属さないので入らない(決定9)。task の登録順。 */
export function conversationRoots(db: Db): Map<string, string> {
  const rows = db
    .prepare("SELECT id, type, COALESCE(parent_id, (SELECT task_id FROM interview_targets WHERE interview_targets.id = tasks.interview_target_id)) AS above FROM tasks ORDER BY rowid")
    .all() as Array<{ id: string; type: string; above: string | null }>;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const known = new Map<string, string | undefined>();
  const rootOf = (id: string): string | undefined => {
    if (known.has(id)) return known.get(id);
    const { type, above } = byId.get(id)!;
    const up = above ?? (type === "question" ? namedTaskOf(questionKindOf(getTask(db, id)!)) : undefined);
    const root = up !== undefined ? rootOf(up) : type === "question" ? undefined : id;
    known.set(id, root);
    return root;
  };
  const roots = new Map<string, string>();
  for (const { id } of rows) {
    const root = rootOf(id);
    if (root !== undefined) roots.set(id, root);
  }
  return roots;
}

/** 会話に行を出す task。`tasks` を join した SQL に置く —— 受験者の行は出さない(ADR 0268 決定1)。 */
const SHOWN_TASK_SQL = "tasks.interview_target_id IS NULL";

/** 未読の1件。`root` は会話の根。 */
type UnreadEntry = { id: number; root: string; kind: EventKind; origin: EventOrigin; caution: 0 | 1 };

/** 未読の唯一の述語(ADR 0552 決定2・10): 異議を打てる行のうち、人間が書いたものと受験者のものを除き、会話の既読の位置より後のもの。既読の位置は、その会話で
 *  表示済みになった記録の一番遅いもので、そこまでに飛ばしたものも既読である。会話の一覧・中身・朝の通知が、これ1つで数える。id の順。 */
function unreadEntries(db: Db, roots: ReadonlyMap<string, string>): UnreadEntry[] {
  const readTo = new Map<string, number>();
  const displayed = db
    .prepare("SELECT task_id, MAX(json_extract(payload, '$.entry_id')) AS last FROM events WHERE kind = 'log_entry_displayed' GROUP BY task_id")
    .all() as Array<{ task_id: string; last: number }>;
  for (const { task_id, last } of displayed) {
    const root = roots.get(task_id);
    if (root !== undefined) readTo.set(root, Math.max(readTo.get(root) ?? 0, last));
  }
  const rows = db
    .prepare(
      `SELECT events.id, events.task_id, events.kind, events.origin, json_extract(events.payload, '$.decision.caution') IS NOT NULL AS caution
         FROM events JOIN tasks ON tasks.id = events.task_id
        WHERE events.kind IN (${OBJECTABLE_KINDS.map(() => "?").join(", ")}) AND events.actor_id <> ? AND ${SHOWN_TASK_SQL} ORDER BY events.id`,
    )
    .all(...OBJECTABLE_KINDS, HUMAN_ACTOR_ID) as Array<Omit<UnreadEntry, "root"> & { task_id: string }>;
  return rows.flatMap(({ task_id, ...row }) => {
    const root = roots.get(task_id);
    return root !== undefined && row.id > (readTo.get(root) ?? 0) ? [{ ...row, root }] : [];
  });
}

/** event `after` の後に未読の発言が増えた会話の数(ADR 0552 決定10)。 */
export const conversationsUnreadSince = (db: Db, after: number): number =>
  new Set(unreadEntries(db, conversationRoots(db)).flatMap(({ id, root }) => (id > after ? [root] : []))).size;

/** 会話に出うる記録の kind。出るかは `readOnlyContent` が記録ごとに決める。 */
const ENTRY_KINDS = [
  ...OBJECTABLE_KINDS, "fact_recorded", "task_registered", "question_answered", "task_cancelled", "task_cancelled_directly", "worker_exited", "pr_merged", "local_merge_executed", "pr_merge_observed",
  "pr_close_observed", "nothing_to_land", "landing_finished", "landing_declined", "landing_ended_workspace_deleted", "task_branch_lost",
] as const satisfies readonly EventKind[];

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** 盤面の会話の全部を1回で読んだもの。`lastOf` は会話の最後の1件 —— 中身が1件も無い会話は載らない。 */
function readBoardConversations(db: Db) {
  const roots = conversationRoots(db);
  const tasksOf = new Map<string, string[]>();
  for (const [id, root] of roots) pushTo(tasksOf, root, id);
  const unreadOf = new Map<string, UnreadEntry[]>();
  for (const entry of unreadEntries(db, roots)) pushTo(unreadOf, entry.root, entry);
  const lastOf = new Map<string, { id: number; created_at: string }>();
  const newestFirst = db
    .prepare(
      `SELECT events.id, events.task_id, events.created_at FROM events JOIN tasks ON tasks.id = events.task_id
        WHERE events.kind IN (${ENTRY_KINDS.map(() => "?").join(", ")}) AND (events.kind <> 'task_registered' OR tasks.type = 'question') AND ${SHOWN_TASK_SQL} ORDER BY events.id DESC`,
    )
    .all(...ENTRY_KINDS) as Array<{ id: number; task_id: string; created_at: string }>;
  for (const { id, task_id, created_at } of newestFirst) {
    const root = roots.get(task_id);
    if (root === undefined || lastOf.has(root)) continue;
    const event = getEvent(db, id)!;
    if (isObjectableEntry(event) || readOnlyContent(db, getTask(db, task_id)!, event, () => listEvents(db, task_id))) lastOf.set(root, { id, created_at });
  }
  return { roots, tasksOf, unreadOf, lastOf };
}
type BoardConversations = ReturnType<typeof readBoardConversations>;

/** 会話の状態(ADR 0552 決定3)。未決着の task が1つでもあるか、完了した work の成果がまだ着地を待っていれば、進行中。
 *  shortcut: 終わった会話でも、完了した work ごとに着地の記録を引き直す —— 会話が増えて一覧が重くなったら、終わった会話の答えを覚える。 */
function stateOf(db: Db, tasks: readonly Task[]): Pick<ConversationSummary, "state" | "waiting_for_answer"> {
  const open = tasks.filter(({ type, status }) => type === "question" && !isSettled(status));
  const waiting_for_answer = open.some((question) => !isLandingQuestion(question));
  if (open.some(isLandingQuestion)) return { state: "landing_decision", waiting_for_answer };
  const goesOn = tasks.some(({ status }) => !isSettled(status)) || tasks.some((task) => task.type === "work" && task.status === "done" && stillToLand(db, task));
  return { state: goesOn ? "in_progress" : "ended", waiting_for_answer };
}

function conclusionOf(db: Db, root: Task): string | null {
  if (root.status !== "done") return null;
  const passed = latestEventOfTask(db, root.id, "completion_reported")?.payload;
  return passed?.completion?.conclusion ?? passed?.completion_report ?? null;
}

function summaryOf({ db, workspace }: ConversationReadDeps, rootId: string, tasks: readonly Task[], { unreadOf, lastOf }: BoardConversations): ConversationSummary {
  const root = tasks.find(({ id }) => id === rootId)!;
  const unread = unreadOf.get(rootId) ?? [];
  const counts = {
    // 盤面の告知は決定ではない
    decisions: unread.filter(({ kind, origin }) => kind === "decision_logged" && origin === "worker").length,
    findings: unread.filter(({ kind }) => kind === "finding_recorded").length,
    cautions: unread.filter(({ caution }) => caution).length,
  };
  return {
    id: rootId,
    title: titleOf(db, root),
    type: root.type,
    workspace: root.workspace ?? workspace?.name ?? null,
    ...stateOf(db, tasks),
    cancelled: root.status === "cancelled",
    conclusion: conclusionOf(db, root),
    unread: { entries: unread.length, ...Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0)) },
    last_activity_at: lastOf.get(rootId)?.created_at ?? latestEventOfTask(db, rootId, "task_registered")!.created_at,
  };
}

/** 会話の一覧(ADR 0552 決定3): 着地の判断待ち・終了・進行中の順で、それぞれの中は最新の未読の降順、未読の無い会話は最後の1件の降順で後ろ。中身がまだ無い根は
 *  並ばない。同期で、何も書かない。 */
export function listConversations(deps: ConversationReadDeps): ConversationSummary[] {
  const { db } = deps;
  const board = readBoardConversations(db);
  const { tasksOf, unreadOf, lastOf } = board;
  const newest = (id: string) => [unreadOf.get(id)?.at(-1)?.id ?? 0, lastOf.get(id)!.id] as const;
  return [...lastOf.keys()]
    .map((id) => {
      const taskIds = tasksOf.get(id)!;
      return hideCheckoutLocationsIn(db, taskIds, summaryOf(deps, id, taskIds.map((task) => getTask(db, task)!), board));
    })
    .sort((a, b) => {
      const [[unreadA, lastA], [unreadB, lastB]] = [newest(a.id), newest(b.id)];
      return STATES.indexOf(a.state) - STATES.indexOf(b.state) || unreadB - unreadA || lastB - lastA;
    });
}

function landingResult(payload: EventRow["payload"]): LandingResult | undefined {
  switch (payload.kind) {
    case "pr_merged":
    case "local_merge_executed":
      return "merged";
    case "pr_merge_observed":
      return "merge_observed";
    case "pr_close_observed":
      return "close_observed";
    case "nothing_to_land":
      return "nothing_to_land";
    case "landing_finished":
      // merge で終わった着地は、merge の記録がもう言っている
      return payload.basis === "content" ? "landed" : undefined;
    case "landing_declined":
      // 保留と断念は着地を終えない —— 回答の記録がもう言っている
      return payload.dropped && "dropped";
    case "landing_ended_workspace_deleted":
      return "workspace_deleted";
    case "task_branch_lost":
      return "branch_lost";
    default:
      return undefined;
  }
}

/** 完了 `completed` までに task 自身の仕事として載った commit の題。その完了の解放が運ぶ分も入る —— 次の pickup の前までを見る。 */
function commitsUpTo(task: Task, events: readonly EventRow[], completed: EventRow, subjects: CommitSubjects): string[] | null {
  const next = events.find(({ id, kind }) => id > completed.id && kind === "task_picked_up")?.id ?? Number.MAX_SAFE_INTEGER;
  const read = events.flatMap(({ id, payload }) => (id < next && carriesOwnWork(task, payload) ? [subjects(payload)] : []));
  return read.includes(null) ? null : read.flatMap((titles) => titles!.split("\n").filter(Boolean));
}

/** worker が親 `parentId` の session で出した質問の、その session。登録の記録は質問の task のものなので、親の記録の窓で引く。会話に居ない受験者の session は言わない。 */
function raisingSession(db: Db, registered: EventRow, parentId: string | null): number | null {
  if (!isWorkerEvent(registered) || parentId === null || getTask(db, parentId)!.interview_target_id !== null) return null;
  return sessionSpawnOf(listEvents(db, parentId), { ...registered, task_id: parentId })?.id ?? null;
}

/** event が会話に出す、読むだけの1件。出ないものは undefined。`events` は同じ task の event。 */
function readOnlyContent(db: Db, task: Task, event: EventRow, events: () => readonly EventRow[]): ReadOnlyContent | undefined {
  const { payload } = event;
  switch (payload.kind) {
    case "fact_recorded": {
      const { kind: _, name: __, ...fact } = payload;
      return { kind: "fact", ...fact, worker_spawned_event_id: isWorkerEvent(event) ? sessionSpawnOf(events(), event)?.id ?? null : null };
    }
    case "task_registered":
      if (task.type !== "question") return undefined;
      return { kind: "question", title: task.title, context: task.purpose, items: task.question_items ?? [], status: task.status, settled_by_observation: settledByObservation(db, task), worker_spawned_event_id: raisingSession(db, event, task.parent_id) };
    case "question_answered":
      return { kind: "answer", answers: payload.answers.map(({ answer }) => answer), ...(payload.comment !== undefined && { comment: payload.comment }) };
    case "task_cancelled_directly":
      return task.type === "question" ? undefined : { kind: "cancelled", reason: payload.reason };
    case "task_cancelled":
      return task.type === "question" ? undefined : { kind: "cancelled", reason: null, ...("origin_question_id" in payload && { question_id: payload.origin_question_id }) };
    case "worker_exited": {
      const cut = sessionCutShort(db, events(), event as EventRowOf<"worker_exited">);
      return cut && { kind: "session_ended", ...cut, worker_spawned_event_id: payload.worker_spawned_event_id };
    }
    default: {
      const result = landingResult(payload);
      return result && { kind: "landing", result, ...("pr_number" in payload && { pr_number: payload.pr_number as number }) };
    }
  }
}

/** 会話の異議の状態。修理が立ったかは、修理の task の登録か、その担い手を訊いている開いた question が異議を名指すかで読む —— `no_work_repair` は今打てば立つかで、
 *  打った後の取りやめで変わり、帰責の原因(memory など)はどの修理が立つかを決めない。 */
function objectionStatuses(db: Db, tasks: readonly Task[], events: readonly EventRow[]) {
  const open = activeTriageSession(db)?.id;
  const handed = new Set([
    ...events.flatMap(({ payload }) => (payload.kind === "task_registered" && payload.type !== "review" ? payload.opened_on_event_ids ?? [] : [])),
    ...tasks.flatMap(({ status, question_pending_child }) => (isSettled(status) ? [] : question_pending_child?.objection_repair?.opened_on_event_ids ?? [])),
  ]);
  // 束ねは行と session ごとなので、その組の異議は全部同じ状態になる
  const bundle = (entryId: number, sessionId: number) => `${entryId} ${sessionId}`;
  const repaired = new Set(events.flatMap(({ id, payload }) => (payload.kind === "objection_raised" && handed.has(id) ? [bundle(payload.entry_id, payload.session_id)] : [])));
  return (entryId: number, sessionId: number): ObjectionStatus =>
    sessionId === open ? "awaiting_commit" : repaired.has(bundle(entryId, sessionId)) ? "handed_to_repair" : "no_repair";
}

const isSpawn = (event: EventRow): event is EventRowOf<"worker_spawned"> => event.kind === "worker_spawned";

/** session 1つと、そのメモ。`events` は同じ task の event。 */
function sessionOf(db: Db, events: readonly EventRow[], spawned: EventRowOf<"worker_spawned">): { session: ConversationSession; notes: ConversationNote[] } {
  const { exited, neverRan, hasNextSpawn, inSession } = sessionWindow(events, spawned);
  const notes = sessionNoteRows({ events, inSession }).map(({ id, note }, i) => ({ id, number: i + 1, note, worker_spawned_event_id: spawned.id }));
  const episode = episodeActionCount(db, spawned.id);
  const ending = (!exited && !neverRan && !hasNextSpawn) || projectionPending(db, spawned.id);
  const { provider, model, effort } = spawned.payload;
  return {
    session: {
      id: spawned.id, task_id: spawned.task_id!, agent: spawned.actor_id, provider, model, effort, notes: notes.length,
      operations: !episode ? { missing: ending ? "not_yet" : "no_list" } : episode.unrecognizedFormat ? { missing: "unreadable" } : { count: episode.count, cut: episode.cut },
    },
    notes,
  };
}

/** メモを、書いた呼び出しの所に、ほかの操作と並べる。位置の分からないメモは前のメモの所に(無ければ次のメモの所に)残す —— 切れた記録の最後のメモより後なら、
 *  切れた先で書かれている。 */
function interleave(db: Db, session: ConversationSession, notes: readonly ConversationNote[]): ConversationStep[] {
  const [episode] = "count" in session.operations ? listEpisodes(db, { workerSpawnedEventId: session.id }) : [];
  const actions = episode?.actions ?? [];
  const placed = new Map(episode?.markers.flatMap(({ kind, eventId, position }) => (kind === "note" && eventId !== null && position !== null ? [[eventId, position]] : [])));
  const wroteNote = new Set(placed.values());
  const lastPlaced = notes.map(({ id }) => placed.has(id)).lastIndexOf(true);
  let at = placed.get(notes.find(({ id }) => placed.has(id))?.id ?? -1) ?? 0;
  const before = new Map<number, ConversationStep[]>();
  notes.forEach(({ id, number, note }, i) => {
    at = Math.max(at, placed.get(id) ?? (i > lastPlaced && episode?.lines.cut ? actions.length : at));
    before.set(at, [...(before.get(at) ?? []), { kind: "note", id, number, note }]);
  });
  return [...actions.flatMap(({ index, tool, args, failed }): ConversationStep[] => [...(before.get(index) ?? []), ...(wroteNote.has(index) ? [] : [{ kind: "operation" as const, index, tool, args, failed }])]), ...(before.get(actions.length) ?? [])];
}

/** task 1つの記録 `events` のうち、会話に出るもの。 */
function taskEntries(db: Db, task: Task, events: readonly EventRow[], annotate: ReturnType<typeof entryAnnotator>, subjects: CommitSubjects, statusOf: ReturnType<typeof objectionStatuses>, unread: ReadonlySet<number>, noteOf: ReadonlyMap<number, ConversationNote>): ConversationEntry[] {
  const passed = passedCompletionId(db, task);

  const objectable = (entry: ObjectableEntry): ObjectableContent => {
    const { payload } = entry;
    const { id: _, ...row } = logRow(entry);
    const annotated = annotate(entry);
    const annotations = { ...annotated, objections: annotated.objections.map((objection) => ({ ...objection, status: statusOf(entry.id, objection.session_id) })) };
    if (payload.kind === "completion_reported") {
      const reverted = revertedAfter(events, entry);
      return {
        kind: "completion",
        ...(row as CompletionRecord | { line: string }),
        ...annotations,
        passed_completion: entry.id === passed,
        ...(reverted && { instruction_files_reverted_by_board: reverted }),
        // ADR 0490 決定5: 完了の行は、その task の全 session の許可リストの拒否を載せる
        allowlist_refusals: allowlistRefusalSummary(db, task.id),
        ...(task.type === "work" && { commits: commitsUpTo(task, events, entry, subjects) }),
      };
    }
    if ("finding" in row) return { kind: "finding", ...row, ...annotations };
    if ("decision" in row) return { kind: "decision", ...row, ...annotations };
    const { line } = row as { line: string };
    if (payload.kind === "memory_written") return { kind: "memory_write", line, created: payload.created, invalidated: payload.invalidated, ...annotations };
    return { kind: payload.kind === "premise_breached" ? "premise_breach" : "line", line, ...annotations };
  };

  return events.flatMap((event): ConversationEntry[] => {
    const content = isObjectableEntry(event) ? objectable(event) : readOnlyContent(db, task, event, () => events);
    if (!content) return [];
    const notes = "notes" in content && content.notes?.flatMap((id) => noteOf.get(id) ?? []);
    return [{ id: event.id, created_at: event.created_at, task_id: task.id, actor_id: event.actor_id, unread: unread.has(event.id), ...content, ...(notes && { notes }) } as ConversationEntry];
  });
}

/** 会話の題 —— Interview では最新の出題の題(出題の前は root の題、ADR 0273 決定10)。issue の task は記録した題(`prTitleOf`)で、ここで issue は読まない。 */
const titleOf = (db: Db, task: Task): string => (task.type === "interview" ? latestPosedProbe(db, task.id)?.probe.title : undefined) ?? prTitleOf(db, task);

/** どの会話にも居ない id を渡されたときに、2つの口が断る文。 */
export const noConversation = (taskId: string): string => `no conversation holds task ${taskId}`;
/** 会話に居ない session の id を渡されたときに、2つの口が断る文。 */
export const noConversationSession = (taskId: string, session: number | string): string => `no session ${session} in the conversation that holds task ${taskId}`;

/** 1つの会話の中身を書かれた順に(ADR 0552 決定1・9・12)。`taskId` は会話に居るどの task でもよい。どの会話にも居なければ undefined。同期で、何も書かない。 */
export function readConversation(deps: ConversationReadDeps, taskId: string) {
  const { db } = deps;
  const board = readBoardConversations(db);
  const { roots } = board;
  const rootId = roots.get(taskId);
  if (rootId === undefined) return undefined;
  const tasks = board.tasksOf.get(rootId)!.map((id) => getTask(db, id)!);
  const root = tasks.find(({ id }) => id === rootId)!;
  const unread = new Set(board.unreadOf.get(rootId)?.map(({ id }) => id));
  const subjects = commitSubjects(db, buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace));
  // ADR 0268 決定1: 受験者の行は出さない
  const logs = tasks.filter(({ interview_target_id }) => interview_target_id === null).map((task) => ({ task, events: listEvents(db, task.id) }));
  const all = logs.flatMap(({ events }) => events);
  const annotate = entryAnnotator(db, all.filter(({ kind }) => SESSION_WINDOW_KINDS.includes(kind)), all.filter(isObjectableEntry).map(({ id }) => id));
  const statusOf = objectionStatuses(db, tasks, all);
  const sessions = logs.flatMap(({ events }) => events.filter(isSpawn).map((spawned) => sessionOf(db, events, spawned))).sort((a, b) => a.session.id - b.session.id);
  const noteOf = new Map(sessions.flatMap(({ notes }) => notes.map((note) => [note.id, note])));
  const placed = db.prepare("SELECT id, origin_task_id FROM tasks WHERE origin_task_id IS NOT NULL ORDER BY rowid").all() as Array<{ id: string; origin_task_id: string }>;
  const nameOf = (id: string) => titleOf(db, getTask(db, id)!);
  return hideCheckoutLocationsIn(db, tasks.map(({ id }) => id), {
    ...summaryOf(deps, rootId, tasks, board),
    // ADR 0552 決定1: 別の workspace に置かれた根は別の会話で、置いた側と置かれた側が互いを名指す
    origin: root.origin_task_id === null ? null : { conversation_id: roots.get(root.origin_task_id)!, task_id: root.origin_task_id, title: nameOf(root.origin_task_id) },
    placed_roots: placed.flatMap(({ id, origin_task_id }) => (roots.get(origin_task_id) === rootId ? [{ id, title: nameOf(id), placed_by: origin_task_id }] : [])),
    /** 行の `task_id` が名指す task。質問は行が自分の題を持ち、受験者は行を持たない。 */
    tasks: tasks.flatMap((task) => (task.type === "question" || task.interview_target_id !== null ? [] : [{ id: task.id, title: prTitleOf(db, task), type: task.type, status: task.status }])),
    /** 走り始めた順。1度も走らなかった session も入る —— 後から抜ければ、並びで決まる色(ADR 0552)が変わる。 */
    sessions: sessions.map(({ session }) => session),
    entries: logs.flatMap(({ task, events }) => taskEntries(db, task, events, annotate, subjects, statusOf, unread, noteOf)).sort((a, b) => a.id - b.id),
  });
}

/** 会話の session 1つの経緯(ADR 0552 決定7): `readConversation` の `sessions` の1つと、そのメモと操作を起きた順に。`taskId` の会話に居る session でなければ undefined。
 *  同期で、何も書かない。 */
export function readConversationSession({ db }: Pick<ConversationReadDeps, "db">, taskId: string, sessionId: number): (ConversationSession & { steps: ConversationStep[] }) | undefined {
  const roots = conversationRoots(db);
  const spawned = getEvent(db, sessionId);
  const root = roots.get(taskId);
  // ADR 0268 決定1: 受験者の session は出さない
  if (root === undefined || !spawned || !isSpawn(spawned) || roots.get(spawned.task_id!) !== root || getTask(db, spawned.task_id!)!.interview_target_id !== null) return undefined;
  const { session, notes } = sessionOf(db, listEvents(db, spawned.task_id!), spawned);
  const shown = hideCheckoutLocationsIn(db, [...roots].flatMap(([id, of]) => (of === root ? [id] : [])), { session, notes });
  // 操作の引数は worker が書いたデータで、在り処を伏せる規則の外(spec #5662「会話の読み」)
  return { ...shown.session, steps: interleave(db, session, shown.notes) };
}
