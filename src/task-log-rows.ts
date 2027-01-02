import type { Db } from "./db.js";
import { type EventPayload, type EventRow, firstFinding, listEvents, passedCompletionId, type TaskLogEntry, taskLogEntries } from "./events.js";
import type { AnswerWithFinding, CompletionRecord, DecisionRecord, FactRecord, FindingRecord } from "./task-log.js";
import type { TaskStatus } from "./task-status.js";

/** The one copy of an answer to a finding for its readers, with the first finding it goes back to (ADR 0557 決定3). */
export function answerWithFinding(db: Db, { kind: _, answered, ...answer }: Extract<EventPayload, { kind: "finding_answered" }>): AnswerWithFinding {
  const { id, payload } = firstFinding(db, answered);
  return { answered_finding: { id, finding: payload.finding }, ...answer };
}

/** A record of the task log as its readers get it, named by its event id (ADR 0551 決定1), or a decision-log row that is still one line: the
 *  memory writes, the premise breaches and the rows of the kinds of task that write no task log (決定9). What a worker had nothing
 *  to report for is not in it, because it means the worker did not write (決定4). */
export type LogRow = { id: number } & (Omit<FactRecord, "name"> | DecisionRecord | FindingRecord | AnswerWithFinding | (CompletionRecord & { not_accepted?: true }) | { line: string });

/** The one copy of a log entry for its readers (ADR 0322 追記). */
export function logRow(db: Db, { id, payload }: Pick<TaskLogEntry, "id" | "payload">): LogRow {
  switch (payload.kind) {
    case "fact_recorded": {
      // the name only tied the fact to a decision inside its own call: `based_on` holds ids
      const { kind: _, name: __, ...fact } = payload;
      return { id, ...fact };
    }
    case "finding_recorded": {
      const { kind: _, ...finding } = payload;
      return { id, ...finding };
    }
    case "finding_answered":
      return { id, ...answerWithFinding(db, payload) };
    case "completion_reported":
      return payload.completion ? { id, ...payload.completion } : { id, line: `completion report: ${payload.completion_report ?? "(no outcome recorded)"}` };
    case "decision_logged":
      return payload.decision ? { id, ...payload.decision } : { id, line: payload.line };
    default:
      return { id, line: payload.line };
  }
}

/** The rows of `entries`, all of one task. A completion that is not the one that completed the task (an instruction approval answered rework, say)
 *  is marked, by one rule for every reader. */
export function logRows(db: Db, entries: readonly TaskLogEntry[]): LogRow[] {
  if (entries.length === 0) return [];
  const id = entries[0]!.task_id;
  const passed = passedCompletionId(db, { id, status: db.prepare("SELECT status FROM tasks WHERE id = ?").pluck().get(id) as TaskStatus });
  return entries.map((entry) => logRow(db, entry)).map((row) => ("conclusion" in row && row.id !== passed ? { ...row, not_accepted: true } : row));
}

/** The task's log in the order it was written, before the event `before` when given. */
export const taskLogRows = (db: Db, taskId: string, before = Number.POSITIVE_INFINITY): LogRow[] =>
  logRows(db, taskLogEntries(listEvents(db, taskId)).filter(({ id }) => id < before));

/** A part of a task's events: those of one worker session, usually. */
type SessionWindow = { events: readonly EventRow[]; inSession: (e: EventRow) => boolean };

/** The log one session wrote, in the order it was written. */
export const sessionLogRows = (db: Db, { events, inSession }: SessionWindow): LogRow[] => logRows(db, taskLogEntries(events).filter(inSession));

/** The notes one session wrote, in the order they were written. */
export const sessionNoteRows = ({ events, inSession }: SessionWindow): Array<{ id: number; note: string }> =>
  events.flatMap((e) => (e.payload.kind === "note_written" && inSession(e) ? [{ id: e.id, note: e.payload.body }] : []));

/** ADR 0551 決定5: only the attribution judge, an RCA and the task's own next session get the notes, so every other reader's rows do not point at them. */
export const withoutNotes = (rows: readonly LogRow[]): LogRow[] =>
  rows.map((row) => {
    if (!("notes" in row)) return row;
    const { notes: _, ...rest } = row;
    return rest;
  });

