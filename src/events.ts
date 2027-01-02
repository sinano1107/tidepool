import type { Allocation } from "./allocation-review.js";
import type { BeyondBranchItem, BoardRef } from "./beyond-branch.js";
import type { BoardRevision } from "./board-revision.js";
import type { BoardSandboxVerb, BoardSandboxVerbsHidden } from "./board-sandbox.js";
import type { Cause } from "./cause.js";
import type { ConversationTextSetting } from "./conversation-text-setting.js";
import type { Db } from "./db.js";
import type { ExecutionSetting, ExecutionSettingRow, ExecutionSettingsChange, routingPinChanges } from "./execution-setting.js";
import type { ProtectedBranchWaitReason } from "./github.js";
import type { GitHubOperationsHidden } from "./github-verbs.js";
import type { HumanShare } from "./human-share.js";
import type { PassedApproval, ReviewInstructionPlan } from "./instruction-files.js";
import type { InvalidationReason, MemoryDropReason, MemoryEntryFields, MemoryJudgmentItem } from "./memory.js";
import type { ProviderPaceOffset } from "./pace-offsets.js";
import type { Provider } from "./provider.js";
import type { UpstreamToolList } from "./proxied-mcp.js";
import type { PrMergeQuestionContent } from "./question-kind.js";
import type { QuietHoursConfig } from "./quiet-hours.js";
import type { RefusedWork } from "./refused-entries.js";
import type { RoutingJudgmentItem, RoutingObject } from "./routing-review.js";
import type { WithheldSkill } from "./skill-frontmatter.js";
import type { AnswerWithFinding, CompletionRecord, DecisionRecord, FactRecord, FindingAnswerRecord, FindingRecord, TaskLogVerb } from "./task-log.js";
import type { TaskStatus } from "./task-status.js";
import type { MemoryProposal, ProposalAmendment, TaskType } from "./tasks.js";
import type { ProviderUsageObservation } from "./throttle.js";
import type { TierId } from "./tier.js";
import type { WebToolsHidden } from "./web-tools.js";
import type { AllowlistRefusalSummary } from "./wire-contract.js";

/** 盤面が閉じてよい昇格失敗の question を立てた側(ADR 0553 決定7)。 */
export type LandingFailureAsker = "auto_merge" | "convergence";

/** 行の拒否の証拠の種類: Provider が id を 404 で断った(ADR 0184 決定3)/ CLI の版が model の最低版に
 *  届かない(result 行の `api_error_code: claude_code_version_too_old`、ADR 0187 決定1)。 */
export type RowRefusalCause = "api_404" | "cli_version_too_old";

/** 行の拒否(ADR 0184 決定4): Provider が断った spawn 時の行と、その session の worker_spawned。 */
export interface RowRefusal {
  provider: Provider;
  model: string;
  worker_spawned_event_id: number;
  cause: RowRefusalCause;
}

/** pickup を止めた資源の Quarantine(ADR 0274 決定2)と、0ターンで終わった session が署名で止めた資源(ADR 0331 決定3・4)と、
 *  session が当たった取り分(ADR 0477 決定6): 種類・値(盤面全体の封じ込めと registry の止まりは null)・登録の理由。 */
export interface ResourceStop {
  quarantine: "workspaceContainment" | "workspace" | "agent" | "providerAuth" | "containment" | "workerMcpReachability" | "skillInjection" | "workspaceDeclaration" | "workerAllotment" | "registryUnreadable";
  value: string | null;
  reason: string;
}

/** pickup の workspace `workspace` の fetch が、remote `repo` から答えを得られなかった(ADR 0553 決定2)。Quarantine は立っていない —— 盤面が確かめ直す。 */
export interface RemoteStop {
  waits_for: "remote";
  workspace: string;
  repo: string;
  reason: string;
}

/** spawn 前に Codex の model 一覧が断った行でない Interview の対象(ADR 0184 決定3 / ADR 0218 決定2 / issue #1410):
 *  一覧に model が無い / その model に effort が広告されない。session が無いので worker_spawned は null。 */
export interface ListedRefusal {
  provider: Provider;
  model: string;
  effort: string | null;
  worker_spawned_event_id: null;
  cause: "model_not_listed" | "effort_not_advertised";
}

/** 差し替え1回(ADR 0215 決定3): CLI の `system/model_refusal_fallback` 行の元の model / 替わった model / 範囲 /
 *  分類。欄名は盤面の語、値は逐語で、欠けた欄は null。盤面は分類でも理由でも分岐しない。`scope` の省略は
 *  `session` と読む(schema)が、読み替えずに null のまま残す。 */
export interface ModelSwap {
  from: string | null;
  to: string | null;
  scope: "session" | "local" | null;
  category: string | null;
}

/** main が替わった差し替えか(ADR 0215 決定2): `local` は subagent / side-question だけが替わり、session の
 *  model は変わらない。省略(null)は `session`。 */
export const swapsMain = (swap: ModelSwap): boolean => swap.scope !== "local";

/** Consumption in the board's own vocabulary (ADR 0005 / issue #32) — the shape
 *  `worker_exited.usage` reports at the top level and per model id in `models`.
 *  What it covers depends on where it sits (ADR 0297 決定1): at the top level the
 *  four token fields sum the parent thread's ordinary inference calls (the
 *  worker's main model) on every provider — subagent and compaction
 *  calls are not in them — while on Claude `estimated_cost_usd` and the `models`
 *  map as a whole are whole-session. See `worker_exited.usage`. */
export interface TokenUsage {
  /** Input outside the cache — neither a cache read nor a cache write. The prompt total is
   *  input_tokens + cache_read_tokens + cache_creation_tokens (issue #2410). */
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  /** A Codex 0 copies codex's own report; whether the backend reported a cache write is not visible here (issue #2410). */
  cache_creation_tokens: number;
  /** Codex JSONL reports tokens but no API-equivalent cost under ChatGPT auth. */
  estimated_cost_usd: number | null;
}

/** meta_review_material_injected の主題を問わない欄(ADR 0180 追記 #1239)。 */
type MetaReviewMaterialCommon = {
  kind: "meta_review_material_injected";
  worker_spawned_event_id: number;
  previous_watermark: number;
  material_watermark: number;
  tokens: number;
  tokenizer: string;
  tokenizer_version: string;
};

/** Interview の出題の型つきの欄(ADR 0253 決定1)。rubric は採点する側(root と人間)だけが読む(決定2)。 */
export interface InterviewProbe {
  title: string;
  probe: string;
  completion_criteria: string;
  rubric: string;
}

/** The default names pickup writes onto a task's empty columns (ADR 0233). */
export type ResolvedFromDefault = { assignee?: string; workspace?: string };

export type TaskCheckoutWriteObservation =
  | { observation: "committed"; worker_tip: string }
  | { observation: "uncommitted"; paths: string[] }
  // ADR 0481 決定7: checkout の作業が task/<id> の tip で表せない —— items は当たった項目
  | { observation: "beyond_branch"; items: BeyondBranchItem[] }
  | { observation: "unreadable"; reason: string };

export type HiddenGitignoreObservation = { paths: string[] } | { reason: string };

/** ADR 0516 決定9: what made the board stop pursuing a PR's red CI —— a `hold` answer, the root's `leave_ci_red`, or the PR closed
 *  outside the board (ADR 0555 決定9). */
export type CiPursuitStop = "held" | "leave_ci_red" | "pr_closed";

/** CI 修理子の印(ADR 0516 決定5): 直す PR と、コードの失敗を読んだ head。登録の event と、宛先を問う question の保留中の子が運ぶ。 */
export interface CiRepairMark {
  pr_number: number;
  head: string;
}

/** 担当を省いた書き込む子に写した担い手の名前と、その祖先(ADR 0459 決定1)。登録の event と承認待ちの子が運ぶ。 */
export interface LineageCopy {
  name: string;
  ancestor_id: string;
}

/** ADR 0516 決定3: the protected branch check's results that go on to the rerun without checking a base —— no CI on the protected branch, or no
 *  job log naming the base. */
export type UncheckedProtectedBranch = "no_ci" | "no_base";

/** pickup の poll が使用量を読んだ Provider 1つの記録(ADR 0550 決定3)。値は判定に使ったものの写しで、今の答えではない —— 走った Provider は
 *  通した判定、ほかはその poll の最後の判定。`windows` は観測した窓だけで、開いていない窓(Idle)は観測に現れず、使用量の窓を持たない
 *  Provider(moonshot)は空になる。`model` のある窓は、その model の行だけを止める。 */
export interface PickupProviderUsage {
  provider: Provider;
  status: ProviderUsageObservation["status"];
  observed_at: string;
  /** 観測できなかった理由。 */
  reason?: string;
  windows: { window: string; model: string | null; used_percent: number; resets_at: string; limit: number; spend_down: boolean; closed: boolean }[];
}

/** Payloads are typed per-kind; adding a kind forces the writer through this
 *  union, which is what kills the "wrote to log but forgot stats" bug class. */
