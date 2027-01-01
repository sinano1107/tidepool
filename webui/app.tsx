const WASH_MS = 1250;

const tabs = [
  { key: 'triage', label: 'Triage', icon: 'sunrise' },
  { key: 'board', label: 'Board', icon: 'columns-3' },
  { key: 'queue', label: 'Queue', icon: 'list-ordered' },
  { key: 'register', label: 'Register', icon: 'plus' },
  { key: 'settings', label: 'Settings', icon: 'settings' },
];

// 盤面全体の停止の kind 語彙はサーバの leaf module が正本 (ADR 0133 決定3)。
// `import type` **文**にしないこと —— このファイルがモジュールになり、トップレベルが
// グローバルから消えて他の .tsx からの参照が全部壊れる。
type HaltKind = import('../src/halt-kind').HaltKind;
/** 観測で閉じた question の札(ADR 0265 決定7)。種類を足して文言を足さないと typecheck が落ちる。 */
const SETTLED_BY_OBSERVATION_COPY = {
  pr_merged: 'board merged · no answer recorded',
  pr_merge_observed: 'observed · PR merged',
  pr_close_observed: 'observed · PR closed',
  auto_merge_requeued: 'observed · the reason to ask went away, so the PR went back to the auto-merge queue',
  pr_promotion_observed: 'observed · PR promoted',
  landing_failure_over: 'observed · the PR no longer fails, or the board no longer handles it',
  landing_failure_replaced: 'observed · replaced by a newer question about this landing',
  closed_pr_nothing_left: 'observed · no work is left under the closed PR',
  root_pr_merged_observed: 'observed · the PR was merged',
  conflict_settled_outside_observed: 'observed · conflict settled outside the board',
  task_branch_lost_observed: 'observed · task branch lost',
  pair_retired_observed: 'observed · this branch no longer waits for this content',
  workspace_deleted_observed: 'observed · workspace registration deleted',
  quarantine_released: 'observed · quarantine lifted',
  quarantine_replaced: 'observed · replaced by a containment breach question',
  routing_proposal_stale: 'observed · routing proposal stale',
  memory_proposal_stale: 'observed · memory proposal stale',
} satisfies Record<import('../src/wire-contract').SettledByObservation, string>;
/** done の work の行の着地の状態の札(ADR 0265 決定7)。状態を足して文言を足さないと typecheck が落ちる。 */
const LANDING_STATE_COPY = {
  auto_merge_queue: 'landing · auto-merge queue',
  merge_question: 'landing · merge question',
  merged: 'landing · merged by the board',
  merge_observed: 'landing · merged outside',
  close_observed: 'landing · PR closed',
  withdrawn: 'landing · withdrawn from auto-merge',
  landed: 'landing · landed',
  branch_lost: 'landing · ended — the task branch was lost',
  // ADR 0421 決定2: PR を持つ task は、行の写しが PR が残ることを足す
  workspace_deleted: 'landing · ended — the workspace registration was deleted',
  dropped: 'landing · dropped by a human — its branch and any PR were left as they are',
} satisfies Record<import('../src/wire-contract').LandingState, string>;
type WaitedFor = import('../src/wire-contract').WaitedFor;
type WaitedRoot = Extract<WaitedFor, { kind: 'root' }>;
type WaitedIssue = Extract<WaitedFor, { kind: 'issue' }>;
type WaitedWork = Extract<WaitedFor, { kind: 'undelivered' }>;
type WaitedQuestion = Extract<WaitedFor, { kind: 'question' }>;
const shortId = (id: string) => id.slice(0, 8);
/** 取り分の停止が言う量。Provider の利用枠と読めない名前にする(#5330)。量を足して文言を足さないと typecheck が落ちる。 */
const ALLOTMENT_COPY = {
  memory: 'memory',
  pids: 'process count',
  disk: 'disk space',
  inodes: 'file count',
  transcript: 'transcript size',
  stderr: 'stderr size',
  hook_ledger: 'hook ledger size',
  subagent_ledger: 'subagent ledger size',
  tip: 'copied work size',
} satisfies Record<Extract<WaitedQuestion, { quarantine: 'workerAllotment' }>['resource'], string>;
/** 答えるべき question が止めている資源の文(ADR 0543 決定5)。Quarantine の種類を足して文言を足さないと typecheck が落ちる。 */
const stoppedResourceText = (waited: WaitedQuestion): string => {
  switch (waited.quarantine) {
    case 'workspace': return `workspace ${waited.workspace} is stopped`;
    case 'agent': return `agent ${waited.agent} is stopped`;
    case 'workspaceContainment': return `${waited.harness} is stopped in workspace ${waited.workspace}`;
    case 'skillInjection': return `agent ${waited.agent} is stopped in workspace ${waited.workspace} (missing skills)`;
    case 'workspaceDeclaration': return `agent ${waited.agent} is stopped in workspace ${waited.workspace} (invalid registry entry)`;
    case 'workerAllotment': return `its session reached the board's limit on ${ALLOTMENT_COPY[waited.resource]}`;
    case 'ghVersion': return "the board's gh is not the pinned version";
    case 'proxiedServer': return `MCP server ${waited.server} cannot be used`;
  }
};
type WaitedExecution = Extract<WaitedFor, { kind: 'execution' }>;
type ProviderWait = import('../src/wire-contract').ProviderWait;
/** 使用量を観測できていない Provider の文。状態を足して文言を足さないと typecheck が落ちる。 */
const UNREAD_USAGE_COPY = {
  unauthorized: "refuses the board's credentials",
  unobservable: 'usage cannot be read',
  absent: 'has no credentials on this board',
} satisfies Record<Extract<ProviderWait, { kind: 'usage' }>['status'], string>;
/** 実行設定の候補を外す理由の文(ADR 0543 決定4)。question の id は呼び手が添える。種類を足して文言を足さないと typecheck が落ちる。 */
const providerWaitText = (provider: string, reason: ProviderWait): string => {
  switch (reason.kind) {
    case 'usage': return `${provider} ${UNREAD_USAGE_COPY[reason.status]}`;
    case 'window': return `${provider} opens ${usageTime(reason.opens_at)}`;
    case 'no_tier_row': return `${provider} has no row for tier ${reason.tier}`;
    case 'undeclared': return `${provider} is not a provider of its agent`;
    case 'question': return stoppedProviderText(provider, reason);
  }
};
const stoppedProviderText = (provider: string, reason: Extract<ProviderWait, { kind: 'question' }>): string => {
  switch (reason.quarantine) {
    case 'providerAuth': return `${provider} authentication is unavailable`;
    case 'harnessContainment': return `${provider} is stopped: ${reason.harness} containment is not established`;
    case 'harnessContainmentUnobservable': return `${provider} is stopped: the ${reason.harness} containment check got no answer`;
    case 'workerMcpReachability': return `${provider} is stopped: ${reason.harness} workers cannot reach the board`;
    case 'workspaceContainment': return `${provider} is stopped: ${reason.harness} cannot be contained in workspace ${reason.workspace}`;
    case 'tableRow':
    case 'interviewTarget': return `${provider} refused ${reason.model}`;
    case 'tableRowEffort':
    case 'interviewTargetEffort': return `${provider} cannot run ${reason.model} at ${reason.effort === null ? 'no effort' : `effort ${reason.effort}`}`;
  }
};
/** 観測不能の question は、盤面の測り直しが通れば答えなしで閉じる(ADR 0537 決定4)ので、答えが要るとは言わない。 */
const providerQuestionNote = (reason: Extract<ProviderWait, { kind: 'question' }>): string =>
  reason.quarantine === 'harnessContainmentUnobservable' ? ` (question ${shortId(reason.question_id)})` : ` ${needsAnswer(reason.question_id)}`;
/** 走れるようになる道はどれか1つでよく、道の中の理由は全部が消えないと走れない。 */
const waitedExecutionText = ({ any_of }: WaitedExecution): string =>
  any_of.map(({ provider, all_of }) =>
    all_of.map((reason) => providerWaitText(provider, reason) + (reason.kind === 'question' ? providerQuestionNote(reason) : '')).join(' and ')).join(', or ');
const waitedExecutionDetail = ({ any_of }: WaitedExecution, chip: (id: string) => React.ReactNode): React.JSX.Element => <>
  {any_of.length > 1 ? 'Runs once any one of these is over: ' : 'Runs once this is over: '}
  {any_of.map(({ provider, all_of }, i) => <React.Fragment key={i}>
    {i > 0 && ', or '}
    {all_of.map((reason, j) => <React.Fragment key={j}>
      {j > 0 && ' and '}{providerWaitText(provider, reason)}{reason.kind === 'question' && <> {chip(reason.question_id)}</>}
    </React.Fragment>)}
  </React.Fragment>)}.
</>;
const needsAnswer = (questionId: string) => `(question ${shortId(questionId)} needs an answer)`;
/** 根を待つ行の理由(ADR 0413 決定3・4 / ADR 0543 決定2)—— 文言は画面が持つ(ADR 0102 決定5)。事情を足して文言を足さないと typecheck が落ちる。 */
const waitedRootText = (waited: WaitedRoot): string => {
  switch (waited.reason) {
    case 'pr_closed': return 'PR closed';
    case 'landing_dropped': return 'root dropped';
    case 'overlap_landing': return `overlaps #${waited.pr_number} (landing first)`;
    case 'overlap_resolver': return `overlaps resolver ${shortId(waited.task_id)} (goes first)`;
  }
};
/** 根を待つ task の詳細の文 —— 塞ぐ根なら出口まで言う(ADR 0413 決定3)。`root` は根か先の解き手の id のチップ。事情を足して文を足さないと typecheck が落ちる。 */
const waitedRootDetail = (waited: WaitedRoot, root: React.ReactNode): React.JSX.Element => {
  switch (waited.reason) {
    case 'pr_closed': return <>Will not run: PR #{waited.pr_number} of {root} was closed outside the board. Reopen the PR on GitHub and merge it — once the board sees the merge, this task runs and lands as a root of its own. The board checks the PR about every ten minutes, so this task can stay blocked for that long after the merge. Or cancel this task.</>;
    case 'landing_dropped': return <>Will not run: {root} was dropped with {waited.pr_number === null ? 'the branch it pushed' : `PR #${waited.pr_number}`} left as it was. Cancel this task; register the work again if it is still wanted.</>;
    case 'overlap_landing': return <>Waits for PR #{waited.pr_number} of {root}: it changes some of the same files and lands first.</>;
    case 'overlap_resolver': return <>Waits for {root}: it resolves a conflict over some of the same files and goes first.</>;
  }
};
/** 届いていない成果の名前。`task` は運ばれる側の task —— 保護ブランチから運ぶ依存の成果には無い。種類を足して文言を足さないと typecheck が落ちる。 */
const WAITED_WORK_COPY = {
  below: 'work',
  dependency: 'dependency work',
} satisfies Record<WaitedWork['reason'], string>;
const waitedWorkText = ({ reason, task_id, question_id }: WaitedWork): string => {
  const work = WAITED_WORK_COPY[reason] + (task_id ? ` of ${shortId(task_id)}` : '');
  return question_id ? `delivery of ${work} stopped ${needsAnswer(question_id)}` : `${work} not delivered yet`;
};
/** `questionShown` は、同じ question を前の1件がもう描いたか —— 詳細は同じ question を2回描かない。 */
const waitedWorkDetail = ({ reason, task_id, question_id }: WaitedWork, chip: (id: string) => React.ReactNode, questionShown: boolean): React.JSX.Element => {
  const work = <>{WAITED_WORK_COPY[reason]}{task_id && <> of {chip(task_id)}</>}</>;
  if (!question_id) return <>Waits for {work}, which the board has yet to bring to the branch this task starts from.</>;
  return questionShown ? <>Waits for {work}, whose delivery stopped with it.</> : <>Waits for {work}, which the board failed to deliver. Answer {chip(question_id)} to go on.</>;
};
/** 保護ブランチを待つ理由の文(ADR 0516 決定3)。理由を足して文を足さないと typecheck が落ちる。 */
const PROTECTED_BRANCH_WAIT_COPY = {
  failure: 'whose CI is red',
  cancelled: 'whose CI was cancelled',
  unreported: 'whose CI has not reported',
} satisfies Record<NonNullable<import('../src/wire-contract').LandingWait['ci_protected_branch_wait']>['result'], string>;
/** `landing.conflict_awaits_merge` の文(ADR 0482 の Status 追記)—— 人間の回答で進むので、`landingWaitText` には混ぜない。 */
const LANDING_CONFLICT_COPY = 'conflicts with the protected branch — answer merge and the board resolves it, then answer merge again once CI is green';
type QueueReason = import('../src/wire-contract').QueueReason;
const CI_REPAIR_WAIT_COPY = 'waits for its CI repair';
const CONTENT_LEFT_BEHIND_COPY = 'some finished work is missing from what would merge';
/** 無人 merge のキューに PR が残る待ちの文(ADR 0549 決定2)。種類を足して文を足さないと typecheck が落ちる。 */
const QUEUE_WAIT_COPY = {
  ci: 'waits for its CI to pass',
  landing_gate: 'waits for attached children or objections to settle',
  ci_repair: CI_REPAIR_WAIT_COPY,
  ci_rerun: 'waits for the CI jobs the board re-ran',
  catch_up: 'waits for the board to merge the protected branch in and re-run its CI',
  retest_turn: 'waits for another PR that is re-running its CI first',
  protected_branch_ci: "waits for the protected branch's CI",
  conflict: 'waits for a merge conflict to be resolved',
  question: 'waits for your answer to an open question',
  content_left_behind: CONTENT_LEFT_BEHIND_COPY,
} satisfies Record<Extract<QueueReason, { waiting: unknown }>['waiting'], string>;
/** 同じく失敗の文 —— 待ちと読み分けられるよう、`queueReasonText` が頭に failing と付ける。 */
const QUEUE_FAILURE_COPY = {
  pr_unreadable: 'the board cannot read the PR from GitHub',
  head_uncomparable: 'the board cannot compare the head it pushed with the finished work',
  step_failed: 'the board hit an error while handling the PR, and tries again every minute',
} satisfies Record<Extract<QueueReason, { failing: unknown }>['failing'], string>;
const queueReasonText = (reason: QueueReason): string => 'waiting' in reason ? QUEUE_WAIT_COPY[reason.waiting] : `failing: ${QUEUE_FAILURE_COPY[reason.failing]}`;
/** 着地が動いていない理由の文 —— 盤面の札と task の詳細と triage の merge 判断が同じ文を出す。`ci_repair` は修理の担当を選ぶ question のこともあるので、
 *  修理が走っているとは言わない(CI 修理と保護ブランチの待ちは ADR 0516 決定3・5)。積み残し(門ではない別の待ち —— ADR 0231 決定3)は、昇格を abandon した後は盤面が運ばないので、運んでいる途中とは言わない。 */
const landingWaitText = ({ ci_repair, ci_protected_branch_wait: wait, content_left_behind, queue_reason, remote }: import('../src/wire-contract').RootLandingWait): string =>
  [
    ci_repair && CI_REPAIR_WAIT_COPY,
    wait && `waits for the protected branch, ${PROTECTED_BRANCH_WAIT_COPY[wait.result]}`,
    content_left_behind && CONTENT_LEFT_BEHIND_COPY,
    queue_reason && queueReasonText(queue_reason),
    remote && `waits for the remote, which has not let the landing through since ${usageTime(remote.since)}: ${remote.cause.split('\n')[0]}`,
  ].filter(Boolean).join(' · ');
