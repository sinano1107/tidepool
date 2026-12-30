import type { Db } from "./db.js";
import { listEvents, type TaskLogEntry, taskLogEntries } from "./events.js";
import type { CompletionRecord, DecisionRecord, FactRecord, FindingRecord } from "./task-log.js";

/** A record of the task log as its readers get it, named by its event id (ADR 0551 決定1), or a decision-log row that is still one line: the
 *  memory writes, the premise breaches and the rows of the kinds of task that have not moved to the task log (決定9). What a worker had nothing
 *  to report for is not in it, because it means the worker did not write (決定4). */
export type LogRow = { id: number } & (Omit<FactRecord, "name"> | DecisionRecord | FindingRecord | (CompletionRecord & { not_accepted?: true }) | { line: string });

/** The one copy of a log entry for its readers (ADR 0322 追記). */
export function logRow({ id, payload }: Pick<TaskLogEntry, "id" | "payload">): LogRow {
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
    case "completion_reported":
      return payload.completion ? { id, ...payload.completion } : { id, line: `completion report: ${payload.completion_report ?? "(no outcome recorded)"}` };
    case "decision_logged":
      return payload.decision ? { id, ...payload.decision } : { id, line: payload.line };
    default:
      return { id, line: payload.line };
  }
}

/** The task's log in the order it was written, before the event `before` when given. */
export const taskLogRows = (db: Db, taskId: string, before = Number.POSITIVE_INFINITY): LogRow[] =>
  taskLogEntries(listEvents(db, taskId))
    .filter(({ id }) => id < before)
    .map(logRow);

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
  if ("finding" in row) {
    const { finding, handling, reason, where, repair_instruction } = row;
    return lines(`Finding (${handling}): ${finding}`, reason && `Reason: ${reason}`, where && `Where: ${where}`, repair_instruction && `Repair instruction: ${repair_instruction}`);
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
  [
    holding("decision"),
    "decision is something decided, and why the reason for it; based_on names by id the facts it rests on, rejected the options turned down, " +
      "caution what a reader must watch out for, and amends by id the earlier decision it changes.",
  ],
  [
    holding("finding"),
    "finding is a problem found, and handling what was done with it: repair (a repair task was to fix it, as repair_instruction says), fixed, " +
      "tracked (written down at where), left (real, and left as it is) or not_a_problem; reason says why.",
  ],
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