export type EventPayload =
  // based_on_decision points at the decision-log entry (event id) a decomposed
  // child rests on — stamped at registration so provenance never needs a join.
  // opened_on_event_ids: the events a repair / RCA child was opened on — its material objections (ADR 0171 決定1), or an RCA's one human stop (ADR 0310 決定4)
  // audited_probe: Interview の監査 review(ADR 0273 決定3・4)が監査する出題の event —— 監査の印はこれだけ
  // resolver: 解き手(ADR 0482 決定2 / ADR 0492 決定3)の印 —— 受ける書く先と、そこへ merge する相手側の ref。解き手の印はこれだけ
  // ci_repair: CI 修理子(ADR 0516 決定5)の印 —— 直す PR と、赤を読んだ head
  | { kind: "task_registered"; type: TaskType; title: string; based_on_decision?: number; integration_review?: boolean; opened_on_event_ids?: number[]; assignee_not_copied?: { name: string; reason: string }; assignee_from_lineage?: LineageCopy; audited_probe?: number; resolver?: ResolverMark; ci_repair?: CiRepairMark }
  // interview_probe: Interview の root の出題(ADR 0253 決定1)。line は盤面が4つ全部から組む文で、読み手は今までどおり line を読む。
  // head は面接室の写しの commit —— 受験者は全部ここから分岐する(ADR 0263 決定6 / ADR 0273 決定3)。head の無い出題は無い(追記5)
  // judgment: 完了の verb が運ぶ判断(ADR 0278 決定4)。line は盤面が組む文で、読み手は今までどおり line を読む
  | { kind: "decision_logged"; line: string; interview_probe?: undefined; head?: undefined; judgment?: Judgment; decision?: undefined }
  | { kind: "decision_logged"; line: string; interview_probe: InterviewProbe; head: string; judgment?: undefined; decision?: undefined }
  // 作業記録の決定(ADR 0551 決定1): `decision` が記録で、1行の文は持たない
  | { kind: "decision_logged"; line?: undefined; decision: DecisionRecord; interview_probe?: undefined; head?: undefined; judgment?: undefined }
  // 作業記録の判明・指摘・指摘への答え(ADR 0551 決定1 / ADR 0557): session を終える呼び出しと、task を完了する人間の呼び出しが、終わる効果の記録の前に書く。人間の判明は、`answers` が名指す項目への答え。判明は読むだけで異議を打てない。
  // 指摘への答えは指摘の文を持たず、読み手には `firstFinding` が添える
  | ({ kind: "fact_recorded" } & FactRecord)
  | ({ kind: "finding_recorded" } & FindingRecord)
  | ({ kind: "finding_answered" } & FindingAnswerRecord)
  // レビューの worker が修理の task を立てた分解の判断(ADR 0551 決定11): 子の based_on_decision が指すだけで、判断ログの行ではない。findings は
  // 修理に渡した指摘(finding_recorded)と、渡し直した指摘への答え(finding_answered)の id を渡した順に
  | { kind: "repair_filed"; findings: number[] }
  // メモ(ADR 0551 決定1): 実装とレビューの worker が作業中に書いた1つ。判断ログの行ではない
  | { kind: "note_written"; body: string }
  // session を終える verb の1回目の呼び出し(ADR 0551 決定3): 盤面がメモと答える項目を返し、session は続く。同じ session の次の呼び出しが2回目
  | { kind: "items_to_answer_returned"; verb: TaskLogVerb }
  // Interview の採点(ADR 0111 決定6 / ADR 0253 決定4 / ADR 0181 決定4): interview の root が統合復帰で、伏せた作業記録を rubric で採点した結果。task_id は
  // 採点された受験者、worker は root の agent。root が done なら、学習器は受理をその対象と root の段の種に読む(ADR 0273 決定7、loadSeeds)。
  | { kind: "interview_scored"; verdict: InterviewVerdict }
  // Interview の監査(ADR 0273 決定3・4): 監査 review が出題を受理したか却下したかと findings。task_id は監査 review
  | ({ kind: "interview_audited" } & AuditVerdict)
  // ADR 0233: the columns pickup filled from a default, and with what — a set column is absent.
  // workspace_from_ancestor: an empty workspace filled from the nearest fixed ancestor instead (ADR 0290 決定4 / ADR 0372 決定1)
  // column_filled_from: the source of a workspace fill, `default` or the nearest filled ancestor's id (ADR 0290 決定4 / ADR 0372 決定1)
  // provider_usage: ADR 0550 決定3 —— absent on records written before it. Not in it: a Provider a Quarantine kept the poll from reading, and one a containment check dropped, before or after its read
  | {
      kind: "task_picked_up";
      resolved_from_default?: ResolvedFromDefault;
      workspace_from_ancestor?: string;
      column_filled_from?: string;
      provider_usage?: PickupProviderUsage[];
    }
  // ADR 0528 決定3: the commit the branch must contain and the fork source that carries it.
  | { kind: "dependency_required"; sha: string; source: string; workspace: string; closed_at?: string }
  // ADR 0372 決定2 / ADR 0375 決定2: 盤面が task/<id> を作った(ref を書いた後に残す)。sha は作成時の値、workspace は列の名前(面接室でなく実環境)。
  // column_filled_from: 同じ固定が空の列に workspace を書いた —— 名前の出所で、`default` か列を導いた祖先の id
  | { kind: "task_branch_created"; sha: string; workspace: string; column_filled_from?: string }
  // ADR 0375 決定1・2: give-up の選択肢が失われた task/<id> を今の値で受けた —— sha は失われた tip。status を問わない。
  // ADR 0375 決定9: 書き戻しと一緒に書き、後の段で回答が拒まれても残る。その後に task_branch_created が無い間だけ効く
  | { kind: "task_branch_lost"; sha: string }
  // ADR 0374 決定2: 人間が自分の work を書き始めた(`start_work`)—— 作業台を開いた後に残す。「着手済み」はこれから導く
  // registry_commit: 書き始めた時点の registry —— 完了の答えをこの commit の宣言に照らす(ADR 0453 決定4)。registry の無い盤面では無い
  | { kind: "task_work_started"; registry_commit?: string }
  | { kind: "task_moved"; after: string | null }
  // ADR 0466 決定1: 完了を出した記録 —— 盤面が完了の呼び出しを受け取った(完了の門が止めた呼び出しも含む、拒んだ呼び出しは含まない)。
  // 主体は event の actor と origin。盤面は書かない(決定2)。作業記録を書かない種類の task の完了は `completion_report` を持つ
  | { kind: "completion_reported"; completion_report: string | null; completion?: undefined; nothing_to_report?: undefined; review_outcome?: undefined }
  // 作業記録(ADR 0551)で完了を出した呼び出し(work とレビューを完了する worker と、人間)では、`completion` が記録で、`nothing_to_report` は worker が「該当なし」と答えた項目(worker は書かなかった、と読む)。
  // `review_outcome` はレビューを完了した worker の分だけが持つ受理の値
  | { kind: "completion_reported"; completion: CompletionRecord; nothing_to_report?: string[]; review_outcome?: ReviewOutcome; completion_report?: undefined }
  // ADR 0466 決定2: task が完了した状態の移り変わりだけ。fork_source は work の完了の門が判じた fork 元 —— 親のブランチへ戻す前に解いた値で、
  // task の差分の始点を凍らせる(ADR 0457 決定2)。完了後の task の差分の始点は、これとタスクブランチを切った commit(最新の task_branch_created)と、pickup が記録した保護ブランチの値
  // (task_checkout_opened の board_refs)から取る(ADR 0479 決定3 / ADR 0561 決定3・4)。
  // recorded_tip は記録の tip —— タスクブランチを持つ work の完了だけが持ち、門のある完了の解放はこれを運ぶ(ADR 0478 決定5・6)
  // pr_body_omitted: PR 本文の形を渡された根が、着地する中身が無いので書かずに完了した —— 後から中身が入って着地すれば pr_opened の pr_body_fallback になる(issue #4151)
  | { kind: "task_completed"; pr_body_omitted?: true; fork_source?: string; recorded_tip?: string }
  | { kind: "task_escalated"; question_id: string }
  // ADR 0448 決定4: 盤面がタスクブランチに書いた、指示の file を直前の信頼できる版に戻す commit(書き手の記録 —— 戻す commit は信頼できる書き手)
  | { kind: "instruction_reverted"; commit: string; paths: string[]; question_id: string }
  // ADR 0448 決定4: 「rework」の答えが次の session に注入させる文(盤面の文 + 人間の comment の逐語)
  | { kind: "instruction_rework_requested"; text: string; question_id: string }
  // ADR 0459 決定6: 宛先の question に人間が「登録しない」と答えた子(親に刻む —— 親の次の spawn に注入する。人間が担う親には刻まない)
  | { kind: "child_registration_declined"; title: string; question_id: string }
  // ADR 0448 決定4: 盤面が閉じた承認 question(その question に刻む)—— approved は同じ (path, version) を通した approve の question、
  // superseded は答えず閉じて task を queue へ戻した印で question_id は null(ADR 0483 決定2 の前は、タスクブランチが動いて立て直した question を名指しえた)
  | { kind: "instruction_stop_settled"; reason: "approved" | "superseded"; question_id: string | null }
  // ADR 0121: 子が自分の乗る分解判断の前提の破綻を宣言した(人間向け kind — 判断ログに並び異議が打てる)。
  // line は宣言の理由。resolved はその宣言が閉じた帰結(question = 人間の question に渡した)。
  | { kind: "premise_breached"; line: string; based_on_decision: number }
  | { kind: "premise_breach_resolved"; outcome: "continue" | "redecompose" | "question" }
  // ADR 0248 決定3 / ADR 0267 決定4: probe の破綻の報告への retry と root の retry が登録した新しい Interview の root に、盤面が積む
  // 旧い root の id・出題の probe と rubric・報告の理由(報告への retry だけ)・人間のコメント。root の history にだけ並ぶ(人間向け kind ではない)
  // interview_room は旧い root の面接室の在り処(ADR 0273 決定9: retry の新しい root は旧い面接室も読める)
  | { kind: "interview_retried"; previous_root_id: string; probe: string; rubric: string; reason?: string; comment?: string; interview_room?: string }
  // ADR 0273 決定1: 盤面が root の最初の pickup で面接室を作った —— path はその在り処。基点が後で変わっても在り処はこれで引く
  | { kind: "interview_room_opened"; path: string }
  // ADR 0356 決定1・2: 盤面が worker の形で走る task の pickup ごとに task の checkout を作った —— path はその在り処(番地の鍵は pickup の event id)
  // reads は同じ session が読む面接室の checkout(ADR 0361 決定1)。real_environment は root が読む実環境の checkout(ADR 0426 決定3)
  // task_diff は checkout が差分を読む task とその差分の始点(ADR 0457 決定1〜3)—— 始点は checkout の TASK_DIFF_START_REF、無ければ理由
  // board_refs は盤面が checkout に書いた ref の名前と書いた値 —— 両方合う間だけブランチ外の作業の起点から外す(ADR 0481 決定6)
  // resolver_values は解き手の pickup が記録した、その時点の書く先と相手側の値(ADR 0482 決定6)—— 解き手の task の差分と完了の門が読む
  | { kind: "task_checkout_opened"; path: string; reads?: ReadCheckout[]; real_environment?: ReadCheckout; task_diff?: TaskDiffRecord; board_refs?: BoardRef[]; resolver_values?: ResolverValues }
  // ADR 0369 決定7: 成果が名前の場所の task/<id> に着いた(read-only 保証を運ぶ type は残り物を記録した、ADR 0463 決定2)—— path の checkout は消してよい。
  // 再実行では運ぶ段を飛ばし、名前の場所の後半を走らせてから消す。
  // ADR 0499 決定4・5: hidden_gitignores は解放時の観測。旧い記録には欄が無い。
  | { kind: "task_checkout_released"; path: string; hidden_gitignores?: HiddenGitignoreObservation }
  | ({ kind: "task_checkout_written_after_completion"; path: string } & TaskCheckoutWriteObservation)
  // ADR 0463 決定2: read-only 保証を運ぶ type の解放で path の checkout に残っていた read-only の残り物 —— task/<id> には運ばず、checkout は消す
  | ({ kind: "task_checkout_read_only_residue"; path: string } & TaskCheckoutWriteObservation)
  // ADR 0356 決定2: 解放で worker の repo を読めず、task の checkout を path に残した —— reason は git の失敗の本文
  | { kind: "task_checkout_release_failed"; path: string; reason: string }
  // ADR 0481 決定4・5: 門の無い解放が path の checkout のブランチ外の作業を名前の場所に取り置いた —— pickup は鍵の pickup の event id、
  // items は当たった項目、refs は書いた取り置きの ref と値と中身、outside_worktrees は実体が checkout の中に無くて読まなかった linked worktree。
  // 取り置き済みかはこれで判じる。ADR 0491 決定5: refused はブランチの上の作業を完了の門が拒むので取り置いたときの判定(items とは別の項目)
  // ADR 0485 決定1: excluded は worktree だけの取り置き(`keptWorktreeRef`)が除いた path —— populated な submodule と regular file でないもの。
  // ADR 0494 決定3: nested_repos は書いた段が自分の入れ子の worktree の項目(1段目は `keptNestedWorktreeRef`、2段目は `keptWorktreeNestedRef`)に取った入れ子の
  // repo —— ADR 0506 決定1: refs はもう一方の段が書いた ref も持つが、nested_repos はその段の分を持たない
  | { kind: "task_checkout_beyond_branch_kept"; path: string; pickup: number; items: BeyondBranchItem[]; refused?: RefusedWork; nested_repos?: string[]; excluded?: string[]; refs: KeptRef[]; outside_worktrees: UnreadWorktree[] }
  // ADR 0477 決定6: pickup の checkout の、記録に無い作業を写すと上限(`limit`、byte)を超えるので、解放が運ばなかった。この解放だけを、取り分の停止が
  // 開いている間 poll は名前の場所の故障に数えず、停止への回答がやり直す
  | { kind: "task_checkout_over_copy_limit"; pickup: number; limit: number }
  // ADR 0485 決定2: 取り置きの2段がどちらも名前の場所の側以外の原因で落ち、盤面が pickup の checkout を消さずに持つ —— 在り処は持たない。
  // stage は試した段、files と bytes は持った時点の regular file の数と合計(at_least なら walk の上限で止まった下限)
  | { kind: "task_checkout_held"; pickup: number; exit: HeldExit; stage: "worktree"; cause: HeldCause; files: number; bytes: number; at_least: boolean }
  // ADR 0485 決定2: 盤面が pickup の checkout を持たなくなった —— 書いた後に checkout を消す(消し損ねは question を閉じる出口と後始末が消し直す)
  | { kind: "task_checkout_unheld"; pickup: number; reason: "discarded" | "set_aside" | "room_rebuilt" }
  // ADR 0478 決定2〜4: 盤面がこの task のために名前の場所の ref を書いて値が変わった(畳みと同じ transaction、基準の行の無い名前では書いた後)
  | ({ kind: "ref_written" } & RefWrite)
  // ADR 0104 決定4: 走行中の session が Provider の使用量上限で断られ、タスクが
  // 位置を変えずに `todo` へ戻された(ADR 0333 決定1)。失敗ではなく環境事象なので failure question は無く、
  // これが「なぜ途中で終わったか」を次のセッションへ伝える唯一の記録である
  // (GLOSSARY.md「上限到達による中断」)。
  | { kind: "cap_interrupted" }
  | { kind: "session_stopped_by_human"; reason?: string; reason_question_id?: string }
  // ADR 0184 決定4: Provider が spawn 時の行の model id を断り(行の拒否)、タスクが位置を変えずに
  // `todo` へ戻された。cap_interrupted は流用しない —— 上限到達による中断と読み違えないための専用の記録。
  | ({ kind: "row_refused" } & RowRefusal)
  // 行でない Interview の対象の拒否(ADR 0199 決定4): 子は `todo` へ戻り、対象の question が開くあいだ pickup されない
  | ({ kind: "target_refused" } & (RowRefusal | ListedRefusal))
  // ADR 0266 決定3: pickup で transcript を開けず(盤面の記録の器に書けず、ADR 0276 決定5 / ADR 0149 追記1)、タスクが失敗にされず、位置を変えないまま `todo` へ戻された。path は書けなかった先、
  // reason は fs の例外の本文。盤面全体の停止(recordContainer)が開いている間は pickup されない
  | { kind: "record_container_unwritable"; path: string; reason: string }
  // ADR 0274: worker を起動する前に資源の Quarantine が pickup を止め、タスクが失敗にされず、位置を変えないまま `todo` へ戻された。
  // failure question は無い —— 資源の question がもう開いているか、盤面が remote を確かめ直している(ADR 0553 決定3)
  | ({ kind: "pickup_stopped" } & (ResourceStop | RemoteStop))
  // ADR 0419 決定1・2 / ADR 0118 決定5: 入口の後の await で登録し直され、worker を起動する前に止まった pickup —— process の無い証拠。
  // question は入口と同じ食い違いの failure question で、spawn_failed は書かない(spawn の失敗ではない)
  | { kind: "pickup_stopped_by_repo_disagreement" }
  // ADR 0448 決定1・4: spawn の線が checkout に信頼できない指示の file を見つけ、worker を起動する前に止まった pickup —— process の無い証拠。
  // question は承認 question(②③)で、spawn_failed は書かない(spawn の失敗ではない)
  | { kind: "pickup_stopped_by_instruction_files"; question_id: string }
  // ADR 0448 決定1: spawn の線が信頼した版 —— 木が分かれた時点(task の tip と保護ブランチの tip の merge-base)と、通した承認の記録
  | { kind: "instruction_line_passed"; base: string; approvals: PassedApproval[] }
  // ADR 0448 決定5 / ADR 0401: worktree だけの置き換えの予告。spawn の文が置き換えた path を名指し、解放はこの checkout を置き換えた tree と
  // 比べて盤面の書いたものを read-only の残り物に数えない(ADR 0463 決定2)
  | ({ kind: "review_instruction_replacement"; checkout: string } & ReviewInstructionPlan)
  /** ADR 0493 決定8: この checkout で盤面が落とした worker に届けない節と、使った宣言の版(blob)。`written` は盤面が書いた版(path と blob)
   *  —— 盤面の view は作業ツリーがこの版のままの path だけを運ばない(決定4)。空なら前回の書き換えは解消済みか、落とした file が無い。
   *  `conflicted` は、宣言が名指すが merge で conflict していたので節を落とさず印の付いたまま渡した file(ADR 0531 決定3)—— 無ければ欄も無い。 */
  | { kind: "worker_withheld_sections"; checkout: string; declaration: string | null; sections: { path: string; heading: string }[]; written: { path: string; blob: string; mode?: string }[]; conflicted?: string[]; reapplied?: true }
  // ADR 0331 決定2・9: process は起きたが0ターンで終わった session が資源の署名を持ち、止めた資源を先に登録して位置を変えずに
  // `todo` へ戻された。取り分に当たった session(`quarantine: "workerAllotment"`、ADR 0477 決定6)だけは、ターンが走っていても同じく戻される ——
  // ターンが走ったかは `worker_exited` の turn_ran が言う。pickup_stopped とは畳まない —— 名前で読み分ける読み手は無く、畳めば溜まった行の読み替えだけが要る(ADR 0331 決定9 の Status 追記、issue #2789)
  | ({ kind: "session_stopped_by_resource"; worker_spawned_event_id: number } & ResourceStop)
  // ADR 0073: a completed root work task had no commits to carry to its
  // protected branch. This is a board-observed fact, not a human decision.
  // ADR 0500 決定1: `landed_tip` は着地した tip —— そのときの根の tip(`base` は保護ブランチの ref 名で commit ではない)
  | { kind: "nothing_to_land"; base: string; landed_tip: string }
  // ADR 0421 決定1・2: 削除の扉が通るとき、その名前の着地が終わっていない完了 task —— PR の有無も根かどうかも問わない —— に1つずつ書く。
  // 以後この task は収束の候補に入らない。PR は GitHub に残り、盤面は merge も close も刻まない
  | { kind: "landing_ended_workspace_deleted"; workspace: string }
  // ADR 0265 決定3 / ADR 0500 決定1・4: 着地を終えた PR の根は収束の候補から外れる。`basis` が `merge` なら `landed_tip` は
  // GitHub が merge した head(ADR 0502 決定3: `external` も同じ)、`content` なら内容が届いたと収束が確かめたときの根の tip。
  // 内容で終わっても決裁(キューの行・merge question)は引退しない。
  | { kind: "landing_finished"; pr_number: number; basis: "merge" | "content"; landed_tip: string }
  // ADR 0508 決定4: 着地を終えた記録の着地した tip が名前の場所で引けず、子孫の系譜を内容比較で読んだ —— (この task, tip) ごとに1度だけ
  | { kind: "landed_tip_missing"; landed_tip: string }
  // ADR 0503 決定5: task_id が書く先の持ち主。運ばれる側を含むと確かめた時点を push と独立に残す。
  | { kind: "resolver_counterpart_included"; counterpart: string }
  // ADR 0503 決定3: 追いつきは question と保護 ref、解き手の託しは question だけを刻む。両方を欠くのは旧記録だけ。
  // `agreed_head` は、倒れた追いつきを撃った `merge` 回答が上に書くと答えていた、書き換えられた PR の head(ADR 0376 決定7)
  | { kind: "conflict_fell_to_workbench"; question_id?: string; protected_ref?: string; agreed_head?: string }
  // ADR 0092 / ADR 0106 / ADR 0492 決定3: 着地を1つの門(付帯子 / 書く先の生きている受け手 / 渡していない異議)で見送った事実。
  | {
      kind: "landing_deferred";
      reason: "attached_children" | "live_receivers" | "objections";
      count: number;
    }
  // issue #11: a completed work task's completion opened this PR — pr_number is
  // the durable link the merge dial (escalate / auto_if_ci_green; `external`
  // leaves the PR to GitHub's own surface — ADR 0079) reads back. sha は PR の作成前に盤面が push した
  // タスクブランチの commit(ADR 0231 決定4)。pr_body_fallback は、PR 本文の形を渡された根が書かずに完了し、その後に入った中身が着地したので、
  // 本文を盤面が作業記録から組んだ文に落としたこと(GLOSSARY.md「PR body」、issue #4144)
  | { kind: "pr_opened"; pr_number: number; sha: string; replaced_head?: string; pr_body_fallback?: true }
  // ADR 0516 決定2: 盤面が最後に push した head の、run が全部終わった後のコードの失敗を読み、追うと決めた —— 根に head ごとに1回刻む。待つ tick は刻まない
  | { kind: "ci_red_read"; pr_number: number; head: string; failed_checks: string[] }
  // ADR 0516 決定2・4: 盤面が最後に push した head の失敗した(cancel だけなら cancel された)ジョブだけを run ごとに再実行させた —— GitHub が全部受けた後に
  // 根へ刻む(ADR 0405 決定3 (a))。「同じ head に1回」はこれから導く
  | { kind: "ci_failed_jobs_rerun"; pr_number: number; head: string; run_ids: string[] }
  // ADR 0529 決定4: 無人 merge の走らせ直しの順番を PR が空けた —— CI が緑以外で終わったか、緑でも merge できない理由が決まった。merge されたか、上限の時間(issue #5355)が過ぎたなら刻まない。
  // `head` は盤面が最後に push した head
  | { kind: "ci_pair_wait_ended"; pr_number: number; head: string }
  // ADR 0529 決定3・4: CI の試した組が古いと読んで追いつきを決めた。同じ head と先端の決定は、push できるまで1度だけ刻む(順番を空けた後に取り直せば
  // また刻む)。契機が無人 merge なら、走らせ直しの順番の始まりで、順番を持つ緑の PR がまた古くなれば刻み直して持ち続ける。base が読めないか、
  // merge が断られた後に進んだ保護ブランチへ追いつくので読んでいなければ null
  | { kind: "ci_pair_stale"; pr_number: number; head: string; base: string | null; tip: string; trigger: "auto_merge" | "answer" }
  // ADR 0482 の Status 追記(決定3・9、#5007): merge question の開いている PR の、CI が緑の head が保護ブランチと conflict していると読み、解かずに置いた ——
  // 根に刻み、終わるまで刻み直さない。`merge` と答えられたことは `ci_pair_stale` が、盤面の push は `pr_branch_pushed` が言う
  | { kind: "pr_conflict_left"; pr_number: number; head: string }
  // 開いている PR を読み、置いた conflict が終わったと判じた —— MERGEABLE と読んだか、head が外で動いたか、CONFLICTING のままでも置く条件を外れた
  // (CI が緑でない、base が保護ブランチでなくなった、question が読む間に閉じたか PR が無人 merge のキューに戻った、区切りの解き手が立った)。
  // 盤面が人間の答えを待って追いつけない間の CONFLICTING は終わりでない。`head` は置いた head
  | { kind: "pr_conflict_left_ended"; pr_number: number; head: string }
  // ADR 0516 決定3: 盤面が最後に push した head の赤で、落ちた run が試した merge ref の base(保護ブランチの commit)の CI を確かめた結果 —— head ごとに
  // 結果が出た時に刻み、待つ間は結果が変わった時に刻み直す。`failure`・`cancelled`・`unreported` は保護ブランチ待ちの始まりか続き。`no_ci` は保護ブランチの直近の commit に check も status も
  // 無く、`no_base` はジョブのログから base が読めず、どちらも確かめずに再実行へ進んだ
  | ({ kind: "ci_protected_branch_checked"; pr_number: number; head: string } & (
    | { base: string; result: "success" | ProtectedBranchWaitReason }
    | { result: UncheckedProtectedBranch }
  ))
  // ADR 0516 決定3: cancel された base の run を再実行させた —— GitHub が受けた後に、撃った PR の根へ刻む(ADR 0405 決定3 (a))。run ごとに1回で、PR を
  // またいでこの記録から導く
  | { kind: "ci_protected_branch_rerun"; pr_number: number; head: string; base: string; run_ids: string[] }
  // ADR 0516 決定3: 保護ブランチ待ちが終わった —— `base_green` は待っていた base が緑になり再実行へ進む。`later_green` は base より後の commit `green` が
  // 緑になり、追いつきで PR の CI を走らせ直すと決めた(その push の head は1回の再実行を済ませたと数える。push は自分の記録を持つ)。`pr_green` は
  // PR の CI が緑になった(人間が GitHub で再実行した)
  | ({ kind: "ci_protected_branch_wait_ended"; pr_number: number; head: string } & ({ reason: "base_green" | "pr_green" } | { reason: "later_green"; green: string }))
  // ADR 0516 決定5・6: 盤面が最後に push した head のコードの失敗を読み、CI 修理子(担当が取れなければ代わりの担当の question)を立てた —— 根に刻む。
  // task_id はその子か question。「同じ head に1つ」「PR に2つ」はこれから導く
  | { kind: "ci_repair_registered"; pr_number: number; head: string; failed_checks: string[]; task_id: string }
  // ADR 0516 決定6・8: CI 修理子を立てずに赤を人間へ倒した —— その head の修理が赤を残して決着したか(`repaired_red`)、PR の上限を超えたか(`limit`)、
  // 根が「CI の赤を追わない」を持つか(`leave_ci_red`)。question か(`external` なら)PR のコメントと同じ時に根へ刻み、同じ head では倒し直さない ——
  // `leave_ci_red` は、印が外れれば同じ head でも追い直す
  | { kind: "ci_red_fell"; pr_number: number; head: string; failed_checks: string[]; reason: "repaired_red" | "limit" | "leave_ci_red" }
  // ADR 0516 決定9: 盤面が最後に push した head の赤を追うのを、人間の hold か「CI の赤を追わない」の印か、PR が盤面の外で閉じられたこと(ADR 0555 決定9)で止めた —— 再実行・保護ブランチの待ちと再実行・
  // 走らせ直しを捨て、`cancelled_task_id` は一緒に cancel した CI 修理子(か宛先の question)。人間が止めた行為とは同じ transaction で根へ刻む。
  // head の CI はもう緑かもしれない —— 撃った再実行の結果を盤面がまだ読んでいなくても、再実行で緑になったと読んだ後でも刻む
  | { kind: "ci_pursuit_stopped"; pr_number: number; head: string; reason: CiPursuitStop; cancelled_task_id?: string }
  // ADR 0227 決定2: 盤面が開いている PR へ修理を push した —— 盤面名義の外向きの行為で、`pr_opened` と並んで
  // その sha の head の check 未報告の猶予の起点になる
  | { kind: "pr_branch_pushed"; pr_number: number; sha: string; replaced_head?: string }
  // #4152 / ADR 0453 決定7: 盤面が PR 本文の後に根のブランチへ入った task を PR へコメントした —— GitHub が受けた後に刻み、task_ids が
  // 「もう載せた」集合。comment_id は gh の出力から読めなければ null
  | { kind: "pr_comment_posted"; pr_number: number; task_ids: string[]; comment_id: number | null }
  // #4152: そのコメントが GitHub に届かなかった —— 着地も merge も止めず、次の収束が撃ち直す
  | { kind: "pr_comment_failed"; pr_number: number; task_ids: string[]; reason: string }
  // ADR 0546 決定1: issue の状態の label を GitHub に書けなくなった・また書けた —— task は止めず、次の回が追いつく。続く失敗は重ねて刻まない
  | { kind: "issue_labels_failed"; issue_number: number; reason: string }
  | { kind: "issue_labels_recovered"; issue_number: number }
  // ADR 0231 決定4: 盤面が記録に無い(盤面の外で push された)PR の head を初めて読んだ —— その head の猶予の起点
  | { kind: "pr_head_observed"; pr_number: number; sha: string }
  // ADR 0394 決定2: 外の部分が変わり、根の merge question を観測で取り下げて立て直した。
  | { kind: "pr_merge_question_replaced"; question_id: string; replacement_question_id: string }
  // ADR 0462 決定3 / ADR 0471 決定2: digest of the commits and unwrapped references named in this merge question.
  | { kind: "pr_merge_references_named"; digest: string }
  // issue #11: the merge dial actually merged this PR — via the escalate
  // answer (right after a live CI check confirmed success immediately
  // beforehand, or still found no check reported past ADR 0227's grace) or
  // the auto_if_ci_green poll (CI green). The actor is whose
  // judgment decided the merge: human for escalate, board for
  // auto_if_ci_green (ADR 0196). ADR 0500 決定5: `head` is the head GitHub merged —— the landed tip the
  // finished-landing record carries once the protected copy is refreshed
  | { kind: "pr_merged"; pr_number: number; head: string }
  // ADR 0079 決定4 / ADR 0502 決定2: the board observed a merge outside the board, including on the `external` surface.
  // `head` is the head GitHub merged (ADR 0500 決定5).
  | { kind: "pr_merge_observed"; pr_number: number; head: string }
  // ADR 0229 決定3・4 / ADR 0502 決定2: PR が merge されずに閉じられたことを盤面が観測した。
  | { kind: "pr_close_observed"; pr_number: number }
  // ADR 0217 決定2: 無人 merge の瞬間に読み直した着地の面が question を立てない面
  // (`external`・ダイヤル無し)に変わっていたので、盤面が PR をキューから外した事実。
  // merge は変わった入力 — ダイヤルの新しい値(null はダイヤル無し)
  | { kind: "auto_merge_withdrawn"; pr_number: number; merge: "external" | null }
  // 立った理由が無くなった merge question を回答なしで閉じ、PR を無人 merge のキューに戻した —— check の未報告を問うた question は盤面が最後に push した head に
  // check が報告されたとき(ADR 0227 の Status 追記)、昇格の断念で立った question は断念が効かなくなったとき(ADR 0225 の Status 追記)。question 自身に刻む —— PR の後の決着より先に、この question が閉じた理由を言う
  | { kind: "auto_merge_requeued"; pr_number: number; head: string }
  // 着地の収束(ADR 0241)が着地を成立させ、PR 昇格失敗の question を人間の回答なしに引退させた
  // (issue #406)。`pr_merge_observed` と同じ「執行ではなく観測」の記録で、決着した
  // 着地そのもの(`pr_opened` / `nothing_to_land`)は question が指すタスクの側に
  // 残っているので、この行は payload を持たない
  | { kind: "pr_promotion_observed" }
  // ADR 0549 決定4 / ADR 0553 決定7: 続く失敗を問う昇格失敗の question `question_id` を、`by` が根に立てた —— 盤面が回答なしで閉じてよいのは、この印のある
  // question だけで、閉じるのは立てた側だけ。値の無い古い印は無人 merge(tick か10分ごとの走査)が立てた。根に刻む
  | { kind: "landing_failure_asked"; question_id: string; by?: LandingFailureAsker }
  // その question を回答なしで閉じた —— PR を失敗せずに処理し終えたか、PR が無人 merge のキューと走査から外れた(ADR 0549 決定4)。question 自身に刻む
  | { kind: "landing_failure_over" }
  // 昇格失敗の question を、同じ根の着地を問う新しい question が置き換えた —— 収束が remote を待って立てたものを別の失敗が(ADR 0553)、どの理由のものも、閉じた
  // PR に残った仕事か打ち切った根に現れた仕事を問うものが(ADR 0555 決定1・6)。question 自身に刻む
  | { kind: "landing_failure_replaced" }
  // ADR 0555 決定1・6: 閉じた PR の根に残った仕事か、打ち切った根に現れた仕事が無くなったので、昇格失敗の question を回答なしで閉じた。question 自身に刻む
  | { kind: "closed_pr_nothing_left" }
  // ADR 0555 決定3・8: 根の PR が merge されたと観測したので、昇格失敗の question を回答なしで閉じた —— 「打ち切る」の答えは実行していない。question 自身に刻む
  | { kind: "root_pr_merged_observed" }
  // ADR 0555 決定3: 閉じた PR #`pr_number` の根を、人間が新しい PR で続けると答えた。これより前の PR の決着・保留・断念は効かない —— 記録した PR 番号も同じ
  // transaction で消し、次の `pr_opened` まで PR を持たない根に戻す。打ち切った根を続ける答え(決定6)も同じで、打ち切りも効かなくなる —— PR の無いまま打ち切った
  // 根では null。回答した人間の名義で根に刻む
  | { kind: "landing_continued"; question_id: string; pr_number: number | null }
  // ADR 0482 決定5: 作業台へ倒れた根の開いている作業台の question を、人間が conflict を外で扱ったという観測(外の merge・close、外で動いて conflict の
  // 無くなった head)で閉じた —— `task/<root>` の専有が解ける(ADR 0503 決定2)。question 自身に刻む
  | { kind: "conflict_settled_outside_observed"; observed: PrOutsideChange }
  // ADR 0407 決定2: 失われた ref を諦める受理が、ブランチを失った task を指すこの着地の question(local 着地・昇格失敗・merge)を回答なしで閉じた ——
  // ブランチが無ければ答えようが無い。task_id は閉じた question で、閉じた理由を question 自身に刻む(#3490)
  | { kind: "task_branch_lost_observed" }
  // ADR 0504 決定2: 収束が (書く先, 運ばれる側) をもう届いていない内容として導かないので、それを名指す question(merge back の作業台・配達を止めた
  // question)を回答なしで閉じた —— `retired` は導かれなくなった理由。question 自身に刻む
  | { kind: "pair_retired_observed"; retired: PairRetired }
  // ADR 0421 決定1 / ADR 0407 決定2: 削除の扉が着地を終えた task を指す着地の question を回答なしで閉じた —— 閉じた理由を question 自身に刻む
  | { kind: "workspace_deleted_observed"; workspace: string }
  // ADR 0394 決定5: 断る回答(`pr_merge` と local_merge の hold、abandon promotion、ADR 0555 決定5・6 の打ち切り)が断った question と、その question が問うた
  // 内容の写し —— 盤面の部分(tip、書き換えの question では欠けたブランチも)と、`pr_merge` では外の部分。判断は question の decision log に、
  // 断った内容はこの事実として根に残る(ADR 0073 決定2)。何を止め、いつ効かなくなるかは question の種類で読む(決定6)。tip が null は「変わった」。
  // 打ち切り(`dropped`)だけは違う: tip は question の写しでなく答えた時の根の tip で、null(読めなかった)は「変わった」と読まない(ADR 0555 決定6)
  | {
      kind: "landing_declined";
      question_id: string;
      tip: string | null;
      outside: PrMergeQuestionContent["outside"];
      missing_branches: string[] | null;
      /** ADR 0225 の Status 追記: 断念が回答なしで閉じた、同じ根の他の昇格失敗の question。打ち切りは根の着地の question を全部閉じる(`retireLandingDecisions`)。
       *  hold は何も閉じず、欄も無い —— この欄より前の断念の行にも無い。 */
      closed_question_ids?: string[];
      /** ADR 0555 決定5: 昇格失敗の question を断った記録のうち、断念でなく打ち切り —— 根の着地は終わり、PR は在れば記録の repo に残る(merge も close も刻まない)。 */
      dropped?: true;
    }
  // ADR 0289 決定1: ローカル着地の merge 回答が保護ブランチに置いた commit(盤面名義の、第1親が旧値の merge commit か、
  // 取り込みの包む commit —— ADR 0418 決定1)。回答と同じ transaction で根に刻み、収束はこれで根を終わらせる。`pr_merged` のローカルの対
  | { kind: "local_merge_executed"; sha: string }
  // issue #11: a risk-approval question's "approve" answer raised the
  // parent's risk_flag (upward propagation) — origin_question_id is that
  // question, so the audit trail for the flag flip never needs a join
  | { kind: "risk_flag_raised"; origin_question_id: string }
  // ADR 0006 / 0048: a task cancelled by an answer's cascade — origin_question_id
  // is the answered question, shared by every task the cascade touches: the
  // failure question's abandon (including the failed task's own subtree), and a
  // refused Interview target's Quarantine question (ADR 0199 決定4)
  | { kind: "task_cancelled"; origin_question_id: string }
  // ADR 0385 決定3: 面接室の Quarantine への回答が倒した、読む head の欠けた RCA とその配下 —— origin_question_id は答えた Quarantine の question、
  // missing_head は RCA が読む欠けた出題の head(盤面が書く)
  | { kind: "task_cancelled"; origin_question_id: string; missing_head: string }
  // ADR 0121: 再分解が破棄した旧判断の子 —— origin_breach_task_id は前提の破綻を宣言した子
  | { kind: "task_cancelled"; origin_breach_task_id: string }
  // 盤面の名義の解き手の cancel(`ResolverBoardCancel`)—— 倒れでなく、作業台を開かない
  | ({ kind: "task_cancelled" } & ResolverBoardCancel)
  // ADR 0516 決定9: 盤面の名義の CI 修理子(と宛先の question、その配下)の cancel —— CI の赤を追うのを止めた(理由は `CiPursuitStop`)
  | { kind: "task_cancelled"; ci_pursuit_stopped: CiPursuitStop }
  | { kind: "task_cancelled"; resolver_handoff: { question_id: string; tip: string } }
  // issue #130: a human's direct cancel — the second cancel path (GLOSSARY.md's
  // Cancel), no failure question above it, so reason is the human's own free
  // text (null when they gave none). Shared by every task the cascade touches
  // (the target and its unfinished descendants), same as task_cancelled above.
  | { kind: "task_cancelled_directly"; reason: string | null }
  // issue #130: a human overwrote one editable field of a registered task. The
  // edit is an append event, never a silent overwrite — `from` preserves the
  // pre-edit value in the log forever (write-path statistical purity), one
  // event per changed field. Booleans (risk_flag/review_flag) are stringified.
  | { kind: "task_edited"; field: string; from: string | null; to: string | null }
  // recommendation_accepted and recommended_by are first-class: per-agent
  // acceptance rates are a primary statistic, recorded at answer time so they
  // never need a join back through task_registered. One entry per question
  // item, in item order (issue #30) — acceptance is counted per item, not per
  // submission, so "N of M answered per recommendation" stays expressible.
  // null = the item carried no recommendation (停止の理由 question、ADR 0310 決定7) —— 受理率の分母に入れない。
  // 推奨を持つ項目が1つも無い回答は recommended_by も欄ごと無い(盤面が登録した推奨なしの question を、盤面が推奨したと読ませない)
  | {
      kind: "question_answered";
      answers: Array<{ answer: string; recommendation_accepted: boolean | null }>;
      recommended_by?: string;
      // the reject-reason steering channel (issue #40) — one per submission,
      // not per item; absent entirely (not null) when the answer carried none
      comment?: string;
      // 提案の approve に添えた修正値(ADR 0150 決定2 / issue #918・ADR 0152 決定2 / issue #944)。comment と同じく無ければ欄ごと無い
      amendment?: ProposalAmendment;
    }
  // an objection annotates one log entry (entry_id = event id); the
  // direction comment is mandatory — silence is approval, so the only explicit
  // action carries where to go instead. It waits until it is handed over to repair (ADR 0552 決定13)
  | { kind: "objection_raised"; entry_id: number; comment: string }
  // ADR 0552 決定13: these objections to the event's task were handed over to repair, in the transaction that registers
  // what stands for them. A hand-over covers a whole conversation and writes one per objected task. An objection no such event names is still to be handed over
  | { kind: "objections_handed_over"; objection_event_ids: number[] }
  // "this entry was put in front of the human" — the denominator of the
  // objection rate; an entry never displayed is unobserved, not approved
  | { kind: "log_entry_displayed"; entry_id: number; session_id?: number }
  // full provenance of an agent run. registry_commit is THE strict agent
  // version (ADR 0001: commit hash = agent version); definition_version is
  // only the human-readable stamp from the definition's frontmatter. A
  // built-in's body is board code, not in the registry, so for it the strict
  // version is definition_version — the content hash of its body (ADR 0270 決定1). The
  // vocabulary is registry-shaped, not vendor-shaped — no CLI names leak in.
  | {
      kind: "worker_spawned";
      registry_commit: string;
      definition_version: string;
      /** ADR 0110 決定3: the execution setting the selector chose for this
       *  pickup — the provider it speaks, and the model / effort pinned in
       *  that provider's own notation. These are no longer recoverable from
       *  `registry_commit`: agent.md carries no compute, so the only record of
       *  what this session actually burned is here. `effort` is null when the row
       *  takes no effort and the spawn omitted it (ADR 0218 決定5). */
      provider: Provider;
      model: string;
      effort: string | null;
      /** ADR 0210 決定1: the id of the tier the pickup resolved — candidates are that tier's rows only, so this is
       *  the tier the session ran in. An id, not a name, so a later rename or retirement does not rewrite it. */
      tier_id: TierId;
      /** ADR 0110 決定3: **why** it was that setting — `"task"` when the
       *  task's own request column decided, `"review_tier"` for its review
       *  request, `"agent"` when the agent's `tier`
       *  did, `"board"` when the board default did. Recorded beside the values
       *  because "which model" and "who asked for it" are separate facts: the
       *  learner reads the first, a human asking "why was it this model" reads
       *  the second. It is also the only place "the default was chosen" is
       *  distinguished from "nothing was requested" (GLOSSARY.md「要求」).
       *
       *  `provider` は Provider の出所(ADR 0110 決定5 / issue #544、ADR 0114 決定4):
       *  `"only"` は agent が entry を1つしか宣言していなかった、`"rank"` は残った
       *  候補から Provider 順位で選んだ、`"cost"` は task の優先順位が cost で価格が
       *  選んだ、`"learner"` は昇格した学習器が選んだ(ADR 0150 決定3)。「温存中の anthropic を避けて openai で走った」が事後に読めるのは
       *  この1値による。 */
      source: ExecutionSetting["source"];
      /** ADR 0098: the Harness/version actually selected for this session. */
      harness: "claude-code" | "codex";
      cli_version: string;
      /** ADR 0325 決定2 / ADR 0335 決定3: the skills the workspace checkout carries (dirs, and links to a dir inside the checkout), the
       *  effective harness-bundled set (`@host`: the bundled set minus every checkout entry name) and the names the board permitted —— the
       *  judge splits what the worker saw into workspace / host by the first two. ADR 0337 決定2: Codex fills the same three from its own
       *  `skills/list` scopes and adds `paths` (permitted name → SKILL.md path as Codex listed it) for the Episode projection; Claude records and Codex records
       *  written before it have no `paths`, read as empty. ADR 0472 決定4: `withheld` records the checkout skills and commands whose
       *  frontmatter carries keys the board does not allow (name, path and the keys or why it was unreadable) —— the violation, kept
       *  whatever closed the name (ADR 0501 決定3: `skillOverrides` `off`, or the `[]` flag; Codex: `enabled=false` on the path); on every spawn, `[]` included,
       *  Codex naming only skills its `skills/list` returned. Such a name is not in `permitted`, except where Codex got a delivered copy of the
       *  same name (`paths` points at the copy). ADR 0501 決定3: `permitted` and `host` leave out every name the spawn closed (on Codex since #4710: the
       *  checkout original and the bundled skill of a name it copied). Records written before the check reached that Harness have no `withheld`. */
      skills: { workspace: string[]; host: string[]; permitted: string[]; paths?: Record<string, string>; withheld?: WithheldSkill[] };
      /** ADR 0448 決定7: the agent's unlock column names this spawn delivered no copy for —— only in the other harness's skill places
       *  (ADR 0497 決定4; a name in no place stops the pair). Codex records before #4710 also named a skill whose `agents/openai.yaml`
       *  closes implicit invocation. Delivered copies are in `skills.permitted` under their call names (Claude `repo:<name>`, Codex the
       *  name itself, with `skills.paths` pointing at the copy). Absent when there are no such names. */
      unlock_missing?: string[];
      /** ADR 0497 決定2: frontmatter keys outside the allowed set dropped from delivered copies, by source skill name. */
      unlock_dropped_keys?: { name: string; keys: string[] }[];
      /** ADR 0450 決定2 / ADR 0495 決定2: the GitHub operations request ∩ ceilings gave this session but the board hid from it, and why. Absent when none was. */
      github_operations_hidden?: GitHubOperationsHidden;
      /** ADR 0556 決定3: the board sandbox's verbs on this session's surface —— its agent's definition permits them, its role opens them, and the board
       *  sandbox made at this pickup was found closed (and, for the browser verbs, started a browser). The Worker MCP opens no other. Absent when there are none, and on records written before it. */
      board_sandbox_verbs?: readonly BoardSandboxVerb[];
      /** ADR 0556 決定3・6: the board sandbox's verbs the definition and the role gave this session but the board hid, and why: all of them because the
       *  board sandbox made at this pickup was not found closed, a review's program verbs because its checkout could be written from there, or the browser
       *  verbs because no browser started in it. The last two can come together. Absent when none was hidden. */
      board_sandbox_verbs_hidden?: readonly BoardSandboxVerbsHidden[];
      /** ADR 0559 決定6: the web tools the agent's grant and the task's role gave this session but it does not have, because the board hid them or the
       *  provider has no such tool, and why. Absent when there are none. */
      web_tools_hidden?: WebToolsHidden;
      /** ADR 0536 決定5: the instructions the board delivered from the conflict resolver's own branch before the merge (HEAD) because the merge left
       *  conflicts in them —— a skill by its name in the agent's columns and the directory of its place, a root instruction file by its path.
       *  Absent when none was, and on records written before it. */
      write_target_instructions?: { skill?: string; path: string }[];
      /** ADR 0327 決定5: the upstream `tools/list` of each proxied MCP server on this session's surface as the board read it at the spawn —— all of the
       *  upstream's tools as JSON text, not only the granted ones —— or why it could not be read. Null when the session has no proxied server; absent
       *  on records written before it. */
      proxied_tools?: Record<string, UpstreamToolList> | null;
    }
  // ADR 0137 決定4: a quarantine Confirmation question's answer passed its
  // kind's check and was accepted — pickup resumes for what that kind stops.
  // 回答なしで盤面名義に決着したときだけ observed_event_id を持つ: 行の Quarantine は表の編集がその行を消したとき
  // (ADR 0184 決定5 の門1)= 行を消した execution_settings_changed の id、断られた Interview の対象の question は
  // その対象を走らせうる Interview が無くなったとき(ADR 0199 追記、issue #1992 / #1999)= その鍵を走らせうる最後の Interview を消した
  // cancel の event の id —— root が同じ transaction で cancel されたなら root の、root が残るならその鍵の受験者の
  | { kind: "quarantine_released"; quarantine: string; value: string | null; observed_event_id?: number }
  // ADR 0537 決定5: 封じ込めの観測不能の question を、破れていると分かって閉じた —— 停止は解けておらず、替わった先の question が続ける。
  | { kind: "quarantine_replaced"; quarantine: string; value: string | null; replacement_question_id: string }
  // ADR 0535 決定6: question を quiet hours の中で push した —— 通知済みの印と同じ transaction で question に刻む。まだ開いていれば次の Digest が数える
  | { kind: "question_pushed_in_quiet_hours" }
  // ADR 0373 決定3・4: `restore the baseline` が書き戻した ref と、外して `refs/keep-around/<sha>` に持ち続ける値。盤面スコープで、
  // 名前は workspace(面接室は root の id)—— 書き戻しと一緒に書くので、回答が後の段で拒まれても残る
  | { kind: "baseline_restored"; workspace: string; restored: string[]; kept: KeptValue[] }
  // ADR 0373 決定5: `give up the lost refs and restore the baseline` が今の値で基準に入れた ref と、その戻す先だった失われた sha。
  // 盤面スコープで、基準の行と一緒に書くので、回答が後の段で拒まれても残る
  | { kind: "lost_refs_accepted"; workspace: string; lost: { ref: string; sha: string }[] }
  // ADR 0478 決定2〜4: `ref_written` の、task の無い書き込み(盤面に付く)—— 落ちた盤面の2値行を後の比較が畳んだもの(理由 `unknown`)も
  | ({ kind: "ref_written_without_task" } & RefWrite)
  // ADR 0371 決定2・4: 取り込みが書く先の ref(`target`)を包む commit(`commit`)へ書いた —— 人間の tip と入口も残す。盤面スコープで、名前は
  // workspace。拒否は何も残さない。actor は回答者か呼び手(spec #3273 の識別子の表 / pin A5)。`carried` は運ばれる側の ref(人間自身の内容の作業台には無い)
  | { kind: "workbench_taken_in"; workspace: string; target: string; tip: string; commit: string; entry: IntakeEntry; carried?: string }
  // issue #32: pairs with worker_spawned to close out a worker session
  // (spawn~exit) — usage is null when the session ended without a final
  // stream-json `result` event (e.g. watchdog kill), or when its report cannot be
  // read as a measurement (Codex, issues #2410 / #2426); the event itself is
  // always written, so a missing report never erases the session's cost.
  // estimated_cost_usd mirrors the CLI's total_cost_usd verbatim, but named
  // for the board's own vocabulary: under a subscription there is no real
  // invoice, only this run-time API-equivalent estimate.
  //
  // **The token fields and the cost field do not count the same thing**
  // (issue #33, measured 2026-08-04 — the CLI's own asymmetry, not the
  // board's choice). The token counts come from the result line's `usage`,
  // which reports the **main model on the parent thread only**; the cost
  // comes from `total_cost_usd`, which is the sum over **every model the
  // session moved** — the CLI's internal helper model and subagents.
  //
  // Scope by provider (ADR 0297 決定1): the four top-level token fields sum the
  // parent thread's ordinary inference calls on Claude and Codex alike —
  // Claude's main-loop assistant messages, Codex's turn sampling responses — so
  // subagent and context-compaction calls are not in them (compaction
  // measured on both, issue #2430). On Claude, the top-level
  // `estimated_cost_usd` and the `models` map as a whole are whole-session, all
  // of those included (an entry is per model id, not per thread — see
  // `models`). On Codex, neither subagent (child thread) nor compaction
  // consumption is observed anywhere, so a Codex count can be lower than what
  // the session actually used.
  | {
      kind: "worker_exited";
      exit_code: number | null;
      signal: string | null;
      // issue #125: the tail (last ~20 lines) of the worker session's stderr,
      // where process-level failures leave their evidence. null means the
      // session wrote nothing there, keeping "quiet exit" distinguishable
      // from a broken capture. The verbatim full text is saved alongside
      // the session's transcript (ADR 0149); this field is the event-side pointer into it.
      stderr_tail: string | null;
      // ADR 0188: the failure the CLI itself reported on stdout (Claude's
      // `is_error` result line, Codex's `turn.failed`), verbatim, last one
      // only. null means the CLI reported no failure. Display only — no
      // judgment on the board reads it (ADR 0104 決定2 / ADR 0184 決定3).
      reported_error: string | null;
      // ADR 0189: the last text the worker's root model wrote (Claude: not a
      // `<synthetic>` or subagent line; Codex: `agent_message`), verbatim, not
      // truncated. null means none was observed. Display only — no judgment on
      // the board reads it (ADR 0104 決定2 / ADR 0184 決定3).
      last_message: string | null;
      // ADR 0261 決定5: the Codex adapter's re-read of the App Server usage
      // right after an exit that saw a `turn.failed` line — the windows that
      // were full (usedPercent >= 100) and not yet past their reset, that none
      // was full, or why it could not be judged: the usage could not be read,
      // or every full window was already past its reset. Absent when the
      // session saw no `turn.failed` and nothing was re-read. Classification
      // evidence only; never written to the Throttle.
      usage_recheck?:
        | { result: "full"; windows: { name: string; used_percent: number; resets_at: string }[] }
        | { result: "not_full" }
        | { result: "unreadable"; reason: string };
      // issue #379: the id of the `worker_spawned` event that opened this
      // same session — a task can have several worker sessions (retry /
      // decompose 統合復帰 / quarantine 復帰), and the transcript store names each
      // session's transcript/stderr file `<taskId>.<this id>.stream.jsonl` /
      // `.stderr.log`, so this is what lets a reader of worker_exited
      // reconstruct which file belongs to it.
      worker_spawned_event_id: number;
      // ADR 0201: whether the board read the root's output to the end (the
      // child's `close`). false means it did not arrive within the reclaim
      // timeout after the root's exit, so this record holds only what had
      // been read by then.
      output_closed: boolean;
      // ADR 0315 決定2: the board did not observe this exit — the next boot's
      // recovery closed a session the previous board left open. Written only
      // by that recovery; absent means the board observed the exit. exit_code
      // and signal are then unknown (null) and so is the duration: this
      // record's time is the recovering boot's, not the session's end. The
      // stream-derived fields (usage, model_swaps, refusals, reported_error, last_message) are filled
      // when the transcript has them (ADR 0316 決定2), and `stream_read` marks a transcript that could not be read.
      exit_observed?: false;
      // ADR 0432 決定1: the recovery could not read this session's transcript (missing or unreadable), so the
      // stream-derived fields hold no observation — `[]` / null here are not "none happened". Written only by
      // that recovery, for either Harness; absent means the board read the stream. An empty or truncated
      // transcript was read: what it holds is the session's record. A transcript the board cut at its limit (ADR 0477
      // 決定3) counts as unread: what it lacks may be past the cut.
      stream_read?: false;
      /** ADR 0487 決定4・5: root のモデルの応答を観測したか。欄の無い古い行と読めなかった復旧では不明。
       *  ADR 0201 決定2: live で `output_closed: false` なら、観測は読み取れた範囲だけを表す。 */
      turn_ran?: boolean;
      /** ADR 0215 決定3: stream で観測した差し替え、出た順。`scope: "local"` も載る。常に置き、無ければ `[]`。
       *  消費の報告と独立に worker_exited の直下に残す(ADR 0317 決定1)。 */
      model_swaps: ModelSwap[];
      /** ADR 0215 決定3 / ADR 0416 決定1・2: root の拒否の分類、出た順。同じ model で続いた1段目の拒否は CLI の通知の行から
       *  読み、通知1行が分類 null の1件。差し替え先が無いまま終わった拒否は CLI が合成する assistant 行の
       *  `stop_details.category`(無ければ null)で、`message.id` ごとに1つ —— この行は固定版 binary の読みで未観測(#1614)。
       *  subagent の拒否は数えない。常に置き、無ければ `[]`。 */
      refusals: (string | null)[];
      /** ADR 0490 決定3: 許可リストの拒否(model 自身の断り `refusals` とは別)。stream の読み手が出し、欄の無い古い行は床が無いと読む。 */
      allowlist_refusals?: AllowlistRefusals;
      usage: TokenUsage & {
        /** ADR 0094 決定2: the CLI result line's per-model `modelUsage` carried
         *  as observed, keyed by the model id the CLI reports for that entry.
         *  The map as a whole is whole-session on Claude (ADR 0297 決定1),
         *  but an entry is per model id, not per thread: a subagent on the
         *  main model is summed into the main model's entry, and one on
         *  another model gets that model's entry (issue #2427, measured).
         *  This is raw observation, not attribution. Optional and omitted
         *  (never null) when the result line carries no readable breakdown
         *  at all — a session with no models here says nothing about
         *  whether one ran, only that this field could not be filled in;
         *  same fail-closed, all-or-nothing posture as `isStreamResultEvent`. */
        models?: Record<string, TokenUsage>;
      } | null;
    }
  // issue #127: Node's spawn() itself failing (ENOENT/EACCES/PATH misconfig —
  // the child never comes into being, only an "error" event fires, never
  // "exit") — a different failure class from worker_exited, not a variant of
  // it. worker_exited(exit_code: null, signal: null) was considered and
  // rejected: a session that never had a process (ADR 0118 決定1) has no exit
  // — reusing worker_exited would fabricate the fact of an exit that did not
  // happen.
  // Node's real exits always carry a non-null code or signal, so (null, null)
  // is otherwise an impossible pair; smuggling meaning into an impossible
  // value makes the reader reverse-engineer what the pair "really" means.
  // stderr_tail also carries no evidence here (spawn failure writes nothing
  // to stderr), so the reuse would have bought nothing but a false pair.
  //
  // No `usage` field (unlike worker_exited): making it nullable would read as
  // "usage unknown" and collide with the null-usage case worker_exited
  // already has for a killed-but-real session — the field's *absence* is what
  // says "cost accounting does not apply here" rather than "cost was not
  // recorded".
  //
  // ADR 0118 決定5: a synchronous throw from `worker.start` writes this event
  // too (error_code: null, message = the caught exception), from the
  // scheduler — the observation point. Whether or not a worker_spawned pair is
  // open, the worker never ran and the failure question is answered away; this
  // event is what keeps the fact on the timeline. No reader pairs it, so an
  // unpaired spawn_failed breaks nothing.
  | { kind: "spawn_failed"; error_code: string | null; message: string }
  // ADR 0149 決定4: 走ってから transcript(stream / stderr のどちらか)が書けなくなった
  // 観測。question に答えた後もこの session の transcript が途中で切れている事実を残す。
  | {
      kind: "transcript_failed";
      error_code: string | null;
      message: string;
      file: "stream" | "stderr";
      worker_spawned_event_id: number;
    }
  // ADR 0111 決定4 / issue #547: 配分評価 —— review の verdict が確定した後、盤面が
  // Board call に問うた「この結果に対する実行設定は適切だったか」。**判断種別**の
  // 注釈であり、観測(worker_exited.usage / Precedent の行動列)とはこの kind で
  // 区別される。task_id は被レビュー task、`worker_spawned_event_id` は review の完了より前の
  // 最新 session(episode の同一性キー)。判断が返ったときだけ書く —— 撃てなかった・session の無い
  // task には何も書かず、撃って失敗したら `allocation_review_failed` だけを残す(ADR 0172 決定2)。
  // `judge` は Board call 自身の実行設定(ADR 0150 決定8)。
  | {
      kind: "allocation_reviewed";
      review_task_id: string;
      worker_spawned_event_id: number;
      judge: Pick<ExecutionSettingRow, "provider" | "model" | "effort">;
      allocation: Allocation;
      cause: Cause;
      evidence: string;
    }
  // ADR 0172 決定2: 配分評価の Board call が撃って失敗した(被レビュー task に帰属)。`review_completed_event_id` は
  // review の `task_completed` —— 撃ち直しの回数と間隔はこれで数える(ADR 0164 決定4・5)。
  | { kind: "allocation_review_failed"; review_completed_event_id: number; review_task_id: string; reviewed_task_id: string; reason: string }
  // ADR 0115 / issue #574: 帰責 —— 異議を修理へ渡す時、盤面が Board call に
  // 問うた「この異議は誰の落ち度か」。配分評価と同じく**判断種別**の注釈で、観測
  // (objection_raised)とはこの kind で区別され、決定 log には現れない。task_id は
  // 異議されたタスク、`entry_id` は異議されたエントリ、`objection_event_ids` は出所の
  // 異議 event(すべての注釈が記録に遡れる)で、先頭がその異議群の名前(ADR 0170)。同じ異議群への2回目は新しい
  // event を追記し後が有効 —— `round` がそれを言う(`initial` = 渡す時、`after_rca` = その
  // 異議群を覆う RCA 子が決着した後に findings を証拠に `uncertain` を問い直した回、#575 / ADR 0171)。entry を1つの値で読む読み手は
  // 最後の異議群の判定を読む(`currentAttributions`)。
  // どちらの回も判断が返ったときだけ書く —— 撃てなかった entry には何も書かず、撃って失敗したら
  // `objection_attribution_failed` だけを残す(ADR 0164 決定3 / ADR 0168 決定2)。初回の帰責が無い entry は
  // `uncertain` と同じく RCA を要し、第2回の対象になる(ADR 0168 決定3)。
  | {
      kind: "objection_attributed";
      entry_id: number;
      objection_event_ids: number[];
      cause: Cause;
      evidence: string;
      /** cause `memory` のとき名指された誤った entry の id(読んだ集合の内側、ADR 0166 決定3)。他の cause は null。 */
      wrong_memory_entries: number[] | null;
      rejected_judgment?: RejectedJudgment;
      round: "initial" | "after_rca";
      /** 初回だけ: 判定が読んだ作業記録の最後の行の id(#1572)。判定の入力を組んだ後、渡すまでに異議された
       *  task へ entry が書かれたときだけ持つ —— 無ければこの event の id より前が当時の作業記録(#1572 より前の記録も同じ)。 */
      decision_log_through?: number;
    }
  // ADR 0110 決定5 / issue #545: 人間が settings タブ / 管理MCP から実行設定(表の
  // 行・Provider 順位・優先順位の既定)を変えた操作イベント。
  // `origin` がどの手から入ったか(webui / mcp)を機械記録する(GLOSSARY.md「管理MCP」)。
  // question_id = 提案 question への approve の適用(ADR 0151: meta-review の材料にも「人間が変えた行」にも数えない)。
  // tier_id = 種を置いた行の追加(`seed`)だけ: 足した行の段の id(ADR 0273 決定7)。agent の既定ティアは段を id だけで持つ(null は解除、ADR 0410 決定3)。
  | ({ kind: "execution_settings_changed"; question_id?: string } & (
      | Exclude<ExecutionSettingsChange, { setting: "row" | "agent_tier" }>
      | (Extract<ExecutionSettingsChange, { setting: "row" }> & { tier_id?: TierId })
      | { setting: "agent_tier"; agent: string; tier_id: TierId | null }
    ))
  // ADR 0083 / spec #586 A: Memory の正本。エントリ表(memory_entries)は同じ
  // transaction で維持する投影で、この3つの再生で任意 watermark の approved 集合に
  // 戻せる。決定 log には現れない。
  // created の event id がそのままエントリの id(Knowledge は版も)。
  // question_id = 提案 question の修正値つき approve が作ったエントリの印(ADR 0151 決定3)。
  // 移動の複製(ADR 0162 決定5)と復元の複製(ADR 0163)だけが activity(写した者 —— 書き手は entry.author のまま旧から継ぐ)を持ち、
  // 移動の複製は approved なら version(旧から継いだ版)を、復元の複製は restored_from(復元元の id、版は継がない)を持つ。
  // supersedes = AI の candidate が承認を待って置き換える旧エントリ(ADR 0449 決定7)。承認までは無効化しない
  | { kind: "memory_entry_created"; entry: MemoryEntryFields; question_id?: string; activity?: MemoryEntryFields["author"]["activity"]; version?: number; restored_from?: number; supersedes?: number[] }
  // question_id / activity = 誰の産物かの印で、meta-review の材料判定が読む(ADR 0151 決定3)。回答が刻んだ無効化は question_id、
  // 書き込み・移動の一部として刻んだ無効化は書き手・移した者の activity(人間も持つ)。人間の直接の無効化はどちらも持たない。
  | { kind: "memory_entry_invalidated"; entry_id: number; reason: InvalidationReason; successor_id: number | null; question_id?: string; activity?: MemoryEntryFields["author"]["activity"] }
  // ADR 0120 決定3・4 / issue #620: 提案 question の approve で candidate が approved になった(版 = この event の id)。
  // replaced = pin した置換対象の id と版(後続の superseded 無効化が同じ transaction で続く)。
  | { kind: "memory_entry_approved"; entry_id: number; question_id: string; replaced: MemoryProposal["replaces"] }
  // ADR 0120 決定4 / issue #620: pin に含まれる entry が無効化され、盤面が提案 question を観測で決着させた
  // (決着させた question に帰属)。observed_event_id = その memory_entry_invalidated の id。
  | { kind: "memory_proposal_stale"; question_id: string; entry_id: number; observed_event_id: number }
  // ADR 0150 決定1 / issue #918: pin した表の行が変わった / 消えた(changed = 崩れた欄、null = 行の削除)ので、盤面が routing の
  // 提案 question を観測で決着させた(決着させた question に帰属)。observed_event_id = その execution_settings_changed の id。
  // agent の段の提案(ADR 0410 決定4)は、承認時 / due 判定時に agent が registry から消えていれば changed null で決着させる —— registry の
  // 変更は盤面の event ではないので、そのとき observed_event_id は null。
  | {
      kind: "routing_proposal_stale";
      question_id: string;
      proposal_kind: "routing";
      changed: ReturnType<typeof routingPinChanges>;
      observed_event_id: number | null;
    }
  // spec #586 D: worker の pull 1回(task 帰属)。返した id と snapshot watermark、search は
  // ヒットごとの落ちた理由(`hits`、null = 返した)、read は求めた id のうち本文を返さなかった無効化済みの理由と見える後継
  // (ADR 0167 決定4。returned_ids はたどった先の id)。event id は tool 結果に載り、Precedent の
  // memory マーカーになる。続き(next)の呼び出しも1回の pull で、input は最初の呼び出しの引数、returned_ids はその応答で
  // 返した id だけ(ADR 0195)。
  | {
      kind: "memory_pulled";
      verb: "browse_memory" | "search_memory" | "search_memory_entries" | "read_memory" | "read_memory_entries" | "list_memory_candidates" | "list_memory_entries" | "list_memory_proposals" | "list_precedents" | "list_memory_branches";
      input: {
        prefix?: string;
        path?: string;
        query?: string;
        like?: number;
        ids?: number[];
        scope?: string | null;
        kind?: MemoryEntryFields["kind"];
        state?: MemoryEntryFields["state"] | "invalidated";
        include_invalidated?: boolean;
        since_watermark?: number;
      };
      returned_ids: number[];
      watermark: number;
      hits?: Array<{ id: number; dropped: MemoryDropReason | null }>;
      dropped?: Array<{ id: number; reason: InvalidationReason; successor: number | null }>;
    }
  // ADR 0252 決定2・3 / issue #632: AI が直接適用した記憶の書き込み1回(verb の呼び出し1回、書き手の task 帰属)。決定ログの1行で、
  // line は盤面が同じ transaction の店の event から組む。created / invalidated はその呼び出しが作った・無効化したエントリの id
  // (作成の event id = エントリの id)。event id は tool 結果に載り、Precedent の memory_write マーカーになる。
  | { kind: "memory_written"; line: string; created: number[]; invalidated: number[] }
  // ADR 0280 決定1: RCA の propose_from_material 1回(呼んだ RCA の task 帰属)。material_id は材料の異議されたエントリ(材料が停止なら停止 event、ADR 0310 決定4)、memory_event_id は
  // 書いた記憶の店の event(= 記憶の id)。判断ログの行ではない(memory_pulled と同じ側)—— complete_rca が所見の行為をここから読む
  | { kind: "proposed_from_material"; material_id: number; memory_event_id: number }
  // spec #586 G: エントリ表と FTS を events から作り直した。
  // 刻んだ索引の版を持つ。
  | { kind: "memory_index_rebuilt"; tokenizer: string; preprocess_version: string }
  // spec #586 C: 人間が settings タブ / 管理MCP から memory 設定を変えた。
  | { kind: "memory_settings_changed"; injection_token_cap: number }
  // issue #924: 人間が settings タブ / 管理MCP から周期 meta-review の設定を変えた。
  | { kind: "meta_review_settings_changed"; period_days: number }
  // ADR 0550 決定1: 人間面の API から変わった盤面の設定の、変更後の値。実効値が変わらなければ書かない。盤面の token で叩いた AI も人間名義になる。
  // quiet_hours_changed は、Quiet hours とタイムゾーン(ブラウザが自動で報告する、ADR 0022)のどちらが変わっても3つとも運ぶ。
  | { kind: "pause_changed"; paused: boolean }
  | ({ kind: "pace_offset_changed" } & ProviderPaceOffset)
  | ({ kind: "human_share_changed" } & HumanShare)
  | ({ kind: "quiet_hours_changed" } & QuietHoursConfig)
  | { kind: "display_language_changed"; language: string }
  // ADR 0552 決定5: null は「作らない」。その間に終わった session の文は後からも作らず(spec #5662「発言の文」)、どれがそうかはこの記録から引く(`conversationTextsOffAt`)
  | { kind: "conversation_text_setting_changed"; setting: ConversationTextSetting | null }
  // ADR 0550 決定2: Spend-down の行を書き換えた4つの出来事 —— 有効化(押し直しも)・窓への結び付け・解除・失効。resets_at は結んだ窓の reset で、
  // 未確定なら null。observed_resets_at は、結んだ窓と違うと分かった窓の reset。bound と expired の event の時刻は、盤面が観測で気づいた時刻である ——
  // 線が戻った時刻ではない(それは expired の resets_at)。使用量は候補があるときしか読まないので、何時間もずれうる
  | ({ kind: "spend_down_changed"; provider: Provider; window: string } & (
      | { change: "armed" | "cleared"; resets_at: string | null }
      | { change: "bound"; resets_at: string }
      | { change: "expired"; resets_at: string; observed_resets_at: string }
    ))
  // spec #586 C: spawn 時の注入(task 帰属、worker_spawned の直後)。注入した entry(定義を含む)の
  // id と版、組んだ時点の watermark、計数したトークン数と計数器、出した INDEX の深さ・木の全深さ・
  // 落とした関連 leaf の件数(#600 D。再生できない event なので消費者の着地を待たずに持つ)。
  // 注入ゼロでも entries 空で残す。`query` は関連 leaf を何で引いたか(ADR 0175 決定5): 英語の view で引いた
  // ならその文面、訳す対象だが訳せなかったなら理由(throttled = 撃たなかった / failed = 撃って失敗)。対象外なら欄なし。
  | {
      kind: "memory_injected";
      worker_spawned_event_id: number;
      watermark: number;
      // version は届いた candidate では null(未承認、ADR 0449)
      entries: Array<{ id: number; version: number | null }>;
      tokens: number;
      index_depth: number;
      index_max_depth: number;
      omitted: number;
      tokenizer: string;
      tokenizer_version: string;
      query?: { view: string } | { reason: "throttled" } | { reason: "failed"; message: string };
    }
  // ADR 0180 決定2・追記 #1239: meta-review の spawn に材料の節を入れた(task 帰属、memory_injected の直後)。主題、窓の両端の
  // watermark、計数したトークン数と計数器、部分ごとに載せた id —— memory は店の変更と candidate がエントリ、異議つき判断が
  // decision の event、停止の帰責が行の判定の event(stop_attributed_event_ids —— seen に数えない、ADR 0312 決定7)、提案が question、
  // 枝の一覧が Definition。異議つき判断と提案の部分は、同じ行で list_precedents /
  // list_memory_proposals が返すエントリの id も持つ(precedent_memory_entry_ids / proposal_memory_entry_ids —— Precedent の seen に
  // 数える、issue #1230)。memory の items は注入した Items to judge(verb の鍵の列 —— 完了の verb が項目の全体として読む、
  // ADR 0278 追記4。エントリの項目の id も seen に数える、issue #2307)。routing は乖離した shadow 行(learner_shadow の id)と窓の中の
  // 全 shadow 行の数とそのうち候補が2行以上あった行の数(ADR 0181 決定5)、数えた allocation_reviewed(allocation_review_event_ids)、部分のセルが載せた初観測と種の event(cell_event_ids)と窓で閉じた本番 session の数(closed_sessions、ADR 0319 決定3)、人間が変えた行(row_change_event_ids —— execution_settings_changed)、
  // 異議つき判断(memory と同じ2つの欄、ADR 0279 決定6)、停止の帰責(stop_attributed_event_ids —— memory と同じ、ADR 0312 決定3)、提案の question、注入した Items to judge(memory の items と同じ役)。表と設定は id を持たない。
  // 鍵の規則(ADR 0311 決定4): 配列の鍵は持っている id の物を名指す。部分の名前がそれを名指していれば、そのまま
  | (MetaReviewMaterialCommon & { subject: "memory"; changed_memory_entry_ids: number[]; candidates: number[]; precedents: number[]; precedent_memory_entry_ids: number[]; stop_attributed_event_ids: number[]; proposals: string[]; proposal_memory_entry_ids: number[]; branch_definition_ids: number[]; items: MemoryJudgmentItem[] })
  | (MetaReviewMaterialCommon & { subject: "routing"; shadow: number[]; shadow_rows: number; shadow_rows_multi_candidate: number; allocation_review_event_ids: number[]; cell_event_ids: number[]; closed_sessions: number; row_change_event_ids: number[]; precedents: number[]; precedent_memory_entry_ids: number[]; stop_attributed_event_ids: number[]; proposals: string[]; items: RoutingJudgmentItem[] })
  // ADR 0120 決定2 / issue #618: 盤面が主題の meta-review を登録した(登録した task に帰属)。
  // material_watermark = 登録時の events の最大 id —— 次の周期の材料はこれより後の event。
  | { kind: "meta_review_registered"; subject: "memory" | "routing"; material_watermark: number }
  // spec #615 A / issue #617: Board call の Behavior candidate 起草が撃って失敗した(異議されたタスクに帰属)。
  // 撃てなかった回は書かない(ADR 0164 決定3)。`attribution_event_id` は起草の出所になるはずだった帰責 ——
  // 撃ち直しの回数と間隔はこれで数える。店の event ではなく rebuild は再生しない。
  // 停止の帰責が出所の起草(ADR 0310 決定4)は異議された行を持たないので、`log_entry_id`(異議された判断ログの行、ADR 0311 決定3)の代わりに止められた停止 event の id(`stop_event_id`)を持つ。
  | ({ kind: "memory_draft_failed"; round: AttributionRound; attribution_event_id: number; reason: string } & ({ log_entry_id: number } | { stop_event_id: number }))
  // ADR 0164 決定3 / ADR 0168 決定2: 帰責の Board call が撃って失敗した(異議されたタスクに帰属)。
  // 判断ではないので `objection_attributed` には書かない。`objection_event_id` は異議群の名前(最初の異議 event の id、
  // ADR 0170 決定4)。撃ち直すのは第2回だけで、その回数と間隔は異議群ごとに `round = after_rca` のこれで数える ——
  // 初回(`initial`)は撃ち直さない。
  | { kind: "objection_attribution_failed"; entry_id: number; objection_event_id: number; round: "initial" | "after_rca"; reason: string }
  // ADR 0310 決定1・3: 停止の帰責 —— 理由が解けて session が閉じた人間の停止1つに、盤面が Board call に問うた「この停止は誰の落ち度か」。
  // 止められた task に帰属し、`stop_event_id` が鍵(同じ task の別の停止は別の帰責)。行は名指さない。`wrong_memory_entries` と `rejected_judgment` は objection_attributed と同じ。
  // `round` は objection_attributed と同じ: 初回(`initial`)が `uncertain` なら、停止を材料にした RCA の決着後に第2回(`after_rca`)を同じ停止に書き、
  // 同じ停止では後の判定が有効(ADR 0310 決定4)。
  | { kind: "stop_attributed"; stop_event_id: number; cause: Cause; evidence: string; wrong_memory_entries: number[] | null; rejected_judgment?: RejectedJudgment; round: AttributionRound }
  // ADR 0310 決定3: 停止の帰責の Board call が撃って失敗した(撃てなかった回は書かない、ADR 0164 決定3)。撃ち直しは停止 event の id で数える。
  | { kind: "stop_attribution_failed"; stop_event_id: number; reason: string }
  // ADR 0164 決定5 / issue #1066: 撃ち直しを打ち切った起草(target = 帰責 event の id)/ 第2回の帰責(target = 異議群の最初の異議 event の id)/
  // 配分評価(target = review の task_completed event の id、ADR 0172 決定3)/ 停止の帰責(target = 停止 event の id、ADR 0310 決定3)への人間の Retry(以後の失敗を数え直す)と
  // Dismiss(二度と撃たない)。失敗 event と同じタスクに帰属。
  | { kind: "refire_retried" | "refire_dismissed"; refire: "draft" | "second_round" | "allocation" | "stop_attribution"; target: number }
  // ADR 0195 決定5 / issue #1388: 出口の床が応答予算を超えた成功の応答を切った(盤面スコープ)。読み口の欠陥の記録 ——
  // bytes = 切る前の CallToolResult を丸ごとシリアライズしたバイト数(ADR 0195 追記1)。worker の面では session の task id を載せる。
  | { kind: "response_truncated"; surface: "management" | "worker"; verb: string; bytes: number; budget: number; task_id?: string }
  // ADR 0476 決定1・5: 盤面が起動時に1回書く盤面の版(盤面スコープ)。読み手は不具合を追う人間だけ —— push・決定ログ・judge の入力に載せない
  | ({ kind: "board_started"; node: string } & BoardRevision);

