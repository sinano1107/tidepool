// Registration — wired to POST /api/tasks. Two content sources:
// manual (this screen's own brain-dump → LLM-draft → edit flow, issue #65)
// and the issue-backed source (issue #49): the board stores only a reference
// (workspace + issue number) and the registration gate may reject with a
// suggested issue comment — shown inline here for the human to approve
// (posting it is the approval; the board never posts on its own).
// parentTask (issue #129, human decompose): when set, this screen registers
// a child of parentTask instead of a root task — same dump → draft → edit →
// submit flow (GLOSSARY.md's Decompose point 2: "登録画面に木モードは作らない
// — ルート登録 + 子追加の合成で足りる", no separate tree-registration mode),
// with the type/source pickers and issue-backed path dropped (a decompose
// child is always type work, never issue-backed — decomposeTask's own
// ChildSpec has no such fields either) and one field added: a required
// free-text reason for the split, which lands as a decision-log entry
// (GLOSSARY.md's Decompose point 5) and steers the child's own AI
// draft as context (point 4). With mode 'place' (ADR 0384 決定3) the same
// form instead places a root in a workspace the human picks, with parentTask
// as its origin.
// この画面がサーバとやりとりする形 —— 画面内で閉じた型で、集合ごとの移送は
// issue #352 が持つ。POST /api/tasks の本文(登録の門が読む)。
/** 2経路は必須欄が違う —— 全欄 optional の1つに潰すと `{ type: 'work' }` だけの
 *  登録が型として通ってしまう。issue 由来は内容の正本が GitHub なので盤面は参照
 *  だけを持ち(issue #49)、手入力は内容そのものを持つ(issue #65 / 子追加 #129)。 */
type RegisterScreenFields = RegisterScreenIssueFields | RegisterScreenManualFields;
interface RegisterScreenIssueFields {
  /** issue 由来は常に work。 */
  type: 'work';
  workspace: string;
  github_issue_number: number;
  /** 要求ティア(盤面の段の名前)。issue 由来は常に work なので常に `tier` として送る。 */
  tier?: string;
  review_tier?: string;
  /** 欄が見えていて付けたときだけ送る(ADR 0516 決定8)。 */
  leave_ci_red?: true;
  /** 未指定は盤面の既定 agent(手入力の経路と同じ)。 */
  assignee?: string;
  risk_flag: boolean;
  review_by?: string[];
}
interface RegisterScreenManualFields extends Partial<import('../src/tasks').InterviewFields> {
  /** 子追加は常に work。 */
  type: 'work' | 'review' | 'interview';
  title: string;
  /** interview は持たない —— 盤面が仮説・測る仕事・根拠から組む(ADR 0273 決定9)。 */
  purpose?: string;
  completion_criteria?: string;
  risk_flag: boolean;
  /** 欄が見えているときだけ送る —— 欄は子追加で、flag が意味を持つときだけ出る(ADR 0111 追記8)。 */
  review_flag?: boolean;
  /** 欄が見えていて付けたときだけ送る —— 根の work だけ(ADR 0516 決定8)。 */
  leave_ci_red?: true;
  /** 欄が見えていて誰かを選んだときだけ送る —— 無ければ盤面の Auditor(issue #1468)。 */
  review_by?: string[];
  assignee?: string;
  workspace?: string;
  /** 要求ティア(盤面の段の名前)。review task はレビューの要求(`review_tier`)として送る。 */
  tier?: string;
  review_tier?: string;
  /** Interview の対象(ADR 0199 決定3)と欄(extends の InterviewFields、ADR 0273 決定9): type interview だけが送る。 */
  interview_targets?: InterviewTargetDraft[];
  /** issue 由来の経路にしか無い —— 不在を型で明示して union を絞れるようにする。 */
  github_issue_number?: never;
  parent_id?: string;
  decompose_reason?: string;
}
/** reviewer を Select で1人ずつ足し、AgentChip + IconButton で外す(issue #1468)。
 *  候補は registry の agent —— assignees 候補の 'human' は reviewer になれないので除く。 */