/** 待っている依存の1件の文(ADR 0528 決定8)。相手の issue を持つ task の状態と、祖先から下った待ちならその祖先の issue までを言い、task の id は詳細だけが添える。 */
const waitedDependencyText = (waited: WaitedIssue): string => {
  const from = waited.inherited_from;
  return from ? `${waitedIssueText(waited)} via ${from.repo}#${from.number}` : waitedIssueText(waited);
};
const waitedIssueText = (waited: WaitedIssue): string => {
  if (waited.reason === 'unreadable') return `${waited.count} ${waited.count === 1 ? 'issue' : 'issues'} the board cannot read`;
  const { repo, number, task } = waited;
  if (!task) return `${repo}#${number} (no task on the board)`;
  if (task.status !== 'done') return `${repo}#${number} (${task.status})`;
  const landing = task.landing_state ? LANDING_STATE_COPY[task.landing_state] : task.yet_to_land ? 'waiting to land' : 'nothing left to land';
  return `${repo}#${number} (done · ${landing}${task.yet_to_land ? '' : ', issue still open'})`;
};
type WaitedServer = Extract<WaitedFor, { kind: 'mcp_server' }>;
/** 待っている代理サーバの文(ADR 0327 決定7)。事情を足して文を足さないと typecheck が落ちる。 */
const waitedServerText = (waited: WaitedServer): string => {
  switch (waited.reason) {
    case 'not_configured': return `MCP server ${waited.server} is not set up on this board`;
    case 'in_use': return `MCP server ${waited.server} is in use by ${shortId(waited.task_id)}`;
  }
};
const waitedServerDetail = (waited: WaitedServer, chip: (id: string) => React.ReactNode): React.JSX.Element => {
  switch (waited.reason) {
    case 'not_configured': return <>Waits for MCP server {waited.server}: this board has no URL for it, or not the host relay's secret. Set it up on the machine the board runs on.</>;
    case 'in_use': return <>Waits for {chip(waited.task_id)}: it is using MCP server {waited.server}, which takes one task at a time.</>;
  }
};
type WaitedRemote = Extract<WaitedFor, { kind: 'remote' }>;
/** remote の用途ごとの、行と詳細の文の書き出し(ADR 0553 決定3)と、詳細の時刻に続く、次にいつ試すか(同 決定4)。用途を足して文を足さないと typecheck が落ちる。 */
const WAITED_REMOTE_COPY: Record<WaitedRemote['reason'], Record<'text' | 'detail', (repo: string) => string> & { retry: string }> = {
  issue_read: {
    text: () => 'GitHub cannot be read',
    detail: (repo) => `Waits for GitHub: the board has failed to read the issues of ${repo}`,
    retry: ', and tries again every minute.',
  },
  workspace_fetch: {
    text: (repo) => `the workspace cannot be fetched from ${repo}`,
    detail: (repo) => `Waits for the workspace's remote: the board has failed to fetch from ${repo}`,
    retry: '. It checks the remote every minute and fetches again once it answers; when the remote answers but the fetch still fails, the next fetch is ten minutes later.',
  },
};
/** 待っている相手の1件の行の文。相手の種類を足して文を足さないと typecheck が落ちる。 */
const waitedForText = (waited: WaitedFor): string => {
  switch (waited.kind) {
    case 'question': return `${stoppedResourceText(waited)} ${needsAnswer(waited.question_id)}`;
    case 'execution': return waitedExecutionText(waited);
    case 'mcp_server': return waitedServerText(waited);
    case 'remote': return `${WAITED_REMOTE_COPY[waited.reason].text(waited.repo)} since ${usageTime(waited.since)}: ${waited.cause.split('\n')[0]}${waited.question_id ? ` (question ${shortId(waited.question_id)})` : ''}`;
    case 'root': return waitedRootText(waited);
    case 'undelivered': return waitedWorkText(waited);
    case 'issue': return waitedDependencyText(waited);
  }
};
/** 行の理由 —— 盤面が決めた順のまま全部並べる(ADR 0543 決定3)。`waits for` は続く依存に1回だけ付ける。
 *  `or` で繋いだ道は、ほかの理由と並べば括る —— 括らないと、ほかの理由もどれか1つでよいと読める(同 決定4)。 */
const waitingOnText = (waiting: WaitedFor[] | undefined) =>
  waiting?.map((waited, i) => {
    const text = waitedForText(waited);
    if (waited.kind === 'execution' && waited.any_of.length > 1 && waiting.length > 1) return `(${text})`;
    return waited.kind === 'issue' && waiting[i - 1]?.kind !== 'issue' ? `waits for ${text}` : text;
  }).join(', ');
const stoppedBy = (waited: WaitedFor, questionId: string | null) => waited.kind === 'undelivered' && questionId !== null && waited.question_id === questionId;
/** 一覧の `i` 件目の詳細の文 —— id のチップを添える。相手の種類を足して文を足さないと typecheck が落ちる。 */
const waitedForDetail = (waiting: WaitedFor[], i: number, chip: (id: string) => React.ReactNode): React.JSX.Element => {
  const waited = waiting[i]!;
  switch (waited.kind) {
    case 'question': return <>Waits for an answer to {chip(waited.question_id)}: {stoppedResourceText(waited)}.</>;
    case 'execution': return waitedExecutionDetail(waited, chip);
    case 'mcp_server': return waitedServerDetail(waited, chip);
    case 'remote': return <>{WAITED_REMOTE_COPY[waited.reason].detail(waited.repo)} since {usageTime(waited.since)}{WAITED_REMOTE_COPY[waited.reason].retry} Latest failure: {waited.cause}{waited.question_id && <> {chip(waited.question_id)}</>}</>;
    case 'root': return waitedRootDetail(waited, chip(waited.task_id));
    case 'undelivered': return waitedWorkDetail(waited, chip, waiting.slice(0, i).some((earlier) => stoppedBy(earlier, waited.question_id)));
    case 'issue': return <>
      waits for {waitedDependencyText(waited)}
      {waited.reason === 'open' && waited.task && <> {chip(waited.task.id)}</>}
      {waited.inherited_from && <> above: {chip(waited.inherited_from.id)}</>}
    </>;
  }
};
/** 盤面のバグが配達を止めた書く先の持ち主の詳細の文(ADR 0492 決定9)。`question` は question の id のチップ。一覧の成果が同じ question を言えば描かない。 */
const DELIVERY_STOP_DETAIL_COPY = (question: React.ReactNode) => <>Waits for work the board stopped delivering to this branch. Answer {question} to retry or discard that work.</>;
/** assignee 名 → アイコン(GET /api/registry/candidates、issue #52)。 */
type AppIcons = Record<string, string | undefined>;
/** サーバ応答の形の正本(ADR 0138)。`api()` がこの表のキーで引く。 */
type WireContract = import('../src/wire-contract').WireContract;
/** キュー画面のスロット行 —— 停止・後始末・空きが同じ1本を書き換える。 */
interface AppSlot {
  color: string;
  line: string;
  meta: string;
  taskId: string | null;
}
type AppToastKind = NonNullable<import('../design-system/components/surfaces/Toast').ToastProps['kind']>;
/** 画面が出す一言。`detail` は JSX も来る(pause の IdChip)。 */
interface AppToast {
  kind: AppToastKind;
  msg: string;
  detail?: React.ReactNode;
  leaving?: boolean;
}
type AppData = ReturnType<typeof mapData>;
/** 画面が一言を出す口 —— App が配り、各ダイアログが呼ぶ。 */
type AppSay = (kind: AppToastKind, msg: string, detail?: React.ReactNode) => void;
/** レジストリ由来の候補(issue #52 の GET /api/registry/candidates)。 */
type AppCandidates = WireContract['GET /api/registry/candidates'];

/** api() が 4xx/5xx で投げるエラー。catch (e) は unknown なので、素の Error に
 *  プロパティを生やす形では呼び手が `status` を撃たれない(#749 User Story 6)——
 *  instanceof で開ける class にしてある。`detail` はサーバの JSON 本文そのもので、
 *  形は端点ごとに違う —— 読む箇所で契約のエラー行(例 'POST /api/tasks 422')に受ける。 */
class ApiError extends Error {
  status: number;
  detail: unknown;
  constructor(message: string, status: number, detail: unknown) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

/** `api()` が受ける表のキー —— エラー応答の行('POST /api/tasks 422')は取得先ではないので外す。 */
type ApiKey = Exclude<keyof WireContract, `${string} ${string} ${string}`>;
/** キーの `:name` セグメントの名前 —— 'GET /api/tasks/:id' → 'id'。 */
type KeyParams<K> = K extends `${string}:${infer P}/${infer R}` ? P | KeyParams<R> : K extends `${string}:${infer P}` ? P : never;
/** `params` はキーの `:name` を埋め(動的セグメントを持つキーでは必須)、`query` は検索文字列になる。 */
type ApiOpts<K> = { query?: Record<string, string>; body?: unknown }
  & ([KeyParams<K>] extends [never] ? { params?: never } : { params: Record<KeyParams<K>, string> });

/** 契約のエラー行('METHOD /path STATUS')で ApiError の本文を読む —— その status の
 *  ApiError でなければ null。本文から契約型への変換は api() と同じくここ1点(ADR 0138 決定3)。 */
function apiErrorDetail<K extends Exclude<keyof WireContract, ApiKey>>(err: unknown, key: K): WireContract[K] | null {
  return err instanceof ApiError && err.status === Number(key.split(' ')[2]) ? (err.detail as WireContract[K]) : null;
}

// 表のキー('METHOD /path')で引けば契約の型が返る —— unknown から契約型への変換は
// この overload の1点だけ(ADR 0138 決定3)。生のパスの形は表に載っていない端点のために残る。
function api<K extends ApiKey>(key: K, ...opts: [KeyParams<K>] extends [never] ? [ApiOpts<K>?] : [ApiOpts<K>]): Promise<WireContract[K]>;
function api(path: `/${string}`, body?: unknown, method?: string): Promise<unknown>;
async function api(pathOrKey: string, bodyOrOpts?: unknown, method = 'POST'): Promise<unknown> {
  let [verb, path, body] = [method, pathOrKey, bodyOrOpts];
  if (!pathOrKey.startsWith('/')) {
    const { params = {}, query, body: optsBody } = (bodyOrOpts ?? {}) as { params?: Record<string, string>; query?: Record<string, string>; body?: unknown };
    [verb, path] = pathOrKey.split(' ') as [string, string];
    path = path.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(params[name]!));
    if (query) path += `?${new URLSearchParams(query)}`;
    body = optsBody;
  }
  const res = await fetch(path, {
    method: verb,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const message = typeof err === 'object' && err !== null && 'error' in err && typeof err.error === 'string' ? err.error : res.statusText;
    // the registration gate's 422 (issue #49) carries structure beyond the
    // message (missing / suggested_comment) — keep it for the caller
    throw new ApiError(message, res.status, err);
  }
  return res.json();
}

// ADR 0063 決定1: the caller-side pacer. All 3 toggle sites (question card,
// log skim, tree context) and the memory entries card route through this one
// `translateTarget` definition, so
// wrapping it here — not in the kit's `runTranslate` — is what makes "every
// switch passes through the same gate" true without touching the kit. The
// kit still fires one call per chunk; this queues them to MAX_CONCURRENT_TRANSLATIONS.
const MAX_CONCURRENT_TRANSLATIONS = 2;
let translationsInFlight = 0;
const translationQueue: (() => void)[] = [];
// ADR 0063 決定4: a queued (not yet dispatched) call cancels on `signal` abort
// and is never sent — a dispatched one is past this gate and always runs to
// completion (its paid tokens shouldn't be thrown away). The listener is
// removed the instant a call dispatches, so aborting after dispatch is a
// no-op — exactly the "sent keeps running" half of the decision.
function paceTranslation(run: () => Promise<TpTranslation>, signal?: AbortSignal) {
  return new Promise<TpTranslation>((resolve, reject) => {
    const dispatch = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      translationsInFlight += 1;
      run().then(resolve, reject).finally(() => {
        translationsInFlight -= 1;
        const next = translationQueue.shift();
        if (next) next();
      });
    };
    const onAbort = () => {
      const i = translationQueue.indexOf(dispatch);
      if (i !== -1) translationQueue.splice(i, 1);
      reject(new DOMException('translation cancelled', 'AbortError'));
    };
    if (translationsInFlight < MAX_CONCURRENT_TRANSLATIONS) {
      dispatch();
    } else {
      if (signal) signal.addEventListener('abort', onAbort);
      translationQueue.push(dispatch);
    }
  });
}

// display-time translation (issue #47 / ADR 0015): the one seam behind every
// kit face's own `onTranslate` prop — { type: 'log_entries', event_ids } |
// { type: 'question' | 'tree_context', task_id }. The server resolves
// cached/throttled/translated; this call never throws on a throttled
// response (that's a 200), only on a genuine request/outage failure, which
// each toggle's own catch renders inline. `signal` (ADR 0063 決定4) is
// optional — only the log skim's fan-out passes one, to cancel unsent
// chunks when its switch is toggled off.
const translateTarget: TpTranslateFn = (target, { signal } = {}) => paceTranslation(() => api('POST /api/translate', { body: target }), signal);

// Web Push (issue #14): applicationServerKey wants raw bytes, the server
// hands back the VAPID public key as URL-safe base64.
function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return undefined;
  return navigator.serviceWorker.register('/sw.js');
}

// Subscribes this installed PWA to push, if the board has push configured at
// all (a null publicKey means no VAPID keys set — push stays off). Reusing
// an existing subscription rather than always minting a fresh one keeps a
// re-visit from silently orphaning the previous device registration.
async function subscribeToPush(registration: ServiceWorkerRegistration | undefined) {
  const { publicKey } = await api('GET /api/push/vapid-public-key');
  if (!publicKey || !registration) return null;
  const existing = await registration.pushManager.getSubscription();
  const subscription = existing ?? await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  });
  await api('/api/push/subscribe', subscription.toJSON());
  return subscription;
}

// transient "just moved to the front" ids — presentation only, never persisted
const RECENT_FRONTS = new Set();
function markFront(id: string) {
  RECENT_FRONTS.add(id);
  setTimeout(() => RECENT_FRONTS.delete(id), 4000);
}

// An issue-backed task's title, live-expanded server-side (issue #49, ADR
// 0016's UI use-moment), carries issue_live_state: suffix the title so
// cached-but-old (stale) and never-fetched (unavailable) are visible at a
// glance; an issue the board does not read (unreadable, ADR 0430) shows its
// recorded repo and number instead. Ordinary tasks have no issue_live_state and pass through as-is.
function liveTitle(t: Pick<import('../src/wire-contract').QueueTask, 'title' | 'issue_live_state' | 'issue_reference'>) {
  if (t.issue_live_state === 'stale') return `${t.title} (out of sync)`;
  if (t.issue_live_state === 'unavailable') return `${t.title} (unavailable)`;
  if (t.issue_live_state === 'unreadable') return `${t.issue_reference ?? t.title} (not read)`;
  return t.title;
}

/** ADR 0485 決定2: 盤面が checkout を持つ間の答えは question を閉じない —— 閉じていなければ開いたままの question を読み直して返す。 */
async function stillOpenQuestion(answered: WireContract['POST /api/tasks/:id/answer'], id: string) {
  return answered.status === 'todo' ? api('GET /api/tasks/:id', { params: { id } }) : undefined;
}

/** 昇格失敗の question の打ち切り(src/tasks.ts の DROP_OPTION)—— cancel option と同じく、倒れるものを脇に出す(ADR 0555 決定5)。 */
const TP_DROP_OPTION = 'drop this work';