export type EventKind = EventPayload["kind"];

/** 床(`AllowlistRefusalSummary` の鍵)ごとの許可リストの拒否。ADR 0490 決定3: 配列は観測した(空なら
 *  拒否は無かった)、null はこの session では観測していない(提供元に証拠が無いか、結果の行が無い)、鍵が無いのはその session にその床が無い。
 *  subject は拒まれた操作の文で、記録では切り詰めない —— 縮めるのは表示だけ。`count` の無いものは1回。`board_sandbox_cut` は、拒まれた通信先が
 *  多すぎて一部を記録しなかった。 */
export type AllowlistRefusals = { [floor in keyof AllowlistRefusalSummary]?: { subject: string; count?: number }[] | null } & { board_sandbox_cut?: true };

/** ADR 0316 決定1: live と復旧で共有する stream の観測器が作る欄。 */
export type WorkerStreamExitFields = Required<Pick<
  Extract<EventPayload, { kind: "worker_exited" }>,
  "usage" | "reported_error" | "last_message" | "model_swaps" | "refusals" | "turn_ran" | "allowlist_refusals"
>>;

/** Interview の採点の値(ADR 0181 決定4)。採点の verb の schema と学習器が同じこの1本を読む。 */
export const INTERVIEW_VERDICTS = ["accepted", "rejected"] as const;
export type InterviewVerdict = (typeof INTERVIEW_VERDICTS)[number];