function ReviewerPicker({ candidates, value, onChange }: {
  candidates: AppCandidates; value: string[]; onChange: (v: string[]) => void;
}) {
  const { Select, AgentChip, IconButton } = window.TidepoolDesignSystem_8a0ead;
  React.useEffect(() => { lucide.createIcons(); });
  const addable = candidates.assignees.filter((n) => n !== 'human' && !value.includes(n));
  const options = [
    { value: '', label: addable.length ? 'add reviewer…' : 'no more to add' },
    ...addable.map((n) => ({ value: n, label: n })),
  ];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {/* value は常に '' —— 1人足すたびに placeholder へ戻る */}
      <Select label="Reviewers" options={options} value="" onChange={(e) => { if (e.target.value) onChange([...value, e.target.value]); }} />
      {value.map((n) => (
        <div key={n} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <AgentChip name={n} icon={candidates.icons[n]} />
          <IconButton label={`remove ${n}`} size="sm" onClick={() => onChange(value.filter((x) => x !== n))}>
            <i data-lucide="x" style={{ width: 16, height: 16 }}></i>
          </IconButton>
        </div>
      ))}
      <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>none → board auditor</span>
    </div>
  );
}

/** 「CI の赤を追わない」の欄(ADR 0516 決定8)—— 登録画面と編集画面が同じ文言で出す。 */
function LeaveCiRedCheckbox({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  const { Checkbox } = window.TidepoolDesignSystem_8a0ead;
  return <Checkbox label="leave CI red — the board does not rerun or repair this task's PR when its CI is red" checked={checked} onChange={() => onChange(!checked)} />;
}

/** effort の欄。選択肢は述語が model ごとに絞る: 「無い」(null)は effort を捨てる id にだけ出て、そのとき5値は出ない(ADR 0218 決定5)。
 *  拒まれる値でも、いま持っている値は残す: 外すと select が別の値を表示する。保存は扉が書くべき値を名指して拒む。 */
function TpEffortSelect({ provider, model, value, onChange }: { provider: string; model: string; value: string | null; onChange: (effort: string | null) => void }) {
  const { Select } = window.TidepoolDesignSystem_8a0ead;
  const options = [null, ...TidepoolRules.EFFORT_LEVELS].filter((effort) => effort === value || !TidepoolRules.whyInvalidEffort(provider, model, effort));
  return <Select label="Effort" options={options.map((effort) => effort ?? { value: '', label: 'no effort' })} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} />;
}

/** Interview の対象1つ(POST /api/tasks の `interview_targets` の要素)。effort の null は「無い」(ADR 0218 決定5)。段は Interview の tier(ADR 0273 決定6)。 */
interface InterviewTargetDraft { provider: string; model: string; effort: string | null }

/** Interview の対象の行を足し引きする欄(ADR 0199 決定3)。値の検査は登録の扉が言う —— 拒否は登録の失敗として出る。
 *  effort の選択肢は表の行の欄と同じ述語で model ごとに絞る。 */
function InterviewTargetsField({ value, onChange, providers }: {
  value: InterviewTargetDraft[]; onChange: (v: InterviewTargetDraft[]) => void; providers: string[];
}) {
  const { Button, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const update = (i: number, patch: Partial<InterviewTargetDraft>) => onChange(value.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  return (
    <div data-testid="interview-targets" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
        Interview targets — measure each (provider, model, effort) at the Interview's tier without putting it in the table
      </span>
      {value.map((t, i) => (
        <div key={i} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8, alignItems: 'end' }}>
          <Select label="Provider" options={providers} value={t.provider} onChange={(e) => update(i, { provider: e.target.value })} />
          <Input label="Model" mono value={t.model} onChange={(e) => update(i, { model: e.target.value })} placeholder="concrete model id — e.g. claude-opus-5-5" />
          <TpEffortSelect provider={t.provider} model={t.model} value={t.effort} onChange={(effort) => update(i, { effort })} />
          <Button variant="ghost" size="sm" onClick={() => onChange(value.filter((_, j) => j !== i))} aria-label={`remove target ${i + 1}`}>Remove</Button>
        </div>
      ))}
      <Button variant="secondary" size="sm" disabled={!providers.length}
        onClick={() => onChange([...value, { provider: providers[0]!, model: '', effort: 'high' }])}>Add target</Button>
    </div>
  );
}

