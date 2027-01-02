/** wire の契約(ADR 0138)。WebUI が読むサーバ応答の欄だけを、`'METHOD /path'` をキーとする
 *  表1つに宣言する。WebUI は `api()` を通して表の行を受け、サーバは `sendJson(res, x satisfies
 *  WireContract[...])` で同じ行に照らす。分岐に使う欄はリテラル union、表示だけの欄は `string`。
 *
 *  leaf module である —— WebUI の型検査プログラムがインライン `import()` 型で引くので、
 *  import してよいのは leaf の語彙だけ(ADR 0133 決定3)。動的セグメントはテンプレート形(`:id`)を
 *  キーにする。 */
import type { Cause } from "./cause.js";
import type { HumanTaskLogInput, InstructionFilesReverted, PrBodyDeclaration } from "./completion-records.js";
import type { HaltKind } from "./halt-kind.js";
import type { IssueTextVerdict } from "./issue-text-verdict.js";
import type { AnswerWithFinding, CompletionRecord, DecisionRecord, FactRecord, FindingRecord, ItemToAnswer } from "./task-log.js";

/** Stable advisory codes for registration, separate from the dangerous-value confirmation of ADR 0088. */
export type LiveCheckoutSignal =
  | "uncommitted_changes"
  | "worktree_unreadable"
  | "claude_settings_local"
  | "claude_settings_hooks"
  | "claude_settings_untracked"
  | "claude_settings_unhideable"
  | "claude_subagents";

/** ADR 0490 決定5: task の全 session の許可リストの拒否を床ごとにまとめた表示の値(src/allowlist-refusals.ts が組む)。床は `command` が
 *  Review command allowlist、`domain` が worker の sandbox の Domain allowlist、`board_sandbox` が盤面の sandbox の Domain allowlist(文は host の
 *  名前)。鍵はどれかの session にその床があったときだけで、`refused` は拒まれた文を回数でまとめた出た順、`unobserved` はその床を観測していない
 *  session があったか、`cut` は多すぎて記録しなかった文があるか。 */
export type AllowlistRefusalSummary = {
  [floor in "command" | "domain" | "board_sandbox"]?: { refused: { subject: string; count: number }[]; unobserved: boolean; cut?: true };
};

/** registry の remote が答えない間の待ち(ADR 0553 決定3): 最初の失敗の時刻と、最新の原因。 */
export type RegistryRemoteWait = { since: string; cause: string };

/** 盤面全体の停止の entry。question を持たない `registryRemoteWait` だけが、待ちを自分で言う。 */
export type BoardHalt = { kind: Exclude<HaltKind, "registryRemoteWait"> } | ({ kind: "registryRemoteWait" } & RegistryRemoteWait);

/** 後始末中の session(ADR 0109 決定2)。経路は `settlement` が言う(ADR 0113 決定3)。 */
export interface Teardown {
  taskId: string;
  startedAt: string;
  /** 値集合の正本は src/teardown.ts の Settlement(移送は issue #352)。 */
  settlement: "completed" | "ended" | "interrupted" | "never_ran";
  humanStop?: { reason: string | null };
}

/** 最後の poll の失敗(ADR 0294 決定1)。停止ではないが pickup を待たせているものの2つ目。 */
export interface PollFailure {
  at: string;
  message: string;
}

/** サーバ側の正本は src/throttle.ts の DisplayProviderUsage(値集合の移送は issue #352)。 */
export interface ProviderUsage {
  provider: string;
  status: "observed" | "unauthorized" | "unobservable" | "absent";
  plan: string | null;
  reason?: string;
  observedAt: string | null;
  windows: Array<{
    window: string;
    model: string | null;
    usedPercent: number | null;
    resetsAt: string | null;
    /** 今の時刻のペース線(%)。負にもなる。 */
    paceLine: number;
    /** 使ってよい上限(%)。負にもなる。 */
    limit: number;
    /** 上限が起きる時刻の線なら、その時刻(ADR 0532 決定2)。 */
    limitUntil: string | null;
    /** Spend-down がこの窓の線を外しているか。fable は week の arm でも true。 */
    spendDown: boolean;
    throttled: boolean;
    resumesAt: string | null;
  }>;
}

/** 短い窓の取り分の残し方(ADR 0532)。サーバ側の正本は src/human-share.ts。 */
export interface HumanShare {
  provider: string;
  window: string;
  kept: "always" | "awake" | "never";
}

/** merge question の印は根に刻まれた PR の決着から導く(ADR 0265 決定2)。`pr_merged` は盤面の名義の merge で、回答の記録が無いもの(決定5)。 */
export type RootSettledByObservation = "pr_merged" | "pr_merge_observed" | "pr_close_observed";

/** agent の既定ティアの1行(ADR 0410 決定1): agent 名と段の名前。盤面の読み口(src/execution-setting.ts)も同じ形を返す。 */
export type AgentTierRow = { agent: string; tier: string };

/** 観測で閉じた question の印(ADR 0265 決定7): 回答なしで盤面が閉じたときの種類。WebUI の札の文言表がこれで欠けを落とす。 */
export type SettledByObservation =
  | RootSettledByObservation
  | "auto_merge_requeued"
  | "pr_promotion_observed"
  | "landing_failure_over"
  | "landing_failure_replaced"
  | "closed_pr_nothing_left"
  | "root_pr_merged_observed"
  | "conflict_settled_outside_observed"
  | "task_branch_lost_observed"
  | "pair_retired_observed"
  | "workspace_deleted_observed"
  | "quarantine_released"
  | "quarantine_replaced"
  | "routing_proposal_stale"
  | "memory_proposal_stale";

/** done の work の行の着地の状態(ADR 0265 決定7、src/landing.ts の landingState)。WebUI の札の文言表がこれで欠けを落とす。 */
export type LandingState = "auto_merge_queue" | "merge_question" | "merged" | "merge_observed" | "close_observed" | "withdrawn" | "landed" | "branch_lost" | "workspace_deleted" | "dropped";

/** 行を外す Quarantine の種類と、それが止める資源の名前(ADR 0543 決定2・5)。`workerAllotment` の `resource` は、この task の session が当たった量。 */
export type QuarantineSubject =
  | { quarantine: "workspace"; workspace: string }
  | { quarantine: "agent"; agent: string }
  | { quarantine: "workspaceContainment"; harness: string; workspace: string }
  | { quarantine: "skillInjection"; agent: string; workspace: string }
  | { quarantine: "workspaceDeclaration"; agent: string; workspace: string }
  | { quarantine: "workerAllotment"; resource: "memory" | "pids" | "disk" | "inodes" | "transcript" | "stderr" | "hook_ledger" | "subagent_ledger" | "tip" }
  | { quarantine: "ghVersion" }
  | { quarantine: "proxiedServer"; server: string };

export type WaitedQuestion = { kind: "question"; question_id: string } & QuarantineSubject;

/** 実行設定の候補だけを外す Quarantine の種類と、それが止める資源の名前(ADR 0543 決定2・5)。Provider の名前は、並ぶ先の1件が持つ。 */
type ProviderQuarantineSubject =
  | { quarantine: "providerAuth" }
  | { quarantine: "harnessContainment" | "harnessContainmentUnobservable" | "workerMcpReachability"; harness: string }
  | { quarantine: "workspaceContainment"; harness: string; workspace: string }
  | { quarantine: "tableRow" | "interviewTarget"; model: string }
  | { quarantine: "tableRowEffort" | "interviewTargetEffort"; model: string; effort: string | null };