// Maps one raw question task into TpQuestionCard's shape — shared by the board's
// question list (mapData) and the push deep-link's single-question view.
function toQuestionCardShape(
  q: Pick<WireContract['GET /api/tasks/:id'], 'id' | 'parent_id' | 'blocking' | 'registrant' | 'purpose' | 'question_items' | 'approval' | 'moved' | 'needs_comment' | 'free_text' | 'question_proposal' | 'question_quarantine_kind' | 'question_cancel_option' | 'conversation_id'> & Partial<Pick<WireContract['GET /api/tasks/:id'], 'discards' | 'falling_roots' | 'room_rca_choice' | 'only_this_target' | 'cancel_may_end_interview' | 'option_descriptions' | 'recipient' | 'held_checkout' | 'allowlist_refusals'>>,
  icons: AppIcons,
): TpQuestion {
  // who issued the question — the board itself (issue #261) or an agent
  // (never human: a question only ever comes from a non-human registrant)
  // 盤面の行も task 詳細も registrant を必ず載せる(サーバ型の optional は内部の事情)
  const registrant = q.registrant!;
  const isBoard = registrant === 'tidepool';
  // 移された pin(ADR 0162 決定6): detail は提案時の置き場のまま焼いてあるので、今の置き場は盤面の `moved` 注釈が答える
  const moved = q.moved ?? [];
  const movedNote = moved.map((m) => `#${m.id} moved → #${m.tail_id} at ${m.path} (${m.scope ?? 'whole board'})`).join('\n');
  const candidateId = q.question_proposal?.kind === 'memory' ? q.question_proposal.candidate_id : undefined;
  return {
    // 付帯子の提案 question は親を塞がない — 塞ぐ親は盤面の `blocking` が答える(issue #935)
    id: q.id, blocking: q.blocking,
    conversationId: q.conversation_id,
    agent: registrant,
    agentIcon: isBoard ? undefined : icons[registrant],
    board: isBoard,
    // 面接室の Quarantine に表示のたびに添える RCA を倒す選択肢(ADR 0385 決定5): 説明は本文の後に、選択肢は1つめの項目の末尾に、
    // 捨てられる done の work はその脇に —— 保存された選択肢には無い
    context: q.room_rca_choice ? `${q.purpose}\n\n${q.room_rca_choice.description}` : q.purpose,
    // ADR 0456 決定1・2: 人間にだけ見せる Interview の文は purpose に無く、盤面の注釈から英語の固定の文で示す(翻訳に回さない)
    interviewNotice: [
      ...(q.cancel_may_end_interview ? ['If no other target of this Interview is done or still unsettled, the Interview ends too.'] : []),
      ...(q.only_this_target ? ['The answer and comment reach only this target of the Interview.'] : []),
    ],
    // 1-4 items, each with its own title/detail/options (issue #30) — a
    // single-item bundle is the degenerate, most common case
    items: (q.question_items ?? []).map((item, i) => ({
      title: item.title, detail: item.detail, ...(movedNote && { movedNote }),
      // cancel option の脇に、捨てられる done の work(ADR 0271 決定4)と倒れる未決着の根(ADR 0384 決定4)
      options: [
        ...item.options.map((o: string) => ({ label: o, recommended: o === item.recommendation, description: q.option_descriptions?.[o], ...((o === q.question_cancel_option || o === TP_DROP_OPTION) && { discards: q.discards ?? [], fallingRoots: q.falling_roots }) })),
        ...(i === 0 && q.room_rca_choice ? [{ label: q.room_rca_choice.option, recommended: false, discards: q.room_rca_choice.discards }] : []),
      ],
      // 宛先の question のセレクトボックス(ADR 0459 決定5)—— 候補は盤面が表示の時点の registry から読む
      ...(i === 0 && q.recipient && { recipient: q.recipient }),
    })),
    // 承認 question(決裁権外の子の登録)と、approve で親の risk が上がるかは
    // 盤面の `approval` 注釈が答える(issue #757)— ここは描画の形に写すだけ
    ...(q.question_proposal?.kind === 'routing' && q.question_proposal.op === 'row' && { amendable: 'row' as const }),
    ...(q.question_proposal?.kind === 'routing' && q.question_proposal.op === 'tier_description' && { amendable: 'tier_description' as const }),
    ...(q.question_proposal?.kind === 'routing' && q.question_proposal.op === 'add_tier' && typeof q.question_proposal.tier === 'object' && { amendable: 'add_tier' as const, proposedTier: q.question_proposal.tier }),
    ...(q.question_proposal?.kind === 'routing' && q.question_proposal.op === 'interview' && {
      amendable: 'interview' as const,
      proposedInterview: {
        hypothesis: q.question_proposal.hypothesis!, measured_work: q.question_proposal.measured_work ?? '',
        targets: q.question_proposal.targets!, workspace: q.question_proposal.workspace!,
      },
    }),
    ...(q.question_proposal?.kind === 'routing' && q.question_proposal.op === 'agent_tier' && { amendable: 'agent_tier' as const, amendBelow: q.question_proposal.pin && 'tier' in q.question_proposal.pin ? q.question_proposal.pin.tier : undefined }),
    // 修正値の初期値は candidate の今の本文 —— 移されていれば末尾の複製
    ...(candidateId !== undefined && { amendable: 'memory' as const, candidateId: moved.find((m) => m.id === candidateId)?.tail_id ?? candidateId }),
    // 理由必須の選択肢は盤面の `needs_comment` 注釈が答える(ADR 0179 決定4)
    needsComment: q.needs_comment ?? [],
    // 自由記述を受けるかも盤面の `free_text` 注釈が答える(issue #1309)
    freeText: q.free_text ?? true,
    // ADR 0485 決定3: 取り置きの question は盤面が持つ checkout 全部の数と大きさを、この question の checkout を持つ間はその一覧と中身を出す
    ...(q.held_checkout && { keptWork: true, boardHeldTotals: q.held_checkout.board, holdsCheckout: q.held_checkout.held }),
    // ADR 0490 決定5: 結ばれた task の許可リストの拒否は盤面の `allowlist_refusals` 注釈が答える
    allowlistRefusals: q.allowlist_refusals,
    // 行の Quarantine の修復は表の修正が先頭(ADR 0184 決定6)
    ...((q.question_quarantine_kind === 'tableRow' || q.question_quarantine_kind === 'tableRowEffort') && { opensSettings: true }),
    // 宛先の question は承認を畳む(ADR 0459 決定5)—— 承認の印は付けず、名前での登録が親の risk を上げることだけを注記する
    ...(q.approval && {
      ...(!q.recipient && { kind: 'approval' as const }),
      ...(q.approval.raises_parent_risk && { note: `${q.recipient ? 'registering it' : 'approving'} raises ${q.parent_id} risk (upward propagation)` }),
    }),
  };
}

// 出題済みの Interview の root が blocked で待つもの(ADR 0273 決定3)
const INTERVIEW_WAITING_COPY = { audit: 'awaiting audit', examinees: 'awaiting examinees' } as const;

// Map the server board + decision log into the shape the kit screens consume.
// `icons` is the registry's assignee name → icon map (issue #52's
// GET /api/registry/candidates); a name absent from it renders with
// AgentChip's initials fallback. `queueEnvelope` is GET /api/queue's
// { halts, tasks } (ADR 0068 決定6): rows and board-wide halts come from the
// same read at the same instant, so no gap between two fetches can make the
// rows and the slot line disagree.
function mapData(
  board: WireContract['GET /api/tasks'],
  log: WireContract['GET /api/log'],
  pause: WireContract['GET /api/pause'],
  icons: AppIcons,
  triage: WireContract['GET /api/triage'],
  queueEnvelope: WireContract['GET /api/queue'],
  yourTasks: WireContract['GET /api/your-tasks'],
) {
  // 盤面全体の停止は queue の envelope が順序つきで1回答える (ADR 0068 決定1) —
  // ブラウザは並べ替えず、先頭を読んで kind 別コピーに写すだけ
  const halts = queueEnvelope.halts;
  const paused = halts.some((h) => h.kind === 'pause');
  // 後始末は停止の列挙とは**並んで**運ばれる (ADR 0109 決定2) — 枠がまだ空いていない
  // 状態であって、盤面全体の停止ではない
  const teardown = queueEnvelope.teardown;
  const providerUsage = pause.providerUsage ?? queueEnvelope.providerUsage ?? [];
  const fmtTime = (iso: string) => {
    const d = new Date(iso);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const questions: TpTriageQuestion[] = board
    .filter((t) => t.status === 'todo' && t.type === 'question')
    .map((q) => ({
      ...toQuestionCardShape(q, icons),
      // 着地 question(purely-local の land question / PR の merge question)は
      // `landing` を持ち、その blocked_by は着地の門が閉じている理由 — 一般 question は null
      // (ADR 0092 決定4)。判定は盤面側、triage-screen は描画だけ
      landing: q.landing ?? null,
    }));
  // newest first for the skim; unread is the server's cursor + authorship
  // decision. workspace grouping/fold (issue #44) is pure view derivation the
  // kit does itself from this flat, order-independent list — see triage-screen.tsx.
  const openSessionId = triage.session?.id ?? null;
  const logEntries: TpLogEntry[] = [...log.entries].reverse().map((e) => ({
    ...toLogEntryShape(e, openSessionId),
    id: e.id, time: fmtTime(e.created_at), agentIcon: icons[e.actor_id],
    unread: e.unread,
    // ADR 0466 決定6・9: 展開は task の行の通した完了を描くので、task の行が持つ報告の行にだけ出す(通らなかった報告・止まっている間は出さない)
    treeContextPresent: e.passed_completion && e.payload.kind === 'completion_reported' && e.payload.tree_context !== null,
    // ADR 0015 精密化(同日の追記): 人間が書いた完了の記録はペイロードで、訳さない(サーバも拒む)
    translatable: e.payload.kind !== 'completion_reported' || (!TidepoolRules.writtenByHuman(e.actor_id) && e.payload.completion_report !== null),
    workspace: e.workspace ?? null,
  }));
  // the queue is the todo order the slot walks, straight from /api/queue (ADR
  // 0068 決定6) — the server's own row set and its resource-scoped `skipped`,
  // no longer re-derived from the board here. derived-blocked rows keep their
  // sort_key position (the slot skips them until the children finish), so they
  // stay visible — hiding them would make the displayed order lie about where a
  // drag actually lands. held rows stay out, except one held by an issue version approval question or a kept-work question: it
  // shows as held with that reason (both when both hold it), since no other row says what the slot is waiting on.
  const heldReason = (t: WireContract['GET /api/queue']['tasks'][number]) =>
    [t.awaiting_issue_version && 'issue version awaits approval', t.awaiting_kept_work && 'kept work awaits an answer'].filter(Boolean).join(', ') || undefined;
  const queue: QueueScreenTask[] = queueEnvelope.tasks
    .filter((t) => t.status === 'todo' || t.status === 'blocked' || t.status === 'skipped' || !!heldReason(t))
    .map((t) => ({
      id: t.id, title: liveTitle(t), assignee: t.assignee ?? undefined,
      assigneeIcon: t.assignee ? icons[t.assignee] : undefined, risk: !!t.risk_flag,
      blocked: t.status === 'blocked',
      // 行に現れる止まりは、待っている相手のある skipped(理由つき、ADR 0543 決定2)と、issue の版の承認 question か取り置きの question による held(理由つき、ADR 0481 決定5)。
      // held は資源の停止ではないので skipped に書き換えない(#4087)。盤面全体の停止はスロット行が1回で言う
      skipped: t.status === 'skipped',
      skipReason: waitingOnText(t.waiting_on),
      heldReason: heldReason(t),
      frontInserted: RECENT_FRONTS.has(t.id), flash: RECENT_FRONTS.has(t.id),
    }));
  const openChildren: Record<string, number> = {};
  for (const t of board) {
    // cancelled never reaches here (server-side board filter, issue #35)。受験者は親でなく Interview の root を名指す(ADR 0267 決定6)
    const parent = t.parent_id ?? t.interview_root_id;
    if (parent && t.status !== 'done') {
      openChildren[parent] = (openChildren[parent] || 0) + 1;
    }
  }
  const cols: Record<BoardScreenColumn, BoardScreenTask[]> = { todo: [], in_progress: [], blocked: [], done: [] };
  for (const t of board) {
    const col = t.status as BoardScreenColumn;
    if (!cols[col]) continue; // e.g. held/skipped have no column of their own
    // PR だけを待つ根は木ごと盤面から退いているので、残っている merge question の行にも同じ札を出す
    const wait = [landingWaitText(t.landing_wait ?? t.landing ?? {}), t.landing?.conflict_awaits_merge && LANDING_CONFLICT_COPY].filter(Boolean).join(' · ');
    cols[col].push({
      id: t.id, title: liveTitle(t), type: t.type,
      assignee: t.assignee === 'human' ? 'you' : t.assignee ?? undefined,
      assigneeIcon: t.assignee ? icons[t.assignee] : undefined,
      human: t.assignee === 'human', risk: !!t.risk_flag, children: openChildren[t.id],
      // the card's raw column status + assignee (issue #129's Add-child
      // dialog gates on these client-side — a display convenience only, the
      // API's own assertHumanDecomposable is the real gate) — kept separate
      // from `assignee` above, which is resolved for display and would
      // misrepresent an unset assignee here
      status: col, rawAssignee: t.raw_assignee,
      parent_id: t.parent_id, interview_root_id: t.interview_root_id, review_flag: t.review_flag, review_by: t.review_by,
      // issue #130: the edit form hides content/workspace for an issue-backed
      // task (immutable — the source of truth is GitHub); a display cue only,
      // editTask on the server is the real gate
      githubIssueNumber: t.github_issue_number,
      settledByObservation: t.settled_by_observation ? SETTLED_BY_OBSERVATION_COPY[t.settled_by_observation] : undefined,
      landingState: t.landing_state
        ? `${LANDING_STATE_COPY[t.landing_state]}${t.landing_state === 'workspace_deleted' && t.pr_number !== null ? ` — PR #${t.pr_number} stays on GitHub as it is` : ''}`
        : undefined,
      landingWait: wait ? `landing · ${wait}` : undefined,
      // ADR 0273 決定8: 受験者の workspace 列は実環境の名前で、走る場所は出題の head を fetch した自分の checkout(ADR 0276 決定1)—— 列の値をそのまま見せない
      interviewPlace: t.type === 'interview' ? `real environment: ${t.workspace ?? 'default workspace'}`
        : t.interview_root_id ? 'own checkout of the posed head' : undefined,
      interviewWaiting: t.interview_waiting && INTERVIEW_WAITING_COPY[t.interview_waiting],
    });
  }
  // 後始末中の session の行は「走っている」ではない (issue #561 / ADR 0113 決定2) ——
  // 上限到達による中断では行が `in_progress` のまま残る。concurrency=1 なのでその行は
  // teardown の taskId そのもの。queue 画面の slot 状態も `data.running` 経由でここに従う
  const running = board.find((t) => t.status === 'in_progress' && t.id !== teardown?.taskId);
  const halt = (slot: AppSlot, kind: AppToastKind, msg: string, detail?: string) => ({ slot, toast: { kind, msg, detail } });
  // ADR 0068 決定1/決定7: the display priority now lives in the server's ordered
  // enumeration, not in a ternary chain here — this is a plain kind → copy map
  // over its head. A new board-wide halt adds one entry, not a new arm.
  const registryWait = halts.find((h) => h.kind === 'registryRemoteWait');
  const HALT_COPY = {
    triage: () => halt(
      { color: 'var(--sun-4)', line: 'triage in progress · nothing starts', meta: 'close triage session to resume', taskId: null },
      'warn', 'moved to front — pickup blocked', 'triage in progress — close the session to resume'),
    pause: () => halt(
      { color: 'var(--rock-4)', line: 'pickup paused — nothing starts until resumed', meta: 'poll idle', taskId: null },
      'warn', 'moved to front — pickup is paused', 'resume to run it'),
    containment: () => halt(
      { color: 'var(--coral-4)', line: 'worker containment unavailable · nothing starts', meta: 'see the repair question', taskId: null },
      'warn', 'moved to front — pickup blocked', 'worker containment is not established'),
    // ADR 0112 決定1: 盤面自身のコードが投げた後始末。想定どおり走っている後始末を
    // 報せる下の待ちの行と違い、これは止まっている
    failedTeardown: () => halt(
      { color: 'var(--coral-4)', line: 'board teardown failed · nothing starts', meta: 'see the repair question', taskId: null },
      'warn', 'moved to front — pickup blocked', "the board's own teardown failed"),
    // ADR 0344 決定1: 枠ではなく session の記録が閉じられない停止。枠が次の session に移っていても立つ
    unclosedSession: () => halt(
      { color: 'var(--coral-4)', line: 'board could not close a worker session · nothing starts', meta: 'see the repair question', taskId: null },
      'warn', 'moved to front — pickup blocked', 'the board could not close a worker session'),
    registryUnreadable: () => halt(
      { color: 'var(--coral-4)', line: 'registry unavailable · nothing starts', meta: 'see the repair question', taskId: null },
      'warn', 'moved to front — pickup blocked', 'registry is unavailable'),
    // ADR 0266 決定3: worker transcript と受験者の答案の写しを置く盤面の状態
    recordContainer: () => halt(
      { color: 'var(--coral-4)', line: 'board record container unwritable · nothing starts', meta: 'see the repair question', taskId: null },
      'warn', 'moved to front — pickup blocked', "the board's record container cannot be written"),
    // ADR 0477 決定6: 当たったのが worker session か Board call かは question が言う
    workerAllotment: () => halt(
      { color: 'var(--coral-4)', line: 'a session reached its limit · nothing starts', meta: 'see the repair question', taskId: null },
      'warn', 'moved to front — pickup blocked', 'a worker session or Board call reached its limit'),
    // ADR 0553 決定3: 盤面が自分で再開する待ち。question を指さず、理由と始まりをここで言う
    registryRemoteWait: () => halt(
      { color: 'var(--sun-4)', line: 'waiting for the registry remote · nothing new starts', taskId: null,
        meta: registryWait ? `no answer since ${fmtTime(registryWait.since)}: ${registryWait.cause.split('\n')[0]}` : '' },
      'warn', 'moved to front — pickup is waiting', 'the registry remote gives no answer — the board keeps trying'),
    // 門そのもの (ADR 0133 決定3 / #749 User Story 8): HALT_KINDS に1つ足して
    // ここを更新しないと typecheck が落ちる。これがあるので下の引きに `?.` は要らない
  } satisfies Record<HaltKind, () => { slot: AppSlot; toast: AppToast }>;
  const pickupHalt = halts[0] && HALT_COPY[halts[0].kind]();
  // 後始末行は1本のまま、待っている理由だけが経路で変わる。経路を導くのはサーバ
  // (`teardown.settlement`、ADR 0113 決定3)で、ここは HALT_COPY と同じ値 → コピーの
  // 写像だけを持つ —— 行の status から導き直せば写しが2本になる
  const TEARDOWN_META: Record<import('../src/wire-contract').Teardown['settlement'], string> = {
    completed: "waiting for this session's processes to exit",
    interrupted: 'usage limit hit · task returns to the queue once processes exit',
    ended: "waiting for this session's processes to exit",
    never_ran: 'worker never ran · freeing the slot',
  };
  // taskId (real deployments only) is a full UUID — the Queue screen renders
  // it as its own truncated chip (title tooltip carries the full value), so
  // `line` stays free of raw ids for the busy and paused slot lines alike.
  // a running task always wins the slot line. Pause is the one halt that still
  // speaks over a running task, because what it has to say is about that
  // task's fate (issue #34): it finishes, nothing follows. これは
  // かつて QueueScreen 側の pausedSlot が持っていた分岐で、画面がサーバ順序
  // (ADR 0068 決定1)を上書きしないようこちらへ移した。
  const slot = running
    ? paused
      ? { color: 'var(--rock-4)', line: 'pickup paused · task finishes, nothing new starts', meta: 'poll idle', taskId: running.id }
      : { color: 'var(--tide-4)', line: liveTitle(running), meta: running.assignee ?? '', taskId: running.id }
    : pickupHalt
    ? pickupHalt.slot
    : teardown
    ? {
        // ADR 0109 決定2 / GLOSSARY.md「後始末」: 枠を握っているのは task ではなく
        // session である。**停止ではない**ので HALT_COPY には居ない —— 人間から見た
        // 「タスクは done なのに次が始まらない」に、待ちの色で答える行がこれ
        color: 'var(--sun-4)', taskId: teardown.taskId,
        line: teardown.humanStop ? 'stopped by human · session teardown' : 'session teardown · nothing new starts',
        meta: `${teardown.humanStop ? (teardown.humanStop.reason ?? 'no reason given') : TEARDOWN_META[teardown.settlement]} · since ${fmtTime(teardown.startedAt)}`,
      }
    : queueEnvelope.pendingReclaim
    ? {
        // ADR 0347 決定3: 枠は空いているが、空を観測できていない容器が pickup を待たせている。
        // 後始末と同じく**停止ではない**ので HALT_COPY には居ない
        color: 'var(--sun-4)', taskId: null,
        line: 'waiting for a container to empty · nothing new starts',
        meta: `${queueEnvelope.pendingReclaim} · kill its processes by hand`,
      }
    : { color: 'var(--rock-3)', line: 'slot free — nothing running', taskId: null, meta: 'concurrency=1' };
  // ADR 0294 決定1: 最後の poll の失敗は停止でも枠の状態でもない —— slot 行の枝にすると、一撃が投げて枠が塞がったまま
  // (決定5)の回に走っている行に隠れるので、欄があれば別の1行で、後始末の行と同じ「行 + いつ」の形で報せる
  const failure = queueEnvelope.lastPollFailure;
  const pollFailureMeta = failure && `${failure.message} · at ${fmtTime(failure.at)}`;
  return {
    questions, log: logEntries, queue, board: cols, icons,
    scratchpad: triage.scratchpad.map((line): TpScratchLine => ({ id: line.id, text: line.line })),
    // human 宛ての未決着タスクは /api/your-tasks が持つ (issue #301) — 実行キューと
    // 同じく行集合の出所はサーバ1箇所で、blocking(この行が塞いでいる親)も
    // ADR 0049 の述語をサーバが当てた答えをそのまま運ぶ
    humanTasks: yourTasks.map((t) => ({ id: t.id, title: liveTitle(t), blocking: t.blocking, waiting: waitingOnText(t.waiting_on) })),
    slot, pollFailureMeta, pickupHalt, running: !!running, paused: !!paused,
    triageActive: halts.some((h) => h.kind === 'triage'),
    objectedEntries: triage.objected_entries,
    // Spend-down (ADR 0143 / 0260) — Provider × 窓ごとの盤面状態応答から素通し
    spendDown: pause.spendDown,
    humanShares: pause.humanShares,
    providerUsage,
    lastLogId: log.entries.at(-1)?.id ?? null,
  };
}

async function fetchData() {
  const [board, log, pause, candidates, triage, queue, yourTasks] = await Promise.all([
    api('GET /api/tasks'),
    api('GET /api/log'),
    api('GET /api/pause'),
    api('GET /api/registry/candidates').catch(() => ({ icons: {} })),
    api('GET /api/triage'),
    api('GET /api/queue'),
    api('GET /api/your-tasks'),
  ]);
  return mapData(board, log, pause, candidates.icons, triage, queue, yourTasks);
}

// Full-screen tide wash overlay. Covers, holds a beat with a serif line, drains.
function TpTideWash({ label, emoji, duration = 1250 }: { label: string; emoji?: string; duration?: number }) {
  const dur = `${duration}ms`;
  return (
    <div style={{ position: 'absolute', inset: 0, zIndex: 60, overflow: 'hidden', pointerEvents: 'none' }} aria-hidden="true">
      <div className="tp-wash-water" style={{ position: 'absolute', inset: '-40px 0 0 0', animationDuration: dur }}>
        <div style={{ animation: `tp-bob ${dur} ease-in-out both` }}>
          <svg width="calc(100% + 36px)" height="40" viewBox="0 0 476 40" preserveAspectRatio="none" style={{ display: 'block' }}>
            <path d="M0 24 Q30 10 60 22 T120 22 T180 20 T240 24 T300 18 T360 22 T420 20 T476 22 L476 40 L0 40 Z" fill="var(--tide-4)" opacity="0.92"/>
            <path d="M0 30 Q40 18 80 28 T160 28 T240 30 T320 26 T400 30 T476 28 L476 40 L0 40 Z" fill="var(--tide-3)" opacity="0.5"/>
          </svg>
        </div>
        <div style={{ position: 'absolute', top: 39, left: 0, right: 0, bottom: -80, background: 'var(--tide-4)', opacity: 0.94 }}></div>
        <div className="tp-wash-label" style={{ position: 'absolute', top: '36%', left: 0, right: 0, textAlign: 'center', padding: '0 24px', animationDuration: dur }}>
          {emoji && <div style={{ fontSize: 44, marginBottom: 12 }}>{emoji}</div>}
          <div style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 'var(--text-2xl)', lineHeight: 1.2, color: '#fff' }}>{label}</div>
        </div>
      </div>
    </div>
  );
}

