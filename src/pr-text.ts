// spec #5662「人間の完了と PR」: 盤面が作業記録(ADR 0551)から組む、PR 本文とコメントの中身。
import { revertedSection } from "./completion-records.js";
import type { Db } from "./db.js";
import { listEvents, passedCompletionId } from "./events.js";
import type { CompletionRecord, DecisionRecord, FindingRecord } from "./task-log.js";
import { answerWithFinding } from "./task-log-rows.js";
import type { Task } from "./tasks.js";

/** 着地で開く PR の中身(ADR 0453 決定6): 根が書いた PR 本文と、報告の後に盤面が戻した指示の file の節(ADR 0466 決定9)。根が書いていなければ作業記録から組む。 */
export function renderPrBody(db: Db, task: Task): string {
  return task.pr_body === null ? renderPrTaskLog(db, task) : sections([task.pr_body, revertedSection(task)]);
}

/** 完了した task の全部の session の作業記録を、結論を先頭に組む。判明は決定が基づくものだけを載せ、修理への指示とメモは載せない。
 *  通らなかった完了の決定・指摘・指摘への答えは、まだ効いていることがあるので、そう付けて残す。 */
export function renderPrTaskLog(db: Db, task: Task): string {
  const passed = passedCompletionId(db, task);
  const facts = new Map<number, string>();
  const decisions: Array<{ record: DecisionRecord; mark: string }> = [];
  const findings: ShownFinding[] = [];
  const answers: ShownFinding[] = [];
  let session: Array<{ mark: string }> = [];
  let completion: CompletionRecord | undefined;
  for (const { id, payload } of listEvents(db, task.id)) {
    if (payload.kind === "task_picked_up") session = [];
    else if (payload.kind === "fact_recorded") facts.set(id, payload.fact);
    else if (payload.kind === "decision_logged" && payload.decision) {
      const entry = { record: payload.decision, mark: "" };
      decisions.push(entry);
      session.push(entry);
    } else if (payload.kind === "finding_recorded") {
      const entry = { record: payload, mark: "" };
      findings.push(entry);
      session.push(entry);
    } else if (payload.kind === "finding_answered") {
      const { answered_finding, ...answer } = answerWithFinding(db, payload);
      const entry = { record: { ...answer, finding: answered_finding.finding }, mark: "" };
      answers.push(entry);
      session.push(entry);
    } else if (payload.kind === "completion_reported") {
      if (id === passed) completion = payload.completion;
      else for (const entry of session) entry.mark = " (from a completion that was not accepted)";
      session = [];
    }
  }
  return sections([
    completion && `## Conclusion\n\n${completion.conclusion}`,
    revertedSection(task),
    list("Not done", completion?.not_done),
    list("Checked", completion?.checked.map(({ check, confidence }) => (confidence === undefined ? check : `${check} (confidence: ${confidence})`))),
    list("Decisions", decisions.map(({ record: { decision, why, based_on = [], rejected = [], caution }, mark }) =>
      withDetails(decision + mark, [
        `Why: ${why}`,
        ...based_on.map((id) => `Based on: ${facts.get(id)}`),
        ...rejected.map(({ option, why }) => `Rejected: ${option} (${why})`),
        caution && `Caution: ${caution}`,
      ]))),
    list("Findings", findings.map(findingText)),
    list("Answers to findings", answers.map(findingText)),
  ]);
}

/** 指摘か、指摘への答え —— `finding` は、答えでは元の指摘の文(ADR 0557 決定3)。 */
type ShownFinding = { record: Pick<FindingRecord, "finding" | "handling" | "where" | "reason">; mark: string };
const findingText = ({ record: { finding, handling, where, reason }, mark }: ShownFinding) =>
  withDetails(finding + mark, [`Handling: ${handling.replaceAll("_", " ")}`, where && `Where: ${where}`, reason && `Reason: ${reason}`]);

type Part = string | null | undefined;
const sections = (parts: readonly Part[]) => parts.filter(Boolean).join("\n\n");
/** 続きの行を字下げして、複数行の文も入れ子の箇条書きも1項目に収める。 */
const bullets = (lines: readonly Part[]) => lines.filter((line) => line).map((line) => `- ${line!.replaceAll("\n", "\n  ")}`).join("\n");
const withDetails = (text: string, details: readonly Part[]) => `${text}\n${bullets(details)}`;
const list = (title: string, lines: readonly string[] = []) => (lines.length > 0 ? `## ${title}\n\n${bullets(lines)}` : undefined);