export type ProviderQuestion = { kind: "question"; question_id: string } & ProviderQuarantineSubject;

/** 実行設定の候補1つを外す理由(ADR 0543 決定1・4): 答えるべき question / 使用量を観測できていない(失効・観測不能・不在)/ 枠が閉じている(`opens_at` は
 *  開く時刻、ISO)/ 要求した段の行が表に無い / Interview の対象の Provider を担当の agent が宣言していない。 */
export type ProviderWait =
  | ProviderQuestion
  | { kind: "usage"; status: Exclude<ProviderUsage["status"], "observed"> }
  | { kind: "window"; opens_at: string }
  | { kind: "no_tier_row"; tier: string }
  | { kind: "undeclared" };

/** 使える実行設定が全部外れていること(ADR 0543 決定4)。`any_of` のどれか1つが、その `all_of` の全部を失えば走れる —— Provider ごとに
 *  まとめて並び、外れた理由の違う候補を持つ Provider は続けて2度現れる。 */
export type WaitedExecution = { kind: "execution"; any_of: { provider: string; all_of: ProviderWait[] }[] };

/** agent に付与された代理サーバを待っていること(ADR 0327 決定7): この盤面に URL か secret が無い / 単一 tenant のサーバを、走っている task `task_id` が持っている。
 *  故障したサーバは `question` の側に並ぶ。 */
export type WaitedProxiedServer = { kind: "mcp_server"; server: string } & ({ reason: "not_configured" } | { reason: "in_use"; task_id: string });

export type WaitedRemote = { kind: "remote"; reason: "issue_read" | "workspace_fetch"; repo: string; since: string; cause: string; question_id: string | null };

/** 待っている相手の1件(ADR 0528 決定8 / ADR 0543 決定2)。`kind` は相手の種類。`root` は根(`task_id`)とその PR で、`reason` は事情 —— 帰り先の根の PR が盤面の外で
 *  閉じた(ADR 0265 決定6)か、人間がその根を打ち切った(ADR 0399 決定6。番号を記録しないまま打ち切った根だけは `pr_number` が null、ADR 0431 決定4)か、解き手と path が重なり先に着地する(ADR 0482 決定7)。`overlap_resolver` の `task_id` は
 *  path が重なる先の解き手。`undelivered` は、出発点にまだ届いていない成果で、`task_id` は運ばれる側の task(保護ブランチから運ぶなら null)、`reason` は下の task の
 *  成果か依存の成果か、`question_id` はその配達を止めた question(ADR 0492 決定9)。`issue` は依存で、`task` は相手の issue を持つ最も新しい task で、null なら
 *  盤面に無い。`yet_to_land` は完了した成果がまだ着地していないこと(src/landing.ts の yetToLand)—— done で false なら、着地は終わって issue だけが開いている。読めない相手は名前が分からないので件数だけを持つ。
 *  `inherited_from` は祖先から下った待ちだけが持つ、その祖先の task の id と issue(決定4)。`question` は答えるべき question と、それが止める資源の名前。`remote` は
 *  pickup での `repo` の issue の読み(`issue_read`)か workspace の fetch(`workspace_fetch`)が remote から答えを得られないことで、`since` は最初の失敗、`cause` は最新の失敗の本文、`question_id` は失敗が10分続いて立った
 *  question(ADR 0553 決定9)、まだ無ければ null。1つの repo が読めなければ、ほかの repo の issue を読む行も待つ(ADR 0328 決定2)。 */
export type WaitedFor =
  | WaitedQuestion
  | WaitedExecution
  | WaitedProxiedServer
  | WaitedRemote
  | { kind: "root"; reason: "pr_closed" | "landing_dropped" | "overlap_landing"; task_id: string; pr_number: number | null }
  | { kind: "root"; reason: "overlap_resolver"; task_id: string }
  | { kind: "undelivered"; reason: "below" | "dependency"; task_id: string | null; question_id: string | null }
  | ({ inherited_from?: { id: string; repo: string; number: number } } & (
      | { kind: "issue"; reason: "open"; repo: string; number: number; task: { id: string; status: QueueTask["status"]; landing_state: LandingState | null; yet_to_land: boolean } | null }
      | { kind: "issue"; reason: "unreadable"; count: number }
    ));

/** 呼び出しが触れた依存の edge 1本: `waiting_issue` が `blocking_issue` を待つ。`failure` は盤面が edge を確かめられなかった理由(確かめられれば
 *  null)で、timeout も含む —— timeout の edge は GitHub に届いていることがある。起票の番号が読めなかったときは、その側が null。 */
export interface DependencyWrite {
  waiting_issue: number | null;
  blocking_issue: number | null;
  action: "add" | "remove";
  failure: string | null;
}

/** `gh_issue_edit` が直した欄1つ(label の欄は label 1つずつ)。`value` は渡した題か、小文字にした label(本文は null。書けなかった label の欄を
 *  名前なしで記録した過去の行も null)、`failure` は同じ呼び出しの別の欄が届いた後にこの欄が書けなかった理由。 */
export interface IssueEditWrite {
  field: "title" | "body" | "add_label" | "remove_label";
  value: string | null;
  failure: string | null;
}

/** task の GitHub の verb の書き込みの1呼び出し(ADR 0450 決定7 / ADR 0495 決定6)。`id` は呼び出しの記録の id、`number` は作った・コメントした・
 *  直した issue の番号。gh の出力が読めなかった書き込みは url(起票なら number も)が null。`edits` と `dependencies` は、空なら無い。 */
export type GitHubWrite = { id: number; task_id: string; repo: string; number: number | null; url: string | null } & (
  | { kind: "issue"; title: string; dependencies?: DependencyWrite[] }
  | { kind: "comment" | "comment_edit" }
  | { kind: "issue_edit"; edits?: IssueEditWrite[]; dependencies?: DependencyWrite[] }
);

/** 取り置きの question の注釈(ADR 0485 決定3): この question の checkout を盤面が持つか(`held`)と、盤面が持つ checkout 全部の数と合計の
 *  大きさ(`board`、at_least なら下限)。 */
export type HeldCheckoutAnnotation = { held: boolean; board: { count: number; bytes: number; at_least: boolean } };

/** 回答の応答と question の行が運ぶ印。 */
export interface SettledMark {
  settled_by_observation: SettledByObservation | null;
}

export interface QueueTask {
  id: string;
  title: string;
  /** 値集合の正本は src/task-status.ts の TaskStatus と表示上の派生状態(移送は issue #352)。 */
  status: "todo" | "in_progress" | "done" | "cancelled" | "blocked" | "held" | "skipped";
  assignee: string | null;
  risk_flag: number;
  issue_live_state?: "live" | "stale" | "unavailable" | "unreadable";
  /** `unreadable` の行だけ: 盤面が読まなかった issue の参照 —— 登録で読んだ repo と番号(`owner/name#N`、記録が無ければ `#N`)(ADR 0430 決定4)。 */
  issue_reference?: string;
  /** キューの行だけ: この行を held にしている issue の版の承認 question と、それが付いた issue-backed task(ADR 0458 決定5)。 */
  awaiting_issue_version?: { task_id: string; question_id: string };
  /** キューの行だけ: この行を held にしている取り置きの question と、それが付いた task(ADR 0481 決定5)。 */
  awaiting_kept_work?: { task_id: string; question_id: string };
  /** キューの行・your-tasks の行・task 詳細: この task が待っている相手 —— 答えるべき question、根、実行設定、読めない GitHub、届いていない成果、この task か祖先の issue の依存(ADR 0528 決定4・8 / ADR 0543 決定2)。
   *  人間が動かないと消えないものが先(ADR 0543 決定3)。待たなければ欄が無い。 */
  waiting_on?: WaitedFor[];
}