/** レビューの受理の値(ADR 0551 決定6): 直すものが無い・直した・修理が完了しなかった。盤面が答えと修理子から導く。 */
export type ReviewOutcome = "nothing_to_repair" | "repaired" | "repair_not_completed";

/** 完了の verb が運ぶ判断の型つきの欄(ADR 0278 決定4)。memory meta-review の対象はエントリ(id)か枝((path, scope)、ADR 0282 決定2)、値は left_as_is で、reason は任意。routing meta-review の
 *  対象は行((provider, model, effort))・agent(名前)・段(id)・学習器で、値は no_change、reason は任意(ADR 0278 追記5)。RCA の対象は
 *  所見(material)で、行為(書いた記憶・子)を列挙し、行為が無いときだけ値 no_act を持つ(ADR 0280 決定3)。 */
export type Judgment =
  | ({ kind: "memory"; value: "left_as_is"; reason?: string } & MemoryJudgmentItem)
  | ({ kind: "routing"; value: "no_change"; reason?: string } & RoutingObject)
  | {
      kind: "rca";
      material: number[];
      root_cause: string;
      memories: Array<{ id: number; kind: MemoryEntryFields["kind"] }>;
      repairs: Array<{ id: string; status: TaskStatus }>;
      no_act?: true;
    };