// Every board dialog must portal to <body>: the DS Dialog is position:fixed,
// but a transformed ancestor (the tab-transition wrapper's animation) re-bases
// "fixed" onto the full scrollable page instead of the viewport, parking the
// dialog at the page middle. Rendering outside the app subtree pins it back to
// the viewport. One wrapper so the workaround (and its reason) lives once.
function PortalDialog(props: import('../design-system/components/surfaces/Dialog').DialogProps) {
  const { Dialog } = window.TidepoolDesignSystem_8a0ead;
  return ReactDOM.createPortal(<Dialog {...props} />, document.body);
}

// A push notification tapped outside quiet hours deep-links straight here
// (?question=<id>, issue #14) — TpSingleQuestion (design-synced,
// single-question-view.tsx) is the same screen the kit demo simulates a push
// into; answering it here POSTs to the real /api/tasks/:id/answer instead of
// touching mock data, so front-insert + the immediate poll fire for real.
function QuestionDeepLinkView({ questionId, onDone, onTranslate, onOpenSettings, onOpenConversation }: {
  questionId: string;
  onDone: (answeredTask: WireContract['GET /api/tasks/:id'] | null) => void;
  onTranslate?: TpTranslateFn;
  onOpenSettings: () => void;
  onOpenConversation: (rootId: string) => void;
}) {
  const { Button, Card } = window.TidepoolDesignSystem_8a0ead;
  const [q, setQ] = React.useState<TpQuestion | null | undefined>(undefined); // undefined = loading, null = gone
  const [rawTask, setRawTask] = React.useState<WireContract['GET /api/tasks/:id'] | null>(null);
  const [icons, setIcons] = React.useState<AppIcons>({});
  // 閉じない答えの後に増える —— カードを作り直して下書きを捨てる
  const [reloads, setReloads] = React.useState(0);
  const [err, setErr] = React.useState<TpAnswerRefusal | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      const [task, candidates] = await Promise.all([
        api('GET /api/tasks/:id', { params: { id: questionId } }).catch(() => null),
        api('GET /api/registry/candidates').catch(() => ({ icons: {} })),
      ]);
      if (cancelled) return;
      setRawTask(task);
      setIcons(candidates.icons);
      if (!task || task.type !== 'question' || task.status !== 'todo') return setQ(null);
      setQ(toQuestionCardShape(task, candidates.icons));
    })().catch(() => { if (!cancelled) setQ(null); });
    return () => { cancelled = true; };
  }, [questionId]);

  const answer = async (answers: string[], amendment?: TpAmendment, comment?: string, stopApproval?: string) => {
    // TpQuestionCard keeps its own Submit disabled while this is in flight (#1233)
    setErr(null);
    try {
      const answered = await api('POST /api/tasks/:id/answer', { params: { id: questionId }, body: { answers, amendment, comment, stop_approval: stopApproval } });
      // 盤面が観測で閉じた —— 回答は記録されていないので、盤面へ戻さずその札を見せる(ADR 0265 決定7)
      if (answered.settled_by_observation) {
        setRawTask((task) => task && { ...task, settled_by_observation: answered.settled_by_observation });
        setQ(null);
        return;
      }
      // 閉じない答え —— 描き直し、カードの下書きも作り直す
      const open = await stillOpenQuestion(answered, questionId);
      if (open) {
        setRawTask(open);
        setQ(toQuestionCardShape(open, icons));
        setReloads((n) => n + 1);
        return;
      }
      onDone(rawTask);
    } catch (e) {
      setErr(answerRefusal(e));
    }
  };

  if (q === undefined) {
    return (
      <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--surface-page)' }}>
        <span style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 'var(--text-2xl)', color: 'var(--tide-5)' }}>tidepool</span>
      </div>
    );
  }

  // ADR 0190 決定4: 着地 question はここで答えさせない — merge の判断は triage の流し読みの後ろ(ADR 0092 決定4)
  if (q === null || rawTask?.landing) {
    return (
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: 24, boxSizing: 'border-box', background: 'var(--surface-page)' }}>
        <Card style={{ textAlign: 'center', padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
            {q === null
              ? rawTask?.settled_by_observation
                ? <span data-testid="settled-by-observation">The board closed this question without an answer — {SETTLED_BY_OBSERVATION_COPY[rawTask.settled_by_observation]}</span>
                : 'This question is no longer available — it may already be answered.'
              : 'Merge decisions are made in triage, after the log.'}
          </div>
          {rawTask?.conversation_id && <Button variant="secondary" onClick={() => onOpenConversation(rawTask.conversation_id!)}>会話を開く</Button>}
          <Button variant="primary" onClick={() => onDone(null)}>Open board</Button>
        </Card>
      </div>
    );
  }

  return (
    // TpSingleQuestion is `position: absolute; inset: 0` (same as the design
    // kit's own shell) — needs this positioned, width-capped ancestor so it
    // covers the 440px column instead of the full viewport.
    <div style={{ height: '100vh', position: 'relative', overflow: 'hidden', background: 'var(--surface-page)' }}>
      <TpSingleQuestion key={reloads} q={q} onAnswer={answer} refusal={err} onClose={() => onDone(null)} onTranslate={onTranslate} onOpenSettings={onOpenSettings} onOpenConversation={onOpenConversation} />
    </div>
  );
}

function completionReviewLine(task: BoardScreenTask): string | null {
  if (!TidepoolRules.reviewDesignationCarriesMeaning({
    type: task.type, parent_id: task.parent_id, assignee: task.rawAssignee,
    review_flag: task.review_flag, risk_flag: task.risk, examinee: task.interview_root_id != null,
  })) return null;
  return `review → ${task.review_by?.length ? task.review_by.join(', ') : 'board auditor'}`;
}

/** 走っているか完了した task —— 残る編集は「CI の赤を追わない」だけ(ADR 0516 決定8)。 */
const consumedStatus = (status?: string) => status === 'in_progress' || status === 'done';
const takesLeaveCiRed = (t: Pick<import('../src/wire-contract').BoardTask, 'type' | 'parent_id' | 'interview_root_id'>) =>
  TidepoolRules.leaveCiRedCarriesMeaning({ type: t.type, parent_id: t.parent_id, examinee: t.interview_root_id != null });

const GITHUB_WRITE_KIND = { issue: 'filed issue', comment: 'commented on issue', issue_edit: 'edited issue', comment_edit: 'edited a comment on issue' };
const ISSUE_EDIT_FIELD = { title: 'title', body: 'body', add_label: 'add label', remove_label: 'remove label' };

/** task が GitHub の verb で書いた1呼び出しと、直した欄・依存の edge を1行ずつ。盤面が読めなかった番号は `#?`、URL が無ければリンクにしない。 */
function GitHubWriteLine({ write }: { write: WireContract['GET /api/tasks/:id']['github_writes'][number] }) {
  const issue = `${write.repo}#${write.number ?? '?'}`;
  return <>
    {GITHUB_WRITE_KIND[write.kind]} · {write.url
      ? <a href={write.url} target="_blank" rel="noreferrer" style={{ color: 'var(--tide-4)' }}>{issue}</a>
      : issue}{write.kind === 'issue' && ` ${write.title}`}
    {'edits' in write && write.edits?.map(({ field, value, failure }, i) => (
      <React.Fragment key={i}><br />{ISSUE_EDIT_FIELD[field]}{value !== null && ` ${value}`}{failure !== null && ` · not confirmed: ${failure}`}</React.Fragment>
    ))}
    {'dependencies' in write && write.dependencies?.map(({ waiting_issue, blocking_issue, action, failure }, i) => (
      <React.Fragment key={i}><br />{action} dependency: #{waiting_issue ?? '?'} waits for #{blocking_issue ?? '?'}{failure !== null && ` · not confirmed: ${failure}`}</React.Fragment>
    ))}
  </>;
}