/** 盤面の行と task 詳細が共有する欄。 */
export interface BoardTask extends QueueTask {
  type: "work" | "question" | "review" | "memory_repair" | "routing_repair" | "interview";
  parent_id: string | null;
  /** 別の workspace に置かれた根だけ: 分解元の task の id(ADR 0384 決定3)。 */
  origin_task_id: string | null;
  /** 受験者だけ: その Interview の root の id(ADR 0267 決定6)。 */
  interview_root_id: string | null;
  /** 出題済みの Interview の root が blocked で待つもの(ADR 0273 決定3): 監査か受験者か。他の行には欄が無い。 */
  interview_waiting?: "audit" | "examinees";
  /** 盤面が開いた PR の番号(根だけ)。 */
  pr_number: number | null;
  /** 解決前の workspace の名前。Interview の root と受験者では実環境の名前で、受験者の走る場所は面接室(ADR 0273 決定8)。 */
  workspace: string | null;
  review_flag: number;
  /** 根の「CI の赤を追わない」(ADR 0516 決定8)—— 1 か null(追う)。 */
  leave_ci_red: number | null;
  review_by: string[] | null;
  raw_assignee?: string | null;
  github_issue_number: number | null;
  registrant?: string;
  purpose: string;
  question_items: Array<{ title: string; detail?: string; options: string[]; recommendation?: string }> | null;
  /** 提案 question の種別(ADR 0120 決定4 / ADR 0150 決定2 / ADR 0152 決定2)。routing の行の提案(op row)と段の追加(op add_tier)、agent の段の提案(op agent_tier)、
   *  段の説明の提案(op tier_description)、Interview の提案(op interview、仮説・測る仕事・対象の effort・実環境)、memory の approve / consolidate のうち `candidate_id` を持つもの(その文言、Exemplar なら注釈 list、Knowledge / Definition は宛先を除く ——
   *  種別は画面が candidate から引く)は approve に修正値を添えられる。agent の段の提案の `pin.tier` は下げ先の選択肢の上端(ADR 0200 決定4)。 */
  question_proposal: {
    kind: "memory" | "routing";
    op: string;
    candidate_id?: number;
    /** op tier_description は段の名前、op add_tier は足す段(名前・説明・位置)—— 後者は修正値の欄の初期値(issue #1439)。 */
    tier?: string | { name: string; description: string; position: number };
    pin?: { tier: string } | { promoted: boolean } | { description: string } | { row: { tier: string } } | { rows: Array<{ tier: string }> };
    /** op interview の欄 —— 修正値の欄の初期値。修正できる対象は effort だけで、一覧の順のまま送る(src/execution-setting.ts の parseInterviewAmendment)。 */
    hypothesis?: string;
    measured_work?: string;
    targets?: Array<{ provider: string; model: string; effort: string | null }>;
    workspace?: string;
  } | null;
  /** 確認 question の Quarantine の種別(src/quarantine.ts の QuarantineKind)。行の Quarantine(`tableRow` と effort ごとの
   *  `tableRowEffort`)の question だけが settings タブを開くボタンを持つ(ADR 0184 決定6 / ADR 0218 決定2)。 */
  question_quarantine_kind: string | null;
  /** failure / premise-breach question の cancel option の選択肢(question 画面が `discards` をその脇に出す、ADR 0271 決定4)。 */
  question_cancel_option: string | null;
}

export interface ScratchpadLine {
  id: number;
  line: string;
}

/** 危険な値の確認の 409(ADR 0061 決定1)。理由コードは表示の表を引くだけで、知らない
 *  コードは生の文字列で出す(settings-screen の DANGEROUS_REASON_LABEL)ので `string`。 */
interface DangerousValuesConflict {
  error: string;
  confirm_required: true;
  dangerous_values: string[];
}

/** 削除の確認に出す、着地が終わる task の1行(ADR 0421 決定1)。`pr_head_lacks_unpushed_content` は、GitHub に残る PR の head が、盤面が
 *  push していない内容を欠くか(断念した PR の根など)。 */
export interface LandingEndingTask {
  id: string;
  title: string;
  pr_number: number | null;
  pr_head_lacks_unpushed_content: boolean;
}

/** cancel を含む行為の拒否 —— 走っている task があればそれを名指し、人間の停止の承認を待つ(ADR 0304)。 */
type CancelRefusal =
  | (NonNullable<import("./domain-error.js").DomainError["details"]> & { error: string })
  | { kind?: undefined; error: string };

/** 削除の 409(ADR 0087)。確認では買えない `blocked` の形も同じ status で来るので、
 *  `confirm_required` は立たないことがある —— WebUI は立ったときだけ確認を開く。 */
interface DeletionConflict {
  error: string;
  confirm_required?: true;
}

/** 重ねた1本の木の門の拒否(ADR 0221)。片側の `id` は今ある行(`existing`)か移動元、null はこの操作が置く行。 */
interface OneTreeConflict {
  error: string;
  pairs: Array<{
    entry: { id: number | null; existing: boolean; kind: "knowledge" | "behavior" | "definition" | "exemplar"; path: string };
    definition: { id: number | null; existing: boolean; path: string; scope: string };
  }>;
}

/** 設定面の1選択肢(src/registry.ts の PROVIDER_OPTIONS)。 */
interface Option {
  value: string;
  label: string;
}

/** spawn 注入の上限(src/memory.ts の MemorySettings)。 */
interface MemorySettings {
  injection_token_cap: number;
}

/** 主題ごとの初回の状態(src/meta-review.ts の readMetaReviewStatus、ADR 0300 決定2)。未実施なら盤面の始まりからの回を開く event の数、
 *  登録済みなら前回の登録・次に周期が立てられる最早の時刻・次の回を開く event の数(節の行数ではない、ADR 0312 追記)。 */
type MetaReviewStatus =
  | { first_review: "not_started"; material: number; first_material_at: string | null }
  | { first_review: "registered"; last_registered_at: string; next_earliest_at: string; material_since: number };

/** 周期 meta-review の間隔の下限(日、src/meta-review.ts の MetaReviewSettings)。 */
interface MetaReviewSettings {
  period_days: number;
}

/** 承認 question の注釈(issue #757)。question 行にだけ載り、承認 question なら非 null。 */
interface ApprovalAnnotation {
  raises_parent_risk: boolean;
}

/** 着地が動いていない理由(src/landing.ts の landingWait): 決着していない CI 修理子かその担当を選ぶ question の id と、待っている
 *  保護ブランチの commit とその理由(ADR 0516 決定3・5)と、積み残し(あるときだけ載る。門ではない別の待ち —— ADR 0231 決定3)。 */