/** Interview の監査の判定(ADR 0273 決定3・4): 受理 / 却下と findings。監査の verb・event・root の history が同じこの形を持つ。 */
/** 読み専用の checkout(ADR 0361 決定1): 読む面接室の名前(root id)と、盤面がその session に作った checkout の在り処。 */
export type ReadCheckout = { name: string; path: string };

/** task の checkout が持つ差分の始点の ref(ADR 0457 決定3)—— branch の名前空間の外に置き、worker がその上に commit しない。 */
export const TASK_DIFF_START_REF = "refs/board/diff-start";

/** task の checkout が持つ、pickup の時点の保護ブランチの先端の ref(ADR 0560 決定1)—— session の間は動かさない。 */
export const PROTECTED_BRANCH_REF = "refs/board/protected";

/** checkout が差分を読む task(ADR 0457 決定1〜4): `start` は始点の commit。始点が無ければ理由 —— 読む task がブランチを持たない(`no_branch`)、
 *  fork 元と履歴を共有しない(`no_shared_history`)、修理子が完了せずに決着した(`repair_not_completed`、`task` は修理子)。`repair_tip` は見届けの
 *  checkout が立つ修理子の tip —— 解放はこれを `task/<review>` へ運ばない。 */
export type TaskDiffRecord = { task: string; repair_tip?: string } & ({ start: string; merge?: true } | { none: "no_branch" | "no_shared_history" | "repair_not_completed" });