/** 登録の門の 422 本文(src/human-verbs.ts の issue_rejected)+ 検査した要求そのもの。 */
// `posted`: the approved comment is on GitHub but the board could not record it as the human's, so Approve is not offered again
// (ADR 0451 決定2) —— `error` is why the last Approve did not go through
type RegisterScreenGate = WireContract['POST /api/tasks 422'] & { fields: RegisterScreenIssueFields; error?: string; posted?: true };
/** 'root' は根の登録、'child' は parentTask の子の追加、'place' は parentTask を分解元に別の workspace へ根を置く(ADR 0384 決定3)。 */
type RegisterScreenMode = 'root' | 'child' | 'place';
const REGISTER_SCREEN_COPY: Record<RegisterScreenMode, { heading: string; submit: string }> = {
  root: { heading: 'Register', submit: 'Register — appends to queue tail' },
  child: { heading: 'Add child', submit: 'Add child — queues after its parent' },
  place: { heading: 'Place in another workspace', submit: 'Place — queues after the task it came from' },
};
interface RegisterScreenProps {
  onRegister: (fields: RegisterScreenFields) => Promise<void>;
  /** 子の追加か別の workspace に置く操作の元の task —— 未設定ならルート登録。 */
  parentTask?: { id: string; title: string } | null;
  /** parentTask があるときの操作(既定は子の追加)。 */
  mode?: Exclude<RegisterScreenMode, 'root'>;
  /** parentTask があるときだけ呼ばれる —— ルート登録は画面に留まるので渡されない。 */
  onClose?: () => void;
}

