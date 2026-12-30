// BRIDGE(#5682): 作業記録(ADR 0551)へまだ移っていない読み手のために、盤面が記録から今の完了報告・木の文脈・1行の決定の文を描く。
// 新しい読み手はここが描いた文を読まず、event の記録(`decision` / `completion` / `fact_recorded` / `finding_recorded`)を読む。#5682 が file ごと消す。
import type { CompletionRecords, PassedCompletion } from "./completion-records.js";
import type { Db } from "./db.js";
import { type EventRow, latestEventOfTask, listEvents } from "./events.js";
import type { DecisionRecord, FindingRecord, TaskLog } from "./task-log.js";
import type { TaskType } from "./tasks.js";

/** 判断ログの1行。 */
export const decisionLine = ({ decision, why, rejected = [], caution }: Pick<DecisionRecord, "decision" | "why" | "rejected" | "caution">): string =>
  [decision, `Why: ${why}`, ...rejected.map(({ option, why }) => `Rejected: ${option} (${why})`), ...(caution === undefined ? [] : [`Caution: ${caution}`])]
    .map((part) => (/[.!?]$/.test(part) ? part : `${part}.`))
    .join(" ");

const findingLine = ({ finding, handling, reason, where }: FindingRecord) => `${finding} (${[handling, where, reason].filter(Boolean).join(": ")})`;

/** 完了報告と木の文脈。決定は入れない —— 判断ログの行を並べて読む読み手に2度届くので、木の文脈だけを読む口が `withBridgedDecisions` で足す。 */
export function bridgedCompletion({ facts = [], findings = [], completion }: TaskLog): Pick<CompletionRecords, "completion_report" | "tree_context"> {
  const fields = [
    { name: "checked", title: "Checked", lines: completion.checked.map(({ check, confidence }) => (confidence === undefined ? check : `${check} (confidence: ${confidence})`)) },
    { name: "not_done", title: "Not done", lines: completion.not_done },
    { name: "facts", title: "Facts", lines: facts.map(({ fact }) => fact) },
    { name: "findings", title: "Findings", lines: findings.map(findingLine) },
  ].filter(({ lines }) => lines.length > 0);
  return {
    completion_report: completion.conclusion,
    tree_context: fields.length > 0 ? fields.map(({ name, title, lines }) => ({ name, title, text: bullets(lines) })) : null,
  };
}

/** 人間の完了の完了報告と木の文脈。答えは項目の名前が無いと意味が読めないことがあるので、判明にまとめず、項目の名前の欄に1つずつ置く。work でない
 *  task は木の文脈を書かない(ADR 0453 決定2)。 */
export function bridgedHumanCompletion(type: TaskType, { facts = [], completion }: TaskLog): Pick<CompletionRecords, "completion_report" | "tree_context"> {
  const { completion_report, tree_context } = bridgedCompletion({ completion });
  const fields = [...(tree_context ?? []), ...facts.flatMap(({ fact, answers = [] }) => answers.map((item) => ({ name: item, title: item, text: fact })))];
  return { completion_report, tree_context: type === "work" && fields.length > 0 ? fields : null };
}

/** 記録の event を持つ完了: 記録の後の最初の完了を出した記録(同じ transaction で最後に書く)。先に次の pickup か、作業記録の無い完了
 *  が来るか、完了を出した者が記録を書いた者と違えば(worker の session の後の人間の完了)、質問や分解で終わった session の記録で、どの完了のものでもない。 */
function completionHolding(events: readonly EventRow[], { id, actor_id }: EventRow): EventRow | undefined {
  const next = events.find((event) => event.id > id && (event.kind === "completion_reported" || event.kind === "task_picked_up"));
  return next?.payload.kind === "completion_reported" && next.payload.completion && next.actor_id === actor_id ? next : undefined;
}

type RecordOutsideCompletions = { id: number } & ({ fact: string } | { finding: string; repair_instruction?: string });

/** 完了せずに終わった session の判明と指摘。完了が持つものは `bridgedCompletion` と `bridgedHumanCompletion` が木の文脈に描く。修理への指示は、修理に渡さずに終わった(質問など)
 *  指摘だけが持つ —— 渡したものは修理の task の本文にある。 */
export function recordsOutsideCompletions(events: readonly EventRow[]): RecordOutsideCompletions[] {
  const filed = new Set(events.flatMap(({ payload }) => (payload.kind === "repair_filed" ? payload.findings : [])));
  return events.flatMap((event): RecordOutsideCompletions[] => {
    const { id, payload } = event;
    if ((payload.kind !== "fact_recorded" && payload.kind !== "finding_recorded") || completionHolding(events, event)) return [];
    if (payload.kind === "fact_recorded") return [{ id, fact: payload.fact }];
    const { repair_instruction } = payload;
    return [{ id, finding: findingLine(payload), ...(repair_instruction !== undefined && !filed.has(id) && { repair_instruction }) }];
  });
}

/** 通した完了に、その task の作業記録の決定と、完了せずに終わった session の判明と指摘を、木の文脈の欄として足す —— 判断ログの行を並べて読まない
 *  読み手(兄弟の子・受験者を採点する root・PR)の分。通らなかった完了(指示の承認が rework と答えた、など)の決定も残す —— まだ効いていても、
 *  後の session が繰り返すとは限らない。通したのは最新のもの(`passedCompletionId`)。 */
export function withBridgedDecisions<T extends PassedCompletion & { id: string }>(db: Db, task: T): T {
  const events = listEvents(db, task.id);
  const passed = latestEventOfTask(db, task.id, "completion_reported")?.id;
  const decisions = events.flatMap((event) => {
    const { payload } = event;
    if (payload.kind !== "decision_logged" || !payload.decision) return [];
    const holder = completionHolding(events, event);
    return [holder === undefined || holder.id === passed ? payload.line : `${payload.line} (From a completion that was not accepted.)`];
  });
  const records = recordsOutsideCompletions(events);
  const fields = [
    { name: "earlier_facts", title: "Facts from sessions that did not complete the task", lines: records.flatMap((record) => ("fact" in record ? [record.fact] : [])) },
    { name: "earlier_findings", title: "Findings from sessions that did not complete the task", lines: records.flatMap((record) => ("finding" in record ? [record.finding] : [])) },
    { name: "decisions", title: "Decisions", lines: decisions },
  ].filter(({ lines }) => lines.length > 0);
  return fields.length === 0 ? task : { ...task, tree_context: [...(task.tree_context ?? []), ...fields.map(({ name, title, lines }) => ({ name, title, text: bullets(lines) }))] };
}

const bullets = (lines: readonly string[]) => lines.map((line) => `- ${line}`).join("\n");
