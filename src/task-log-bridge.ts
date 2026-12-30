// BRIDGE(#5682): 作業記録(ADR 0551)へまだ移っていない読み手のために、盤面が記録から今の完了報告・木の文脈・1行の決定の文を描く。
// 新しい読み手はここが描いた文を読まず、event の記録(`decision` / `completion` / `fact_recorded` / `finding_recorded`)を読む。#5682 が file ごと消す。
import type { CompletionRecords, PassedCompletion } from "./completion-records.js";
import type { Db } from "./db.js";
import { latestEventOfTask, listEvents } from "./events.js";
import type { DecisionRecord, TaskLog } from "./task-log.js";
import type { TaskType } from "./tasks.js";

/** 判断ログの1行。 */
export const decisionLine = ({ decision, why, rejected = [], caution }: Pick<DecisionRecord, "decision" | "why" | "rejected" | "caution">): string =>
  [decision, `Why: ${why}`, ...rejected.map(({ option, why }) => `Rejected: ${option} (${why})`), ...(caution === undefined ? [] : [`Caution: ${caution}`])]
    .map((part) => (/[.!?]$/.test(part) ? part : `${part}.`))
    .join(" ");

/** 完了報告と木の文脈。決定は入れない —— 判断ログの行を並べて読む読み手に2度届くので、木の文脈だけを読む口が `withBridgedDecisions` で足す。 */
export function bridgedCompletion({ facts = [], findings = [], completion }: TaskLog): Pick<CompletionRecords, "completion_report" | "tree_context"> {
  const fields = [
    { name: "checked", title: "Checked", lines: completion.checked.map(({ check, confidence }) => (confidence === undefined ? check : `${check} (confidence: ${confidence})`)) },
    { name: "not_done", title: "Not done", lines: completion.not_done },
    { name: "facts", title: "Facts", lines: facts.map(({ fact }) => fact) },
    { name: "findings", title: "Findings", lines: findings.map(({ finding, handling, reason, where }) => `${finding} (${[handling, where, reason].filter(Boolean).join(": ")})`) },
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

/** 通した完了に、その task の作業記録の決定を木の文脈の欄として足す —— 判断ログの行を並べて読まない読み手(兄弟の子・受験者を採点する root・PR)の分。
 *  通らなかった完了(指示の承認が rework と答えた、など)の決定も残す —— まだ効いていても、後の session が繰り返すとは限らない。どの完了のものかは、
 *  決定の後の最初の完了を出した記録で見る(同じ transaction で最後に書く)。通したのは最新のもの(`passedCompletionId`)。 */
export function withBridgedDecisions<T extends PassedCompletion & { id: string }>(db: Db, task: T): T {
  const events = listEvents(db, task.id);
  const passed = latestEventOfTask(db, task.id, "completion_reported")?.id;
  const lines = events.flatMap(({ id, payload }) => {
    if (payload.kind !== "decision_logged" || !payload.decision) return [];
    const reported = events.find((event) => event.id > id && event.kind === "completion_reported")?.id;
    return [reported === passed ? payload.line : `${payload.line} (From a completion that was not accepted.)`];
  });
  return lines.length === 0 ? task : { ...task, tree_context: [...(task.tree_context ?? []), { name: "decisions", title: "Decisions", text: bullets(lines) }] };
}

const bullets = (lines: readonly string[]) => lines.map((line) => `- ${line}`).join("\n");
