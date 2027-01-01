import { INSTRUCTION_STOP_POLICY, type InstructionStop } from "./instruction-files.js";
import type { IssueVersion } from "./issue-trust.js";
import type { PendingChildSpec, QuestionProposal, RecipientReason, Task, TierRef } from "./tasks.js";
import type { TierId } from "./tier.js";

export type PrMergeReason = "pr_opened" | "surface_changed" | "outside_head" | "ci_red" | "ci_unreported" | "merge_failed" | "commit_references" | "promotion_abandoned";
export type PrMergeQuestionContent = { pr: number; tip: string | null; reason: PrMergeReason } & (
  | { outside: { kind: "rewritten"; sha: string }; missingBranches: string[] | null }
  | { outside: { kind: "not_pushed"; sha: string } | null; missingBranches: null }
);

/** question の種類(ADR 0246 決定2)。表は種類ごとの列のままで、判別子はこの union だけが持つ。書く側(`questionColumns`)と
 *  読む側(`questionKindOf`)は対で、種類を足すと両方の腕と、読む側の結果で分岐する switch が tsc のエラーになる。 */
export type QuestionKind<T extends TierRef = TierId> =
  /** agent の escalate(mcp.ts)。種類別の列を持たない。 */
  | { kind: "escalation" }
  /** ADR 0305: the stopped task; this question is an independent root. */
  | { kind: "stop_reason"; task_id: string }
  /** watchdog の kill と scheduler の issue-gone(escalateTask 経由、ADR 0006)。cancel_option で答えると分解判断ごとの abandon。 */
  | { kind: "failure"; cancel_option: string }
  /** abandon の範囲は宣言者の分解判断ごと(ADR 0121)。受験者は分解判断に乗らないので宣言できない(ADR 0267 決定7)。 */
  | { kind: "premise_breach"; cancel_option: string; breached_decision: number }
  /** Interview の root の probe の破綻の報告(ADR 0251): reason は root が書いた理由で、retry が新しい root に見せる。 */
  | { kind: "broken_probe"; reason: string }
  /** decomposeTask の承認 question(issue #11)。approve で pending_child を実体化する。 */
  | { kind: "approval"; pending_child: PendingChildSpec }
  /** 宛先の question(ADR 0459 決定5): 写した担い手が門を通らない(または祖先がまだ実行されていない)保留中の子、または承認の時点で担当(写した
   *  名前も明示した名前も)が門を通らなくなった承認待ちの子(#4300)。答えは宛先の名前か「登録しない」。 */
  | { kind: "recipient"; pending_child: PendingChildSpec; reason: RecipientReason }
  /** ADR 0394 決定1: PR 番号と、その merge question が立った時点で問うた内容。task_id は問うた根(ADR 0399 決定2)。 */
  | ({ kind: "pr_merge"; task_id: string } & PrMergeQuestionContent)
  /** landing.ts(ADR 0053): task_id はローカルだけのブランチが merge / hold を待つ完了済みの task。 */
  | { kind: "local_merge"; task_id: string; tip: string | null }
  /** landing.ts(issue #66): task_id は PR 昇格に失敗した完了済みの task。repo_mismatch は repo の食い違いで立ったこと(ADR 0456 決定3)、left_behind は積み残しで立ったこと(ADR 0492 決定4)、
   *  pr_closed は閉じた PR の根に仕事が残ったこと(ADR 0555 決定1)か、打ち切った根に仕事が現れたこと(同 決定6 —— PR は開いていることも無いこともある)。 */
  | { kind: "pr_promotion_retry"; task_id: string; tip: string | null; repo_mismatch?: true; left_behind?: true; pr_closed?: true }
  /** memory.ts・routing-review.ts の提案 question(ADR 0120 決定4)。副種別は proposal の kind / op に残す。 */
  | { kind: "proposal"; proposal: QuestionProposal<T> }
  /** quarantine.ts の Confirmation question(ADR 0137 決定2)。quarantine の語彙は quarantine.ts にあり、この向きには依存しないので開いた文字列。 */
  | { kind: "quarantine"; quarantine: string; value: string | null }
  /** `open_workbench`(ADR 0371 決定6): workspace はその保護ブランチへ人間の commit を取り込む workspace。Quarantine ではない —— pickup を止めない。 */
  | { kind: "intake"; workspace: string }
  /** cli-auth.ts(ADR 0075): expiry は警告した設定上の期限(epoch)。 */
  | { kind: "cli_auth_expiry_warning"; expiry: number }
  /** ADR 0448 決定4: 信頼できない指示の file に当たった止まり(①完了の門、②③spawn の線)。答えは approve / revert and continue / rework。 */
  | { kind: "instruction_approval"; stop: InstructionStop }
  /** ADR 0451 決定6: an untrusted edit of an issue-backed task's title or body stopped its spawn (or its children's). version is the
   *  version the question showed; "proceed with this version" approves it, cancel fells the task's tree. */
  | { kind: "issue_version_approval"; version: IssueVersion }
  /** ADR 0481 決定5: 門の無い解放がブランチ外の作業を取り置いた —— pickup は取り置いた session の pickup の event id(取り置きの ref の鍵)。
   *  選べる答えは列に焼かず、答える時の親の status から導く。 */
  | { kind: "kept_work"; pickup: number }
  /** ADR 0492 決定6 / ADR 0382 決定1: merge back の conflict を受ける作業台の question —— 書く先と運ばれる側(どちらも `task/<id>`)が作業台の鍵で、
   *  開いている間その作業台は書く先の生きている受け手。`take in` が作業台の取り込みの道(ADR 0371)で答える。 */
  | { kind: "merge_back_workbench"; target: string; carried: string }
  /** ADR 0492 決定9: 書く先の pass の盤面のバグ(型の付かない失敗)がその書く先への配達だけを止めた failure question —— 開いている間、盤面はその
   *  書く先に運ばない。親を持たない根で、持ち主を塞がない。`retry` は収束が撃ち直し、`abandon` は運ばれる側の内容を捨てる。 */
  | { kind: "merge_back_failure"; target: string; carried: string };