export interface LandingWait {
  ci_repair?: string;
  ci_protected_branch_wait?: { base: string; result: "failure" | "cancelled" | "unreported" };
  content_left_behind?: true;
}

/** 無人 merge の tick が PR をキューに残した待ち(ADR 0549 決定1・2)—— 相手が動けば消える。 */
export type QueueWait =
  /** この head の CI の結果。 */
  | "ci"
  /** 着地の門 —— 付帯子か異議の決着。 */
  | "landing_gate"
  /** 決着していない CI 修理子(か宛先の question)。 */
  | "ci_repair"
  /** 盤面が頼んだ、失敗した・cancel されたジョブの再実行。 */
  | "ci_rerun"
  /** 保護ブランチを取り込んで CI を走らせ直す、盤面の push。 */
  | "catch_up"
  /** 別の PR の走らせ直しの順番。 */
  | "retest_turn"
  | "protected_branch_ci"
  /** conflict の追いつきか解き手。 */
  | "conflict"
  /** 開いている question の答え。 */
  | "question"
  | "content_left_behind";

/** 無人 merge の tick が PR をキューに残した失敗(ADR 0549 決定1・2)—— 直るまで消えない。 */
export type QueueFailure =
  | "pr_unreadable"
  /** 盤面が最後に push した head の内容を比べられない。 */
  | "head_uncomparable"
  /** 処理の途中の手が落ちた。 */
  | "step_failed";

export type QueueReason = { waiting: QueueWait } | { failing: QueueFailure };

/** 根の行の着地の待ち。`queue_reason` は無人 merge のキューにいる PR を最後の tick が残した理由(ADR 0549 決定2)—— 盤面が起動してから最初の tick までと、
 *  ほかの欄が同じ理由を言うときは無い。`remote` は、着地が remote から答えを得られずに撃ち直している間の、いつからかと最新の原因(ADR 0553 決定2)。 */
export interface RootLandingWait extends LandingWait {
  queue_reason?: QueueReason;
  remote?: { since: string; cause: string };
}

/** 着地 question の注釈(ADR 0092 決定4, src/landing.ts の landingAnnotation)。question 行にだけ載り、着地 question なら非 null で
 *  `blocked_by` は着地の門が閉じている理由、一般 question は null。`blocked_by` が null でも、`content_left_behind` などの待ちがある間 `merge` は拒まれる。
 *  `conflict_awaits_merge` は、`blocked_by` が null で積み残しも無く、PR が保護ブランチと conflict していて、盤面が人間の `merge` の回答を契機に
 *  解くこと(ADR 0482 の Status 追記)—— 答えれば進むので、答えても進まない `LandingWait` には入れない。 */
export interface LandingAnnotation extends LandingWait {
  blocked_by: "attached_children" | "live_receivers" | "objections" | null;
  conflict_awaits_merge?: true;
}

/** cancel の面に盤面の順で並べる task の1件(src/tasks.ts の TitledTask)。`discards` は成果が捨てられる done の work(ADR 0271 決定4)で、タスクブランチに
 *  成果を持つもの(`task_branch_created`、ADR 0374 決定17)だけ。`falling_roots` は倒れる未決着の根(ADR 0384 決定4)。 */
interface TitledTask {
  id: string;
  title: string;
}

/** 面接室の Quarantine の question 行だけ: 面接室を開く未決着の RCA が居る間、表示のたびに添える選択肢とその説明と、その回答で捨てられる
 *  done の work(ADR 0385 決定5、src/quarantine.ts の roomRcaChoice)。保存された選択肢には入らない。 */
export interface RoomRcaChoice {
  option: string;
  description: string;
  discards: TitledTask[];
}

/** 宛先の question の注釈(ADR 0459 決定5・8, src/tasks.ts の recipientAnnotation): 表示の時点の候補(既定 agent が先頭で初期値)とセレクトボックスの説明。 */
interface RecipientAnnotation {
  candidates: string[];
  description: string;
}

/** memory の提案 question の移動の注釈(ADR 0162 決定6, src/memory.ts の movedPins)。移された pin ごとに旧 id と `path_moved` の
 *  鎖の末尾の id・path・scope。question 行にだけ載り、移された pin が無ければ空。 */
interface MovedPin {
  id: number;
  tail_id: number;
  path: string;
  scope: string | null;
}

/** 異議の状態(ADR 0552 決定8・13): 修理へ渡す前、渡し済み、修理なし。`no_repair` は、渡したが修理が立たなかったか、立てるのを人間が断った。 */
export type ObjectionStatus = "awaiting_hand_over" | "handed_to_repair" | "no_repair";

/** 異議を打てる発言に添える欄(src/triage.ts の EntryAnnotations)。 */
type ConversationAnnotations = {
  /** `id` は異議の event の id、`answers` はそれに答えた記録の id(書かれた順)。 */
  objections: Array<{ id: number; comment: string; status: ObjectionStatus; answers: number[] }>;
  cause: Cause | null;
  /** 今の判定が memory のとき名指された entry の id 列。他は null。 */
  wrong_memory_entries: number[] | null;
  evidence: string | null;
  /** エントリを含む worker session の worker_spawned の id。窓の外なら null。 */
  worker_spawned_event_id: number | null;
  /** 異議しても work の修理子が立たない判断の行か(ADR 0301 決定6)。 */
  no_work_repair: boolean;
};

/** worker session 1つ(ADR 0552 決定7)。`id` はその `worker_spawned` の event の id。 */
export interface ConversationSession {
  id: number;
  task_id: string;
  agent: string;
  started_at: string;
  provider: string;
  model: string;
  effort: string | null;
  notes: number;
  /** 操作の数。メモを書いた呼び出しは `notes` が数える。`cut` は記録が上限で切れていて、数えたのは頭の部分だけ。一覧が無いのは「何もしなかった」ではない: まだ session が終わっていないか記録を読み終えていない
   *  (`not_yet`)、盤面に一覧が無い(`no_list`)、記録の形を読めない(`unreadable`)。 */
  operations: { count: number; cut: boolean } | { missing: "not_yet" | "no_list" | "unreadable" };
}

/** 記録が指すメモ1つ。`number` は、書いた session の中の番号。 */
export type ConversationNote = { id: number; number: number; note: string; worker_spawned_event_id: number };

/** session の経緯の1つ: メモか、道具の呼び出し1回。`args` は引数を写さない道具では null。 */
export type ConversationStep = { kind: "note"; id: number; number: number; note: string } | { kind: "operation"; index: number; tool: string; args: string | null; failed: boolean };

/** 会話の文を作る設定。null は「作らない」。 */
type ConversationTextSetting = { provider: "anthropic"; model: string; effort: string | null } | null;

/** worker の記録の文を、人間が読む文に直したもの(ADR 0552 決定4): 記録の id → 欄 → 文。 */
export type ConversationTexts = Record<number, Record<string, string>>;

type Noted<Row> = Omit<Row, "notes"> & { notes?: ConversationNote[] };