/** 解き手の印(ADR 0482 決定2 / ADR 0492 決定2・3): 受ける書く先のブランチ(`task/<id>`)と、そこへ merge する相手側の ref。根の昇格の追いつきでは
 *  相手側は保護ブランチ、merge back では運ばれる側のブランチ。 */
export type ResolverMark = { target: string; counterpart: string };

/** ADR 0482 決定4・5: 盤面が読んだ PR の外の変化 —— head が盤面の最後に push した値から外で動いた・PR が外で merge・close された。解き手の cancel と
 *  作業台の question の観測の閉じがそれぞれ記録する。 */
export type PrOutsideChange = "pr_head_moved" | "pr_merge_observed" | "pr_close_observed";

/** ADR 0504 決定1: conflict の受け手と、それを名指す question が受ける (書く先 `target`, 運ばれる側 `carried`) —— 書く先は `task/<id>`、運ばれる側は
 *  保護ブランチの ref(根の追いつき)か運ばれる側のタスクブランチ(解き手の印では `refs/heads/task/<id>`、question では `task/<id>`)。 */
export type ConflictPair = { target: string; carried: string };

/** ADR 0504 決定2: 収束が (書く先, 運ばれる側) をもう届いていない内容として導かなくなった理由。
 *  - `carried_in_target`: 運ばれる側はもう書く先に入っている(ADR 0504 決定5 の clean な merge の場合)
 *  - `landing_ended`: 帰り先の判定が着地を終えた記録(`task` が持つ —— 書く先の持ち主か祖先)を読み、帰り先が書く先でなくなった。根の追いつきでは根の記録
 *  - `content_compared`: 着地を終えた記録の無い祖先を、帰り先の判定が内容比較で着地済みと読んだ(ADR 0500 決定5 —— 記録を書く前の窓、閉じた PR・断念した根)
 *  - `no_return`: 帰り先が無い(ADR 0380 決定3)
 *  - `side_lost`: 運ばれる側の内容が諦められたか、ブランチが名前の場所に無い
 *  - `owner_cancelled`: 書く先の持ち主が cancel された */
export type PairRetired =
  | { reason: "carried_in_target" | "content_compared" | "no_return" | "side_lost" | "owner_cancelled" }
  | { reason: "landing_ended"; task: string };

/** 盤面の名義の解き手の cancel の理由 —— 倒れ(`resolverFellSql`)に数えない。
 *  - `resolver_merged_cleanly`: pickup の時点で書く先と相手側の merge が clean だった —— 盤面がその merge で書く先を進めた(ADR 0482 決定4・6)
 *  - `resolver_observed`: 解き手の立った conflict を人間が外で扱ったと観測した —— PR の head が外で動いた・PR が外で merge か close された(ADR 0482 決定4)
 *  - `resolver_owner_reassigned`: 書く先の持ち主(その id)が人間担当に付け替えられた —— 次の収束が作業台と question を立てる(ADR 0492 決定7)
 *  - `resolver_owner_fell`: 書く先の持ち主(その id)が cancel の範囲に入り、一緒に倒れた(ADR 0492 決定8)
 *  - `resolver_retired`: 収束が解き手の (書く先, 運ばれる側) をもう導かない(ADR 0504 決定2) */
export type ResolverBoardCancel =
  | { resolver_merged_cleanly: string }
  | { resolver_observed: PrOutsideChange }
  | { resolver_owner_reassigned: string }
  | { resolver_owner_fell: string }
  | { resolver_retired: PairRetired };

/** `ResolverBoardCancel` の理由の鍵 —— 種類を足してここを足さないと typecheck が落ちる。 */
const RESOLVER_BOARD_CANCEL_KEYS = Object.keys({
  resolver_merged_cleanly: true,
  resolver_observed: true,
  resolver_owner_reassigned: true,
  resolver_owner_fell: true,
  resolver_retired: true,
} satisfies Record<ResolverBoardCancel extends infer U ? (U extends unknown ? keyof U : never) : never, true>);

/** cancel の記録が盤面の名義の解き手の cancel(`ResolverBoardCancel`)か。 */
export const isResolverBoardCancel = (payload: object): payload is ResolverBoardCancel => RESOLVER_BOARD_CANCEL_KEYS.some((key) => key in payload);

/** 解き手の pickup が記録した書く先と相手側の値(ADR 0482 決定6)。 */
export type ResolverValues = { target: string; counterpart: string };

/** 解き手の checkout で相手側の値を置く ref —— 盤面が始める merge はこの名前を merge する(conflict の印のラベルもこの名前)。 */
export const RESOLVER_COUNTERPART_REF = "refs/board/counterpart";
/** 解き手の merge の ours の側の印のラベル —— checkout で盤面が打つ `git merge` が書く名前で、差分の始点の merge-tree も同じ名前の ref を置いて揃える。 */
export const RESOLVER_OURS_LABEL = "HEAD";

export interface AuditVerdict {
  verdict: InterviewVerdict;
  findings: string;
}

/** 取り込みの入口(ADR 0371 決定2 / spec #3273 の識別子)。入口ごとに自分の値を書く。 */
export type IntakeEntry = "containment_quarantine" | "promotion_retry" | "landing_merge" | "intake_question" | "take_in_work" | "complete_task" | "merge_back_workbench";

/** 取り置きの ref 1つ(ADR 0481 決定4): 名前、値、何を取り置いたか(起点の名前か WIP)。ADR 0506 決定3・4: 名前と盤面が書いた本文から言えない ref は
 *  holds を持たない。`worktree_paths` はその tree の checkout 内の位置。無い欄は通常の本体か旧い記録、null は再実行で位置が確かめられなかった
 *  もの(ADR 0506 決定5: 自分の段が書いていない ref を含む)。入れ子の worktree の項目の tree は checkout からの相対の path を持ち、欄はその path が
 *  属する worktree を名指す(#4693)。隠れた `.gitignore` の検査は読まない(ADR 0511 決定2)。 */
export type KeptRef = { ref: string; sha: string; holds?: string; worktree_paths?: string[] | null };

export const keptWorkRefPrefix = (taskId: string) => `refs/board/kept/${taskId}/`;

/** ADR 0494 決定3: pickup の取り置きのうち、入れ子の worktree の項目の ref —— 起点と WIP の番号の名前と被らない。 */
export const keptNestedWorktreeRef = (taskId: string, pickup: number) => `${keptWorkRefPrefix(taskId)}${pickup}/nested`;

/** ADR 0485 決定1: pickup の worktree だけの取り置きの ref —— 起点・WIP の番号と入れ子の worktree の名前と被らない。 */
export const keptWorktreeRef = (taskId: string, pickup: number) => `${keptWorkRefPrefix(taskId)}${pickup}/worktree`;

/** ADR 0494 決定3: pickup の worktree だけの取り置きのうち、入れ子の worktree の項目の ref —— 1段目が止まった後に書いても1段目のどの名前とも被らない。 */
export const keptWorktreeNestedRef = (taskId: string, pickup: number) => `${keptWorkRefPrefix(taskId)}${pickup}/worktree-nested`;

/** ADR 0506 決定1: pickup の取り置きの ref の種類 —— 1段目(門の無い解放の取り置き)は番号付きの起点・WIP と入れ子の worktree の項目、2段目
 *  (worktree だけの取り置き)は worktree と入れ子の worktree の項目。 */
export type KeptRefKind = "numbered" | "nested" | "worktree" | "worktree_nested";

/** pickup の prefix の下の ref の名前からその種類を言う —— 盤面の名前に当たらなければ番号付き(本文を読まず名札も持たない側に倒す)。 */
export function keptRefKind(taskId: string, pickup: number, ref: string): KeptRefKind {
  switch (ref) {
    case keptNestedWorktreeRef(taskId, pickup):
      return "nested";
    case keptWorktreeRef(taskId, pickup):
      return "worktree";
    case keptWorktreeNestedRef(taskId, pickup):
      return "worktree_nested";
    default:
      return "numbered";
  }
}

/** 種類の ref を書く段。 */
export const keptRefStage = (kind: KeptRefKind): "first" | "second" => (kind === "worktree" || kind === "worktree_nested" ? "second" : "first");