// issue #130: the detail a board task-card tap opens, with the way into its conversation (ADR 0552 決定1) —
// and, for a plausibly-editable task, the three things a human can do to a registered task (add a child,
// edit its unconsumed fields, cancel it). The eligibility lines (unsettled,
// not in_progress; human-authored for edit, human-authored or a
// board-registered non-question root for cancel — ADR 0198 / 0211) are enforced
// server-side on each action; this sheet only offers them, and each action surfaces the domain
// error as a toast if the line isn't met.
function TaskActionsDialog({ task, onOpenConversation, onAddChild, onPlace, onEdit, onCancel, onStop, onClose }: {
  task: BoardScreenTask;
  onOpenConversation: (rootId: string) => void;
  onAddChild: () => void;
  onPlace: () => void;
  onEdit: () => void;
  onCancel: () => void;
  onStop: () => void;
  onClose: () => void;
}) {
  const { Button, IdChip } = window.TidepoolDesignSystem_8a0ead;
  const review = completionReviewLine(task);
  const settled = TidepoolRules.isSettled(task.status);
  // ADR 0516 決定8: 完了した根の「CI の赤を追わない」は、着地が終わるまで編集できる —— 詳細だけが運ぶ
  const [yetToLand, setYetToLand] = React.useState(false);
  const [landingWait, setLandingWait] = React.useState('');
  const [conversationId, setConversationId] = React.useState<string | null>(null);
  // Interview の root の面接室の在り処と出題の head は詳細だけが運ぶ(ADR 0273 決定1・3 / ADR 0082)。受験者の checkout の在り処は出さない(ADR 0485 決定3)
  const [interview, setInterview] = React.useState<{ room: string; head: string } | null>(null);
  const [humanStops, setHumanStops] = React.useState<WireContract['GET /api/tasks/:id']['human_stops']>([]);
  // ADR 0374 決定2: 開いている作業台の在り処と、そこへ移るコマンドと clone の remote に足すコマンド
  const [workbench, setWorkbench] = React.useState<{ path: string; commands: string[] } | null>(null);
  const [waitingOn, setWaitingOn] = React.useState<WaitedFor[]>([]);
  // ADR 0492 決定9: この task のブランチへの配達を止めた question —— 詳細だけが運ぶ
  const [deliveryStop, setDeliveryStop] = React.useState<string | null>(null);
  // ADR 0384 決定3: 分解元つきの根なら分解元、分解元ならそこから置いた根 —— 詳細だけが運ぶ
  const [origin, setOrigin] = React.useState<string | null>(null);
  const [placedRoots, setPlacedRoots] = React.useState<WireContract['GET /api/tasks/:id']['placed_roots']>([]);
  // ADR 0450 決定7 / ADR 0495 決定6: この task が GitHub の verb で書いたもの —— 詳細だけが運ぶ
  const [githubWrites, setGithubWrites] = React.useState<WireContract['GET /api/tasks/:id']['github_writes']>([]);
  // ADR 0451 決定8: issue のスレッド全体 —— 信頼できない文には worker に届いていない印を付ける(言い直すかの判断材料)
  const [issueTexts, setIssueTexts] = React.useState<NonNullable<WireContract['GET /api/tasks/:id']['issue_texts']>>([]);
  React.useEffect(() => {
    setInterview(null);
    setHumanStops([]);
    setWorkbench(null);
    setWaitingOn([]);
    setDeliveryStop(null);
    setOrigin(null);
    setPlacedRoots([]);
    setGithubWrites([]);
    setYetToLand(false);
    setLandingWait('');
    setConversationId(null);
    setIssueTexts([]);
    api('GET /api/tasks/:id', { params: { id: task.id } })
      .then((full) => {
        setHumanStops(full.human_stops);
        setConversationId(full.conversation_id);
        setIssueTexts(full.issue_texts ?? []);
        setOrigin(full.origin_task_id);
        setPlacedRoots(full.placed_roots);
        setGithubWrites(full.github_writes);
        setYetToLand(full.yet_to_land ?? false);
        setLandingWait(landingWaitText(full.landing_wait ?? {}));
        setWaitingOn(full.waiting_on ?? []);
        setDeliveryStop(full.delivery_stopped_by);
        if (full.workbench) setWorkbench({ path: full.workbench, commands: full.workbench_commands ?? [] });
        if (task.type === 'interview') setInterview({ room: full.interview_room ?? 'not opened yet', head: full.posed_head ?? 'not posed yet' });
      })
      .catch(() => {});
  }, [task.id]);
  const meta = { fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', margin: '0 0 8px', overflowWrap: 'anywhere' } as const;
  return (
    <div style={{ padding: '20px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
      <h1 style={{ fontSize: 'var(--text-lg)', margin: '0 0 2px' }}>{task.title}</h1>
      <p style={meta}>{task.id} · {task.type}</p>
      {review && <p style={meta}>{review}</p>}
      {landingWait && <p style={meta} data-testid="detail-landing-wait">landing · {landingWait}</p>}
      {humanStops.map((row) => <p key={row.id} style={meta}>stopped by human · {row.reason}{row.cause && ` · ${row.cause}: ${row.evidence}`}</p>)}
      {origin && (
        <p style={meta} data-testid="origin">
          placed from <IdChip id={origin} style={{ display: 'inline-block', verticalAlign: 'bottom' }} />
        </p>
      )}
      {placedRoots.map((root) => (
        <p key={root.id} style={meta} data-testid="placed-root">
          placed in another workspace · <IdChip id={root.id} style={{ display: 'inline-block', verticalAlign: 'bottom' }} /> {root.title} · {root.status}
        </p>
      ))}
      {interview && <p style={meta} data-testid="interview-room">interview room: {interview.room}<br />posed head: {interview.head}</p>}
      {waitingOn.map((waited, i) => (
        <p key={waitedForText(waited)} style={{ ...meta, color: 'var(--text-secondary)' }} data-testid="waiting-on">
          {waitedForDetail(waitingOn, i, (id) => <IdChip id={id} style={{ display: 'inline-block', verticalAlign: 'bottom' }} />)}
        </p>
      ))}
      {deliveryStop && !waitingOn.some((waited) => stoppedBy(waited, deliveryStop)) && (
        <p style={{ ...meta, color: 'var(--text-secondary)' }} data-testid="delivery-stop">
          {DELIVERY_STOP_DETAIL_COPY(<IdChip id={deliveryStop} style={{ display: 'inline-block', verticalAlign: 'bottom' }} />)}
        </p>
      )}
      {workbench && <>
        <p style={meta}>workbench: {workbench.path}</p>
        {workbench.commands.map((command) => (
          <div key={command} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {/* 平文の HTTP では navigator.clipboard が無い —— そのときも選んで写せるよう、文字は全選択で置く */}
            <code style={{ ...meta, margin: 0, flex: 1, userSelect: 'all' }}>{command}</code>
            <Button variant="secondary" size="sm" aria-label={`copy ${command}`} onClick={() => { navigator.clipboard?.writeText(command).catch(() => {}); }}>Copy</Button>
          </div>
        ))}
      </>}
      {conversationId && <Button variant="secondary" size="lg" full onClick={() => onOpenConversation(conversationId)}>会話を開く</Button>}
      {task.status === 'in_progress' && <Button variant="primary" size="lg" full onClick={onStop}>Stop session</Button>}
      {settled || task.status === 'in_progress'
        ? takesLeaveCiRed(task) && (!settled || (task.status === 'done' && yetToLand)) && <Button variant="secondary" size="lg" full onClick={onEdit}>Edit</Button>
        : <>
          <Button variant="primary" size="lg" full onClick={onAddChild}>Add child</Button>
          <Button variant="secondary" size="lg" full onClick={onPlace}>Place in another workspace</Button>
          <Button variant="secondary" size="lg" full onClick={onEdit}>Edit</Button>
        </>}
      {!settled && <Button variant="secondary" size="lg" full onClick={onCancel}>Cancel task</Button>}
      {githubWrites.map((write) => <p key={write.id} style={meta} data-testid="github-write"><GitHubWriteLine write={write} /></p>)}
      {issueTexts.map((text) => (
        <div key={text.url ?? text.part} data-testid="issue-text">
          <p style={{ ...meta, margin: '0 0 2px' }}>{text.heading}{text.awaiting_approval ? ' · awaiting approval' : !text.delivered && ' · not delivered to the worker'}</p>
          {text.url && <p style={{ ...meta, margin: '0 0 2px', overflowWrap: 'anywhere' }}>{text.url}</p>}
          <div style={{ fontSize: 'var(--text-sm)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: text.delivered ? 'var(--text-secondary)' : 'var(--text-muted)' }}>{text.text}</div>
        </div>
      ))}
      <Button variant="ghost" size="lg" full onClick={onClose}>Close</Button>
    </div>
  );
}

// issue #130: edit a registered task's unconsumed fields. Fetches the full
// task first (the board card carries only display fields), pre-fills, and
// PATCHes only what the human changes. An issue-backed task hides its content
// and workspace (immutable — the source of truth is its GitHub issue); type
// and parent link are never shown (not editable). The server (editTask) is the
// real gate — this form just avoids offering the forbidden edits.
/** 編集できる欄だけを持つフォームの状態(type と parent link は編集不可)。 */
interface EditTaskFields {
  title: string;
  purpose: string;
  completion_criteria: string;
  assignee: string;
  workspace: string;
  risk_flag: boolean;
  review_flag: boolean;
  leave_ci_red: boolean;
  review_by: string[];
}
function EditTaskDialog({ taskCard, onSaved, onClose, say }: {
  taskCard: BoardScreenTask;
  onSaved: () => Promise<void> | void;
  onClose: () => void;
  say: AppSay;
}) {
  const { Button, Card, Input, Select, Checkbox } = window.TidepoolDesignSystem_8a0ead;
  const [full, setFull] = React.useState<WireContract['GET /api/tasks/:id'] | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [candidates, setCandidates] = React.useState<AppCandidates>({ assignees: [], builtIns: [], workspaces: [], icons: {} });
  const [fields, setFields] = React.useState<EditTaskFields | null>(null);
  React.useEffect(() => {
    api('GET /api/registry/candidates').then(setCandidates).catch(() => {});
    api('GET /api/tasks/:id', { params: { id: taskCard.id } }).then((t) => {
      setFull(t);
      setFields({
        title: t.title ?? '', purpose: t.purpose ?? '', completion_criteria: t.completion_criteria ?? '',
        assignee: t.raw_assignee ?? '', workspace: t.workspace ?? '',
        risk_flag: !!t.risk_flag, review_flag: !!t.review_flag, leave_ci_red: t.leave_ci_red !== null, review_by: t.review_by ?? [],
      });
    }).catch((err) => say('danger', 'could not load task', String((err as Error).message || err)));
  }, [taskCard.id]);
  if (!full || !fields) {
    return <div style={{ padding: '24px 16px', color: 'var(--text-muted)' }}>loading…</div>;
  }
  const issueBacked = full.github_issue_number != null;
  // 子は親の workspace で走り、Edit に workspace の欄が無い(ADR 0384 決定1)
  const child = !TidepoolRules.hasWorkspaceField(full);
  const showWorkspace = !issueBacked && !child;
  // Interview の purpose と完了基準は盤面が登録の欄から組んだ文で、人間は書かない(ADR 0273 決定9)
  const composedContent = full.type === 'interview';
  const set = (k: keyof EditTaskFields, v: string | boolean | string[]) => setFields((f) => ({ ...f!, [k]: v }) as EditTaskFields);
  const withPlaceholder = (label: string, names: string[]) => [{ value: '', label }, ...names.map((n) => ({ value: n, label: n }))];
  // 欄はサーバーと同じ規則でフォーム上の値から出す(ADR 0209)
  const ruleSubject = { ...fields, type: full.type, parent_id: full.parent_id };
  const showReviewFlag = TidepoolRules.reviewFlagCarriesMeaning(ruleSubject);
  const showReviewBy = TidepoolRules.reviewDesignationCarriesMeaning(ruleSubject);
  const showLeaveCiRed = takesLeaveCiRed(full);
  const onlyLeaveCiRed = showLeaveCiRed && consumedStatus(full.status);
  // 新しく選ぶ候補だけを task の type で絞り、保存済みの現在値は外れても(registry から消えても)残す(ADR 0235 決定4)
  const currentAssignee = full.raw_assignee ?? '';
  const assigneeNames = candidates.assignees.filter((n) => n === currentAssignee || !TidepoolRules.whyAssigneeCannotTake(n, full.type, candidates.builtIns.includes(n)));
  if (currentAssignee && !assigneeNames.includes(currentAssignee)) assigneeNames.push(currentAssignee);
  // only the fields that actually changed — an unchanged submission is a no-op
  // server-side, but sending a minimal patch keeps the intent clear
  const blankContent = !issueBacked && [fields.title, ...(composedContent ? [] : [fields.purpose, fields.completion_criteria])].some((value) => TidepoolRules.whyBlank(value));
  const changed = () => {
    const out: Partial<EditTaskFields> = {};
    if (showLeaveCiRed && fields.leave_ci_red !== (full.leave_ci_red !== null)) out.leave_ci_red = fields.leave_ci_red;
    if (onlyLeaveCiRed) return out;
    if (!issueBacked) {
      if (fields.title !== (full.title ?? '')) out.title = TidepoolRules.normalizeText(fields.title);
      if (!composedContent && fields.purpose !== (full.purpose ?? '')) out.purpose = TidepoolRules.normalizeText(fields.purpose);
      if (!composedContent && fields.completion_criteria !== (full.completion_criteria ?? '')) out.completion_criteria = TidepoolRules.normalizeText(fields.completion_criteria);
      if (showWorkspace && fields.workspace !== (full.workspace ?? '')) out.workspace = fields.workspace;
    }
    if (fields.assignee !== (full.raw_assignee ?? '')) out.assignee = fields.assignee;
    if (fields.risk_flag !== !!full.risk_flag) out.risk_flag = fields.risk_flag;
    // 人間の操作で欄が隠れたら、保存済みの値を消して送る —— 残すと変更後の状態で効かない値としてサーバーが拒否する(ADR 0111 追記8)
    if (!showReviewFlag) {
      if (full.review_flag) out.review_flag = false;
    } else if (fields.review_flag !== !!full.review_flag) out.review_flag = fields.review_flag;
    // review_by は順序を持たない —— 集合として比べる。全員外すと [] で盤面 Auditor へ戻る
    const savedReviewBy = full.review_by ?? [];
    if (!showReviewBy) {
      if (savedReviewBy.length) out.review_by = [];
    } else if (fields.review_by.length !== savedReviewBy.length || fields.review_by.some((n) => !savedReviewBy.includes(n))) {
      out.review_by = fields.review_by;
    }
    return out;
  };
  const submit = async () => {
    const patch = changed();
    if (Object.keys(patch).length === 0) { onClose(); return; }
    setBusy(true);
    try {
      await api(`/api/tasks/${taskCard.id}`, patch, 'PATCH');
      say('info', 'task edited', taskCard.id);
      await onSaved();
      onClose();
    } catch (err) {
      say('danger', 'edit failed', String((err as Error).message || err));
    }
    setBusy(false);
  };
  return (
    <div style={{ padding: '20px 16px' }}>
      <h1 style={{ fontSize: 'var(--text-xl)', margin: '0 0 2px' }}>Edit</h1>
      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 16px' }}>
        {onlyLeaveCiRed
          ? 'the other fields are already consumed — only how the board treats red CI is editable'
          : issueBacked
          ? 'issue-backed — content and workspace stay on GitHub, only board-side fields are editable'
          : child
            ? "unconsumed fields only — type and parent link are not editable; a child runs in its parent's workspace"
            : 'unconsumed fields only — type and parent link are not editable'}
      </p>
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {!onlyLeaveCiRed && <>
          {!issueBacked && (
            <React.Fragment>
              <Input label="Title" error={TidepoolRules.whyBlank(fields.title)} value={fields.title} onChange={(e) => set('title', e.target.value)} />
              {!composedContent && (
                <React.Fragment>
                  <Input label="Purpose" error={TidepoolRules.whyBlank(fields.purpose)} multiline rows={2} value={fields.purpose} onChange={(e) => set('purpose', e.target.value)} />
                  <Input label="Completion criteria" error={TidepoolRules.whyBlank(fields.completion_criteria)} multiline rows={2} value={fields.completion_criteria} onChange={(e) => set('completion_criteria', e.target.value)} />
                </React.Fragment>
              )}
            </React.Fragment>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: showWorkspace ? '1fr 1fr' : '1fr', gap: 12 }}>
            <Select label="Assignee" options={withPlaceholder('(default agent)', assigneeNames)} value={fields.assignee} onChange={(e) => set('assignee', e.target.value)} />
            {showWorkspace && (
              <Select label="Workspace" options={withPlaceholder('(default workspace)', candidates.workspaces)} value={fields.workspace} onChange={(e) => set('workspace', e.target.value)} />
            )}
          </div>
          <Checkbox label="risk flag — this task has irreversible external effects" checked={fields.risk_flag} onChange={() => set('risk_flag', !fields.risk_flag)} />
          {showReviewFlag && (
            <Checkbox label="review flag — request an on-completion review" checked={fields.review_flag} onChange={() => set('review_flag', !fields.review_flag)} />
          )}
          {showReviewBy && <ReviewerPicker candidates={candidates} value={fields.review_by} onChange={(v) => set('review_by', v)} />}
        </>}
        {showLeaveCiRed && <LeaveCiRedCheckbox checked={fields.leave_ci_red} onChange={(v) => set('leave_ci_red', v)} />}
        <Button variant="primary" size="lg" full disabled={busy || blankContent} onClick={submit}>Save changes</Button>
        <Button variant="ghost" size="lg" full disabled={busy} onClick={onClose}>Cancel</Button>
      </Card>
    </div>
  );
}

// issue #130: the human's direct cancel (GLOSSARY.md's Cancel). Optional reason;
// the target and its unfinished descendants go cancelled together (道連れ),
// enforced server-side. An open Tidepool question over the subtree gates it —
// the domain error surfaces as a toast.
function CancelTaskDialog({ task, onCancelled, onClose, say }: {
  task: BoardScreenTask;
  onCancelled: () => Promise<void> | void;
  onClose: () => void;
  say: AppSay;
}) {
  const { Button, Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [reason, setReason] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [stopApproval, setStopApproval] = React.useState<{ task_id: string; title: string } | null>(null);
  const reasonError = reason === '' ? undefined : TidepoolRules.whyBlank(reason);
  // ADR 0271 決定4 / ADR 0384 決定4: 捨てられる done の work と倒れる未決着の根は開いた時点で読む(盤面の行は持たない)
  const [fallingRoots, setFallingRoots] = React.useState<TpTitledTask[]>([]);
  const [discards, setDiscards] = React.useState<TpTitledTask[]>([]);
  React.useEffect(() => {
    api('GET /api/tasks/:id', { params: { id: task.id } }).then((t) => { setDiscards(t.discards); setFallingRoots(t.falling_roots); }).catch(() => {});
  }, [task.id]);
  const submit = async () => {
    if (reasonError) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/cancel`, { ...(reason === '' ? {} : { reason }), ...(stopApproval && { stop_approval: stopApproval.task_id }) }, 'POST');
      say('info', 'task cancelled', task.id);
      await onCancelled();
      onClose();
    } catch (err) {
      const failure = apiErrorDetail(err, 'POST /api/tasks/:id/cancel 400');
      if (failure?.kind === 'running_task') setStopApproval(failure);
      else say('danger', 'cancel failed', String((err as Error).message || err));
    }
    setBusy(false);
  };
  return (
    <div style={{ padding: '20px 16px' }}>
      <h1 style={{ fontSize: 'var(--text-xl)', margin: '0 0 2px' }}>Cancel task</h1>
      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 16px' }}>
        cancels "{task.title}" and its unfinished descendants — the record is kept, never erased
      </p>
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <TpCancelledTasks tasks={fallingRoots} roots />
        <TpCancelledTasks tasks={discards} />
        <Input label="Reason (optional)" error={reasonError} multiline rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="left blank, a stopped session's reason will be asked afterwards" />
        {stopApproval && <p>"{stopApproval.title}" ({stopApproval.task_id}) is running. Stop this session and cancel the plan?</p>}
        <Button variant="primary" size="lg" full disabled={busy || !!reasonError} onClick={submit}>{stopApproval ? `Stop "${stopApproval.title}" and cancel` : 'Cancel this task'}</Button>
        <Button variant="ghost" size="lg" full disabled={busy} onClick={onClose}>Keep it</Button>
      </Card>
    </div>
  );
}

function StopTaskDialog({ task, onStopped, onClose, say }: {
  task: BoardScreenTask;
  onStopped: () => Promise<void> | void;
  onClose: () => void;
  say: AppSay;
}) {
  const { Button, Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [reason, setReason] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const reasonError = reason === '' ? undefined : TidepoolRules.whyBlank(reason);
  const submit = async () => {
    if (reasonError) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/stop`, reason === '' ? {} : { reason }, 'POST');
      await onStopped();
      onClose();
    } catch (err) {
      say('danger', 'stop failed', String((err as Error).message || err));
    }
    setBusy(false);
  };
  return <div style={{ padding: '20px 16px' }}>
    <h1 style={{ fontSize: 'var(--text-xl)' }}>Stop session</h1>
    <p>Stop "{task.title}" now. Choose retry or abandon in the question that follows.</p>
    <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Input label="Reason (optional)" error={reasonError} multiline rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
      <Button variant="primary" size="lg" full disabled={busy || !!reasonError} onClick={submit}>Stop this session</Button>
      <Button variant="ghost" size="lg" full disabled={busy} onClick={onClose}>Keep running</Button>
    </Card>
  </div>;
}

type HumanCompletionTask = Pick<WireContract['GET /api/tasks/:id'],
  'id' | 'title' | 'type' | 'assignee' | 'parent_id' | 'risk_flag' | 'interview_root_id' | 'has_task_branch' | 'workbench' | 'items_to_answer' | 'pr_body_form'>
  & { blocking: string | null };

// ADR 0551 帰結: 人間の完了は結論が、タスクブランチを持つなら確かめたことも要る。答える項目(決定4)は任意の欄で並べる。
function CompleteHumanTaskDialog({ task, onCompleted, onClose, say }: {
  task: HumanCompletionTask;
  onCompleted: () => Promise<void> | void;
  onClose: () => void;
  say: AppSay;
}) {
  const { Button, Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [dump, setDump] = React.useState('');
  const [fields, setFields] = React.useState<Record<string, string>>({});
  const [missing, setMissing] = React.useState<string[]>([]);
  const [drafting, setDrafting] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  // 完了の送信の拒否文は toast でなく dialog に次の送信まで残す(#3204)—— ADR 0371 決定11: 作業台の path と直し方を運ぶ
  const [refusal, setRefusal] = React.useState<string | null>(null);
  const [reviewFlag, setReviewFlag] = React.useState(false);
  const [reviewBy, setReviewBy] = React.useState<string[]>([]);
  const [reviewTier, setReviewTier] = React.useState('');
  const [candidates, setCandidates] = React.useState<AppCandidates>({ assignees: [], builtIns: [], workspaces: [], icons: {} });
  const [tiers, setTiers] = React.useState<SettingsExecution['tiers']>([]);
  const review = TidepoolRules.humanCompletionReviewFields({
    ...task, examinee: task.interview_root_id != null, review_flag: reviewFlag,
  });
  const showReviewControls = review.flag || review.designation;
  const items = task.items_to_answer ?? [];
  // 答えの欄の名前は `answers.` を付けて分ける —— 項目の名前は workspace が決めるので、ほかの欄と重なりうる
  const completionFields: Array<{ name: string; title: string; required: boolean; hint?: string; placeholder?: string }> = [
    { name: 'conclusion', title: 'Conclusion', required: true, hint: 'The result against the completion criteria' },
    { name: 'checked', title: 'Checked', required: task.has_task_branch, hint: 'What you checked, how, and what came out — one per line' },
    { name: 'not_done', title: 'Not done', required: false, hint: 'What you did not check, and what is not met — one per line' },
    ...items.map(({ item, question }) => ({ name: `answers.${item}`, title: item, required: false, hint: question })),
    // ADR 0453 決定6: 要るかは着地する中身で決まり、完了の扉が判じる —— ここでは必須と言い切らない
    ...(task.pr_body_form ? [{ name: 'pr_body', title: 'PR body — required if the branch has content to land', required: false, placeholder: 'text' in task.pr_body_form
      ? task.pr_body_form.text
      : `the pull request's description, in the form of the repository's ${task.pr_body_form.skill} skill` }] : []),
  ];
  React.useEffect(() => {
    if (!showReviewControls) return;
    api('GET /api/registry/candidates').then(setCandidates).catch(() => {});
    api('GET /api/settings/execution').then((d) => setTiers(d.tiers)).catch(() => {});
  }, [showReviewControls]);
  const draft = async () => {
    setDrafting(true);
    try {
      const d = await api('POST /api/tasks/:id/complete/draft', { params: { id: task.id }, body: { dump: TidepoolRules.normalizeText(dump) } });
      // 1行が1件になる欄なので、1件の中の改行は空白にする
      const lines = (entries: string[] | undefined) => entries?.map((entry) => entry.replace(/\s*\n\s*/g, ' ')).join('\n');
      // 下書きが埋めた欄だけを写す —— 人間が打った欄を空の下書きで消さない
      const drafted = Object.fromEntries(Object.entries({
        conclusion: d.conclusion, checked: lines(d.checked), not_done: lines(d.not_done), pr_body: d.pr_body,
        ...Object.fromEntries(Object.entries(d.answers ?? {}).map(([item, text]) => [`answers.${item}`, text])),
      }).flatMap(([name, text]) => (text ? [[name, text]] : [])));
      setFields((current) => ({ ...current, ...drafted }));
      setMissing(d.missing);
    } catch (err) {
      say('info', 'no draft — fill it in yourself', String((err as Error).message || err));
    }
    setDrafting(false);
  };
  const submit = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      const answers = Object.fromEntries(items
        .map(({ item }) => [item, TidepoolRules.normalizeText(fields[`answers.${item}`] ?? '')]).filter(([, value]) => value));
      const pr_body = TidepoolRules.normalizeText(fields.pr_body ?? '');
      const body = {
        conclusion: fields.conclusion,
        checked: fields.checked?.split('\n'),
        not_done: fields.not_done?.split('\n'),
        answers,
        ...(pr_body && { pr_body }),
        ...(review.flag && reviewFlag && { review_flag: true }),
        ...(review.designation && reviewBy.length > 0 && { review_by: reviewBy }),
        ...(review.designation && reviewTier && { review_tier: reviewTier }),
      };
      const done = await api('POST /api/tasks/:id/complete', { params: { id: task.id }, body });
      // spec #3273 text C7: 読んだ後に届いた commit があれば、作業台を残したと言う
      if (done?.notice) say('info', 'task completed — workbench kept', done.notice);
      else say('success', 'task completed', task.id);
      await onCompleted();
      onClose();
    } catch (err) {
      setRefusal(String((err as Error).message || err));
    }
    setBusy(false);
  };
  return (
    // DS の Dialog は高さを縛らないので、この面自身が巻き取る。
    <div style={{ padding: '20px 16px', maxHeight: '70vh', overflowY: 'auto' }}>
      <h1 style={{ fontSize: 'var(--text-xl)', margin: '0 0 2px' }}>Complete task</h1>
      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 16px' }}>
        "{task.title}" — required: {completionFields.filter(({ required }) => required).map(({ title }) => title).join(', ')}
        {task.blocking && <><br />It blocks {task.blocking} — these records are available to the parent when it resumes</>}
      </p>
      {task.workbench && (
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 16px', overflowWrap: 'anywhere' }}>
          Completing deletes the workbench at {task.workbench}, including ignored files.
        </p>
      )}
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 14 }}>
        <Input label="How did it go?" multiline rows={3} value={dump} onChange={(e) => setDump(e.target.value)}
          placeholder="Paste your notes to draft the completion fields" />
        <Button variant="secondary" size="lg" full disabled={!!TidepoolRules.whyBlank(dump) || drafting} onClick={draft}>
          {drafting ? 'Drafting…' : 'Draft completion'}
        </Button>
      </Card>
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* 警告は DS の hint(muted)でも error(coral)でもない — 送る前に埋めれば済むので
            危険色は誇張になる。kit のモックと同じ sun-4 で言う */}
        {completionFields.map(({ name: field, title, hint, placeholder }) => (
          <div key={field}>
            <Input label={title} multiline rows={2} hint={hint} placeholder={placeholder} value={fields[field] ?? ''}
              onChange={(e) => setFields((f) => ({ ...f, [field]: e.target.value }))} />
            {missing.includes(field) && !fields[field] && (
              <span style={{ display: 'block', marginTop: 5, fontSize: 'var(--text-xs)', color: 'var(--sun-4)' }}>
                ⚠ the draft found nothing for this, and completing needs it
              </span>
            )}
          </div>
        ))}
        {review.flag && <Checkbox label="Send to review individually" checked={reviewFlag} onChange={() => setReviewFlag(!reviewFlag)} />}
        {review.designation && <>
          <ReviewerPicker candidates={candidates} value={reviewBy} onChange={setReviewBy} />
          <Select label="Review tier" options={tierOptions(tiers, "(reviewer's tier, then board default)")} value={reviewTier} onChange={(e) => setReviewTier(e.target.value)} />
        </>}
        {refusal && <TpRefusal text={refusal} />}
        <Button variant="primary" size="lg" full disabled={busy || completionFields.some(({ name, required }) => required && TidepoolRules.whyBlank(fields[name] ?? ''))} onClick={submit}>Done</Button>
        <Button variant="ghost" size="lg" full disabled={busy} onClick={onClose}>Not yet</Button>
      </Card>
    </div>
  );
}