const COLUMNS = [
  "question_stop_reason_task_id",
  "question_cancel_option",
  "question_breached_decision",
  "question_broken_probe_reason",
  "question_pending_child",
  "question_recipient_reason",
  "question_proposal",
  "question_pending_merge_pr",
  "question_pending_merge_task_id",
  "question_pending_local_merge_task_id",
  "question_pending_pr_promotion_task_id",
  "question_pr_promotion_repo_mismatch",
  "question_pr_promotion_left_behind",
  "question_pr_promotion_pr_closed",
  "question_landing_tip",
  "question_pr_merge_outside_sha",
  "question_pr_merge_outside_kind",
  "question_pr_merge_missing_branches",
  "question_pr_merge_reason",
  "question_quarantine_kind",
  "question_quarantine_value",
  "question_intake_workspace",
  "question_cli_auth_expiry",
  "question_instruction_stop",
  "question_issue_version",
  "question_kept_pickup",
  "question_merge_back_target",
  "question_merge_back_carried",
  "question_merge_back_failure_target",
  "question_merge_back_failure_carried",
] as const;

export type QuestionColumns<T extends TierRef = TierId> = Pick<Task, Exclude<(typeof COLUMNS)[number], "question_proposal">> & {
  question_proposal: QuestionProposal<T> | null;
};