/** 盤面が checkout を持つことになった出口(ADR 0485 決定1)。 */
export type HeldExit = "unreadable" | "uncarryable" | "branch_lost" | "earlier_version";

/** worktree だけの取り置きが落ちた原因(ADR 0485 決定2)。 */
export type HeldCause = "time_limit" | "untreeable" | "strict_check" | "over_limit" | "host" | "no_return";

/** 取り置きが読まなかった linked worktree(ADR 0481 決定4): 名前と、`.git/worktrees/<name>/gitdir` を解いた指し先(読めない・空なら null)。 */
export type UnreadWorktree = { name: string; gitdir: string | null };

/** `restore the baseline` が外した値1つ —— keep-around の ref の名前は `refs/keep-around/<sha>`(ADR 0373 決定4)。 */
export type KeptValue = { ref: string; sha: string };

/** 盤面が名前の場所の ref を書いた理由(ADR 0478 決定4、書いた手が渡す閉じた語彙)。`unknown` は落ちた盤面の2値行を後の比較が
 *  畳んだもの —— 書いた手を知らない。 */
export type RefWriteReason =
  | "protected_copy_fetch"
  | "protected_branch_follow"
  | "resting_position"
  | "completion_gate"
  | "conflict_handoff"
  | "release"
  | "merge_back"
  | "catch_up"
  | "landing_merge"
  | "take_in"
  | "instruction_revert"
  | "task_branch_create"
  | "baseline_restore"
  | "interview_room_copy"
  | "head_repo_push"
  | "head_repo_send"
  | "landed_tip_keep"
  | "publish"
  | "unknown";

/** 盤面の ref の書き込みの記録(ADR 0478 決定2・3)。`old` と `new` は基準の行と同じ綴り(HEAD は指し先、空文字は ref が無い)で、`new` は
 *  書いた後に読み返した値。`workspace` は名前の場所の名前(面接室は root の id)。 */
type RefWrite = { workspace: string; ref: string; old: string; new: string; reason: RefWriteReason };

/** 盤面スコープの kind —— task を持たず、task_id を NULL で書く(issue #545 / #590 / #927)。
 *  一覧はここにだけ置き、`appendEvent` の型がこの一覧と taskId の null を結ぶ。 */
const BOARD_SCOPED_KINDS = [
  "execution_settings_changed",
  "memory_entry_created",
  "memory_entry_invalidated",
  "memory_entry_approved",
  "memory_index_rebuilt",
  "memory_settings_changed",
  "meta_review_settings_changed",
  "pause_changed",
  "pace_offset_changed",
  "human_share_changed",
  "quiet_hours_changed",
  "display_language_changed",
  "conversation_text_setting_changed",
  "spend_down_changed",
  "response_truncated",
  "baseline_restored",
  "lost_refs_accepted",
  "workbench_taken_in",
  "ref_written_without_task",
  "board_started",
] as const satisfies readonly EventKind[];
type BoardScopedKind = (typeof BOARD_SCOPED_KINDS)[number];
export type BoardScopedPayload = Extract<EventPayload, { kind: BoardScopedKind }>;
/** task に帰属させて書く payload(`BOARD_SCOPED_KINDS` 以外)。 */
export type TaskScopedPayload = Exclude<EventPayload, { kind: BoardScopedKind }>;
export type EventOrigin = "webui" | "mcp" | "worker" | "board";

// ADR 0476 決定6: Node の版を記録する前の起動行には node が無い。
type StoredEventPayload = Exclude<EventPayload, { kind: "board_started" }>
  | ({ kind: "board_started"; node?: string } & BoardRevision);

export interface EventRow {
  id: number;
  /** null は盤面スコープのイベント(`BOARD_SCOPED_KINDS`)。 */
  task_id: string | null;
  actor_id: string;
  origin: EventOrigin;
  kind: EventKind;
  payload: StoredEventPayload;
  created_at: string;
}

/** ADR 0437 決定1: worker の MCP が書いた行は、名前や session の窓でなく出所で読む。 */
export const isWorkerEvent = <T extends Pick<EventRow, "origin">>(event: T): event is T & { origin: "worker" } => event.origin === "worker";

/** The single typed write function: every state change is appended through
 *  here. Returns the event id so entries can be referenced (e.g. a decomposed
 *  child pointing at the decision it rests on). */
export function appendEvent(
  db: Db,
  event: { actorId: string; origin: EventOrigin; at: Date } & (
    | { taskId: null; payload: BoardScopedPayload }
    | { taskId: string; payload: TaskScopedPayload }
  ),
): number {
  const { lastInsertRowid } = db
    .prepare(
      "INSERT INTO events (task_id, actor_id, origin, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      event.taskId,
      event.actorId,
      event.origin,
      event.payload.kind,
      JSON.stringify(event.payload),
      event.at.toISOString(),
    );
  return Number(lastInsertRowid);
}

/** The decision log is not its own entity: it is the events table narrowed to
 *  the kinds a human reads (issue #5). Kinds join this list; no table is added.
 *  satisfies は、どれも盤面スコープでない(task を持つ)ことを型で断言する(issue #927)。 */
export const HUMAN_FACING_KINDS = ["decision_logged", "completion_reported", "premise_breached", "memory_written"] as const satisfies readonly Exclude<
  EventKind,
  BoardScopedKind
>[];

export type DecisionLogEntry = Omit<EventRow, "payload" | "task_id"> & {
  task_id: string;
  payload: Extract<EventRow["payload"], { kind: (typeof HUMAN_FACING_KINDS)[number] }>;
};

/** SQL 側(taskDecisionLog)の `kind IN (...HUMAN_FACING_KINDS)` と同じ定義。kind だけを見る ——
 *  `task_id: string` への絞り込みは、human-facing kind が BOARD_SCOPED_KINDS に入らないという上の satisfies に依る。 */
export const isDecisionLogEntry = (e: EventRow | undefined): e is DecisionLogEntry =>
  HUMAN_FACING_KINDS.some((k) => k === e?.kind);

/** 異議を打てる行(ADR 0551 決定1 / ADR 0557 決定4): 判断ログの行と、作業記録の指摘・指摘への答えの1件。 */
export type ObjectableEntry = Omit<DecisionLogEntry, "payload"> & {
  payload: DecisionLogEntry["payload"] | Extract<EventRow["payload"], { kind: "finding_recorded" | "finding_answered" }>;
};

export const OBJECTABLE_KINDS = [...HUMAN_FACING_KINDS, "finding_recorded", "finding_answered"] as const satisfies readonly EventKind[];

export const isObjectableEntry = (e: EventRow | undefined): e is ObjectableEntry => OBJECTABLE_KINDS.some((k) => k === e?.kind);

/** 作業記録の読み手に届く1件: 異議を打てる行と判明。 */
export type TaskLogEntry = Omit<DecisionLogEntry, "payload"> & {
  payload: ObjectableEntry["payload"] | Extract<EventRow["payload"], { kind: "fact_recorded" }>;
};

export const taskLogEntries = (events: readonly EventRow[]): TaskLogEntry[] =>
  events.filter((e): e is TaskLogEntry => isObjectableEntry(e) || e.kind === "fact_recorded");

/** 決めた時点を、指すメモが言う記録(ADR 0551 帰結): 作業記録の決定・指摘・指摘への答え。ほかの行は undefined。 */
export const recordDatedByNotes = ({ payload }: Pick<EventRow, "payload">): DecisionRecord | FindingRecord | FindingAnswerRecord | undefined =>
  payload.kind === "finding_recorded" || payload.kind === "finding_answered" ? payload : payload.kind === "decision_logged" ? payload.decision : undefined;

/** `anchor` を決めた時点 —— session が読んだ記憶と skill は、これより前のものを数える(ADR 0551 帰結)。作業記録は session の終わりにまとめて
 *  書かれるので、決定・指摘・指摘への答えは、指すメモのうち一番遅いもので決まり、無ければ session 全体。ほかの行と停止はその event 自身。`inSession` の外の
 *  (前の session の)メモは、この session の中の時点を言わないので数えない。 */
export function decidedAt(anchor: Pick<EventRow, "id" | "payload">, events: readonly EventRow[], inSession: (e: EventRow) => boolean): number {
  const record = recordDatedByNotes(anchor);
  if (!record) return anchor.id;
  const notes = events.filter((e) => e.kind === "note_written" && record.notes?.includes(e.id) && inSession(e)).map((e) => e.id);
  return notes.length > 0 ? Math.max(...notes) : Number.POSITIVE_INFINITY;
}

/** 帰責の回(異議群の帰責・停止の帰責に共通): 初回か、RCA の決着後の第2回か。 */
export type AttributionRound = "initial" | "after_rca";

/** 門が退けた判事の答え(逐語)。帰責 event はこれを門が退けたときだけ持つ。判定の値ではなく triage が読む記録で、
 *  画面・worker・判事には渡さない(ADR 0166 の Status 追記)。 */
export interface RejectedJudgment {
  cause: Cause;
  evidence: string;
  wrong_memory_entries: number[] | null;
}

/** 帰責 event を id つきで。 */
export type Attribution = { id: number } & Extract<EventPayload, { kind: "objection_attributed" }>;

/** 異議群(ADR 0170 決定1 / ADR 0552 決定13): 1つの entry に対し、同じ1回で修理へ渡された異議の集合。名前は
 *  最初の異議 event の id(`objection_event_ids` の先頭)で、異議群の順は名前の順(打った順)。渡していない
 *  異議はまだ異議群ではない。帰責は `objection_event_ids` の先頭で自分の異議群を名指し、同じ異議群では後の event(after_rca)が
 *  有効。`attribution` が無い異議群は未帰責か帰責の対象外(ADR 0437 決定2)。 */
export interface ObjectionBundle {
  entry_id: number;
  entry: Pick<DecisionLogEntry, "origin">;
  task_id: string;
  objection_event_ids: number[];
  attribution?: Attribution;
}

/** 異議群の名前(最初の異議 event の id、ADR 0170 決定4)—— 帰責の `objection_event_ids` の先頭も同じ異議群を名指す。 */
export const bundleName = (b: { objection_event_ids: number[] }) => b.objection_event_ids[0]!;

/** 停止ごとの有効な停止の帰責(同じ停止では後の判定が有効、ADR 0310 決定4): 停止 event の id → 判定の event。 */
export const stopJudgments = (events: readonly EventRow[]) =>
  new Map(events.filter((e): e is EventRowOf<"stop_attributed"> => e.payload.kind === "stop_attributed").map((e) => [e.payload.stop_event_id, e]));

/** entry ごとの異議群を古い順に(`entryIds` を省けば全 entry)。帰責は異議群にしか書かれず、`objection_event_ids` の
 *  先頭で自分の異議群を名指す。`upTo` は event id の上限 —— その時点の異議群と帰責(材料の窓の上限、ADR 0312 決定6)。 */
export function objectionBundles(db: Db, entryIds?: number[], upTo = Number.MAX_SAFE_INTEGER): Map<number, ObjectionBundle[]> {
  const only = (column: string) => (entryIds ? `AND json_extract(${column}, '$.entry_id') IN (${entryIds.map(() => "?").join(", ")})` : "");
  const params = [upTo, ...(entryIds ?? [])];
  const byHandOver = new Map<string, ObjectionBundle>();
  // CROSS JOIN が順を固定する —— 任せると、渡した記録ごとに event の全部を読む
  for (const o of db
    .prepare(
      `SELECT o.id, o.task_id, entry.id AS entry_id, entry.origin AS entry_origin, handed.id AS hand_over_id
         FROM events handed CROSS JOIN json_each(handed.payload, '$.objection_event_ids') material CROSS JOIN events o ON o.id = material.value
         CROSS JOIN events entry ON entry.id = json_extract(o.payload, '$.entry_id')
        WHERE handed.kind = 'objections_handed_over' AND handed.id <= ? ${only("o.payload")} ORDER BY o.id`,
    )
    .all(...params) as Array<{ id: number; task_id: string; entry_id: number; entry_origin: EventOrigin; hand_over_id: number }>) {
    const key = `${o.entry_id}:${o.hand_over_id}`;
    const bundle = byHandOver.get(key);
    if (bundle) bundle.objection_event_ids.push(o.id);
    else byHandOver.set(key, { entry_id: o.entry_id, entry: { origin: o.entry_origin }, task_id: o.task_id, objection_event_ids: [o.id] });
  }
  const byName = new Map([...byHandOver.values()].map((b) => [`${b.entry_id}:${bundleName(b)}`, b]));
  for (const e of db
    .prepare(`SELECT * FROM events WHERE kind = 'objection_attributed' AND id <= ? ${only("payload")} ORDER BY id`)
    .all(...params)
    .map((r) => parseEventRow(r))) {
    if (e.payload.kind !== "objection_attributed") continue; // SQL で kind を絞り済み —— 型の絞り込みのためだけ
    const attribution: Attribution = { ...e.payload, id: e.id };
    const bundle = byName.get(`${attribution.entry_id}:${bundleName(attribution)}`);
    if (bundle) bundle.attribution = attribution;
  }
  const byEntry = new Map<number, ObjectionBundle[]>();
  for (const b of [...byName.values()].sort((a, b) => bundleName(a) - bundleName(b))) byEntry.set(b.entry_id, [...(byEntry.get(b.entry_id) ?? []), b]);
  return byEntry;
}

/** entry の今の判定(ADR 0170 決定2): 最後の異議群の帰責。最後の異議群が未帰責なら entry は未帰責で、Map に載らない。
 *  entry を1つの値で読む読み手(一覧・Precedent・打ち切りの行)はすべてこれを読む —— 起草 verb は review 子が材料にした
 *  異議群の判定を読む(ADR 0171 決定3)。`upTo` で切るときは帰責のある最後の異議群 —— 行に載せるのは窓の上限までの最新の判定である(ADR 0312 決定6)。 */
export function currentAttributions(db: Db, entryIds?: number[], upTo?: number): Map<number, Attribution> {
  return new Map([...objectionBundles(db, entryIds, upTo)].flatMap(([entryId, bundles]) => {
    const attribution = upTo === undefined ? bundles.at(-1)!.attribution : [...bundles].reverse().find((b) => b.attribution)?.attribution;
    return attribution ? [[entryId, attribution] as const] : [];
  }));
}

/** One task's own decision log (issue #29's review-context addendum): the
 *  events table narrowed to the human-facing kinds and
 *  scoped to a single task_id — the primary resource a review's RCA reads
 *  ("自分は何をどの順で判断したか"). No summarizing middle layer: every
 *  human-facing entry, verbatim. */
export function taskDecisionLog(db: Db, taskId: string): DecisionLogEntry[] {
  const placeholders = HUMAN_FACING_KINDS.map(() => "?").join(", ");
  return db
    .prepare(
      `SELECT * FROM events WHERE task_id = ? AND kind IN (${placeholders}) ORDER BY id`,
    )
    .all(taskId, ...HUMAN_FACING_KINDS)
    .map((r) => parseEventRow(r))
    .filter(isDecisionLogEntry); // SQL で kind を絞り済み —— 型の絞り込みのためだけ
}

/** events 表の生の行(payload が文字列)を EventRow に戻す。 */
export function parseEventRow(row: unknown): EventRow {
  const raw = row as Omit<EventRow, "payload"> & { payload: string };
  return { ...raw, payload: JSON.parse(raw.payload) as StoredEventPayload } as EventRow;
}

/** 盤面全体の最新の event id(無ければ 0)—— この時点より後に書かれる event を分ける線。 */
export function latestEventId(db: Db): number {
  return db.prepare("SELECT COALESCE(MAX(id), 0) FROM events").pluck().get() as number;
}

export function getEvent(db: Db, id: number): EventRow | undefined {
  const row = db.prepare("SELECT * FROM events WHERE id = ?").get(id);
  return row === undefined ? undefined : parseEventRow(row);
}

/** payload を kind で絞った EventRow。 */
export type EventRowOf<K extends EventKind> = EventRow & { payload: Extract<StoredEventPayload, { kind: K }> };

/** 渡された記録 `givenId` の、最初の指摘(ADR 0557 決定3)。次の修理に渡し直した答えは、それが答えた記録へたどる —— 読み手に添える指摘の文は、全部ここから来る。 */
export function firstFinding(db: Db, givenId: number): EventRowOf<"finding_recorded"> {
  const given = getEvent(db, givenId);
  if (given?.payload.kind === "finding_answered") return firstFinding(db, given.payload.answered);
  if (given?.payload.kind !== "finding_recorded") throw new Error(`event ${givenId} is not a finding`);
  return given as EventRowOf<"finding_recorded">;
}