/** 会話の1件の中身(src/conversations.ts の ConversationEntry)。`objections` を持つものだけが異議を打てる(ADR 0552 決定9・12)。 */
type ConversationContent =
  | (ConversationAnnotations &
      (
        | ({ kind: "decision" } & Noted<DecisionRecord>)
        | ({ kind: "finding" } & Noted<FindingRecord>)
        /** 渡された指摘への答え(ADR 0557)。`answered_finding` は最初の指摘の id と元の文。 */
        | ({ kind: "finding_answer" } & Noted<AnswerWithFinding>)
        /** `instruction_files_reverted_by_board` は、盤面がその完了の後に戻した指示の file。`commits` は work だけで、null は読めなかった。作業記録を書かない種類の task の完了は `line` の1行。 */
        | ({
            kind: "completion";
            passed_completion: boolean;
            instruction_files_reverted_by_board?: InstructionFilesReverted;
            allowlist_refusals: AllowlistRefusalSummary | null;
            commits?: string[] | null;
          } & (Noted<CompletionRecord> | { line: string }))
        | { kind: "line" | "premise_breach"; line: string }
        | { kind: "memory_write"; line: string; created: number[]; invalidated: number[] }
      ))
  | ({ kind: "fact"; worker_spawned_event_id: number | null } & Noted<Omit<FactRecord, "name">>)
  | ({ kind: "question"; title: string; context: string; items: NonNullable<BoardTask["question_items"]>; status: QueueTask["status"]; worker_spawned_event_id: number | null } & SettledMark)
  | { kind: "answer"; answers: string[]; comment?: string }
  | { kind: "landing"; result: "merged" | "merge_observed" | "close_observed" | "nothing_to_land" | "landed" | "dropped" | "workspace_deleted" | "branch_lost"; pr_number?: number }
  | { kind: "cancelled"; reason: string | null }
  | { kind: "session_ended"; by: "human" | "usage_limit" | "resource" | "provider_refusal" | "failure"; reason?: string; worker_spawned_event_id: number };