// biome-ignore lint/correctness/noUnusedVariables: rendered by webui/app.tsx — one concatenated bundle
function RegisterScreen({ onRegister, parentTask, mode: modeUnderTask = 'child', onClose }: RegisterScreenProps) {
  const { Button, Card, Input, Select, Checkbox } = window.TidepoolDesignSystem_8a0ead;
  const mode: RegisterScreenMode = parentTask ? modeUnderTask : 'root';
  const [source, setSource] = React.useState<'manual' | 'github issue'>('manual');
  const [type, setType] = React.useState<'work' | 'review' | 'interview'>('work');
  const [title, setTitle] = React.useState('');
  const [purpose, setPurpose] = React.useState('');
  const [criteria, setCriteria] = React.useState('');
  const [assignee, setAssignee] = React.useState('');
  const [workspace, setWorkspace] = React.useState('');
  const [tier, setTier] = React.useState('');
  const [reviewTier, setReviewTier] = React.useState('');
  const [risk, setRisk] = React.useState(false);
  const [review, setReview] = React.useState(false);
  const [leaveCiRed, setLeaveCiRed] = React.useState(false);
  const [reviewBy, setReviewBy] = React.useState<string[]>([]);
  const [targets, setTargets] = React.useState<InterviewTargetDraft[]>([]);
  const [hypothesis, setHypothesis] = React.useState('');
  const [measuredWork, setMeasuredWork] = React.useState('');
  const [evidence, setEvidence] = React.useState('');
  const [reason, setReason] = React.useState('');
  const [issueNumber, setIssueNumber] = React.useState('');
  const [gate, setGate] = React.useState<RegisterScreenGate | null>(null);
  const [busy, setBusy] = React.useState(false);
  // brain dump → LLM draft (issue #12, wired here by issue #65): dump stays
  // its own field so a redraft never has to fight stale content-field values
  const [dump, setDump] = React.useState('');
  const [drafted, setDrafted] = React.useState(false);
  const [plainFormActive, setPlainFormActive] = React.useState(false);
  const [draftBusy, setDraftBusy] = React.useState(false);
  // registry-sourced assignee/workspace candidates (issue #12/#65) — fetched
  // once per screen visit; RegisterScreen remounts fresh each tab entry (the
  // shell's key={tab}), so the registry's names never go stale within a sitting.
  // lineageAssignee can: it comes from the event log, and the parent may be picked
  // up while the dialog is open. It is only a display — registration re-reads the lineage
  const [candidates, setCandidates] = React.useState<AppCandidates>({ assignees: [], builtIns: [], workspaces: [], icons: {} });
  React.useEffect(() => {
    // only a child copies the lineage's executor (ADR 0459 決定7) — a placed root has no parent
    api('GET /api/registry/candidates', mode === 'child' && parentTask ? { query: { parent_id: parentTask.id } } : {}).then(setCandidates).catch(() => {});
  }, []);
  // the board's tiers with their descriptions (ADR 0200 決定3) — the registrant reads them to request one
  const [tiers, setTiers] = React.useState<SettingsExecution['tiers']>([]);
  const [providers, setProviders] = React.useState<string[]>([]);
  React.useEffect(() => {
    api('GET /api/settings/execution').then((d) => { setTiers(d.tiers); setProviders(d.providers.map((p) => p.value)); }).catch(() => {});
  }, []);
  const issueMode = mode === 'root' && source === 'github issue';
  // the parent_id/decompose_reason pair every request under a parent task (draft and
  // submit alike) carries — one shared shape so the two call sites can't
  // drift apart
  const childExtras = () =>
    parentTask
      ? { parent_id: parentTask.id, decompose_reason: TidepoolRules.normalizeText(reason) }
      : {};
  // the issue-number picker's open-issue list (issue #67): one fetch per
  // workspace selection, no cache/paging — the board-side rationale is the
  // human's own operation frequency (one Select change = one API call).
  // `truncated` comes from the server (which owns the `--limit` it asked
  // `gh` for) rather than the UI comparing issues.length against a
  // hardcoded 100 of its own.
  const [issues, setIssues] = React.useState<WireContract['GET /api/github-issues']['issues']>([]);
  const [issuesFailed, setIssuesFailed] = React.useState(false);
  const [truncated, setTruncated] = React.useState(false);
  React.useEffect(() => {
    setIssues([]); setIssuesFailed(false); setTruncated(false);
    if (!issueMode || TidepoolRules.whyBlank(workspace)) return;
    api('GET /api/github-issues', { query: { workspace: workspace.trim() } })
      .then((d) => { setIssues(d.issues); setTruncated(d.truncated); })
      .catch(() => setIssuesFailed(true));
  }, [issueMode, workspace]);
  // pending dumps (issue #61) — triage's `register` disposition lands here.
  // Picking one flows its line into the brain dump the same as typing it by
  // hand; the row itself is consumed only by a successful registration built
  // from it, or an explicit discard — never by merely selecting or backing out.
  const [pendingDumps, setPendingDumps] = React.useState<WireContract['GET /api/pending-dumps']>([]);
  const [selectedDumpId, setSelectedDumpId] = React.useState<number | null>(null);
  const refreshPendingDumps = () =>
    api('GET /api/pending-dumps').then(setPendingDumps).catch(() => {});
  React.useEffect(() => { refreshPendingDumps(); }, []);
  const pickPendingDump = (d: WireContract['GET /api/pending-dumps'][number]) => {
    resetContent();
    setSelectedDumpId(d.id);
    setDump(d.line);
  };
  const discardPendingDump = async (id: number) => {
    try {
      await api(`/api/pending-dumps/${id}`, {}, 'DELETE');
    } catch {
      return;
    }
    // only clear if `id` is still the selection at this point — a reselect
    // made while the DELETE was in flight must not be clobbered
    setSelectedDumpId((cur) => (cur === id ? null : cur));
    refreshPendingDumps();
  };
  const issueListHintStyle = { fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' };
  // the Input doubles as the list's filter (issue #67): a number or a
  // title substring narrows the rows, tapping a row confirms the number
  const filteredIssues = issueNumber.trim()
    ? issues.filter((i) =>
        String(i.number).includes(issueNumber.trim()) ||
        i.title.toLowerCase().includes(issueNumber.trim().toLowerCase()))
    : issues;
  const issueNumberReason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(issueNumber));
  // Interview は root だけ(ADR 0273 決定2)—— 子追加は常に work なので出ない
  const interview = mode === 'root' && type === 'interview';
  const ok = issueMode
    ? !TidepoolRules.whyBlank(workspace) && !issueNumberReason
    : interview
      ? ![title, hypothesis, tier].some((value) => TidepoolRules.whyBlank(value)) && targets.length > 0
      : ![title, purpose, criteria].some((value) => TidepoolRules.whyBlank(value)) && (mode === 'root' || !TidepoolRules.whyBlank(reason)) && (mode !== 'place' || !TidepoolRules.whyBlank(workspace));
  // 欄はサーバーと同じ規則で出す(ADR 0209)。issue 経路は常に work(type state は手入力側で review に切り替えたまま残りうる)
  const ruleSubject = { type: issueMode ? 'work' : type, parent_id: mode === 'child' ? parentTask?.id : undefined, assignee, review_flag: review, risk_flag: risk };
  const showReviewFlag = TidepoolRules.reviewFlagCarriesMeaning(ruleSubject);
  const showReviewBy = TidepoolRules.reviewDesignationCarriesMeaning(ruleSubject);
  // 別の workspace に置く根(place)の扉はこの欄を取らない
  const showLeaveCiRed = mode === 'root' && TidepoolRules.leaveCiRedCarriesMeaning(ruleSubject);
  // 隠れた欄の値は送らない、誰も選んでいなければキーごと送らない
  const reviewByField = showReviewBy && reviewBy.length ? { review_by: reviewBy } : {};
  const reviewTierField = showReviewBy && reviewTier ? { review_tier: reviewTier } : {};
  const leaveCiRedField = showLeaveCiRed && leaveCiRed ? { leave_ci_red: true as const } : {};
  const evidenceIds = evidence.split(/[\s,]+/).filter(Boolean);
  const fields = (): RegisterScreenFields =>
    issueMode
      ? {
          type: 'work', workspace: workspace.trim(), github_issue_number: readNumericDraft(issueNumber),
          risk_flag: risk,
          ...(assignee ? { assignee } : {}),
          ...(tier ? { tier } : {}),
          ...reviewTierField,
          ...reviewByField,
          ...leaveCiRedField,
        }
      : {
          // a decompose child is always type work (decomposeTask's own
          // ChildSpec has no type field) — the type picker is dropped under a
          // parent task below, so `type` state never leaves its 'work' default
          type, title: TidepoolRules.normalizeText(title),
          // an Interview's purpose and criteria are the board's to compose (ADR 0273 決定9)
          ...(interview
            ? {
                hypothesis: TidepoolRules.normalizeText(hypothesis),
                interview_targets: targets.map((t) => ({ ...t, model: t.model.trim() })),
                ...(TidepoolRules.whyBlank(measuredWork) ? {} : { measured_work: TidepoolRules.normalizeText(measuredWork) }),
                ...(evidenceIds.length ? { evidence_task_ids: evidenceIds } : {}),
                ...(reviewTier ? { review_tier: reviewTier } : {}),
              }
            : { purpose: TidepoolRules.normalizeText(purpose), completion_criteria: TidepoolRules.normalizeText(criteria) }),
          risk_flag: risk, ...(showReviewFlag ? { review_flag: review } : {}),
          // unset assignee/workspace resolve to the board's defaults at
          // execution time (GLOSSARY.md) — omit rather than send '' so an
          // unknown-workspace 400 never fires on a field the human left blank
          ...(assignee ? { assignee } : {}),
          // a child takes no workspace (ADR 0384 決定1) — never send one for it, even when a draft filled the state; a placed root names its own (決定3)
          ...(mode !== 'child' && workspace.trim() ? { workspace: workspace.trim() } : {}),
          ...(tier ? (type === 'review' ? { review_tier: tier } : { tier }) : {}),
          ...reviewTierField,
          ...reviewByField,
          ...leaveCiRedField,
          ...childExtras(),
        };
  // the decompose reason is left alone: it sits outside the dump / plain form
  // pair and is required under a parent task, so a toggle must not wipe it (#1515).
  // A child add or a placement unmounts the whole screen on close, which clears it there
  const resetContent = () => {
    setDump(''); setDrafted(false); setPlainFormActive(false);
    setType('work'); setTitle(''); setPurpose(''); setCriteria('');
    setAssignee(''); setWorkspace(''); setTier(''); setReviewTier(''); setIssueNumber('');
    setRisk(false); setReview(false); setLeaveCiRed(false); setReviewBy([]); setTargets([]);
    setHypothesis(''); setMeasuredWork(''); setEvidence('');
    // backing out of a pending dump's content leaves the row itself alone —
    // it is unconsumed and stays listed, pickable again later
    setSelectedDumpId(null);
  };
  const submitFields = async (f: RegisterScreenFields) => {
    setBusy(true);
    setGate(null);
    try {
      await onRegister(f);
      // the pending dump this registration was built from is consumed the
      // moment registration succeeds — same delete an explicit discard uses
      if (selectedDumpId != null) {
        const consumedId = selectedDumpId;
        setSelectedDumpId(null);
        api(`/api/pending-dumps/${consumedId}`, {}, 'DELETE').then(refreshPendingDumps).catch(() => {});
      }
      resetContent();
      // a root registration stays on the screen for the next dump; a child
      // add is a one-shot dialog action — close it once it lands
      if (mode !== 'root') onClose?.();
    } catch (rawErr) {
      // a gate rejection carries the fix; anything else the toast reported.
      // The inspected request itself is burned into the gate state so a
      // later edit of the form fields can't repoint the approved comment (or
      // the retry) at a different issue than the one that was inspected, nor
      // change what the retry requests (tier, assignee, risk flag).
      const detail = apiErrorDetail(rawErr, 'POST /api/tasks 422');
      // gate が立つのは issue 由来の 422 だけ
      if (detail && f.github_issue_number !== undefined) setGate({ ...detail, fields: f });
    }
    setBusy(false);
  };
  const submit = () => submitFields(fields());
  const approveComment = async () => {
    if (!gate) return; // gate 表示の中からしか押せない
    setBusy(true);
    try {
      await api('/api/issue-comments', {
        workspace: gate.fields.workspace,
        github_issue_number: gate.fields.github_issue_number,
        body: gate.suggested_comment,
      });
    } catch (err) {
      setBusy(false);
      // an unrecorded comment is already on the issue: posting it again would only add a second untrusted copy
      const unrecorded = apiErrorDetail(err, 'POST /api/issue-comments 500');
      setGate({ ...gate, error: err instanceof Error ? err.message : String(err), ...(unrecorded && { posted: true as const }) });
      return;
    }
    setBusy(false);
    // the comment is now part of the issue thread — re-register the same
    // inspected request so the gate re-reads it, comment included
    await submitFields(gate.fields);
  };
  const draftFields = async () => {
    setDraftBusy(true);
    try {
      const d = await api('POST /api/tasks/draft', { body: { dump: TidepoolRules.normalizeText(dump), ...childExtras() } });
      setTitle(d.title); setPurpose(d.purpose); setCriteria(d.completion_criteria);
      setAssignee(d.assignee ?? ''); setWorkspace(d.workspace ?? '');
      setRisk(!!d.risk_flag); setReview(!!d.review_flag);
      setDrafted(true);
    } catch {
      // the draft client is unset or unreachable (always a 503 — api.ts's
      // own posture) — never blocks registration, only drops to the plain
      // form with blank fields (issue #12 AC3 / issue #65 AC3)
      setPlainFormActive(true);
    }
    setDraftBusy(false);
  };
  const togglePlainForm = () => {
    const next = !plainFormActive;
    resetContent();
    setPlainFormActive(next);
  };
  // prepends a "choose one"/default placeholder to a registry-candidate list
  const withPlaceholder = (value: string, label: string, names: string[]) => [
    { value, label },
    ...names.map((n) => ({ value: n, label: n })),
  ];
  // 組み込みは review の Assignee にだけ出す —— サーバーの門と同じ規則(ADR 0235 決定2・3)
  const canTake = (name: string, forType: string) => !TidepoolRules.whyAssigneeCannotTake(name, forType, candidates.builtIns.includes(name));
  // an issue reference always registers as work, whatever the manual Type select last held
  const assigneeOptions = withPlaceholder('', candidates.lineageAssignee ? `(from lineage: ${candidates.lineageAssignee})` : '(default agent)', candidates.assignees.filter((n) => canTake(n, issueMode ? 'work' : type)));
  // both sources show these two the same way — one element each so the labels can't drift
  const assigneeSelect = <Select label="Assignee" options={assigneeOptions} value={assignee} onChange={(e) => setAssignee(e.target.value)} />;
  const reviewerPicker = showReviewBy && <ReviewerPicker candidates={candidates} value={reviewBy} onChange={setReviewBy} />;
  const reviewTierSelect = showReviewBy && <Select label="Review tier" options={tierOptions(tiers, "(reviewer's tier, then board default)")} value={reviewTier} onChange={(e) => setReviewTier(e.target.value)} />;
  const riskCheckbox = <Checkbox label="risk flag — this task has irreversible external effects" checked={risk} onChange={() => setRisk(!risk)} />;
  const leaveCiRedCheckbox = showLeaveCiRed && <LeaveCiRedCheckbox checked={leaveCiRed} onChange={setLeaveCiRed} />;
  // manual content's workspace is optional (unset → the board's default at
  // execution time); an issue reference's workspace is required — it fixes
  // *which* issue the reference means (GLOSSARY.md) — and so is a placed
  // root's (the place is the point of the action), so their placeholder reads
  // as a prompt to choose, never as an implicit default
  const workspaceOptions = withPlaceholder('', '(default workspace)', candidates.workspaces);
  const requiredWorkspaceOptions = withPlaceholder('', 'select workspace…', candidates.workspaces);
  const primaryAction = issueMode || plainFormActive || drafted
    ? {
        label: REGISTER_SCREEN_COPY[mode].submit,
        disabled: !ok || busy,
        onClick: submit,
      }
    : { label: draftBusy ? 'Drafting…' : 'Draft fields', disabled: !!TidepoolRules.whyBlank(dump) || draftBusy, onClick: draftFields };
  return (
    <div style={{ padding: '20px 16px' }}>
      <h1 style={{ fontSize: 'var(--text-xl)', margin: '0 0 2px' }}>{REGISTER_SCREEN_COPY[mode].heading}</h1>
      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 16px' }}>
        {parentTask && mode === 'place'
          ? `splitting "${parentTask.title}" — appears as its own root in the workspace you pick, and lands there`
          : parentTask
          ? `splitting "${parentTask.title}" — appears as a child, same dump → draft → edit flow`
          : issueMode
            ? "reference a GitHub issue — its title/purpose/completion criteria stay live on GitHub"
            : plainFormActive
              ? 'the LLM is unreachable — fill the fields yourself'
              : 'dump it — the LLM drafts the fields, you confirm'}
      </p>
      {mode !== 'root' && (
        <Card style={{ marginBottom: 14 }}>
          <Input
            label="Reason for splitting this"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="why this work is being split"
          />
        </Card>
      )}
      {!issueMode && mode === 'root' && pendingDumps.length > 0 && (
        <Card style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--tide-4)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
            pending dump{pendingDumps.length > 1 ? 's' : ''} — sent here from scratchpad triage, awaiting writeup
          </span>
          {pendingDumps.map((d) => (
            <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{
                flex: 1, fontSize: 'var(--text-sm)', color: 'var(--text-body)',
                fontWeight: d.id === selectedDumpId ? 600 : 400,
              }}>{d.line}</span>
              <Button variant={d.id === selectedDumpId ? 'primary' : 'secondary'} size="sm" onClick={() => pickPendingDump(d)} aria-label={`use ${d.line}`}>Use</Button>
              <Button variant="ghost" size="sm" onClick={() => discardPendingDump(d.id)} aria-label={`discard ${d.line}`}>Discard</Button>
            </div>
          ))}
        </Card>
      )}
      <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {mode === 'root' && (
          <Select label="Source" options={['manual', 'github issue']} value={source} onChange={(e) => {
            const nextSource = e.target.value === 'github issue' ? 'github issue' : 'manual';
            setSource(nextSource); setGate(null);
            // a built-in picked for a manual review cannot carry over into an issue reference's work
            if (!canTake(assignee, nextSource === 'github issue' ? 'work' : type)) setAssignee('');
            // tier state is shared by both paths — reset it so an issue-path
            // tier never leaks into a manual review task as its review_tier
            setTier('');
            setReviewTier('');
            // switching away from the pending-dump's own manual content: a
            // later registration (e.g. an unrelated issue reference) must not
            // consume a dump it was never built from
            setSelectedDumpId(null);
          }} />
        )}
        {issueMode && (
          <React.Fragment>
            <Select label="Workspace" options={requiredWorkspaceOptions} value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
            {assigneeSelect}
            <Select label="Tier" options={tierOptions(tiers, "(agent's tier, then board default)")} value={tier} onChange={(e) => setTier(e.target.value)} />
            {riskCheckbox}
            {leaveCiRedCheckbox}
            {reviewTierSelect}
            {reviewerPicker}
            <Input label="Issue number" error={issueNumberReason} value={issueNumber} onChange={(e) => setIssueNumber(e.target.value)} placeholder="content stays on GitHub; the board keeps only this reference" />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 220, overflowY: 'auto' }}>
              {TidepoolRules.whyBlank(workspace) && (
                <span style={issueListHintStyle}>select a workspace to browse its open issues</span>
              )}
              {!TidepoolRules.whyBlank(workspace) && issuesFailed && (
                <span style={issueListHintStyle}>couldn't fetch open issues — type the number directly</span>
              )}
              {!TidepoolRules.whyBlank(workspace) && !issuesFailed && filteredIssues.map((i) => (
                <div key={i.number} onClick={() => setIssueNumber(String(i.number))}
                  style={{
                    display: 'flex', gap: 8, padding: '6px 8px', borderRadius: 6, cursor: 'pointer',
                    fontSize: 'var(--text-sm)', color: 'var(--text-body)',
                    background: String(i.number) === issueNumber.trim() ? 'var(--surface-sunken, rgba(0,0,0,0.06))' : 'transparent',
                  }}>
                  <span style={{ color: 'var(--text-muted)' }}>#{i.number}</span>
                  <span>{i.title}</span>
                </div>
              ))}
              {!TidepoolRules.whyBlank(workspace) && !issuesFailed && truncated && (
                <span style={issueListHintStyle}>older issues exist — type the number directly</span>
              )}
            </div>
          </React.Fragment>
        )}
        {!issueMode && !plainFormActive && !drafted && (
          <Input multiline rows={4} placeholder="what needs doing, in your own words — sloppy is fine here, sloppy completion criteria are not" value={dump} onChange={(e) => setDump(e.target.value)} />
        )}
        {!issueMode && (plainFormActive || drafted) && (
          <React.Fragment>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: drafted ? 'var(--tide-4)' : 'var(--sun-4)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
              {drafted ? 'drafted — edit freely' : 'plain form — same fields, no draft'}
            </span>
            <Input label="Title" error={TidepoolRules.whyBlank(title)} value={title} onChange={(e) => setTitle(e.target.value)} />
            {interview ? (
              <React.Fragment>
                <Input label="Hypothesis" error={TidepoolRules.whyBlank(hypothesis)} multiline rows={2} value={hypothesis} onChange={(e) => setHypothesis(e.target.value)} placeholder="what you suspect, and what would settle it" />
                <Input label="Measured work" multiline rows={2} value={measuredWork} onChange={(e) => setMeasuredWork(e.target.value)} placeholder="optional — the kind of work in the real environment to reproduce" />
                <Input label="Evidence tasks" mono value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder="optional — task ids, comma-separated" />
              </React.Fragment>
            ) : (
              <React.Fragment>
                <Input label="Purpose" error={TidepoolRules.whyBlank(purpose)} multiline rows={2} value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="state prerequisites here — the agent verifies and escalates cheaply" />
                <Input label="Completion criteria" error={TidepoolRules.whyBlank(criteria)} multiline rows={2} value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder="sloppy completion criteria are the expensive kind" />
              </React.Fragment>
            )}
            {/* a decompose child is always type work (decomposeTask's own ChildSpec has no type field) */}
            {mode === 'root' && (
              <Select label="Type" options={['work', 'review', 'interview']} value={type} onChange={(e) => {
                const next = e.target.value === 'review' || e.target.value === 'interview' ? e.target.value : 'work';
                setType(next);
                // review → work で、選ばれていた組み込みは外す(ADR 0235 決定2)
                if (!canTake(assignee, next)) setAssignee('');
              }} />
            )}
            {/* a child runs in its parent's workspace and has no workspace field (ADR 0384 決定1); a placed root names one (決定3) */}
            {mode === 'child' ? assigneeSelect : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                {assigneeSelect}
                <Select label={interview ? '実環境(root が読む workspace)' : 'Workspace'} options={mode === 'place' ? requiredWorkspaceOptions : workspaceOptions} value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
              </div>
            )}
            {interview && <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>受験者は面接室で解く</span>}
            <Select label={interview ? 'Measured tier' : 'Tier'} options={tierOptions(tiers, interview ? 'choose the tier to measure…' : "(agent's tier, then board default)")} value={tier} onChange={(e) => setTier(e.target.value)} />
            {interview && <Select label="Root tier" options={tierOptions(tiers, '(the higher of the measured tier and the board judgement tier)')} value={reviewTier} onChange={(e) => setReviewTier(e.target.value)} />}
            {riskCheckbox}
            {leaveCiRedCheckbox}
            {showReviewFlag && (
              <Checkbox label="review flag — request an on-completion review" checked={review} onChange={() => setReview(!review)} />
            )}
            {reviewTierSelect}
            {reviewerPicker}
            {interview && <InterviewTargetsField value={targets} onChange={setTargets} providers={providers} />}
          </React.Fragment>
        )}
        <Button variant="primary" size="lg" full disabled={primaryAction.disabled} onClick={primaryAction.onClick}>{primaryAction.label}</Button>
        {mode !== 'root' && (
          <Button variant="ghost" size="lg" full disabled={busy} onClick={onClose}>Cancel</Button>
        )}
      </Card>
      {!issueMode && (
        <button onClick={togglePlainForm}
          style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 'var(--text-xs)', cursor: 'pointer', padding: '10px 0 0', display: 'block' }}>
          {plainFormActive ? '← back to brain dump' : 'LLM unavailable? use the plain form'}
        </button>
      )}
      {gate && (
        <Card style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 14, borderColor: 'var(--coral-3, var(--rock-3))' }}>
          <div style={{ fontWeight: 600 }}>the issue fails the registration gate</div>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>{gate.missing}</div>
          {gate.suggested_comment && (
            <React.Fragment>
              <div style={{ fontSize: 'var(--text-sm)' }}>suggested comment — posting it to the issue is your approval:</div>
              <pre style={{ whiteSpace: 'pre-wrap', fontSize: 'var(--text-sm)', background: 'var(--surface-sunken, rgba(0,0,0,0.06))', borderRadius: 8, padding: 10, margin: 0 }}>{gate.suggested_comment}</pre>
              {!gate.posted && <Button variant="primary" full disabled={busy} onClick={approveComment}>Approve — post to issue &amp; retry</Button>}
            </React.Fragment>
          )}
          {gate.error && <div role="alert" style={{ fontSize: 'var(--text-sm)', color: 'var(--coral-5, var(--text-secondary))' }}>{gate.error}</div>}
        </Card>
      )}
    </div>
  );
}