/** kind(複数可)で盤面全体の event を id 順に引く。`after` より後(排他)・`upTo` まで(包含)に絞れる。 */
export function listEventsOfKinds<K extends EventKind>(
  db: Db,
  kinds: readonly K[],
  { after = 0, upTo = Number.MAX_SAFE_INTEGER }: { after?: number; upTo?: number } = {},
): EventRowOf<K>[] {
  return db
    .prepare(`SELECT * FROM events WHERE kind IN (${kinds.map(() => "?").join(", ")}) AND id > ? AND id <= ? ORDER BY id`)
    .all(...kinds, after, upTo)
    .map((r) => parseEventRow(r) as EventRowOf<K>);
}

/** タスクの kind の event のうち最新の1件。`before` を渡すとその id より前だけを見る(ADR 0295 決定3)。 */
export function latestEventOfTask<K extends EventKind>(
  db: Db,
  taskId: string,
  kind: K,
  before = Number.MAX_SAFE_INTEGER,
): EventRowOf<K> | undefined {
  const row = db
    .prepare("SELECT * FROM events WHERE task_id = ? AND kind = ? AND id < ? ORDER BY id DESC LIMIT 1")
    .get(taskId, kind, before);
  return row === undefined ? undefined : (parseEventRow(row) as EventRowOf<K>);
}

/** 通した完了を出した記録(ADR 0466 決定6): done の task の最新の completion_reported。完了していなければ無い。 */
export function passedCompletionId(db: Db, task: { id: string; status: TaskStatus }): number | undefined {
  return task.status === "done" ? latestEventOfTask(db, task.id, "completion_reported")?.id : undefined;
}

/** 最新の pickup が task の checkout に書いた ref の名前と値(ADR 0457 決定3 / ADR 0481 決定6)。記録が無ければ空。 */
export function latestPickupBoardRefs(db: Db, taskId: string): readonly BoardRef[] {
  return latestEventOfTask(db, taskId, "task_checkout_opened")?.payload.board_refs ?? [];
}

/** pickup `pickup`(既定は今の pickup)の spawn —— その `task_picked_up` の後、次の pickup の前に書かれた `worker_spawned`。無ければその pickup は
 *  spawn していない。実際に選ばれた Harness はここにある(ADR 0098)。 */
export function pickupSpawn(db: Db, taskId: string, pickup = latestEventOfTask(db, taskId, "task_picked_up")?.id ?? 0): EventRowOf<"worker_spawned"> | undefined {
  const next = listEvents(db, taskId).find(({ id, kind }) => id > pickup && kind === "task_picked_up")?.id;
  const spawn = latestEventOfTask(db, taskId, "worker_spawned", next);
  return spawn && spawn.id > pickup ? spawn : undefined;
}

export function listEvents(db: Db, taskId: string): EventRow[] {
  return db
    .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY id")
    .all(taskId)
    .map((r) => parseEventRow(r));
}

/** ADR 0485 決定3: 人間の面で伏せる、盤面が作った task の checkout の在り処 —— どの pickup の checkout も、読む checkout と実環境の checkout も。
 *  `taskId` が null なら盤面のどの task のものも。面接室と作業台の在り処は入らない。長い順 —— 短い在り処が長い在り処の前置きでも、長い方を先に伏せる。 */
function taskCheckoutLocations(db: Db, taskId: string | null): string[] {
  const opened = taskId === null
    ? listEventsOfKinds(db, ["task_checkout_opened"])
    : db.prepare("SELECT * FROM events WHERE task_id = ? AND kind = 'task_checkout_opened'").all(taskId).map((row) => parseEventRow(row) as EventRowOf<"task_checkout_opened">);
  return opened
    .flatMap(({ payload }) => [payload.path, ...(payload.reads ?? []).map(({ path }) => path), ...(payload.real_environment ? [payload.real_environment.path] : [])])
    .sort((a, b) => b.length - a.length);
}

/** 伏せた在り処の印。 */
const HIDDEN_CHECKOUT = "<task checkout>";

const markLocations = (text: string, locations: readonly string[]): string => locations.reduce((hidden, location) => hidden.replaceAll(location, HIDDEN_CHECKOUT), text);

/** 値の中のどの文字列でも、`locations` を印に置き換える。 */
function markLocationsIn(value: unknown, locations: readonly string[]): unknown {
  if (typeof value === "string") return markLocations(value, locations);
  if (Array.isArray(value)) return value.map((item) => markLocationsIn(item, locations));
  return value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, markLocationsIn(field, locations)])) : value;
}

/** 人間の面が返す値の中のどの文字列でも、task `taskIds` の checkout の在り処を印に置き換える(ADR 0485 決定3)。 */
export function hideCheckoutLocationsIn<T>(db: Db, taskIds: readonly string[], value: T): T {
  const locations = taskIds.flatMap((id) => taskCheckoutLocations(db, id)).sort((a, b) => b.length - a.length);
  return locations.length === 0 ? value : (markLocationsIn(value, locations) as T);
}

/** ADR 0485 決定3: 盤面が人間に書く文から task の checkout の在り処を伏せる —— worker に届く文(在り処を持つ)から人間に届く文を組む。
 *  主語に添えた「 at <在り処>」は落とし、ほか(git や fs の失敗の本文が名指す path)は印に置き換える。`taskId` が null なら盤面のどの task のものも
 *  (どの task の失敗か分からない拒否の文)。 */
export function hideTaskCheckoutLocations(db: Db, taskId: string | null, text: string): string {
  const locations = taskCheckoutLocations(db, taskId);
  const dropped = locations.reduce((hidden, location) => hidden.replace(new RegExp(` at ${location.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-]|\\.\\w)`, "g"), ""), text);
  return markLocations(dropped, locations);
}

/** 人間の面(API・管理 MCP)が返す event の行 —— payload のどの文字列でも、その行の task の checkout の在り処を印に置き換える(ADR 0485 決定3)。
 *  文の語は落とさない —— payload には worker が書いた文(完了の報告など)も入る。記録そのものと盤面の読み手(`listEvents`)は在り処を持ったまま。 */
export function withCheckoutLocationsHidden<T extends { task_id: string | null; payload: unknown }>(db: Db, rows: T[]): T[] {
  const byTask = new Map<string, string[]>();
  const locationsOf = (taskId: string) => byTask.get(taskId) ?? byTask.set(taskId, taskCheckoutLocations(db, taskId)).get(taskId)!;
  return rows.map((row) => {
    if (row.task_id === null) return row;
    const locations = locationsOf(row.task_id);
    const payload = row.payload as StoredEventPayload;
    // 取り置きが読まなかった linked worktree の指し先も checkout の在り処 —— worker が書いた値なので、文を伏せる鍵にせず欄ごと伏せる
    const shown = payload.kind === "task_checkout_beyond_branch_kept"
      ? { ...payload, outside_worktrees: payload.outside_worktrees.map(({ name, gitdir }) => ({ name, gitdir: gitdir === null ? null : HIDDEN_CHECKOUT })) }
      : payload;
    return locations.length === 0 && shown === payload ? row : { ...row, payload: markLocationsIn(shown, locations) };
  });
}

/** 人間の面が返す task の event(`withCheckoutLocationsHidden`)。指摘への答えには、最初の指摘の id と文を添える(ADR 0557 決定3)—— 別の task が書いた文なので、
 *  在り処はその task のものも伏せる。 */
export const listEventsForHumans = (db: Db, taskId: string): Array<EventRow | AnsweredEventRow> =>
  withCheckoutLocationsHidden(db, listEvents(db, taskId).map((event): EventRow | AnsweredEventRow => {
    if (event.payload.kind !== "finding_answered") return event;
    const { id, task_id, payload: { finding } } = firstFinding(db, event.payload.answered);
    return { ...event, payload: { ...event.payload, answered_finding: { id, finding: hideCheckoutLocationsIn(db, [task_id!], finding) } } };
  }));
type AnsweredEventRow = EventRowOf<"finding_answered"> & { payload: Pick<AnswerWithFinding, "answered_finding"> };

/** spawn の後に書かれうる、process を1つも持たなかった pickup の決着(ADR 0118 決定1 の never-ran)。`pickup_stopped` は
 *  spawn より前にしか書かれないので入らない。決着の kind の対応表はこれ1つ(ADR 0316 決定4)。 */
export const NEVER_RAN_KINDS: readonly EventKind[] = ["spawn_failed", "record_container_unwritable"];

/** `sessionWindow` が窓を閉じる位置を読むのに要る kind(次の pickup を含む)。kind で絞って event を引く呼び手はこれを含める。 */
export const SESSION_WINDOW_KINDS: readonly EventKind[] = ["task_picked_up", "worker_spawned", "worker_exited", ...NEVER_RAN_KINDS];

/** 1つの worker session に属するイベントの窓。窓を記録の上で閉じる位置の規則はここ1つ(ADR 0316 決定4)で、
 *  Precedent の投影・学習器・決定ログの anchor・後始末の決着・起動時の復旧が読む。
 *
 *  閉じる位置は、この spawn を指す `worker_exited`(issue #379 のポインタ)→ 無ければ spawn の後・同じ task の次の
 *  pickup(無ければ次の spawn)の前にある never-ran の決着(`NEVER_RAN_KINDS`)→ 無ければ次の `task_picked_up` か
 *  `worker_spawned`。exit と決着が両方あれば exit で閉じ、never-ran とは読まない。ただし次の pickup・次の spawn より後へは
 *  伸ばさない(ADR 0316 決定4 Status 追記、issue #2880 / #2932)。窓で切らないと同じタスクの前後の session の判断がこの Episode に湧く。
 *  別の spawn を指す exit は窓に入れない —— 前の session の exit は次の spawn より後に書かれうる(ADR 0316 決定4 Status 追記)。
 *  kind で絞って event を引く呼び手は `SESSION_WINDOW_KINDS` を含める —— 欠けると規則が黙って次の spawn に落ちる。 */
export function sessionWindow(
  events: readonly EventRow[],
  spawned: EventRow,
): {
  exited: EventRow | undefined;
  /** process を1つも持たなかった session(never-ran の決着で閉じた)。 */
  neverRan: boolean;
  hasNextSpawn: boolean;
  inSession: (e: Pick<EventRow, "id" | "task_id">) => boolean;
} {
  const exited = events.find(
    (e) => e.payload.kind === "worker_exited" && e.payload.worker_spawned_event_id === spawned.id,
  );
  const nextOf = (kind: EventKind) =>
    events.filter((e) => e.kind === kind && e.task_id === spawned.task_id && e.id > spawned.id).reduce((first, e) => Math.min(first, e.id), Number.POSITIVE_INFINITY);
  const nextSpawnedId = nextOf("worker_spawned");
  // ADR 0316 決定4(issue #2932): 窓と never-ran の決着は同じ task の次の pickup を越えない —— 後の pickup の決着を前の session に読ませない。
  // 本物の pickup は必ず spawn より先なので、次の spawn が効くのは pickup の無い列(spawn だけの fixture、kind の絞りに task_picked_up が欠けた呼び手)だけ
  const nextSessionStartId = Math.min(nextOf("task_picked_up"), nextSpawnedId);
  const settled = events.find((e) => NEVER_RAN_KINDS.includes(e.kind) && e.task_id === spawned.task_id && e.id > spawned.id && e.id < nextSessionStartId);
  const end = exited ?? settled;
  const endExclusive = Math.min(end ? end.id + 1 : Number.POSITIVE_INFINITY, nextSessionStartId);
  const foreignExitIds = new Set(
    events.filter((e) => e.task_id === spawned.task_id && e.payload.kind === "worker_exited" && e.payload.worker_spawned_event_id !== spawned.id).map((e) => e.id),
  );
  return {
    exited,
    neverRan: !exited && settled !== undefined,
    hasNextSpawn: nextSpawnedId !== Number.POSITIVE_INFINITY,
    inSession: (e) => e.task_id === spawned.task_id && e.id > spawned.id && e.id < endExclusive && !foreignExitIds.has(e.id),
  };
}

/** ADR 0487 決定4・5: sessionWindow と同じく各 spawn を指す最初の exit を読む。未観測と読めなかった復旧は不明。 */
export function sessionTurnObservationsBySpawn(events: readonly EventRow[]): ReadonlyMap<number, boolean | undefined> {
  const turnsBySpawn = new Map<number, boolean | undefined>();
  for (const { payload } of events) {
    if (payload.kind !== "worker_exited" || turnsBySpawn.has(payload.worker_spawned_event_id)) continue;
    // ADR 0201 決定2: live で読み切れなかった出力で応答を見なかったときは、0ターンか不明。
    const partialLiveOutput = payload.output_closed === false && payload.exit_observed !== false;
    const unknown = payload.stream_read === false || (payload.turn_ran === false && partialLiveOutput);
    turnsBySpawn.set(payload.worker_spawned_event_id, unknown ? undefined : payload.turn_ran);
  }
  return turnsBySpawn;
}

/** 後の session から見て、`spawned` の session が走ったか(ADR 0487 決定1・5): 0ターンと never-ran を除き、ターンが不明なら走った側に倒す。
 *  `turnsBySpawn` は同じ `events` の `sessionTurnObservationsBySpawn`。 */
export function sessionRan(events: readonly EventRow[], spawned: EventRow, turnsBySpawn: ReadonlyMap<number, boolean | undefined>): boolean {
  // ADR 0316 決定4: exit があれば never-ran ではない。
  return turnsBySpawn.get(spawned.id) ?? (turnsBySpawn.has(spawned.id) || !sessionWindow(events, spawned).neverRan);
}

export const isSpawn = (e: EventRow): e is EventRowOf<"worker_spawned"> => e.payload.kind === "worker_spawned";

/** `anchor` を含む session を開いた `worker_spawned`: anchor 自身が spawn ならそれ、そうでなければ anchor より前で最後に
 *  開いた同じ task の session で、その窓に anchor が入るもの —— 窓の外(session 無しに書かれた entry)なら undefined。
 *  `events` は同じ task の、payload を解いた event(pickup・spawn・exit・never-ran の決着があれば足りる —— `SESSION_WINDOW_KINDS`)。`sessionOf` と決定ログの一覧が共有する。 */
export function sessionSpawnOf(events: readonly EventRow[], anchor: EventRow): EventRowOf<"worker_spawned"> | undefined {
  if (isSpawn(anchor)) return anchor;
  const spawned = events.filter(isSpawn).filter((e) => e.task_id === anchor.task_id && e.id < anchor.id).at(-1);
  return spawned && sessionWindow(events, spawned).inSession(anchor) ? spawned : undefined;
}

/** RCA の登録材料 → 異議された行または停止 → その session の spawn(ADR 0171 / ADR 0310)。
 *  登録の記録が無い review は材料無し。spawn が引けなくても anchor は証拠の欠落を申告するために残す。 */
export function rcaMaterialAnchors(db: Db, reviewId: string): Array<{ anchor: EventRow; spawned: EventRow | undefined }> {
  const material = latestEventOfTask(db, reviewId, "task_registered")?.payload.opened_on_event_ids ?? [];
  return material.flatMap((id) => {
    const event = getEvent(db, id);
    const anchor = event?.payload.kind === "objection_raised" ? getEvent(db, event.payload.entry_id) : event?.kind === "session_stopped_by_human" ? event : undefined;
    return anchor ? [{ anchor, spawned: sessionSpawnOf(listEvents(db, anchor.task_id!), anchor) }] : [];
  });
}

/** `anchor` を含む worker session(`sessionSpawnOf` の規則)と、その窓の完了(最初の `completion_reported`、ADR 0466 決定3)と人間の停止(最初の
 *  `session_stopped_by_human`)。窓の外なら undefined。session の完了と停止はここでだけ読む —— Episode の投影・meta-review の材料・
 *  case 描画・帰責の入力が同じ値を見る(issue #2615)。db を取らない純関数(issue #356)。 */
export function sessionOf(
  events: readonly EventRow[],
  anchor: EventRow,
):
  | {
      spawned: EventRowOf<"worker_spawned">;
      exited: EventRow | undefined;
      inSession: (e: Pick<EventRow, "id" | "task_id">) => boolean;
      completed: EventRowOf<"completion_reported"> | undefined;
      stopped: EventRowOf<"session_stopped_by_human"> | undefined;
    }
  | undefined {
  const spawned = sessionSpawnOf(events, anchor);
  if (!spawned) return undefined;
  const { exited, inSession } = sessionWindow(events, spawned);
  const inWindow = events.filter(inSession);
  return {
    spawned,
    exited,
    inSession,
    completed: inWindow.find((e): e is EventRowOf<"completion_reported"> => e.payload.kind === "completion_reported"),
    stopped: inWindow.find((e): e is EventRowOf<"session_stopped_by_human"> => e.payload.kind === "session_stopped_by_human"),
  };
}