function App() {
  const { Toast, Button, IdChip } = window.TidepoolDesignSystem_8a0ead;
  const [data, setData] = React.useState<AppData | null>(null);
  const [tab, setTabRaw] = React.useState('triage');
  // a memory attribution's entry link (ADR 0166 決定6): settings opens on the memory list at that entry
  const [memoryFocus, setMemoryFocus] = React.useState<number | null>(null);
  // ADR 0552 決定1: 開いている会話の根。開いた面の上に重ねる
  const [conversationId, setConversationId] = React.useState<string | null>(null);
  // 送っていない異議の文(記録の id ごと)—— 会話を閉じても残す
  const [objectionDrafts, setObjectionDrafts] = React.useState<Record<number, string>>({});
  const [tabDir, setTabDir] = React.useState('right');
  const [toast, setToast] = React.useState<AppToast | null>(null);
  const [wash, setWash] = React.useState<{ label: string; emoji?: string } | null>(null);
  // human decompose (issue #129): the board task an "Add child" dialog is
  // open for, or null when closed — set from a board task-card tap
  const [addChildParent, setAddChildParent] = React.useState<BoardScreenTask | null>(null);
  // ADR 0384 決定3: 「別の workspace に置く」を開いている分解元の task
  const [placeFrom, setPlaceFrom] = React.useState<BoardScreenTask | null>(null);
  // issue #130: a board task-card tap opens an action chooser (add child /
  // edit / cancel) for a plausibly-eligible task; the edit and cancel dialogs
  // each track their own open task
  const [actionsTask, setActionsTask] = React.useState<BoardScreenTask | null>(null);
  const [editTaskCard, setEditTaskCard] = React.useState<BoardScreenTask | null>(null);
  const [cancelTaskCard, setCancelTaskCard] = React.useState<BoardScreenTask | null>(null);
  const [stopTaskCard, setStopTaskCard] = React.useState<BoardScreenTask | null>(null);
  // issue #301: the your-tasks row whose completion dialog is open, or null when closed
  const [completeHumanCard, setCompleteHumanCard] = React.useState<HumanCompletionTask | null>(null);
  const [deepLinkQuestionId, setDeepLinkQuestionId] = React.useState(
    () => new URLSearchParams(location.search).get('question'),
  );
  const [notifPermission, setNotifPermission] = React.useState(
    () => (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'),
  );

  // Display-time translation is meaningless when the board already presents in
  // English (canonical text is English — GLOSSARY.md's Display language), so an
  // English board shows no translation toggle at all. We read the board's
  // display language once at launch: English → withhold the onTranslate prop
  // from every kit face (prop absent = no toggle, the kit's own design). This
  // does not live-update on a settings save — a reload re-reads it, matching
  // the "read once at the root" design (issue #47 / #115). Fail open: if the
  // fetch fails we keep the toggle (consistent with the Japanese default).
  const [translationEnabled, setTranslationEnabled] = React.useState(true);
  React.useEffect(() => {
    api('GET /api/settings/display-language')
      .then(({ language }) => setTranslationEnabled(language !== 'English'))
      .catch(() => {});
  }, []);
  const onTranslateProp = translationEnabled ? translateTarget : undefined;

  const tabOrder = tabs.map((x) => x.key);
  const pointerDown = React.useRef(false);
  const tabRef = React.useRef(tab);
  tabRef.current = tab;

  // installed-PWA onboarding (issue #14): register unconditionally so an
  // already-granted permission (a returning visit) re-subscribes silently;
  // a fresh grant still needs the button below (iOS requires a user gesture).
  React.useEffect(() => {
    const subscribeIfGranted = () => registerServiceWorker().then((reg) => {
      if (reg && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        subscribeToPush(reg).catch(() => {});
      }
    });
    subscribeIfGranted();

    // the permission can also change outside this tab (another tab, the browser's
    // site settings), and a tab can stay open for days without a reload
    if (typeof Notification === 'undefined' || !navigator.permissions) return;
    let status: PermissionStatus | undefined;
    let unmounted = false;
    const onChange = () => {
      setNotifPermission(Notification.permission);
      subscribeIfGranted();
    };
    navigator.permissions.query({ name: 'notifications' }).then((s) => {
      if (unmounted) return;
      status = s;
      status.addEventListener('change', onChange);
      // a change between the first render and this listener fires no event
      setNotifPermission(Notification.permission);
    }).catch(() => {});
    return () => {
      unmounted = true;
      status?.removeEventListener('change', onChange);
    };
  }, []);

  // board timezone auto-report (issue #63 / ADR 0022): the browser is the
  // one source of truth for the human's wall clock — report it at launch
  // and only write back when it actually differs, so a stationary board
  // never sends a redundant POST on every load.
  React.useEffect(() => {
    api('GET /api/settings/timezone').then(({ tz }) => {
      const observed = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (observed && observed !== tz) return api('/api/settings/timezone', { tz: observed });
    }).catch(() => {});
  }, []);

  const enableNotifications = async () => {
    try {
      const permission = await Notification.requestPermission();
      setNotifPermission(permission);
      if (permission === 'granted') {
        const reg = await registerServiceWorker();
        await subscribeToPush(reg);
        say('success', 'notifications enabled', 'questions outside quiet hours arrive immediately');
      }
    } catch (err) {
      say('danger', 'failed to enable notifications', String((err as Error).message || err));
    }
  };

  const refreshFull = () => fetchData().then(setData).catch(() => {});

  // every tab entry takes a fresh snapshot; screens remount per tab (key)
  const applyTab = (next: string) => {
    setTabRaw((prev) => {
      if (next !== prev) setTabDir(tabOrder.indexOf(next) > tabOrder.indexOf(prev) ? 'right' : 'left');
      return next;
    });
    refreshFull();
  };
  // a tab switch unmounts the screen it leaves, so a screen holding an open
  // editor with unsaved changes gets to ask first (issue #204 決定4). The guard
  // returns true when it parked the switch behind its own dialog.
  const leaveGuard = React.useRef<((move: () => void) => boolean) | null>(null);
  const setTab = (next: string) => {
    // the guard runs the move itself when there is nothing to discard, so the
    // switch must not also be applied here — it only reports whether it parked
    if (leaveGuard.current) { leaveGuard.current(() => applyTab(next)); return; }
    applyTab(next);
  };

  React.useEffect(() => {
    refreshFull();
    const dn = () => { pointerDown.current = true; };
    const up = () => { pointerDown.current = false; };
    window.addEventListener('pointerdown', dn);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    // background refresh — never mid-drag, and not over an in-flight triage:
    // triage state is keyed by stable entry/question ids, but the skim is a
    // morning snapshot and must not grow new lines under the reader
    const iv = setInterval(() => {
      if (pointerDown.current || tabRef.current === 'triage') return;
      refreshFull();
    }, 15000);
    return () => {
      clearInterval(iv);
      window.removeEventListener('pointerdown', dn);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);

  React.useEffect(() => { lucide.createIcons(); });

  const dismissToast = React.useCallback(() => {
    setToast((cur) => (cur && !cur.leaving ? { ...cur, leaving: true } : cur));
    setTimeout(() => setToast(null), 260);
  }, []);
  React.useEffect(() => {
    if (!toast || toast.leaving) return;
    const t = setTimeout(dismissToast, 3200);
    return () => clearTimeout(t);
  }, [toast, dismissToast]);
  const say: AppSay = (kind, msg, detail) => setToast({ kind, msg, detail });

  // Cover the screen with the tide, apply the state change while covered, drain.
  const runWash = (label: string, emoji: string, apply: () => void) => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { apply(); return; }
    setWash({ label, emoji });
    setTimeout(apply, WASH_MS * 0.4);
    setTimeout(() => setWash(null), WASH_MS + 50);
  };

  // a data refresh mid-triage must not shift the snapshot under the flow
  const refresh = async () => {
    const fresh = await fetchData();
    setData((d) => (tab === 'triage' && d
      ? { ...fresh, questions: d.questions, log: d.log, lastLogId: d.lastLogId }
      : fresh));
    return fresh;
  };

  // S1 — the last tap in a bundle persists every item's answer atomically;
  // the unblocked parent is staged server-side (issue #30: `a` is one answer
  // per item, in item order)
  // 拒否は toast に出さず投げ返す —— 拒否文は TriageScreen が拒まれたカードに残す(#3204)
  const answerNow = async (q: TpTriageQuestion, a: string[], amendment?: TpAmendment, comment?: string, stopApproval?: string) => {
    const answered = await api('POST /api/tasks/:id/answer', { params: { id: q.id }, body: { answers: a, triage: true, amendment, comment, stop_approval: stopApproval } });
    // 回答の直前に盤面が観測で閉じた —— 回答は記録されていないことを札の文言で言う(ADR 0265 決定7)
    if (answered.settled_by_observation) say('warn', 'settled by the board, not by your answer', SETTLED_BY_OBSERVATION_COPY[answered.settled_by_observation]);
    const open = await stillOpenQuestion(answered, q.id);
    return open && { ...toQuestionCardShape(open, {}), agentIcon: q.agentIcon, landing: null };
  };

  // S2 — the objection annotation lands on the log entry the moment it is raised
  const objectNow = async (entry: TpLogEntry, direction: string) => {
    try {
      await api('/api/triage/objection', { entry_id: entry.id, comment: direction });
    } catch (err) {
      say('danger', 'objection failed', String((err as Error).message || err));
      throw err;
    }
  };

  const scratchAdd = async (text: string) => {
    try {
      const l = await api('POST /api/triage/scratchpad', { body: { line: text } });
      return { id: l.id, text: l.line };
    } catch (err) {
      say('danger', 'scratchpad failed', String((err as Error).message || err));
      throw err;
    }
  };

  // an entry never displayed is unobserved — report each skimmed entry once
  const displayedReported = React.useRef(new Set<number>());
  const reportDisplayed = (entries: TpLogEntry[]) => {
    const ids = entries.map((e) => e.id)
      .filter((id) => typeof id === 'number' && !displayedReported.current.has(id));
    if (!ids.length) return;
    ids.forEach((id) => displayedReported.current.add(id));
    api('/api/triage/displayed', { entry_ids: ids }).catch(() => {
      ids.forEach((id) => displayedReported.current.delete(id));
    });
  };

  // S3 — the server's staged preview: this session's front-inserts on top
  const loadPreview = async () => {
    const { queue } = await api('GET /api/triage');
    return queue.map((t): QueueScreenTask => ({
      id: t.id, title: liveTitle(t), assignee: t.assignee ?? undefined,
      assigneeIcon: t.assignee ? data!.icons[t.assignee] : undefined, risk: !!t.risk_flag,
      blocked: t.status === 'blocked', frontInserted: t.front_inserted,
    }));
  };

  // S3 — 着地 question の回答可否は盤面が今この瞬間に答える(ADR 0092 決定4)。
  // triage の data は フロー1回分の凍結 snapshot なので、この面に来るまでに打った
  // 異議は snapshot の注釈には映らない — merge 判断に入るたびに読み直す。
  const loadLanding = async () => {
    const board = await api('GET /api/tasks');
    return Object.fromEntries(
      board.filter((t) => t.type === 'question' && t.landing).map((t) => [t.id, t.landing!]));
  };

  // Commit = close + cursor (ADR 0065 decision 2 / consequences): two calls,
  // composed client-side. /api/triage/close applies scratchpad dispositions
  // and closes an open session when there is one — only that first call can
  // fire the immediate poll. The read cursor is the second call, advanced
  // after: a failed close never marks the skimmed lines as read, and a
  // failed cursor advance never masquerades as a failed commit.
  const closeTriage = (body: { scratchpad?: { id: number; disposition: string }[]; close_only?: boolean }) =>
    api('POST /api/triage/close', { body });

  const commitTriage = async (
    answers: Record<string, string[]>,
    objections: Record<string, string[]>,
    scratch: { id: number; text: string; kind: string }[],
  ) => {
    let result;
    try {
      result = await closeTriage({
        // kit dispositions already speak the domain vocabulary
        scratchpad: scratch
          .filter((s) => typeof s.id === 'number')
          .map((s) => ({ id: s.id, disposition: s.kind })),
      });
    } catch (err) {
      refresh();
      say('danger', 'triage commit failed — nothing applied, cursor NOT advanced',
        String((err as Error).message || err));
      return;
    }
    for (const [qid, a] of Object.entries(answers)) {
      if (!a) continue;
      const q = data!.questions.find((x) => x.id === qid);
      if (q && q.blocking) markFront(q.blocking);
    }
    let cursorNote = '';
    try {
      if (data!.lastLogId != null) await api('/api/log/cursor', { last_read: data!.lastLogId });
    } catch {
      cursorNote = ' · read cursor NOT advanced (retry from the log)';
    }
    const answered = Object.values(answers).filter(Boolean).length;
    const objectedTasks = new Set([...commitPendingObjectionKeys(data!.objectedEntries, objections)]
      .map((k) => data!.objectedEntries.find((e) => String(e.entry_id) === k)?.task_id ?? data!.log.find((e) => String(e.id) === k)?.taskId)
      .filter(Boolean)).size;
    const summary = [`${data!.log.filter((entry) => entry.unread).length} read`];
    if (answered) summary.push(`${answered} answered`);
    if (objectedTasks) summary.push(`${objectedTasks} objected`);
    if (scratch.length) summary.push(`${scratch.length} scratchpad applied`);
    let message = 'triage committed';
    let outcomeNote = '';
    if (result.outcome === 'closed_now') {
      message = 'triage committed — session closed';
      outcomeNote = ' · immediate poll fired';
    } else if (result.outcome === 'already_closed_by_timeout') {
      const closed = new Date(result.closed_at!);
      const hhmm = `${String(closed.getHours()).padStart(2, '0')}:${String(closed.getMinutes()).padStart(2, '0')}`;
      message = 'triage committed — session already timed out';
      outcomeNote = ` · session closed at ${hhmm}; staged steering was already applied`;
    }
    runWash('The tide is going out.', '🌊', () => {
      setTab('queue');
      say(cursorNote ? 'warn' : 'success', message,
        `${summary.join(' · ')}${outcomeNote}${cursorNote}`);
    });
  };

  // The board-wide halt banner is an escape hatch, not the end of the triage
  // flow (ADR 0065 decision 8): it makes the close call alone — no scratchpad
  // dispositions, no cursor advance. Unlike commitTriage's two-call close +
  // cursor, the banner is close only.
  const closeTriageSession = async () => {
    try {
      const result = await closeTriage({ close_only: true });
      await refresh();
      if (result.outcome === 'closed_now') {
        say('success', 'triage session closed', 'pickup resumed · immediate poll fired');
      } else {
        say('info', 'triage session was already closed', 'pickup was not stopped');
      }
    } catch (err) {
      say('danger', 'failed to close triage session', String((err as Error).message || err));
    }
  };

  // 撃ったかは盤面だけが知る(ADR 0524 決定5)—— 撃っても盤面が止まっていれば、toast は止まりを言う(ADR 0058)
  const sayPollFired = (fresh: Awaited<ReturnType<typeof refresh>>, shown: string) => {
    if (fresh.pickupHalt) {
      const { kind, msg, detail } = fresh.pickupHalt.toast;
      say(kind, msg, detail);
    } else {
      say('success', 'moved to front — immediate poll fired', shown);
    }
  };

  const moveFront = async (id: string) => {
    try {
      const { poll_fired } = await api('POST /api/tasks/:id/move', { params: { id }, body: { after: null } });
      markFront(id);
      const fresh = await refresh();
      // skipped の行と、理由つきの held・blocked の行は、もう一度押しても走らない —— 一覧と同じ理由を言う
      const row = fresh.queue.find((t) => t.id === id);
      const waiting = row?.skipped ? (row.skipReason ? `skipped · ${row.skipReason}` : 'skipped') : row?.heldReason && `held · ${row.heldReason}`;
      if (poll_fired) sayPollFired(fresh, waiting ?? id);
      else say('info', 'moved to front', waiting ?? (row?.blocked && row.skipReason ? `blocked · ${row.skipReason}` : 'reordered only — press ↑ again to run it now'));
    } catch (err) {
      say('danger', 'move failed', String((err as Error).message || err));
    }
  };

  // 要る欄を決めるタスクブランチの有無と、答える項目は task の読みが運ぶ
  const doneHuman = async (id: string) => {
    const { title, blocking } = data!.humanTasks.find((t) => t.id === id)!;
    try {
      setCompleteHumanCard({ ...await api('GET /api/tasks/:id', { params: { id } }), title, blocking });
    } catch (err) {
      say('danger', 'could not open the completion dialog', String((err as Error).message || err));
    }
  };

  // Pause (issue #34) — the human's own steering channel, never exposed via
  // MCP. Resuming fires an immediate poll server-side; pausing fires nothing.
  // The pause toast detail mirrors the queue slot line's own busy/free split
  // (explorations/Pause Pickup.html's PausePickupApp.togglePause): a running
  // task finishes before anything new starts, an empty slot just stays empty.
  const togglePause = async () => {
    const next = !data!.paused;
    try {
      await api('/api/pause', { paused: next });
      await refresh();
      say(next ? 'info' : 'success', next ? 'pickup paused' : 'pickup resumed',
        next
          ? (data!.slot?.taskId
              ? <>
                  <IdChip id={data!.slot.taskId} style={{ display: 'inline-block', verticalAlign: 'bottom' }} />
                  {' finishes · nothing new starts'}
                </>
              : 'nothing starts until resumed')
          : 'immediate poll fired');
    } catch (err) {
      say('danger', 'pause toggle failed', String((err as Error).message || err));
    }
  };

  // Spend-down (ADR 0091) — pause と同格の盤面状態。有効化は
  // サーバー側が即時 poll を発火する(残りを今すぐ燃やす操作なので)。
  const setSpendDown = async (provider: string, window: string, active: boolean) => {
    try {
      await api('/api/spend-down', { provider, window, active });
      await refresh();
      say(active ? 'warn' : 'info',
        active ? `spend-down armed · ${provider} ${window}` : `spend-down cancelled · ${provider} ${window}`,
        active
          ? 'pace line off for the bound window (or the next one to open) — burns to the 100% cap, expires at that window\'s reset'
          : 'pace line back on');
    } catch (err) {
      say('danger', 'spend-down failed', String((err as Error).message || err));
    }
  };

  const reorder = async (next: QueueScreenTask[], movedId: string) => {
    try {
      const idx = next.findIndex((t) => t.id === movedId);
      const after = idx <= 0 ? null : next[idx - 1]!.id;
      setData((d) => ({ ...d!, queue: next })); // optimistic: the dragged row only — its descendants follow on refresh (ADR 0524 決定3)
      const { poll_fired } = await api('POST /api/tasks/:id/move', { params: { id: movedId }, body: { after } });
      const fresh = await refresh();
      const position = fresh.queue.findIndex((t) => t.id === movedId) + 1;
      if (poll_fired) sayPollFired(fresh, movedId);
      // 0 は、読み直すまでに走り出して queue を出た行
      else say('info', 'queue reordered', position === 0 ? movedId : `${movedId} → position ${position}`);
    } catch (err) {
      await refresh();
      say('danger', 'reorder failed', String((err as Error).message || err));
    }
  };

  // a completion entry unfolds the task row's outcome in place — its tree context under the stored
  // titles (ADR 0453 決定4) and the instruction files the board reverted after the report (ADR 0466 決定9) —
  // the log's link back to the deliverable (issue #5).
  // a failed fetch surfaces in the expansion via the kit's catch, not as a silent no-op.
  const loadTreeContext = async (entry: TpLogEntry) => {
    const task = await api('GET /api/tasks/:id', { params: { id: entry.taskId } });
    return TidepoolRules.renderPassedCompletionDoc(task, { report: 'omit' }) ?? '(no tree context)';
  };

  const register = async (fields: RegisterScreenFields) => {
    try {
      const t = await api('POST /api/tasks', { body: fields });
      runWash('Into the pool.', '🫧', () => {
        setTab('queue');
        say('info', 'registered — appended to queue tail', t.notice ?? t.id);
      });
    } catch (err) {
      // a gate rejection (422, issue #49) renders inline in the register
      // screen — a toast would bury the suggested comment it carries
      if (!(err instanceof ApiError) || err.status !== 422) say('danger', 'registration failed', String((err as Error).message || err));
      throw err;
    }
  };

  // human decompose (issue #129): adding a child stays on the current tab
  // (it's a dialog, not a screen switch) — refresh the board so the new
  // child (or, on a risk conversion, the approval
  // question it produced instead — same status code, humanDecomposeTask's
  // own union) shows up at once.
  const addChild = async (fields: RegisterScreenFields) => {
    try {
      const t = await api('POST /api/tasks', { body: fields });
      say(
        'info',
        t.type === 'question' ? 'sent for approval' : 'child added — queued after its parent',
        [t.warning, t.notice].filter(Boolean).join(' · ') || t.id,
      );
      await refreshFull();
    } catch (err) {
      say('danger', 'add child failed', String((err as Error).message || err));
      throw err;
    }
  };

  // ADR 0384 決定3: 子の form の欄を、分解元の id の下の根の登録へ —— 理由は分解の理由と同じ欄
  const placeRoot = async (fields: RegisterScreenFields) => {
    if (!placeFrom || !('title' in fields)) return;
    const { type: _type, parent_id: _parent, decompose_reason, review_flag: _review, ...root } = fields;
    try {
      const t = await api('POST /api/tasks/:id/place', { params: { id: placeFrom.id }, body: { ...root, reason: decompose_reason } });
      say('info', 'placed in another workspace — queued after the task it came from', t.id);
      await refreshFull();
    } catch (err) {
      say('danger', 'place in another workspace failed', String((err as Error).message || err));
      throw err;
    }
  };

  const leaveDeepLink = () => {
    history.replaceState(null, '', location.pathname);
    setDeepLinkQuestionId(null);
  };
  const openMemoryEntry = (id: number) => {
    leaveDeepLink();
    setConversationId(null);
    setActionsTask(null);
    setMemoryFocus(id);
    setTab('settings');
  };
  const conversation = conversationId && (
    <ConversationScreen
      key={conversationId}
      rootId={conversationId}
      icons={data?.icons ?? {}}
      drafts={objectionDrafts}
      onDraft={(entryId, text) => setObjectionDrafts((prev) => ({ ...prev, [entryId]: text }))}
      // triage は朝の snapshot を読む —— ここで打った異議も、流し読みの行とコミットの件数に出す。件数は、流し読みに無い指摘や新しい記録も数える
      onObjected={(entry, comment) => {
        setObjectionDrafts(({ [entry.id]: _, ...rest }) => rest);
        setData((d) => d && {
          ...d,
          log: d.log.map((l) => (l.id === entry.id ? { ...l, pendingObjections: [...(l.pendingObjections ?? []), comment] } : l)),
          objectedEntries: [...d.objectedEntries, { entry_id: entry.id, task_id: entry.task_id }],
        });
      }}
      onOpenConversation={setConversationId}
      onOpenMemoryEntry={openMemoryEntry}
      onClose={() => setConversationId(null)}
    />
  );

  if (deepLinkQuestionId) {
    return <>
      <QuestionDeepLinkView
        questionId={deepLinkQuestionId}
        onTranslate={onTranslateProp}
        onDone={(answeredTask) => {
          if (answeredTask?.blocking) markFront(answeredTask.blocking);
          leaveDeepLink();
          refreshFull();
        }}
        onOpenSettings={() => {
          leaveDeepLink();
          setTab('settings');
        }}
        onOpenConversation={setConversationId}
      />
      {conversation}
    </>;
  }

  if (!data) {
    return (
      <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--surface-page)' }}>
        <span style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 'var(--text-2xl)', color: 'var(--tide-5)' }}>tidepool</span>
      </div>
    );
  }

  const unreadCount = data.log.filter((l) => l.unread).length;

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--surface-page)', boxShadow: '0 0 40px rgba(23,33,30,0.12)', position: 'relative', overflow: 'hidden' }}>
      {wash && <TpTideWash label={wash.label} emoji={wash.emoji} duration={WASH_MS} />}
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 16px 10px', borderBottom: '1px solid var(--border-hairline)', position: 'sticky', top: 0, background: 'var(--surface-page)', zIndex: 10 }}>
        <span style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 22, color: 'var(--tide-5)' }}>tidepool</span>
        <span style={{ marginLeft: 'auto', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: data.paused ? 'var(--rock-4)' : 'var(--text-muted)' }}>
          {data.paused ? 'pickup paused · ' : ''}{data.questions.length} questions · {unreadCount} new log · queue {data.queue.length}
        </span>
      </header>

      {data.triageActive && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: '1px solid var(--sun-2)', background: 'var(--sun-1)' }}>
          <span style={{ flex: 1, fontSize: 'var(--text-sm)', color: 'var(--text-body)' }}>
            triage in progress — pickup is stopped
          </span>
          <Button variant="secondary" onClick={closeTriageSession}>close triage session</Button>
        </div>
      )}

      {notifPermission === 'default' && 'serviceWorker' in navigator && 'PushManager' in window && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: '1px solid var(--border-hairline)', background: 'var(--rock-2)' }}>
          <span style={{ flex: 1, fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
            Enable notifications to get questions outside quiet hours the moment they're asked.
          </span>
          <Button variant="secondary" onClick={enableNotifications}>Enable</Button>
        </div>
      )}

      <main className="tp-scroll" style={{ flex: 1, minHeight: 0, overflowY: tab === 'board' ? 'hidden' : 'auto', paddingBottom: tab === 'board' ? 56 : 76, boxSizing: 'border-box' }}>
        <div key={tab} className={tabDir === 'right' ? 'tp-tab-right' : 'tp-tab-left'} style={tab === 'board' ? { height: '100%' } : { minHeight: '100%' }}>
        {tab === 'triage' && (data.questions.length || unreadCount || data.scratchpad.length || data.triageActive
          ? <TriageScreen data={data} onCommit={commitTriage} loadTreeContext={loadTreeContext}
              onAnswer={answerNow} onObject={objectNow} onScratchAdd={scratchAdd} onDisplayed={reportDisplayed} loadPreview={loadPreview} loadLanding={loadLanding}
              onTranslate={onTranslateProp}
              onOpenMemoryEntry={openMemoryEntry}
              onOpenConversation={setConversationId}
              onOpenSettings={() => setTab('settings')} />
          : <div style={{ padding: '64px 24px', textAlign: 'center' }}>
              <div style={{ fontSize: 28, marginBottom: 6 }}>🐚</div>
              <div style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 'var(--text-2xl)', color: 'var(--tide-5)', marginBottom: 8 }}>Low tide. Go enjoy your coffee.</div>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>the pool refills as tasks come in.</div>
            </div>)}
        {tab === 'board' && <BoardScreen data={data} onOpenTask={setActionsTask} />}
        {tab === 'queue' && <QueueScreen data={data} paused={data.paused} onTogglePause={togglePause} spendDown={data.spendDown} humanShares={data.humanShares} onSpendDown={setSpendDown} onFront={moveFront} onDoneHuman={doneHuman} onReorder={reorder} />}
        {tab === 'register' && <RegisterScreen onRegister={register} />}
        {tab === 'settings' && <SettingsScreen say={say} memoryFocus={memoryFocus} registerLeaveGuard={(fn: ((move: () => void) => boolean) | null) => { leaveGuard.current = fn; }} />}
        </div>
      </main>

      {toast && (
        <div style={{ position: 'fixed', bottom: 86, left: '50%', transform: 'translateX(-50%)', zIndex: 50, width: 'calc(100% - 32px)', maxWidth: 408 }}>
          <div className={toast.leaving ? 'tp-toast-out' : 'tp-toast-in'}>
            <Toast kind={toast.kind} detail={toast.detail} onDismiss={dismissToast}>{toast.msg}</Toast>
          </div>
        </div>
      )}

      {/* human decompose (issue #129): a board task-card tap opens this
          instead of building a separate tree-registration screen (GLOSSARY.md's
          Decompose point 2) — the line itself (unsettled / not in-progress
          unless it's the human's own / no agent-decomposed child yet) is
          enforced server-side; a task outside it just surfaces the domain
          error as a toast on submit. */}
      <PortalDialog open={!!addChildParent} onClose={() => setAddChildParent(null)}>
        {addChildParent && (
          <RegisterScreen parentTask={addChildParent} onRegister={addChild} onClose={() => setAddChildParent(null)} />
        )}
      </PortalDialog>
      <PortalDialog open={!!placeFrom} onClose={() => setPlaceFrom(null)}>
        {placeFrom && (
          <RegisterScreen parentTask={placeFrom} mode="place" onRegister={placeRoot} onClose={() => setPlaceFrom(null)} />
        )}
      </PortalDialog>

      {/* issue #130: the action chooser and the edit/cancel dialogs. Each
          action's real gate is server-side (editTask / cancelTaskDirectly) —
          these surfaces only offer the actions and toast the domain error when
          the task is outside the scope line. */}
      <PortalDialog open={!!actionsTask} onClose={() => setActionsTask(null)}>
        {actionsTask && (
          <TaskActionsDialog
            task={actionsTask}
            onOpenConversation={setConversationId}
            onAddChild={() => { setAddChildParent(actionsTask); setActionsTask(null); }}
            onPlace={() => { setPlaceFrom(actionsTask); setActionsTask(null); }}
            onEdit={() => { setEditTaskCard(actionsTask); setActionsTask(null); }}
            onCancel={() => { setCancelTaskCard(actionsTask); setActionsTask(null); }}
            onStop={() => { setStopTaskCard(actionsTask); setActionsTask(null); }}
            onClose={() => setActionsTask(null)}
          />
        )}
      </PortalDialog>
      <PortalDialog open={!!editTaskCard} onClose={() => setEditTaskCard(null)}>
        {editTaskCard && (
          <EditTaskDialog taskCard={editTaskCard} say={say} onSaved={refreshFull} onClose={() => setEditTaskCard(null)} />
        )}
      </PortalDialog>
      <PortalDialog open={!!cancelTaskCard} onClose={() => setCancelTaskCard(null)}>
        {cancelTaskCard && (
          <CancelTaskDialog task={cancelTaskCard} say={say} onCancelled={refreshFull} onClose={() => setCancelTaskCard(null)} />
        )}
      </PortalDialog>
      <PortalDialog open={!!stopTaskCard} onClose={() => setStopTaskCard(null)}>
        {stopTaskCard && <StopTaskDialog task={stopTaskCard} say={say} onStopped={refreshFull} onClose={() => setStopTaskCard(null)} />}
      </PortalDialog>
      <PortalDialog open={!!completeHumanCard} onClose={() => setCompleteHumanCard(null)}>
        {completeHumanCard && (
          <CompleteHumanTaskDialog task={completeHumanCard} say={say} onCompleted={refreshFull} onClose={() => setCompleteHumanCard(null)} />
        )}
      </PortalDialog>

      {conversation}

      <nav style={{ position: 'fixed', bottom: 0, left: '50%', transform: 'translateX(-50%)', width: '100%', maxWidth: 440, display: 'flex', background: 'var(--surface-card)', borderTop: '1px solid var(--border-hairline)', zIndex: 20 }}>
        {tabs.map((t) => {
          const active = tab === t.key;
          return (
            <button key={t.key} onClick={() => { setMemoryFocus(null); setTab(t.key); }}
              style={{
                flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3,
                padding: '10px 0 12px', minHeight: 56, background: 'none', border: 'none', cursor: 'pointer',
                color: active ? 'var(--tide-4)' : 'var(--text-muted)',
                borderTop: `2px solid ${active ? 'var(--tide-4)' : 'transparent'}`, marginTop: -1,
              }}>
              <i data-lucide={t.icon} style={{ width: 20, height: 20 }}></i>
              <span style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)' }}>{t.label.toLowerCase()}</span>
              {t.key === 'triage' && (data.questions.length + unreadCount) > 0 && !active && (
                <span style={{ position: 'absolute', transform: 'translate(16px, -2px)', minWidth: 15, height: 15, borderRadius: 999, background: 'var(--tide-4)', color: '#fff', fontFamily: 'var(--font-mono)', fontSize: 10, lineHeight: '15px', padding: '0 3px' }}>{data.questions.length + unreadCount}</span>
              )}
            </button>
          );
        })}
      </nav>
    </div>
  );
}
// Wait for the DS bundle before mounting — a slow bundle load must not white-screen the page.
(function mountWhenReady(tries) {
  if (window.TidepoolDesignSystem_8a0ead) {
    // @types/react-dom は createRoot を react-dom/client 側に置くが、public/vendor の
    // UMD グローバルは持っている(ADR 0055)
    (ReactDOM as unknown as { createRoot(el: Element): { render(node: React.ReactNode): void } })
      .createRoot(document.getElementById('root')!).render(<App />);
  } else if (tries > 0) {
    setTimeout(() => mountWhenReady(tries - 1), 100);
  } else {
    document.getElementById('root')!.innerHTML = '<p style="padding:24px;font-family:monospace;font-size:12px;color:#5c6b66">_ds_bundle.js failed to load — recompile the design system.</p>';
  }
})(50);