/** 書く側: 種類 → 種類別の列。2つの種類の列を同時に埋める道は無い。 */
export function questionColumns<T extends TierRef>(kind: QuestionKind<T>): QuestionColumns<T> {
  const none = Object.fromEntries(COLUMNS.map((column) => [column, null])) as Record<(typeof COLUMNS)[number], null>;
  switch (kind.kind) {
    case "escalation":
      return none;
    case "stop_reason":
      return { ...none, question_stop_reason_task_id: kind.task_id };
    case "failure":
      return { ...none, question_cancel_option: kind.cancel_option };
    case "premise_breach":
      return { ...none, question_cancel_option: kind.cancel_option, question_breached_decision: kind.breached_decision };
    case "broken_probe":
      return { ...none, question_broken_probe_reason: kind.reason };
    case "approval":
      return { ...none, question_pending_child: kind.pending_child };
    case "recipient":
      return { ...none, question_pending_child: kind.pending_child, question_recipient_reason: kind.reason };
    case "pr_merge":
      return {
        ...none,
        question_pending_merge_pr: kind.pr,
        question_pending_merge_task_id: kind.task_id,
        question_landing_tip: kind.tip,
        question_pr_merge_outside_sha: kind.outside?.sha ?? null,
        question_pr_merge_outside_kind: kind.outside?.kind ?? null,
        question_pr_merge_missing_branches: kind.missingBranches,
        question_pr_merge_reason: kind.reason,
      };
    case "local_merge":
      return { ...none, question_pending_local_merge_task_id: kind.task_id, question_landing_tip: kind.tip };
    case "pr_promotion_retry":
      return { ...none, question_pending_pr_promotion_task_id: kind.task_id, question_pr_promotion_repo_mismatch: kind.repo_mismatch ? 1 : null, question_pr_promotion_left_behind: kind.left_behind ? 1 : null, question_pr_promotion_pr_closed: kind.pr_closed ? 1 : null, question_landing_tip: kind.tip };
    case "proposal":
      return { ...none, question_proposal: kind.proposal };
    case "quarantine":
      return { ...none, question_quarantine_kind: kind.quarantine, question_quarantine_value: kind.value };
    case "intake":
      return { ...none, question_intake_workspace: kind.workspace };
    case "cli_auth_expiry_warning":
      return { ...none, question_cli_auth_expiry: kind.expiry };
    case "instruction_approval":
      // ADR 0448 決定4 ③: rework は failure question の abandon —— held・abandon・直接 cancel の門の範囲を同じ cancel option の列で読ませる
      return { ...none, question_instruction_stop: kind.stop, question_cancel_option: INSTRUCTION_STOP_POLICY[kind.stop.raised_at].reworkAbandons ? "rework" : null };
    case "issue_version_approval":
      return { ...none, question_issue_version: kind.version };
    case "kept_work":
      return { ...none, question_kept_pickup: kind.pickup };
    case "merge_back_workbench":
      return { ...none, question_merge_back_target: kind.target, question_merge_back_carried: kind.carried };
    case "merge_back_failure":
      return { ...none, question_merge_back_failure_target: kind.target, question_merge_back_failure_carried: kind.carried };
  }
}

/** 読む側: 列 → 種類。どの種類にも当てはまらない組み合わせは、埋まっている列を名指して投げる(ADR 0246 決定3)——
 *  書く側が union なので、ここに届くのは写しの不具合か直接の SQL だけ。 */