export interface WireContract {
  "GET /api/queue": {
    halts: BoardHalt[];
    teardown?: Teardown;
    /** まだ空を観測できていない容器を名乗る一句。pickup の門が読むものと同じ(ADR 0347 決定3)。 */
    pendingReclaim?: string;
    lastPollFailure?: PollFailure;
    providerUsage?: ProviderUsage[];
    tasks: QueueTask[];
  };
  "GET /api/tasks": Array<
    BoardTask & {
      /** この task・質問が居る会話の根(src/conversation-roots.ts)。どの根にも属さない question は null。 */
      conversation_id: string | null;
      landing?: LandingAnnotation | null;
      approval?: ApprovalAnnotation | null;
      moved?: MovedPin[];
      blocking?: string | null;
      /** 理由の comment が要る選択肢(ADR 0179 決定4)。 */
      needs_comment?: string[];
      /** 自由記述の回答を受けるか —— 固定選択肢の question は false(issue #1309)。 */
      free_text?: boolean;
      settled_by_observation?: SettledByObservation | null;
      /** question 行だけ: failure / premise-breach question の cancel option か、昇格失敗の question の打ち切り(ADR 0555 決定5)が捨てる done の work(ADR 0271 決定4)。それ以外は空。 */
      discards?: TitledTask[];
      /** cancel で倒れる未決着の分解元つきの根(ADR 0384 決定4)。 */
      falling_roots?: TitledTask[];
      room_rca_choice?: RoomRcaChoice | null;
      /** 盤面が固定する選択肢ごとの1行(ADR 0459 決定8): 選択肢 → 答えると何が起き、次に誰が動くか。 */
      option_descriptions?: Record<string, string>;
      recipient?: RecipientAnnotation | null;
      /** 取り置きの question だけ(ADR 0485 決定3)。 */
      held_checkout?: HeldCheckoutAnnotation | null;
      /** escalation・failure・premise_breach・stop_reason の question だけ: 結ばれた task の許可リストの拒否のまとめ(ADR 0490 決定5)。無ければ null。 */
      allowlist_refusals?: AllowlistRefusalSummary | null;
      /** 親が受験者の question: 答えとコメントはこの対象にだけ届く(ADR 0456 決定2)。 */
      only_this_target?: boolean;
      /** 親が受験者で cancel option を持つ question: 他の対象が残らなければ Interview も終わる(ADR 0456 決定2)。 */
      cancel_may_end_interview?: boolean;
      /** question でない行だけ: 着地の状態(question 行の `landing` 注釈とは別物)。 */
      landing_state?: LandingState | null;
      /** question でない行だけ: PR を開いた根の、PR が動いていない理由(無ければ null)。 */
      landing_wait?: RootLandingWait | null;
    }
  >;
  "GET /api/tasks/:id": BoardTask & {
    /** この task・質問が居る会話の根(src/conversation-roots.ts)。どの根にも属さない question は null。 */
    conversation_id: string | null;
    /** issue を読めた issue つきの task だけ: スレッドの文ごとの判定(ADR 0451 決定8)—— delivered が false の文は worker に届いていない。 */
    issue_texts?: IssueTextVerdict[];
    /** Human stop entries, resolved by the shared task history read. cause / evidence only when the stop is attributed (ADR 0310). */
    human_stops: Array<{ id: number; reason: string; cause?: Cause; evidence?: string }>;
    /** この task を分解元に持つ根(ADR 0384 決定3)、status は盤面に見えるもの。根の側の分解元は `origin_task_id`。 */
    placed_roots: Array<Pick<QueueTask, "id" | "title" | "status">>;
    /** この task の全 session が GitHub の verb で書いた issue・コメント・編集・依存の edge を、呼んだ順に。 */
    github_writes: GitHubWrite[];
    /** 保存された assignee(編集フォームが読む素の値)。`assignee` は一覧と同じ解決後の値(issue #1208)。 */
    raw_assignee: string | null;
    landing?: LandingAnnotation | null;
    approval?: ApprovalAnnotation | null;
    moved?: MovedPin[];
    blocking?: string | null;
    needs_comment?: string[];
    free_text?: boolean;
    settled_by_observation?: SettledByObservation | null;
    landing_state?: LandingState | null;
    landing_wait?: RootLandingWait | null;
    /** question でない行だけ: 完了した成果がまだ着地していないか(`WaitedFor` の同名の欄と同じ)。 */
    yet_to_land?: boolean;
    /** question 行は cancel option の、それ以外はその task の直接 cancel の、捨てられる done の work(ADR 0271 決定4)。 */
    discards: TitledTask[];
    /** ADR 0384 決定4: cancel で倒れる未決着の分解元つきの根。 */
    falling_roots: TitledTask[];
    room_rca_choice?: RoomRcaChoice | null;
    option_descriptions?: Record<string, string>;
    recipient?: RecipientAnnotation | null;
    held_checkout?: HeldCheckoutAnnotation | null;
    allowlist_refusals?: AllowlistRefusalSummary | null;
    only_this_target?: boolean;
    cancel_may_end_interview?: boolean;
    /** ADR 0374 決定1・2: タスクブランチを持つか(`task_branch_created`)と、書き始めたか(`task_work_started`)—— 完了の dialog が必須の記録と
     *  text C4 をタスクブランチを持つ人間担当の work にだけ出す。 */
    has_task_branch: boolean;
    started: boolean;
    /** ADR 0492 決定9: 盤面のバグがこの task のブランチへの配達を止めた、開いている question(無ければ null)—— 下の task の内容が届くまで pickup されない理由。 */
    delivery_stopped_by: string | null;
    /** タスクブランチを持つ task だけ: 人間担当の work 自身の作業台の在り処(disk に無ければ null)。 */
    workbench?: string | null;
    /** 作業台が disk にある間だけ: そこへ移るコマンドと clone の remote に足すコマンド(ADR 0374 決定2)。 */
    workbench_commands?: string[];
    completion_criteria: string;
    review_flag: number;
    review_by: string[] | null;
    /** ADR 0453 決定4: 人間担当の未決着の task(question を除く)だけ —— その完了に見せる答える項目(宣言の順)。宣言が不正か読めなければ null。 */
    items_to_answer?: readonly ItemToAnswer[] | null;
    /** ADR 0453 決定6: `items_to_answer` を持つ task のうち、PR で着地する根で workspace が宣言しているときだけ —— その PR 本文の形。 */
    pr_body_form?: PrBodyDeclaration;
    /** Interview の root だけ: 面接室のホスト上の在り処(まだ開いていなければ null)と最新の出題の head(出題前は null)(ADR 0273 決定1・3)。 */
    interview_room?: string | null;
    posed_head?: string | null;
  };
  "GET /api/your-tasks": Array<Pick<QueueTask, "id" | "title" | "issue_live_state" | "issue_reference" | "waiting_on"> & { blocking: string | null }>;
  "GET /api/pause": {
    halts: BoardHalt[];
    /** `GET /api/queue` の同名の欄と同じ(ADR 0347 決定3)。 */
    pendingReclaim?: string;
    /** Provider → 窓 → arm の状態(null は未 arm)。キーの集合は Spend-down の既知の組で、
     *  正本は src/spend-down.ts の SPEND_DOWN_WINDOWS —— WebUI はここに在る窓にだけ入口を出す。
     *  resetsAt は結んだ窓の reset、null は次に開く窓への arm(ADR 0260)。 */
    spendDown: Record<string, Record<string, { activatedAt: string; resetsAt: string | null } | null>>;
    /** 観測に現れない窓の行も Spend-down の入口を出すか決めるので、窓ごとの使用量でなくここに置く。 */
    humanShares: HumanShare[];
    providerUsage?: ProviderUsage[];
  };
  "POST /api/spend-down": Pick<WireContract["GET /api/pause"], "spendDown">;
  /** 形の不正と、リセット直後の拒否(ADR 0260 決定4)。 */
  "POST /api/spend-down 400": { error: string };
  /** 会話の一覧(ADR 0552 決定3)。盤面が並べた順。 */
  "GET /api/conversations": {
    conversations: Array<
      Pick<WireContract["GET /api/conversations/:id"], "title" | "type" | "state" | "waiting_for_answer" | "cancelled"> & {
        /** 根の task の id。 */
        id: string;
        workspace: string | null;
        /** 根の task 自身の、通した完了の結論。 */
        conclusion: string | null;
        /** 根の完了に作った文があるときだけ(ADR 0552 決定3)。 */
        conclusion_text?: string;
        /** `entries` が未読の全部で、残りは内訳 —— 0件の種類は欄が無い。 */
        unread: { entries: number; decisions?: number; findings?: number; cautions?: number };
      }
    >;
  };
  /** 根の task 1つの会話(ADR 0552 決定1)。`entries` は書かれた順。 */
  "GET /api/conversations/:id": {
    /** 根の task の id。 */
    id: string;
    title: string;
    /** 根の task の種類。 */
    type: BoardTask["type"];
    state: "landing_decision" | "ended" | "in_progress";
    /** 着地の question のほかに、答えを待つ question が開いている。 */
    waiting_for_answer: boolean;
    cancelled: boolean;
    /** この根を別の workspace から置いた会話と、ここから別の workspace に置いた根の会話。 */
    origin: { conversation_id: string; title: string } | null;
    placed_roots: Array<{ id: string; title: string }>;
    tasks: Array<{ id: string; title: string }>;
    /** 走り始めた順。 */
    sessions: ConversationSession[];
    entries: Array<{ id: number; created_at: string; task_id: string; actor_id: string; unread: boolean } & ConversationContent>;
    /** 作った文。メモの分も入る。無い記録は元の文で読む。 */
    texts: ConversationTexts;
    /** 終わった session に、これから作れる文がまだある。 */
    missing_texts: boolean;
  };
  /** 会話の session 1つの経緯。`steps` は起きた順。 */
  "GET /api/conversations/:id/sessions/:session": Pick<ConversationSession, "notes" | "operations"> & { steps: ConversationStep[] };
  /** `handed` は、この1回が修理へ渡した異議の数。 */
  "POST /api/conversations/:id/hand-over": { handed: number };
  /** 作れなかった文を作り終えるか諦めてから答える。結果は会話を読み直して見る。 */
  "POST /api/conversations/:id/texts": { ok: true };
  "GET /api/triage": {
    session: { id: number } | null;
    queue: Array<QueueTask & { front_inserted: boolean }>;
    scratchpad: ScratchpadLine[];
  };
  "POST /api/triage/scratchpad": ScratchpadLine;
  "POST /api/triage/close": {
    /** 値集合の正本は src/triage.ts の TriageCommitResult(移送は issue #352)。 */
    outcome: "closed_now" | "already_closed_by_timeout" | "no_open_session";
    closed_at: string | null;
  };
  "GET /api/registry/candidates": {
    assignees: string[];
    builtIns: string[];
    workspaces: string[];
    icons: Record<string, string>;
    /** `parent_id` の下の子を担当なしで登録すると写される担い手(ADR 0459 決定7)。いないか、まだ実行されていなければ無い。 */
    lineageAssignee?: string;
  };
  "POST /api/translate":
    | {
        status: "translated";
        /** memory_entry の訳は title と text で来る(src/translation.ts の translateMemoryEntry)。 */
        title?: string;
        text?: string;
        purpose?: string;
        items?: Array<{ title: string; detail?: string }>;
      }
    | { status: "throttled" };
  /** 人間の分解の子は、親の作業台に取り込まれていない commit があれば警告の1行を添える(spec #3273 group C)。 */
  /** notice: 登録が承認するタイトル・本文の書き手を盤面が信頼しないときの名指し(ADR 0451 決定6)。 */
  "POST /api/tasks": Pick<BoardTask, "id" | "type"> & { warning?: string; notice?: string };
  /** `poll_fired`: 先頭への move が run now として poll を撃ったか(ADR 0524 決定5)—— 画面の toast はこれを言う。 */
  "POST /api/tasks/:id/move": BoardTask & { poll_fired: boolean };
  /** 人間の「別の workspace に置く」が登録した分解元つきの根(ADR 0384 決定3)。 */
  "POST /api/tasks/:id/place": BoardTask;
  /** 観測決着も 200 で、印が回答は記録されていないことを言う(ADR 0265 決定7)。status は答えた後の question —— 盤面が checkout を持つ間の答えは
   *  question を閉じず `todo` のまま(ADR 0485 決定2)。 */
  "POST /api/tasks/:id/answer": SettledMark & Pick<BoardTask, "status">;
  /** 人間担当の task の完了。作業台を残した完了は text C7 を `notice` に添える(spec #3273)。 */
  "POST /api/tasks/:id/complete": BoardTask & { notice?: string };
  /** ADR 0374 決定2: 書き始めた作業台の在り処。 */
  "POST /api/tasks/:id/start-work": { path: string };
  /** `take_in_work` の応答(spec #3273 text C6)。 */
  "POST /api/tasks/:id/take-in": { message: string };
  /** 登録の門の 422(src/human-verbs.ts の issue_rejected)。`api()` のキーには出ない。 */
  "POST /api/tasks 422": { missing: string; suggested_comment: string };
  /** 扉が投稿した comment を記録できなかった(src/human-verbs.ts の unrecorded、ADR 0451 決定2)—— comment は GitHub に載っている。 */
  "POST /api/issue-comments 500": { error: string; kind: "unrecorded" };
  "POST /api/tasks/:id/cancel 400": CancelRefusal;
  /** 打ち切りの回答は、走っている task を直接 cancel と同じ形で名指して拒む(ADR 0555 決定5)。 */
  "POST /api/tasks/:id/answer 409": CancelRefusal;
  "POST /api/tasks/draft": {
    title: string;
    purpose: string;
    completion_criteria: string;
    assignee?: string;
    workspace?: string;
    risk_flag?: boolean;
    review_flag?: boolean;
  };
  /** `answers` の欄名は task の `items_to_answer`。`missing` は完了が拒む欠けた名前 —— `pr_body` は、タスクブランチを持つ根なら着地する中身があるかを判じずに載せる(判じるのは完了)。 */
  "POST /api/tasks/:id/complete/draft": HumanTaskLogInput & { missing: string[] };
  /** ADR 0485 決定3: 盤面が持つ checkout の file の一覧(lstat、`.git` の下は出さない)—— 上限で止まれば complete が偽。 */
  "GET /api/tasks/:id/held-checkout": { entries: Array<{ path: string; size: number; kind: "file" | "symlink" | "other" }>; complete: boolean };
  /** ADR 0485 決定3: 一覧が出した regular file の中身 —— binary は大きさだけ、上限を超えれば先頭だけ(truncated)。 */
  "GET /api/tasks/:id/held-checkout/file": { path: string; size: number; binary: boolean; truncated: boolean; content?: string };
  /** ADR 0485 決定3: 取り置きの question の pickup が取り置いた ref の名前。 */
  "GET /api/tasks/:id/kept-work": { refs: string[] };
  /** ADR 0485 決定3: 一覧が出した ref 1つの差分(上限を超えれば先頭だけ)。`base` は始点 —— タスクブランチの tip か fork 元との merge-base、共有する
   *  始点が見つからなければ空の tree。`excluded` は worktree の取り置きに入っていない path(差分に削除と出ても worker の削除ではない)。commit でない
   *  object は種類と大きさだけ。 */
  "GET /api/tasks/:id/kept-work/diff":
    | { ref: string; type: "commit"; base: { from: "task_branch" | "fork_source" | "empty_tree"; commit?: string }; excluded: string[]; truncated: boolean; diff: string }
    | { ref: string; type: "tree" | "blob" | "tag"; size: number };
  "GET /api/push/vapid-public-key": { publicKey: string | null };
  "GET /api/settings/timezone": { tz: string };
  "GET /api/settings/display-language": { language: string; options: readonly string[] };
  "GET /api/settings/conversation-text": { setting: ConversationTextSetting };
  "GET /api/github-issues": { issues: Array<{ number: number; title: string }>; truncated: boolean };
  "GET /api/pending-dumps": ScratchpadLine[];
  "GET /api/workspaces": {
    workspaces: Array<{
      name: string;
      path?: string;
      repo?: string;
      branch?: string;
      notes?: string;
      protected: boolean;
      protectionReason?: "registry_repository" | "unreadable_registry_origin";
      review_allowed_commands?: string[];
      allowed_domains?: string[];
      web_fetch_any_site?: boolean;
      accepted_third_party_servers?: string[];
      head_repo?: string;
      human_merge_paths?: string[];
      instruction_paths?: string[];
      issue_state_labels?: boolean;
      /** workspaces.yaml に書かれたまま(ADR 0453 決定5)—— 手で書いた宣言は形が不正なこともある。`tree_context` は `items_to_answer` が置き換えた宣言の残り。 */
      items_to_answer?: unknown;
      tree_context?: unknown;
      pr_body?: unknown;
    }>;
    /** 値集合の正本は src/workspace.ts の WorkspacesBaseDirSource(ADR 0082 決定1)。 */
    workspacesBaseDir: { path: string; source: "configured" | "default" };
  };
  /** register の門(issue #383)。作業ツリーの信号に clone 入口を提案できない場合、`clone_landing` は null。 */
  "POST /api/workspaces 409": {
    error: string;
    confirm_required: true;
    live_checkout_signals: LiveCheckoutSignal[];
    clone_landing: string | null;
    claude_settings_unhideable_warning?: string;
  };
  "PATCH /api/workspaces/:name 409": DangerousValuesConflict | { error: string; confirm_required?: never };
  /** `saved` は宣言が書けた後の失敗 —— 出元 repo へ送れなかったタスクブランチ(issue #3563)。 */
  "PATCH /api/workspaces/:name 502": { error: string; saved?: true };
  /** 残る checkout の場所(ADR 0087 決定4)。`labelled_issues` は盤面の状態の label が残る(かもしれない)issue —— 盤面は記録を消したので、
   *  外すのは人間(spec #5487)。無ければ欄ごと無い。 */
  "DELETE /api/workspaces/:name": { checkout: string; labelled_issues?: Array<{ issue_repo: string; number: number }> };
  /** `open_workbench` の応答(spec #3273 text A14)。 */
  "POST /api/workspaces/:name/workbench": { message: string };
  /** publish の成功文: 送った範囲と次の手順(issue #3563)。 */
  "POST /api/workspaces/:name/publish": { message: string };
  "DELETE /api/workspaces/:name 409": DeletionConflict & { landing_ends?: LandingEndingTask[] };
  "GET /api/agents": {
    agents: Array<{
      name: string;
      icon?: string;
      description: string;
      systemPrompt: string;
      authority: string;
      provider: string;
      /** 盤面の既定ティア(ADR 0410 決定1)。無い = 盤面既定で走る。 */
      tier?: string;
      skills: string[];
      injectSkills?: string[];
      unlockSkills?: string[];
      /** 指示の保守役(ADR 0448 決定3)。 */
      instructionMaintainer?: true;
      builtin?: true;
      shadowsBuiltIn?: true;
    }>;
    /** registry に無い名前の既定ティアの行(孤児、ADR 0410 決定5)。 */
    orphanTiers: readonly AgentTierRow[];
    authorityProfiles: string[];
    providers: readonly Option[];
  };
  "POST /api/agents": { shadows_built_in?: true };
  /** ADR 0448 決定3: 指示の保守役の宣言を立てる保存(危険な値の確認)。 */
  "POST /api/agents 409": DangerousValuesConflict;
  "PATCH /api/agents/:name 409": DangerousValuesConflict;
  "DELETE /api/agents/:name 409": DeletionConflict;
  "GET /api/profiles": {
    profiles: Array<{
      name: string;
      guidance: string;
      assignable_to?: string[];
      merge?: string;
      outward_ceiling: string;
    }>;
  };
  "POST /api/profiles 409": DangerousValuesConflict;
  "PATCH /api/profiles/:name 409": DangerousValuesConflict;
  "DELETE /api/profiles/:name 409": DeletionConflict;
  "GET /api/skills": { skills: string[]; degraded: boolean };
  "GET /api/settings/quiet-hours": { start: string; end: string; tz: string };
  "POST /api/settings/quiet-hours": { start: string; end: string };
  "GET /api/settings/human-shares": { shares: HumanShare[] };
  "POST /api/settings/human-shares": HumanShare;
  "GET /api/settings/provider-pace-offsets": { offsets: Array<{ provider: string; window: string; offset: number }> };
  "GET /api/settings/execution": {
    /** quarantine_question_id: 行の Quarantine(ADR 0184 決定6)の開いている question。null = 走れる行。 */
    table: ReadonlyArray<{ provider: string; tier: string; model: string; effort: string | null; price_in: number; price_out: number; quarantine_question_id: string | null }>;
    providerRank: readonly string[];
    priority: string;
    /** review task の並べ方(ADR 0111 追記10)。`priority` は work 用。 */
    reviewPriority: string;
    learnerPromoted: boolean;
    defaultTier: string;
    /** 盤面自身の判断の段(振り返り Board call と周期 meta-review、ADR 0200 決定4)。 */
    judgementTier: string;
    providers: readonly Option[];
    /** 盤面の段の一覧、順序どおり(ADR 0200 決定1・3)。 */
    tiers: ReadonlyArray<{ name: string; description: string }>;
    /** agent の既定ティアの行(ADR 0410 決定1)、registry から消えた agent の行も載る。 */
    agentTiers: readonly AgentTierRow[];
    priorities: readonly string[];
  };
  "GET /api/settings/memory": MemorySettings;
  "POST /api/settings/memory": MemorySettings;
  "GET /api/settings/meta-review": MetaReviewSettings;
  "POST /api/settings/meta-review": MetaReviewSettings;
  "GET /api/settings/meta-review/status": Record<"memory" | "routing", MetaReviewStatus>;
  "POST /api/settings/meta-review/first": { id: string };
  "GET /api/settings/memory/entries": {
    entries: Array<{
      id: number;
      /** 値集合の正本は src/memory.ts の MemoryEntryFields["kind"](移送は issue #352)。 */
      kind: "knowledge" | "behavior" | "definition" | "exemplar";
      state: string;
      scope: string | null;
      path: string;
      title: string;
      text: string;
      original: { title: string; text: string; language: string } | null;
      addressee: string | null;
      author: { activity: string };
      invalidation_reason: string | null;
      successor_id: number | null;
      /** 無効化の書き手(src/memory.ts の InvalidatedBy)。無効化されていなければ null。 */
      invalidated_by: { question_id: string } | { activity: string } | { worker: string } | null;
      /** 復元の複製の id(ADR 0163 追記 #1059)。復元していなければ null。 */
      restored_as: number | null;
      /** superseded でこの行を後継に指す id(ADR 0162 の畳みの跡)。 */
      replaced_ids: number[];
      /** 孤立の印(ADR 0173 決定5): 宛先の agent・scope の workspace のどちらが registry に無いか。registry の無い盤面では欄が無い。 */
      orphaned?: "addressee" | "scope" | "both" | null;
      cause: string | null;
      /** 書いた時点の記録(ADR 0435 決定1・2)。盤面全体と、記録の無い行はどちらも null。 */
      declared_repo: string | null;
      declared_commit: string | null;
      /** 値集合の正本は src/memory.ts の MemorySource。event の ref が自身の id なら出所は作成 event(事例なし)。 */
      source: { kind: "commit"; ref: string; declared_repo?: string | null; declared_commit?: string | null } | { kind: "event" | "decision"; ref: number };
      /** Exemplar のみ(src/memory.ts の ExemplarAnnotation)。 */
      annotations?: Array<{
        anchor: "whole" | { field: "decision" | "steering" | "task_log"; quote: string };
        polarity: "imitate" | "avoid";
        text: string;
        original?: { text: string; language: string };
      }>;
    }>;
  };
  "POST /api/settings/memory/knowledge 409": OneTreeConflict;
  "POST /api/settings/memory/definitions 409": OneTreeConflict;
  "POST /api/settings/memory/behaviors 409": OneTreeConflict;
  "POST /api/settings/memory/exemplars 409": OneTreeConflict;
  "POST /api/settings/memory/entries/:entry_id/move 409": OneTreeConflict;
  "POST /api/settings/memory/branches/move 409": OneTreeConflict;
  "POST /api/settings/memory/entries/:entry_id/restore 409": OneTreeConflict;
  /** 撃ち直しを打ち切った振り返り Board call(src/retrospective.ts の listHaltedRefires、ADR 0164 決定5 / ADR 0172 決定3)。
   *  配分評価の行は review と被レビュー task(target は review の task_completed event の id)、起草と第2回の行は entry と
   *  その帰責(target は起草なら帰責 event の id、第2回なら異議群の最初の異議 event の id(ADR 0170 決定4)、cause は entry の
   *  今の判定で、最後の異議群が未帰責なら null)。停止の帰責の行は entry を持たず停止の理由(target は停止 event の id、ADR 0310 決定3)。
   *  停止の帰責からの起草の行も entry を持たず停止の理由と、その判定の cause と round(target は判定 event の id、ADR 0310 決定4)。 */
  "GET /api/settings/execution/halted-refires": {
    halted: Array<
      { target: number; task: { id: string; title: string }; last_failure: { reason: string; at: string } } & (
        | { refire: "allocation"; review: { id: string; title: string } }
        | { refire: "stop_attribution"; stop: { reason: string } }
        | { refire: "draft"; stop: { reason: string }; cause: Cause; round: "initial" | "after_rca" }
        | { refire: "draft" | "second_round"; entry: { id: number; text: string }; cause: Cause | null; round: "initial" | "after_rca" }
      )
    >;
  };
  /** 応答予算の床の記録の行(src/response-budget.ts の listFloorRows、ADR 0219 決定2): (surface, verb) ごとに1行。 */
  "GET /api/settings/response-floors": {
    floors: Array<{ surface: "management" | "worker"; verb: string; count: number; last_at: string; max_bytes: number; last_task_id: string | null }>;
  };
  /** 事例の case 描画(src/memory.ts の MemoryCase、ADR 0153 決定3): log の行なら本文と steering と session の記録、session なら記録だけ。 */
  "GET /api/settings/memory/cases/:event_id":
    { task_log: string[] } & ({ decision: string; steering: string[] } | { decision?: undefined });
  "POST /api/settings/display-language": { language: string };
  "POST /api/settings/conversation-text": { setting: ConversationTextSetting };
  "GET /api/settings/github": { loggedIn: boolean };
  /** 翻訳の呼び出し1回 = 1行(src/board-call-usage.ts の listTranslationUsage、ADR 0296 決定5 / ADR 0299 決定2)。created_at の古い順、同時刻は記録順。 */
  "GET /api/translate/usage": {
    records: Array<{
      usage: {
        input_tokens: number;
        output_tokens: number;
        /** null は測れない(Codex は費用を返さない)—— 0 ではない */
        estimated_cost_usd: number | null;
      };
    }>;
  };
}
