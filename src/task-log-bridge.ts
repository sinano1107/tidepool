// BRIDGE(#5682): 作業記録(ADR 0551)へまだ移っていない読み手のために、盤面が記録から今の完了報告・木の文脈・1行の決定の文を描く。
// 新しい読み手はここが描いた文を読まず、event の記録(`decision` / `completion` / `fact_recorded` / `finding_recorded`)を読む。#5682 が file ごと消す。
import type { CompletionRecords } from "./completion-records.js";
import type { DecisionRecord, FindingRecord, TaskLog } from "./task-log.js";
import type { TaskType } from "./tasks.js";

/** 判断ログの1行。 */
export const decisionLine = ({ decision, why, rejected = [], caution }: Pick<DecisionRecord, "decision" | "why" | "rejected" | "caution">): string =>
  [decision, `Why: ${why}`, ...rejected.map(({ option, why }) => `Rejected: ${option} (${why})`), ...(caution === undefined ? [] : [`Caution: ${caution}`])]
    .map((part) => (/[.!?]$/.test(part) ? part : `${part}.`))
    .join(" ");

const findingLine = ({ finding, handling, reason, where }: FindingRecord) => `${finding} (${[handling, where, reason].filter(Boolean).join(": ")})`;

/** 完了報告と木の文脈。決定は入れない —— 判断ログの行を並べて読む読み手に2度届く。 */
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

const bullets = (lines: readonly string[]) => lines.map((line) => `- ${line}`).join("\n");