export function questionKindOf<T extends TierRef>(q: QuestionColumns<T>): QuestionKind<T> {
  const filled = COLUMNS.filter((column) => q[column] !== null).join(" + ");
  switch (filled) {
    case "":
      return { kind: "escalation" };
    case "question_stop_reason_task_id":
      return { kind: "stop_reason", task_id: q.question_stop_reason_task_id! };
    case "question_cancel_option":
      return { kind: "failure", cancel_option: q.question_cancel_option! };
    case "question_cancel_option + question_breached_decision":
      return { kind: "premise_breach", cancel_option: q.question_cancel_option!, breached_decision: q.question_breached_decision! };
    case "question_broken_probe_reason":
      return { kind: "broken_probe", reason: q.question_broken_probe_reason! };
    case "question_pending_child":
      return { kind: "approval", pending_child: q.question_pending_child! };
    case "question_pending_child + question_recipient_reason":
      return { kind: "recipient", pending_child: q.question_pending_child!, reason: q.question_recipient_reason! };
    case "question_proposal":
      return { kind: "proposal", proposal: q.question_proposal! };
    case "question_pending_merge_pr + question_pending_merge_task_id + question_pr_merge_reason":
    case "question_pending_merge_pr + question_pending_merge_task_id + question_landing_tip + question_pr_merge_reason":
    case "question_pending_merge_pr + question_pending_merge_task_id + question_pr_merge_outside_sha + question_pr_merge_outside_kind + question_pr_merge_reason":
    case "question_pending_merge_pr + question_pending_merge_task_id + question_landing_tip + question_pr_merge_outside_sha + question_pr_merge_outside_kind + question_pr_merge_reason":
    case "question_pending_merge_pr + question_pending_merge_task_id + question_pr_merge_outside_sha + question_pr_merge_outside_kind + question_pr_merge_missing_branches + question_pr_merge_reason":
    case "question_pending_merge_pr + question_pending_merge_task_id + question_landing_tip + question_pr_merge_outside_sha + question_pr_merge_outside_kind + question_pr_merge_missing_branches + question_pr_merge_reason": {
      const base = {
        kind: "pr_merge" as const,
        task_id: q.question_pending_merge_task_id!,
        pr: q.question_pending_merge_pr!,
        tip: q.question_landing_tip,
        reason: q.question_pr_merge_reason!,
      };
      if (q.question_pr_merge_outside_kind === "rewritten") {
        return { ...base, outside: { kind: "rewritten", sha: q.question_pr_merge_outside_sha! }, missingBranches: q.question_pr_merge_missing_branches };
      }
      if (q.question_pr_merge_missing_branches !== null) break;
      const outside = q.question_pr_merge_outside_kind === null ? null : { kind: q.question_pr_merge_outside_kind, sha: q.question_pr_merge_outside_sha! };
      return { ...base, outside, missingBranches: null };
    }
    case "question_pending_local_merge_task_id":
    case "question_pending_local_merge_task_id + question_landing_tip":
      return { kind: "local_merge", task_id: q.question_pending_local_merge_task_id!, tip: q.question_landing_tip };
    case "question_pending_pr_promotion_task_id":
    case "question_pending_pr_promotion_task_id + question_landing_tip":
      return { kind: "pr_promotion_retry", task_id: q.question_pending_pr_promotion_task_id!, tip: q.question_landing_tip };
    case "question_pending_pr_promotion_task_id + question_pr_promotion_repo_mismatch":
    case "question_pending_pr_promotion_task_id + question_pr_promotion_repo_mismatch + question_landing_tip":
      return { kind: "pr_promotion_retry", task_id: q.question_pending_pr_promotion_task_id!, tip: q.question_landing_tip, repo_mismatch: true };
    case "question_pending_pr_promotion_task_id + question_pr_promotion_left_behind":
    case "question_pending_pr_promotion_task_id + question_pr_promotion_left_behind + question_landing_tip":
      return { kind: "pr_promotion_retry", task_id: q.question_pending_pr_promotion_task_id!, tip: q.question_landing_tip, left_behind: true };
    case "question_pending_pr_promotion_task_id + question_pr_promotion_pr_closed":
    case "question_pending_pr_promotion_task_id + question_pr_promotion_pr_closed + question_landing_tip":
      return { kind: "pr_promotion_retry", task_id: q.question_pending_pr_promotion_task_id!, tip: q.question_landing_tip, pr_closed: true };
    case "question_quarantine_kind":
    case "question_quarantine_kind + question_quarantine_value":
      return { kind: "quarantine", quarantine: q.question_quarantine_kind!, value: q.question_quarantine_value };
    case "question_intake_workspace":
      return { kind: "intake", workspace: q.question_intake_workspace! };
    case "question_cli_auth_expiry":
      return { kind: "cli_auth_expiry_warning", expiry: q.question_cli_auth_expiry! };
    case "question_cancel_option + question_instruction_stop":
    case "question_instruction_stop":
      // cancel option は rework が abandon する場所(③)の止まりだけが持つ
      if (INSTRUCTION_STOP_POLICY[q.question_instruction_stop!.raised_at].reworkAbandons !== (q.question_cancel_option !== null)) break;
      return { kind: "instruction_approval", stop: q.question_instruction_stop! };
    case "question_issue_version":
      return { kind: "issue_version_approval", version: q.question_issue_version! };
    case "question_kept_pickup":
      return { kind: "kept_work", pickup: q.question_kept_pickup! };
    case "question_merge_back_target + question_merge_back_carried":
      return { kind: "merge_back_workbench", target: q.question_merge_back_target!, carried: q.question_merge_back_carried! };
    case "question_merge_back_failure_target + question_merge_back_failure_carried":
      return { kind: "merge_back_failure", target: q.question_merge_back_failure_target!, carried: q.question_merge_back_failure_carried! };
  }
  throw new Error(`question columns fit no question kind: ${filled}`);
}
