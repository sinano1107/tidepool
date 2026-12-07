import { normalizeText } from "./required-text.js";

// ADR 0453 決定3: 既定は検証だけを必須にし、git・判断ログ・完了基準から再構成できないことを渡す。
export const TREE_CONTEXT_FIELDS = [
  { name: "verification", title: "Verification", guide: "What you checked, how, against which commit, what you did not check, and your confidence.", required: true },
  { name: "dead_ends", title: "Dead ends", guide: "What you tried and discarded, and why.", required: false },
  { name: "assumptions", title: "Assumptions", guide: "Distinguish facts you verified from assumptions and guesses.", required: false },
  { name: "constraints", title: "Constraints", guide: "Constraints you found that matter to this task tree.", required: false },
  { name: "implicit_decisions", title: "Implicit decisions", guide: "Choices that matter to later work. Reference decisions already in the decision log.", required: false },
  { name: "known_issues", title: "Known issues", guide: "Issues that require no action but could mislead later work. Include the locations of deliverables outside the diff.", required: false },
  { name: "non_goals", title: "Non-goals", guide: "What you intentionally left out.", required: false },
] as const;

export type TreeContextName = (typeof TREE_CONTEXT_FIELDS)[number]["name"];

export interface TreeContextField {
  name: string;
  title: string;
  text: string;
}

export interface CompletionInput {
  completion_report?: string;
  tree_context?: Partial<Record<TreeContextName, string>>;
}

export interface CompletionRecords {
  completion_report: string | null;
  tree_context: TreeContextField[] | null;
  /** work の完了の門が判じた fork 元(ADR 0457 決定2)—— worker が書く欄ではない。 */
  fork_source?: string;
}

export function completionReportRecords(report: string | undefined): CompletionRecords {
  return { completion_report: normalizeText(report ?? "") || null, tree_context: null };
}

/** ADR 0453 決定4: 保存した欄名だけで描く。agent の読み手はすべてこれを通る —— Exemplar の quote はこの描画の逐語部分文字列。 */
export function renderTreeContext(fields: TreeContextField[] | null): string | null {
  return fields?.map(({ title, text }) => `## ${title}\n\n${text}`).join("\n\n") || null;
}

/** 報告の後に盤面が戻した指示の file(ADR 0466 決定9)—— 正本は `instruction_reverted` で、task が完了した側で task の行へ写す。 */
export interface InstructionFilesReverted {
  commit: string;
  paths: string[];
}

/** task の行の成果: 通した完了報告と木の文脈(ADR 0466 決定6)と、報告の後に盤面が戻した指示の file(決定9)。 */
export type TaskOutcome = Omit<CompletionRecords, "fork_source"> & { instruction_files_reverted_by_board: InstructionFilesReverted | null };

const REVERTED_TITLE = "Instruction files reverted by the board";

/** ADR 0466 帰結: task の行の成果を描く唯一の描画 —— 戻した事実を報告に付けて運ぶ(決定9)。agent に届く面はこの形、人間の面は
 *  `renderTaskOutcomeDoc` で描く。戻していなければ欄を載せない。 */
export function taskOutcome(task: TaskOutcome): { completion_report: string | null; tree_context: string | null; instruction_files_reverted_by_board?: InstructionFilesReverted } {
  const reverted = task.instruction_files_reverted_by_board;
  return { completion_report: task.completion_report, tree_context: renderTreeContext(task.tree_context), ...(reverted && { instruction_files_reverted_by_board: reverted }) };
}

/** 人間の面(PR 本文とコメント、WebUI の完了の行の展開)の描画: 完了報告(`report` のとき)・戻した指示の file の節・木の文脈の順。 */
export function renderTaskOutcomeDoc(task: TaskOutcome, report: boolean): string | null {
  const reverted = task.instruction_files_reverted_by_board;
  return renderTreeContext([
    ...(report && task.completion_report ? [{ name: "completion_report", title: "Completion report", text: task.completion_report }] : []),
    ...(reverted ? [{ name: "instruction_files_reverted_by_board", title: REVERTED_TITLE, text: `${reverted.paths.map((path) => `- ${path}`).join("\n")}\n\nCommit ${reverted.commit}` }] : []),
    ...(task.tree_context ?? []),
  ]);
}