/** A row as text, for the readers of prose: a repair's and an RCA's purpose, a memory case, the lists for humans. */
export function rowText(row: LogRow): string {
  if ("line" in row) return row.line;
  if ("fact" in row) return `Fact: ${row.fact}`;
  if ("decision" in row) {
    const { decision, why, rejected = [], caution } = row;
    return lines(`Decision: ${decision}`, `Why: ${why}`, ...rejected.map((r) => `Rejected: ${r.option} — ${r.why}`), caution && `Caution: ${caution}`);
  }
  if ("handling" in row) {
    const { handling, reason, where, repair_instruction } = row;
    const about = "finding" in row ? `Finding (${handling}): ${row.finding}` : `Answer (${handling}) to the finding: ${row.answered_finding.finding}`;
    return lines(about, reason && `Reason: ${reason}`, where && `Where: ${where}`, repair_instruction && `Repair instruction: ${repair_instruction}`);
  }
  return lines(
    `Completion: ${row.conclusion}`,
    ...row.checked.map(({ check, confidence }) => `Checked: ${check}${confidence === undefined ? "" : ` (confidence: ${confidence})`}`),
    ...row.not_done.map((item) => `Not done: ${item}`),
  );
}

const lines = (...parts: Array<string | undefined>) => parts.filter(Boolean).join("\n");

const holding = (key: string) => (row: LogRow) => key in row;
const typed = (row: LogRow) => !("line" in row);
const NOTES: [holds: (row: LogRow) => boolean, meaning: string] = [holding("notes"), "notes names by id the worker's notes a record comes from."];
/** What each part of a row means, and which rows call for saying it (ADR 0432 決定4). */
const ROW_PARTS: Array<[holds: (row: LogRow) => boolean, meaning: string]> = [
  [holding("line"), "A row's line is one entry of the decision log as its author or the board wrote it."],
  [typed, "A row without a line is a record a worker wrote when its session ended, or a human wrote to complete a task."],
  [holding("fact"), "fact is something found out."],
  [holding("decision"), "decision is something decided, and why the reason for it."],
  [holding("based_on"), "based_on names by id the facts a decision rests on."],
  [holding("rejected"), "rejected lists the options turned down."],
  [holding("caution"), "caution is what a reader must watch out for because of a decision."],
  [holding("amends"), "amends names by id the earlier decision that a decision changes."],
  [holding("finding"), "finding is a problem found."],
  [holding("answered_finding"), "answered_finding is an earlier finding, with its id and text, that the task had been given: the row is its worker's answer to it, not a new problem."],
  [
    holding("handling"),
    "handling is what was done with the finding: repair (a repair task was to fix it), fixed, " +
      "tracked (written down in a place where it will be found again), left (real, and left as it is) or not_a_problem.",
  ],
  [holding("where"), "where is the place that keeps a finding."],
  [holding("reason"), "reason says why a finding was handled that way."],
  [holding("repair_instruction"), "repair_instruction tells the repair task what to fix."],
  [holding("conclusion"), "conclusion is the result a completion reported, with what was checked and what was not_done."],
  [holding("not_accepted"), "not_accepted marks a completion that the board did not let through, so that the task went on."],
  NOTES,
  [holding("answers"), "answers names the questions, findings or objections the board had asked about."],
  [typed, "If such a log does not mention something, it was not written down, which does not mean that it did not happen."],
];

/** ADR 0322 決定5・6: a row's id is the entry id prose names as `entry 3`; `memory entry 33` is in the id space of memory. `rows` are the rows the
 *  reader's input holds. A description written before the rows are known explains every part its reader can meet: `any`, or `without_notes` for the
 *  readers `withoutNotes` is for. */
export const describeRows = (rows: readonly LogRow[] | "any" | "without_notes"): string =>
  [
    "Each row's id is the board's entry id: text naming entry 3 means the row whose id is 3, while memory entry 3 names a memory entry, not a row.",
    ...ROW_PARTS.flatMap((part) => {
      const [holds, meaning] = part;
      return (typeof rows === "string" ? rows === "any" || part !== NOTES : rows.some(holds)) ? [meaning] : [];
    }),
  ].join(" ");
