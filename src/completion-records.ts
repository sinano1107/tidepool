import { normalizeText } from "./required-text.js";

/** 木の文脈の欄の宣言1つ(ADR 0453 決定2・5)。`guide` は書き手に見せる書き方。 */
export interface TreeContextDeclaration {
  name: string;
  title: string;
  required: boolean;
  guide: string;
}

/** PR 本文の形の宣言(ADR 0453 決定5): 着地する根に本文を注入する skill の名指しか、直書きの text の、どちらか1つ。 */
export type PrBodyDeclaration = { skill: string } | { text: string };

// ADR 0453 決定3: 宣言の無い workspace の既定。検証だけを必須にし、git・判断ログ・完了基準から再構成できないことを渡す。
export const TREE_CONTEXT_FIELDS: readonly TreeContextDeclaration[] = [
  { name: "verification", title: "Verification", guide: "What you checked, how, against which commit, what you did not check, and your confidence.", required: true },
  { name: "dead_ends", title: "Dead ends", guide: "What you tried and discarded, and why.", required: false },
  { name: "assumptions", title: "Assumptions", guide: "Distinguish facts you verified from assumptions and guesses.", required: false },
  { name: "constraints", title: "Constraints", guide: "Constraints you found that matter to this task tree.", required: false },
  { name: "implicit_decisions", title: "Implicit decisions", guide: "Choices that matter to later work. Reference decisions already in the decision log.", required: false },
  { name: "known_issues", title: "Known issues", guide: "Issues that require no action but could mislead later work. Include the locations of deliverables outside the diff.", required: false },
  { name: "non_goals", title: "Non-goals", guide: "What you intentionally left out.", required: false },
];

export interface TreeContextField {
  name: string;
  title: string;
  text: string;
}

export interface CompletionInput {
  completion_report?: string;
  tree_context?: Partial<Record<string, string>>;
  pr_body?: string;
}

export interface CompletionRecords {
  completion_report: string | null;
  tree_context: TreeContextField[] | null;
  /** 着地する根が宣言された形で書いた PR の説明(ADR 0453 決定6)。 */
  pr_body?: string;
  /** PR 本文の形を渡された根が、着地する中身が無いので書かずに完了した —— worker が書く欄ではない。 */
  pr_body_omitted?: true;
  /** work の完了の門が判じた fork 元(ADR 0457 決定2)—— worker が書く欄ではない。 */
  fork_source?: string;
  /** 記録の tip(ADR 0478 決定5)—— 完了の出口が `task/<id>` の値として通したもの。worker が書く欄ではない。 */
  recorded_tip?: string;
  /** 完了の門が解き手の解決に review が要ると判じた(ADR 0482 決定8)—— worker が書く欄ではない。 */
  resolution_review?: true;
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

/** task の行が持つ通した完了の記録(ADR 0466 決定6・9): 通した完了報告と木の文脈と、報告の後に盤面が戻した指示の file。 */
export type PassedCompletion = Omit<CompletionRecords, "pr_body" | "pr_body_omitted" | "fork_source" | "recorded_tip" | "resolution_review"> & { instruction_files_reverted_by_board: InstructionFilesReverted | null };

/** 通した完了の agent に届く形: 木の文脈は保存した欄名で描き、戻した指示の file は戻したときだけ載せる。 */
export interface PassedCompletionView {
  completion_report: string | null;
  tree_context: string | null;
  instruction_files_reverted_by_board?: InstructionFilesReverted;
}

/** ADR 0466 帰結: task の行の通した完了を描く唯一の描画 —— 戻した事実を報告に付けて運ぶ(決定9)。人間の面の描画もこの形から描く。 */
export function passedCompletionView(task: PassedCompletion): PassedCompletionView {
  const reverted = task.instruction_files_reverted_by_board;
  return { completion_report: task.completion_report, tree_context: renderTreeContext(task.tree_context), ...(reverted && { instruction_files_reverted_by_board: reverted }) };
}

/** 人間の面(PR 本文とコメント、WebUI の完了の行の展開)の描画: 完了報告(`report: "include"` のとき)・戻した指示の file の節・木の文脈の順。 */
export function renderPassedCompletionDoc(task: PassedCompletion, { report }: { report: "include" | "omit" }): string | null {
  const view = passedCompletionView(task);
  return [
    report === "include" && view.completion_report && `## Completion report\n\n${view.completion_report}`,
    revertedSection(view),
    view.tree_context,
  ].filter(Boolean).join("\n\n") || null;
}

function revertedSection({ instruction_files_reverted_by_board: reverted }: PassedCompletionView): string | undefined {
  return reverted && `## Instruction files reverted by the board\n\n${reverted.paths.map((path) => `- ${path}`).join("\n")}\n\nCommit ${reverted.commit}`;
}

/** 着地で開く PR の中身(ADR 0453 決定6): 根が書いた PR 本文と、報告の後に盤面が戻した指示の file の節(ADR 0466 決定9)。根が書いていなければ、
 *  完了報告と木の文脈の描画。 */
export function renderPrBodyContent(task: PassedCompletion & { pr_body: string | null }): string | null {
  if (task.pr_body === null) return renderPassedCompletionDoc(task, { report: "include" });
  return [task.pr_body, revertedSection(passedCompletionView(task))].filter(Boolean).join("\n\n");
}
