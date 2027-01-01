// Triage flow (ADR 0092 決定4) — 質問 → ログ流し読み → merge 判断 → キュー確認 → コミット。
// 着地 question は先頭の質問ステップではなく流し読みの後ろの merge 判断に並ぶ:
// 流し読みの前に merge を答えれば異議の機会が失われ、後に答えても修理子がまだ無い。
// Loaded as a text/babel script from index.html; components read from the DS bundle at render time.

// この画面が扱う形 —— 画面内で閉じた型で、集合ごとのサーバ型の移送は issue #352 が持つ。

/** 質問カード1枚が読む形。作るのは webui/app.tsx の toQuestionCardShape で、
 *  あちらの戻り値型がこれである(写しを2本持たない)。 */
interface TpQuestionItem {
  title: string;
  detail?: string | null;
  /** memory の提案 question で移された pin の今の置き場(ADR 0162 決定6)—— detail の下に出す。 */
  movedNote?: string;
  /** `discards` / `fallingRoots`: cancel option の脇に出す、捨てられる done の work(ADR 0271 決定4)と倒れる未決着の根(ADR 0384 決定4)。`description`: 盤面の `option_descriptions`(ADR 0459 決定8)。 */
  options: { label: string; recommended: boolean; discards?: TpTitledTask[]; fallingRoots?: TpTitledTask[]; description?: string }[];
  /** 宛先の question の候補と説明 —— 盤面の `recipient` 注釈(ADR 0459 決定5)。 */
  recipient?: { candidates: string[]; description: string };
}

// 選択肢の下の1行の説明(ADR 0459 決定8): 答えると何が起き、次に誰が動くか
function TpOptionDescription({ text }: { text?: string }) {
  if (!text) return null;
  return <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', padding: '0 4px' }}>{text}</div>;
}

function optionButtonStyle(picked: boolean, locked: boolean, off: boolean): React.CSSProperties {
  return {
    display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left',
    fontFamily: 'var(--font-ui)', fontSize: 'var(--text-sm)', fontWeight: picked ? 600 : 400,
    color: picked ? '#fff' : 'var(--text-body)',
    background: picked ? 'var(--tide-4)' : 'var(--surface-recessed)',
    border: 'none',
    boxShadow: picked ? 'var(--shadow-primary)' : 'none',
    borderRadius: 'var(--radius-full)', padding: '11px 18px', minHeight: 44,
    cursor: locked || off ? 'default' : 'pointer',
    opacity: (locked && !picked) || off ? 0.45 : 1,
    transition: 'background var(--duration-quick) var(--ease-tidal)',
  };
}
/** cancel の面に並べる task の1件 —— 盤面の `discards`(ADR 0271 決定4)と `falling_roots`(ADR 0384 決定4)の行。 */
type TpTitledTask = { id: string; title: string };

// ADR 0271 決定4 / ADR 0384 決定4: cancel の面に、捨てる done の work か、`roots` なら倒れる未決着の根の題とタスクへのリンクを出す。材料であって
// gate ではない —— 空なら何も出さない。
function TpCancelledTasks({ tasks, roots }: { tasks: TpTitledTask[]; roots?: boolean }) {
  if (tasks.length === 0) return null;
  return (
    <div data-testid={roots ? 'falling-roots' : 'discards'} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', padding: '0 4px' }}>
      {roots ? 'also cancels these placed roots:' : 'discards the done work of:'}
      <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
        {tasks.map((d) => <li key={d.id}><a href={`/api/tasks/${d.id}`} target="_blank" rel="noreferrer" style={{ color: 'var(--tide-4)' }}>{d.title}</a></li>)}
      </ul>
    </div>
  );
}
type TpAllowlistRefusalSummary = WireContract['GET /api/log']['entries'][number]['allowlist_refusals'];
const ALLOWLIST_FLOOR_LABELS = { command: 'コマンド', domain: '通信先' } as const;
/** 表示だけ1行の120字に縮める —— 記録と title は切り詰めない。 */
const tpRefusedSubject = (subject: string) => {
  const line = subject.split('\n')[0]!.slice(0, 120);
  return line === subject ? line : `${line}…`;
};

// ADR 0490 決定5: 許可リストの拒否は完了報告の本文と question の本文の下に、この1つの部品で描く。観測していない床の一文は、拒否の欄を出すときだけ添える。
function TpAllowlistRefusals({ summary }: { summary?: TpAllowlistRefusalSummary }) {
  if (!summary) return null;
  return (
    <div data-testid="allowlist-refusals" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
      <div style={{ fontWeight: 600 }}>許可リストで拒まれた操作</div>
      {(['command', 'domain'] as const).map((floor) => {
        const shown = summary[floor];
        if (!shown || (shown.refused.length === 0 && !shown.unobserved)) return null;
        return (
          <div key={floor}>
            {ALLOWLIST_FLOOR_LABELS[floor]}：
            {shown.refused.length === 0 ? '観測していません' : (
              <>
                {shown.refused.map((r, i) => (
                  <React.Fragment key={r.subject}>
                    {i > 0 && '、'}<code title={r.subject} style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)' }}>{tpRefusedSubject(r.subject)}</code> ×{r.count}
                  </React.Fragment>
                ))}
                {shown.unobserved && '（拒否を観測できなかった session もあります）'}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
interface TpQuestion {
  id: string;
  blocking?: string | null;
  /** この question が居る会話の根。どの根にも属さなければ null(ADR 0552 決定9)。 */
  conversationId: string | null;
  agent: string;
  agentIcon?: string;
  board: boolean;
  context: string;
  /** 人間にだけ見せる Interview の文 —— 英語の固定の文で、訳さない(ADR 0456 決定1)。 */
  interviewNotice: string[];
  items: TpQuestionItem[];
  /** 承認 question なら 'approval'、上方伝播があれば note に注記(issue #757)。 */
  kind?: 'approval';
  note?: string;
  /** 修正値を添えられる提案 question(ADR 0150 決定2・ADR 0152 決定2): 表の行の提案は tier / effort、agent の tier の提案は下げ先 `to`、
   *  段の説明の提案は文面、段を足す提案は名前・説明・位置、memory の approve / consolidate は `candidateId` の文言と宛先(Exemplar なら title・宛先と注釈 list)。 */
  amendable?: 'row' | 'agent_tier' | 'tier_description' | 'add_tier' | 'memory' | 'interview';
  /** 段を足す提案の段 —— 修正値の欄の初期値(issue #1439)。 */
  proposedTier?: { name: string; description: string; position: number };
  /** Interview の提案の欄 —— 修正値の欄の初期値(ADR 0258 決定2・4)。 */
  proposedInterview?: TpProposedInterview;
  /** agent の tier の提案の pin の tier —— 下げ先の選択肢はこれより下の段(ADR 0150 決定2)。 */
  amendBelow?: string;
  candidateId?: number;
  /** comment が要る選択肢 —— 盤面の `needs_comment` 注釈(ADR 0179 決定4)。 */
  needsComment?: string[];
  /** 自由記述の override を受けるか —— 盤面の `free_text` 注釈(issue #1309)。固定選択肢の question は false。 */
  freeText: boolean;
  /** 行の Quarantine の question(ADR 0184 決定6)—— settings タブを開くボタンを持つ。 */
  opensSettings?: boolean;
  /** 取り置きの question(ADR 0485 決定3)—— 取り置きの ref と差分を出す。 */
  keptWork?: boolean;
  /** 取り置きの question(ADR 0485 決定3): 盤面が持つ checkout 全部の数と合計の大きさ。 */
  boardHeldTotals?: { count: number; bytes: number; at_least: boolean };
  /** 盤面がこの question の checkout を持つ間 —— 盤面が読んだ一覧と中身を出す。 */
  holdsCheckout?: boolean;
  /** 結ばれた task の許可リストの拒否(ADR 0490 決定5)—— 盤面の `allowlist_refusals` 注釈。 */
  allowlistRefusals?: TpAllowlistRefusalSummary;
}
/** approve に添える修正値。空欄は送らない(memory の宛先の null = 全員は送る)。 */
type TpAmendment = {
  tier?: string; effort?: string; to?: string; description?: string; name?: string; position?: number;
  title?: string; text?: string; addressee?: string | null; original_title?: string; original_text?: string;
  annotations?: ReturnType<typeof annotationsToSend>;
  hypothesis?: string; measured_work?: string; workspace?: string; targets?: TpProposedInterview['targets'];
};
type TpProposedInterview = { hypothesis: string; measured_work: string; workspace: string; targets: Array<{ provider: string; model: string; effort: string | null }> };
type TpLanding = import('../src/wire-contract').LandingAnnotation;
/** トリアージが受け取る question —— 着地 question だけが `landing` を持つ
 *  (ADR 0092 決定4)。判定は盤面側で、ここは描画だけ。 */
interface TpTriageQuestion extends TpQuestion {
  landing?: TpLanding | null;
}
/** POST /api/translate の対象(ADR 0015)と、その答えの4状態。`translated` の
 *  中身は対象ごとに違う欄に載る —— 呼び手が自分の欄だけを読む。 */
type TpTranslateTarget =
  | { type: 'question' | 'tree_context'; task_id: string }
  | { type: 'log_entries'; event_ids: number[] }
  | { type: 'memory_entry'; entry_id: number }
  | { type: 'to_english' | 'back_translation'; text: string };
/** 1回の `log_entries` に載せる event id の上限 —— src/translation.ts の同名の定数の写し(超えると 400)。 */
const TRANSLATION_FRAGMENTS_PER_CALL = 20;
type TpTranslateFn = (
  target: TpTranslateTarget,
  opts?: { signal?: AbortSignal },
) => Promise<TpTranslation>;
type TpTranslation =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | WireContract['POST /api/translate'];
/** 流し読みの1行 —— LogEntry が受け取る形 + この画面が読む欄。 */
type TpLogEntry = NonNullable<import('../design-system/components/board/LogEntry').LogEntryProps['entry']> & {
  id: number;
  taskId: string;
  unread: boolean;
  kind: 'completion' | 'decision';
  treeContextPresent: boolean;
  /** 訳す原文があるか —— 本文の無い完了報告と人間が書いた完了の記録は log_entries に載せると chunk ごと 404 になる。 */
  translatable: boolean;
  workspace?: string | null;
  pendingObjections?: string[];
  bundledObjections?: string[];
  interview?: WireContract['GET /api/log']['entries'][number]['interview'];
  noWorkRepair?: boolean;
  allowlistRefusals?: TpAllowlistRefusalSummary;
};
/** scratchpad の1行(サーバが id を振る)。 */
interface TpScratchLine {
  id: number;
  text: string;
}

function TpWaterline({ progress }: { progress: number }) {
  return (
    <div style={{ height: 2, background: 'var(--rock-2)', position: 'relative', borderRadius: 1 }}>
      <div style={{ position: 'absolute', inset: '0 auto 0 0', width: `${progress * 100}%`, background: 'var(--tide-4)', borderRadius: 1, transition: 'width var(--duration-slow) var(--ease-tidal)' }}></div>
    </div>
  );
}

function TpSegmentGauge({ total, filled }: { total: number; filled: number }) {
  return (
    <div style={{ display: 'flex', gap: 5 }}>
      {Array.from({ length: total }).map((_, i) => (
        <div key={i} style={{ flex: 1, height: 6, borderRadius: 999, background: i < filled ? 'var(--tide-4)' : 'var(--tide-2)', transition: 'background var(--duration-calm) var(--ease-tidal)' }}></div>
      ))}
    </div>
  );
}

// One question item's option list — a pick, or a free-text override.
// Fires onChange(label) on every pick; a pick only changes TpQuestionCard's
// local draft and can be re-picked freely — the card's Submit sends the whole
// answer set atomically (issue #30 / #1233). This component only ever reports
// its own item's value, never submits on its own.
// translated: { title, detail } for this item (issue #47), shown as a second
// line under each original — the options below never take a translated
// variant (GLOSSARY.md's scope exclusion: a mistranslated option is a
// 30-second decision an agent reads back).
function TpQuestionItemPicker({ item, value, locked, freeText, onChange, translated, disabled = [] }: {
  item: TpQuestionItem;
  /** 今は選べない選択肢(宛先が死んでいる memory 提案の approve)。 */
  disabled?: string[];
  /** 未選択は null / undefined のどちらでも来る(呼び手は配列の添字)。 */
  value?: string | null;
  locked: boolean;
  /** false なら override のリンクも入力欄も出さない(issue #1309)。 */
  freeText: boolean;
  onChange: (value: string | null) => void;
  translated?: { title: string; detail?: string } | null;
}) {
  const { Input, Button, Select } = window.TidepoolDesignSystem_8a0ead;
  // 宛先の question のセレクトボックスは盤面が先頭に置いた既定 agent から始まる(ADR 0459 決定5)
  const [recipientName, setRecipientName] = React.useState(item.recipient?.candidates[0] ?? '');
  const [override, setOverride] = React.useState(false);
  const [overrideText, setOverrideText] = React.useState('');
  const [answerText, setAnswerText] = React.useState('');
  return (
    <div>
      <div style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--weight-semibold)', color: 'var(--text-heading)', marginBottom: item.detail ? 3 : 8, whiteSpace: 'pre-wrap' }}>{item.title}</div>
      {translated && <div style={{ fontSize: 'var(--text-sm)', color: 'var(--tide-5)', marginBottom: item.detail ? 3 : 8, whiteSpace: 'pre-wrap' }}>{translated.title}</div>}
      {item.detail && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginBottom: 8, whiteSpace: 'pre-wrap' }}>{item.detail}</div>}
      {translated && item.detail && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--tide-5)', marginBottom: 8, whiteSpace: 'pre-wrap' }}>{translated.detail}</div>}
      {item.movedNote && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--sun-4)', marginBottom: 8, whiteSpace: 'pre-wrap' }}>{item.movedNote}</div>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {item.recipient && !locked && recipientName && (
          <>
            <Select label="Assignee" options={item.recipient.candidates} value={recipientName}
              onChange={(e) => { if (value === recipientName) onChange(e.target.value); setRecipientName(e.target.value); }} />
            <button onClick={() => onChange(value === recipientName ? null : recipientName)} style={optionButtonStyle(value === recipientName, false, false)}>
              <span style={{ flex: 1 }}>register with {recipientName}</span>
            </button>
            <TpOptionDescription text={item.recipient.description} />
          </>
        )}
        {item.options.map((o) => {
          const picked = value === o.label;
          const off = disabled.includes(o.label);
          return (
            <React.Fragment key={o.label}>
            <button disabled={off} onClick={() => !locked && onChange(picked ? null : o.label)} style={optionButtonStyle(picked, locked, off)}>
              <span style={{ flex: 1 }}>{o.label}</span>
              {o.recommended && <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: picked ? 'var(--tide-2)' : 'var(--tide-4)' }}>recommended</span>}
            </button>
            <TpOptionDescription text={o.description} />
            {o.fallingRoots && <TpCancelledTasks tasks={o.fallingRoots} roots />}
            {o.discards && <TpCancelledTasks tasks={o.discards} />}
            </React.Fragment>
          );
        })}
        {locked && value && !item.options.some((o) => o.label === value) && (
          <div style={{ fontSize: 'var(--text-sm)', color: '#fff', background: 'var(--tide-4)', borderRadius: 'var(--radius-full)', padding: '11px 18px', boxShadow: 'var(--shadow-primary)' }}>{value}</div>
        )}
        {locked || !freeText ? null : item.options.length === 0
          // 肢の無い項目(理由 question、ADR 0310 決定7)は自由記述欄だけ —— 打った文がそのまま回答の下書きになる
          ? <Input multiline rows={2} placeholder="answer — free text" value={answerText}
              onChange={(e) => { setAnswerText(e.target.value); onChange(TidepoolRules.whyBlank(e.target.value) ? null : TidepoolRules.normalizeText(e.target.value)); }} />
          : override
          ? <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end' }}>
              <Input multiline rows={2} placeholder="override answer — free text" value={overrideText} onChange={(e) => setOverrideText(e.target.value)} style={{ flex: 1 }} />
              <Button variant="secondary" size="sm" disabled={!!TidepoolRules.whyBlank(overrideText)} onClick={() => { onChange(TidepoolRules.normalizeText(overrideText)); setOverride(false); setOverrideText(''); }}>Set</Button>
            </div>
          : <button onClick={() => setOverride(true)} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 'var(--text-xs)', cursor: 'pointer', textAlign: 'left', padding: '2px 0' }}>override with free text…</button>}
      </div>
    </div>
  );
}

// Fires target through onTranslate and folds the outcome into setState as
// one of this diff's 4 result shapes — {status: 'loading'|'throttled'|
// 'error'|'translated', ...} — the one seam all 3 toggle sites (question
// card, log skim, tree-context expansion) route through, so the request/catch
// shape is written once. `opts.signal` (ADR 0063 決定4) is optional — only
// the log skim passes one, along with `opts.onAbort` to unwind its own
// bookkeeping when a not-yet-sent request is cancelled instead of folding
// the cancellation into `setState` as a 5th state.
function runTranslate(
  onTranslate: TpTranslateFn,
  target: TpTranslateTarget,
  setState: (result: TpTranslation) => void,
  opts?: { signal?: AbortSignal; onAbort?: () => void },
) {
  setState({ status: 'loading' });
  onTranslate(target, opts && opts.signal ? { signal: opts.signal } : undefined)
    .then(setState)
    .catch((err) => {
      if (err && err.name === 'AbortError') {
        if (opts && opts.onAbort) opts.onAbort();
        return;
      }
      setState({ status: 'error', message: String(err.message || err) });
    });
}

// The non-'translated' states of a translation result (issue #47) — the
// 'translated' state renders differently per caller (a string vs a
// purpose+items bundle vs a doc), so callers render that one themselves.
function TpTranslationNote({ result }: { result: Exclude<TpTranslation, { status: 'translated' }> }) {
  if (result.status === 'loading') return <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>…</span>;
  if (result.status === 'throttled') {
    return <span style={{ fontSize: 'var(--text-xs)', color: 'var(--sun-4)' }}>いまは usage limit で訳を添えられません — 原文のみ</span>;
  }
  return <span style={{ fontSize: 'var(--text-xs)', color: 'var(--coral-4)' }}>{result.message}</span>;
}

/** 人間が書く記憶の文言の Translate(原文 → 英語)と Back-translate(英語 → 表示言語)(ADR 0015)。`originals` が
 *  あれば先に英語を訳し、無ければ `english` をそのまま逆翻訳する。settings の書き込みと question カードの修正値が共有する。 */
async function translateMemoryWording(translate: TpTranslateFn, english: Record<string, string>, originals: Record<string, string> | null) {
  const out = { ...english };
  const back: Record<string, string> = {};
  for (const key of Object.keys(out)) {
    if (originals) {
      const r = await translate({ type: 'to_english', text: originals[key]! });
      if (r.status !== 'translated') throw new Error('translation is throttled right now');
      out[key] = r.text!;
    }
    const r = await translate({ type: 'back_translation', text: out[key]! });
    if (r.status !== 'translated') throw new Error('translation is throttled right now');
    back[key] = r.text!;
  }
  return { english: out, back };
}

/** 段の修正値の select(ADR 0200 決定1): 選択肢は盤面の段の一覧 —— このカードは設定を持たないので自分で引く。`below` があれば
 *  それより下の段だけ。引けなければ選択肢は「as proposed」だけで、approve はそのまま送れる。 */
function TpTierAmendment({ label, below, value, onChange }: {
  label: string;
  below?: string;
  value: string;
  onChange: (tier: string) => void;
}) {
  const { Select } = window.TidepoolDesignSystem_8a0ead;
  const [tiers, setTiers] = React.useState<SettingsExecution['tiers']>([]);
  React.useEffect(() => {
    api('GET /api/settings/execution').then(({ tiers }) => setTiers(tiers)).catch(() => {});
  }, []);
  const options = below === undefined ? tiers : tiers.slice(0, Math.max(tiers.findIndex((tier) => tier.name === below), 0));
  return <Select label={label} value={value} onChange={(e) => onChange(e.target.value)} options={tierOptions(options, 'as proposed')} />;
}

// 段を足す提案の修正値(ADR 0200 決定3・8 / issue #1439): 提案の段を初期値に名前・位置・説明を出し、位置の上下に盤面のいまの段を並べる
// —— 隣は pin の提案時点の値でなく、いまの一覧と修正後の位置から引く。提案から変えた欄だけを上に渡す。一覧が引けなければ欄は出さない。
function TpAddTierAmendment({ proposed, onChange }: {
  proposed: { name: string; description: string; position: number };
  onChange: (amendment: TpAmendment) => void;
}) {
  const { Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [tiers, setTiers] = React.useState<SettingsExecution['tiers'] | null>(null);
  const [draft, setDraft] = React.useState(proposed);
  React.useEffect(() => {
    api('GET /api/settings/execution').then(({ tiers }) => setTiers(tiers)).catch(() => {});
  }, []);
  React.useEffect(() => {
    const changed: TpAmendment = {};
    if (TidepoolRules.normalizeText(draft.name) !== proposed.name) changed.name = TidepoolRules.normalizeText(draft.name);
    if (TidepoolRules.normalizeText(draft.description) !== proposed.description) changed.description = TidepoolRules.normalizeText(draft.description);
    if (draft.position !== proposed.position) changed.position = draft.position;
    onChange(changed);
  }, [draft]);
  if (!tiers) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
      <Input label="Name" mono value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        placeholder="a lowercase letter, then a-z 0-9 - _" />
      <Select label="Position" value={String(draft.position)}
        options={Array.from({ length: tiers.length + 1 }, (_, p) => ({ value: String(p), label: tierPositionLabel(tiers, p) }))}
        onChange={(e) => setDraft({ ...draft, position: Number(e.target.value) })} />
      {tierNeighbour('next tier above', tiers[draft.position])}
      <Input label="Description" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        placeholder="one line: the work the tier below cannot do and this one can" />
      {tierNeighbour('next tier below', tiers[draft.position - 1])}
    </div>
  );
}

// Interview の提案の修正値(ADR 0258 決定2・4 / ADR 0273 決定9): 仮説・測る仕事・実環境と、対象の effort だけ。対象は提案の一覧を
// 同じ順で送る(src/execution-setting.ts の parseInterviewAmendment)。提案から変えた欄だけを上げる —— 何も変えなければ素の approve。
// 実環境の選択肢は registry の workspace に提案の名前を足す: registry から消えた提案は、その名前のままでは approve が拒まれる(ADR 0258 決定4)。
function TpInterviewAmendment({ proposed, onChange }: { proposed: TpProposedInterview; onChange: (amendment: TpAmendment) => void }) {
  const { Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [workspaces, setWorkspaces] = React.useState<string[]>([]);
  const [draft, setDraft] = React.useState(proposed);
  React.useEffect(() => {
    api('GET /api/registry/candidates').then(({ workspaces }) => setWorkspaces(workspaces)).catch(() => {});
  }, []);
  React.useEffect(() => {
    const changed: TpAmendment = {};
    for (const field of ['hypothesis', 'measured_work', 'workspace'] as const) {
      if (TidepoolRules.normalizeText(draft[field]) !== proposed[field]) changed[field] = TidepoolRules.normalizeText(draft[field]);
    }
    if (draft.targets.some((t, i) => t.effort !== proposed.targets[i]!.effort)) changed.targets = draft.targets;
    onChange(changed);
  }, [draft]);
  const options = [...new Set([proposed.workspace, ...workspaces])].map((w) => ({ value: w, label: workspaces.includes(w) ? w : `${w} (not in the registry)` }));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
      <Input label="Hypothesis" multiline rows={2} value={draft.hypothesis} onChange={(e) => setDraft({ ...draft, hypothesis: e.target.value })} />
      <Input label="Measured work (optional)" multiline rows={2} value={draft.measured_work} onChange={(e) => setDraft({ ...draft, measured_work: e.target.value })} />
      <Select label="Real environment" options={options} value={draft.workspace} onChange={(e) => setDraft({ ...draft, workspace: e.target.value })} />
      {draft.targets.map((t, i) => (
        <Input key={`${t.provider}/${t.model}`} label={`Effort — ${t.provider} / ${t.model}`} mono value={t.effort ?? ''} placeholder="none"
          onChange={(e) => setDraft({ ...draft, targets: draft.targets.map((u, j) => (j === i ? { ...u, effort: e.target.value.trim() || null } : u)) })} />
      ))}
    </div>
  );
}

// memory の提案の修正値(ADR 0152 決定2・5): candidate の文言を初期値に、settings と同じ英語 + 原文の2欄と逆翻訳。
// Exemplar の candidate(#950)は settings の Exemplar の扉と同じ注釈の form で、case は candidate の出所に固定。
// candidate から変えた欄(と原文)だけを修正値として上に渡す —— 何も変えなければ素の approve になる。
function TpMemoryAmendment({ candidateId, onTranslate, onChange, onDeadAddressee }: {
  candidateId: number;
  onTranslate?: TpTranslateFn;
  onChange: (amendment: TpAmendment) => void;
  /** 宛先が孤立した現在値のままか(ADR 0173 決定3)—— その間 approve は送れない */
  onDeadAddressee: (dead: boolean) => void;
}) {
  const { Button, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  type Wording = { title: string; text: string; addressee: string; annotations: TpDraftAnnotation[] };
  const [base, setBase] = React.useState<(Wording & { kind: string; source: number | null; dead: string | null }) | null>(null);
  const [draft, setDraft] = React.useState({ title: '', text: '', addressee: '', originalTitle: '', originalText: '', annotations: [] as TpDraftAnnotation[] });
  const [back, setBack] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // settings の Behavior フォーム(#943)と同じ registry 引き —— このカードは agent 一覧を持たないので自分で引く
  // 取得の失敗は翻訳の失敗と別に持つ —— 翻訳の setError(null) で消えると、選択肢が欠けたまま理由が見えなくなる
  const [agentNames, setAgentNames] = React.useState<string[]>([]);
  const [agentsError, setAgentsError] = React.useState<string | null>(null);
  React.useEffect(() => {
    api('GET /api/agents')
      .then(({ agents }) => setAgentNames(agents.map((a) => a.name)))
      .catch((err) => setAgentsError(String(err.message || err)));
  }, []);
  React.useEffect(() => {
    api('GET /api/settings/memory/entries', { query: { state: 'candidate' } })
      .then(({ entries }) => {
        const candidate = entries.find((e) => e.id === candidateId);
        if (!candidate) return;
        // candidate の文言は trim されずに保存されうる —— 比べる基準を trim しておかないと、触らない承認が修正つきになる
        const wording = {
          title: candidate.title.trim(), text: candidate.text.trim(), addressee: candidate.addressee?.trim() ?? '',
          annotations: (candidate.annotations ?? []).map(({ anchor, polarity, text }) => ({ anchor, polarity, text: text.trim(), original: '', back: null })),
        };
        // Exemplar の出所は常に event(case を描けない出所は Exemplar にならない)
        setBase({ ...wording, kind: candidate.kind, source: typeof candidate.source.ref === 'number' ? candidate.source.ref : null, dead: deadRefs(candidate).addressee?.trim() ?? null });
        setDraft({ ...wording, originalTitle: '', originalText: '' });
      })
      .catch((err) => setError(String(err.message || err)));
  }, [candidateId]);
  React.useEffect(() => {
    if (!base) return;
    const changed: TpAmendment = {};
    if (TidepoolRules.normalizeText(draft.title) !== base.title) changed.title = TidepoolRules.normalizeText(draft.title);
    if (TidepoolRules.normalizeText(draft.text) !== base.text) changed.text = TidepoolRules.normalizeText(draft.text);
    if (draft.addressee.trim() !== base.addressee) changed.addressee = draft.addressee.trim() || null;
    // 注釈は list ごと送る(ADR 0153 決定2)
    const annotations = annotationsToSend(draft.annotations);
    if (JSON.stringify(annotations) !== JSON.stringify(annotationsToSend(base.annotations))) changed.annotations = annotations;
    // a partial original is sent as is so the server's refusal says why
    if (draft.originalTitle.trim()) changed.original_title = draft.originalTitle.trim();
    if (draft.originalText.trim()) changed.original_text = draft.originalText.trim();
    onChange(changed);
    onDeadAddressee(draft.addressee === base.dead);
  }, [base, draft]);
  if (!base) return error ? <div style={{ fontSize: 'var(--text-xs)', color: 'var(--coral-4)', marginBottom: 14 }}>{error}</div> : null;
  // a definition is one line with no title: its original and English are the text alone (ADR 0015)
  const titled = base.kind !== 'definition';
  const set = (key: keyof typeof draft) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setDraft({ ...draft, [key]: e.target.value });
    if (key === 'title' || key === 'text') setBack(null);
  };
  const translate = async (toEnglish: boolean) => {
    setError(null);
    try {
      const out = await translateMemoryWording(onTranslate!, { ...(titled && { title: draft.title }), text: draft.text }, toEnglish ? { ...(titled && { title: draft.originalTitle }), text: draft.originalText } : null);
      setDraft({ ...draft, ...out.english });
      setBack(titled ? `${out.back.title} — ${out.back.text}` : out.back.text!);
    } catch (err) {
      setError(String((err as Error).message || err));
    }
  };
  // a current addressee whose agent has left the registry is shown but cannot be approved again
  const addressee = (
    <React.Fragment>
      <Select label="Addressee" value={draft.addressee} onChange={set('addressee')}
        options={[{ value: '', label: 'every agent' }, ...offerNames(agentNames, draft.addressee, base.dead)]} />
      {agentsError && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--coral-4)' }}>{agentsError}</div>}
    </React.Fragment>
  );
  if (base.kind === 'exemplar') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
        <Input label="Title (English)" value={draft.title} onChange={set('title')} />
        {addressee}
        <MemoryExemplarAnnotations workspace="" source={base.source} annotations={draft.annotations}
          onChange={(update) => setDraft((d) => ({ ...d, annotations: update(d.annotations) }))} translate={onTranslate} onError={setError}
          busy={busy} setBusy={setBusy} />
        {error && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--coral-4)' }}>{error}</div>}
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
      {onTranslate && (
        <React.Fragment>
          {titled && <Input label="Amend original title (optional)" value={draft.originalTitle} onChange={set('originalTitle')} />}
          <Input label="Amend original (optional)" multiline rows={3} value={draft.originalText} onChange={set('originalText')} />
          <Button variant="secondary" size="sm" disabled={(titled && !!TidepoolRules.whyBlank(draft.originalTitle)) || !!TidepoolRules.whyBlank(draft.originalText)} onClick={() => translate(true)}>Translate</Button>
        </React.Fragment>
      )}
      {titled && <Input label="Title (English)" value={draft.title} onChange={set('title')} />}
      <Input label="English (approved as the canonical text)" multiline rows={3} value={draft.text} onChange={set('text')} />
      {base.kind === 'behavior' && addressee}
      {onTranslate && <Button variant="secondary" size="sm" disabled={(titled && !!TidepoolRules.whyBlank(draft.title)) || !!TidepoolRules.whyBlank(draft.text)} onClick={() => translate(false)}>Back-translate</Button>}
      {back && <p style={{ margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }} data-testid="amendment-back-translation">back: {back}</p>}
      {error && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--coral-4)' }}>{error}</div>}
    </div>
  );
}

/** byte 数を読む単位で(1024 刻み)。 */
const tpBytes = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`);

const tpMuted = { fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' } as const;

/** 盤面が読む file・ref の名前 —— 押すと中身を開く。 */
const TpBoardReadLink = ({ label, onOpen }: { label: string; onOpen: () => void }) => (
  <button type="button" onClick={onOpen} style={{ ...tpMuted, color: 'var(--tide-5)', background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left', overflowWrap: 'anywhere' }}>{label}</button>
);

/** 盤面が読んだ中身 —— worker が書いた文字列なので、文字列のまま出し、HTML として解釈させない(ADR 0485 決定3)。 */
const TpBoardReadText = ({ testId, text }: { testId: string; text: string }) => (
  <pre data-testid={testId} style={{ margin: 0, padding: 8, maxHeight: 320, overflow: 'auto', background: 'var(--surface-recessed)', borderRadius: 'var(--radius-md)', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', lineHeight: 1.6, color: 'var(--text-body)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>
);

/** 取り置きの差分の始点の文。 */
const KEPT_BASE_COPY = {
  task_branch: 'changes since it left the task branch',
  fork_source: 'changes since it left the commit the task started from (the task branch is gone)',
  empty_tree: 'every file is shown as added: the board found no shared starting point, so it compares with the empty tree',
} as const;

// ADR 0485 決定3: 取り置きの ref を並べ、選んだ ref を盤面が名前の場所で計算した差分として読む
function TpKeptWork({ questionId }: { questionId: string }) {
  const [refs, setRefs] = React.useState<string[]>([]);
  const [kept, setKept] = React.useState<WireContract['GET /api/tasks/:id/kept-work/diff'] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const failed = (err: unknown) => setError(String((err as Error).message || err));
  React.useEffect(() => {
    api('GET /api/tasks/:id/kept-work', { params: { id: questionId } }).then((listed) => setRefs(listed.refs)).catch(failed);
  }, [questionId]);
  const [reading, setReading] = React.useState(false);
  const open = (ref: string) => {
    if (reading) return;
    setReading(true);
    setKept(null);
    setError(null);
    api('GET /api/tasks/:id/kept-work/diff', { params: { id: questionId }, query: { ref } }).then(setKept).catch(failed).finally(() => setReading(false));
  };
  if (refs.length === 0 && !error) return null;
  return (
    <div data-testid="kept-work" style={{ marginBottom: 14 }}>
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginBottom: 6 }}>Work the board kept off the task branch</div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        {refs.map((ref) => <li key={ref}><TpBoardReadLink label={ref} onOpen={() => open(ref)} /></li>)}
      </ul>
      {reading && <div style={{ ...tpMuted, marginTop: 8 }}>Reading…</div>}
      {kept && (
        <div style={{ marginTop: 8 }}>
          {kept.type === 'commit'
            ? (
              <React.Fragment>
                <div style={tpMuted}>{kept.ref} · {KEPT_BASE_COPY[kept.base.from]}{kept.base.commit ? ` · ${kept.base.commit.slice(0, 12)}` : ''}{kept.truncated ? ' · only the beginning is shown' : ''}</div>
                {kept.excluded.length > 0 && <div data-testid="kept-work-excluded" style={tpMuted}>The kept work does not hold these paths, so a deletion shown for them is not the worker's: {kept.excluded.join(', ')}</div>}
                {kept.diff === '' ? <div style={tpMuted}>No changes.</div> : <TpBoardReadText testId="kept-work-diff" text={kept.diff} />}
              </React.Fragment>
            )
            : <div style={tpMuted}>{kept.ref} · {kept.type} · {tpBytes(kept.size)} · not a commit, so the board shows only its size.</div>}
        </div>
      )}
      {error && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--coral-4)', marginTop: 4 }}>{error}</div>}
    </div>
  );
}

// ADR 0485 決定3: 盤面が持つ checkout を、盤面が lstat で読んだ file の一覧と中身として読む —— 中身は文字列のまま出し、HTML として解釈させない
function TpHeldCheckout({ questionId }: { questionId: string }) {
  const [listing, setListing] = React.useState<WireContract['GET /api/tasks/:id/held-checkout'] | null>(null);
  const [file, setFile] = React.useState<WireContract['GET /api/tasks/:id/held-checkout/file'] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const failed = (err: unknown) => setError(String((err as Error).message || err));
  React.useEffect(() => {
    api('GET /api/tasks/:id/held-checkout', { params: { id: questionId } }).then(setListing).catch(failed);
  }, [questionId]);
  const open = (path: string) => {
    setError(null);
    api('GET /api/tasks/:id/held-checkout/file', { params: { id: questionId }, query: { path } }).then(setFile).catch(failed);
  };
  return (
    <div data-testid="held-checkout" style={{ marginBottom: 14 }}>
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginBottom: 6 }}>Files in the task checkout the board holds</div>
      {listing && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          {listing.entries.map((entry) => (
            <li key={entry.path} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
              {entry.kind === 'file'
                ? <TpBoardReadLink label={entry.path} onOpen={() => open(entry.path)} />
                : <span style={tpMuted}>{entry.path}</span>}
              <span style={tpMuted}>{tpBytes(entry.size)}{entry.kind === 'file' ? '' : ` · ${entry.kind}`}</span>
            </li>
          ))}
        </ul>
      )}
      {listing && !listing.complete && <div style={{ ...tpMuted, marginTop: 4 }}>The list stops at {listing.entries.length} entries; the rest are not shown.</div>}
      {file && (
        <div style={{ marginTop: 8 }}>
          <div style={tpMuted}>{file.path} · {tpBytes(file.size)}{file.truncated ? ' · only the beginning is shown' : ''}</div>
          {file.binary
            ? <div style={tpMuted}>A binary file: the board shows only its size.</div>
            : <TpBoardReadText testId="held-checkout-file" text={file.content ?? ''} />}
        </div>
      )}
      {error && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--coral-4)', marginTop: 4 }}>{error}</div>}
    </div>
  );
}

// 拒まれた回答・完了の送信の拒否文。次の送信まで残す(#3204)。ADR 0371 決定11: 拒否文は作業台の path と打つ `git merge <ref>` を運ぶので、長い path やコマンドも枠の中で折り返して読ませる
function TpRefusal({ text }: { text: string }) {
  return (
    <div role="alert" style={{ fontSize: 'var(--text-sm)', color: 'var(--coral-4)', background: 'var(--coral-1)', border: '1px solid var(--coral-2)', borderRadius: 'var(--radius-md)', padding: '8px 10px', marginBottom: 14, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      {text}
    </div>
  );
}

/** 拒まれた回答。`running` は、打ち切りの回答が倒す範囲で走っている task —— 止めてよいかを人間に確かめて答え直す(ADR 0555 決定5)。 */
type TpAnswerRefusal = { text: string; running?: TpTitledTask };
function answerRefusal(err: unknown): TpAnswerRefusal {
  const failure = apiErrorDetail(err, 'POST /api/tasks/:id/answer 409');
  return { text: String((err as Error).message || err), ...(failure?.kind === 'running_task' && { running: { id: failure.task_id, title: failure.title } }) };
}

// One question task's card: the shared context (its `purpose`) once, then
// every item's picker (issue #30 — a single-item bundle is the degenerate,
// most common case). The card owns its own in-progress picks as a draft that
// is never persisted, and fires onAnswer(answers) — one array entry per item,
// in item order — only from its Submit button, which stays disabled until
// every item has a pick. An answer can merge a PR or cancel a tree with no
// way back, so a mis-tap only ever changes the draft (issue #1233). Still one submission for the whole
// bundle, never a partial-answer state (GLOSSARY.md's Question).
// onTranslate(target): the display-time translation seam (issue #47 / ADR
// 0015), a POST /api/translate caller — absent in the standalone kit (no
// toggle rendered), passed through by both TriageScreen (section 0) and
// TpSingleQuestion (single-question-view.tsx)'s push-answer flow, since both
// render this same card. The question card's own toggle (one of the 3
// switches ADR 0063's table enumerates): translates `purpose`/items'
// title+detail, never the options an answer is picked from.
function TpQuestionCard({ q, answer, onAnswer, locked = false, refusal, onTranslate, onOpenSettings, onOpenConversation }: {
  q: TpQuestion;
  onOpenConversation: (rootId: string) => void;
  /** `q.opensSettings` の question のボタンが撃つ。 */
  onOpenSettings?: () => void;
  /** 盤面が確定した回答 —— 未回答は null(呼び手は id 引きの map)。 */
  answer?: string[] | null;
  /** amendment は修正値を添えられる提案を approve したときだけ、入力があれば渡る。 */
  onAnswer: (answers: string[], amendment?: TpAmendment, comment?: string, stopApproval?: string) => Promise<void>;
  /** 回答済みのカードは選び直せない。 */
  locked?: boolean;
  /** 盤面が拒んだ直前の回答の拒否文 —— 持ち主は呼び手で、次の送信を始めるまで残す(#3204)。 */
  refusal?: TpAnswerRefusal | null;
  onTranslate?: TpTranslateFn;
}) {
  const { Card, AgentChip, Switch, Input, Button } = window.TidepoolDesignSystem_8a0ead;
  const items = q.items;
  const [draft, setDraft] = React.useState<(string | null)[]>(() => answer ?? items.map(() => null));
  // a server-confirmed answer (locked) always wins over in-progress local picks
  React.useEffect(() => { if (answer) setDraft(answer); }, [answer]);
  const [amendment, setAmendment] = React.useState<TpAmendment>({});
  const [deadAddressee, setDeadAddressee] = React.useState(false);
  const [comment, setComment] = React.useState('');
  const setItemAnswer = (i: number, value: string | null) => setDraft(draft.map((v, j) => (j === i ? value : v)));
  const disabledOptions = deadAddressee ? ['approve'] : [];
  // picked options the board says need a reason (ADR 0179 決定5): pickable, but not submittable while the comment is blank
  const pickedNeedingComment = draft.filter((v) => v && q.needsComment?.includes(v));
  // a pick made before the addressee turned out dead is not submittable either
  // a question with no items settles only by a table edit (ADR 0218 決定6): no comment, no Submit
  const answerable = !locked && items.length > 0;
  const canSubmit = draft.every(Boolean) && !draft.some((v) => disabledOptions.includes(v!)) && (pickedNeedingComment.length === 0 || !TidepoolRules.whyBlank(comment));
  // triage marks the card answered only after the POST resolves, so Submit stays pressable until then
  const [submitting, setSubmitting] = React.useState(false);
  // 選び直せば確かめも消える —— 承認は打ち切りの答えにだけ付く
  const stopping = draft[0] === TP_DROP_OPTION ? refusal?.running : undefined;
  const submit = () => {
    setSubmitting(true);
    // memory と段の追加は提案から変えた欄だけを上げてくる(位置 0 が偽値で落ちないよう、ここで間引かない)
    const filled = q.amendable === 'memory' || q.amendable === 'add_tier' || q.amendable === 'interview' ? amendment : Object.fromEntries(Object.entries(amendment).filter(([, v]) => v)) as TpAmendment;
    onAnswer(draft as string[], q.amendable && draft[0] === 'approve' && Object.keys(filled).length > 0 ? filled : undefined, comment.trim() ? comment : undefined, stopping?.id)
      .finally(() => setSubmitting(false));
  };
  const answeredCount = draft.filter(Boolean).length;

  const [translateOn, setTranslateOn] = React.useState(false);
  const [translation, setTranslation] = React.useState<TpTranslation | null>(null);
  const translateRequested = React.useRef(false);
  React.useEffect(() => {
    if (!translateOn || !onTranslate || translateRequested.current) return;
    translateRequested.current = true;
    runTranslate(onTranslate, { type: 'question', task_id: q.id }, setTranslation);
  }, [translateOn]);
  const translatedItems = translation && translation.status === 'translated' ? translation.items : null;

  return (
    // DS の Card は data-* を渡さないので、e2e が1枚を引く口は外側に持つ
    <div data-testid={`question-card-${q.id}`}>
    <Card style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{q.id}</span>
        <AgentChip name={q.agent} icon={q.agentIcon} board={q.board} size="sm" />
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-secondary)' }}>{q.agent}</span>
        {q.blocking && <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginLeft: 'auto' }}>blocks {q.blocking}</span>}
      </div>
      {q.conversationId && (
        <div style={{ marginBottom: 6 }}>
          <Button variant="secondary" size="sm" onClick={() => onOpenConversation(q.conversationId!)}>会話を開く</Button>
        </div>
      )}
      {q.kind === 'approval' && (
        <span style={{ display: 'inline-block', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--sun-4)', background: 'var(--sun-1)', borderRadius: 'var(--radius-full)', padding: '2px 10px', marginBottom: 6 }}>
          out-of-authority → approval
        </span>
      )}
      {onTranslate && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
          <Switch label="訳を添える" checked={translateOn} onChange={setTranslateOn} />
        </div>
      )}
      <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', marginBottom: q.note ? 6 : 14, whiteSpace: 'pre-wrap' }}>{q.context}</div>
      {translateOn && translation && (
        translation.status === 'translated'
          ? <div style={{ fontSize: 'var(--text-sm)', color: 'var(--tide-5)', marginBottom: q.note ? 6 : 14, whiteSpace: 'pre-wrap' }}>{translation.purpose}</div>
          : <div style={{ marginBottom: q.note ? 6 : 14 }}><TpTranslationNote result={translation} /></div>
      )}
      {q.allowlistRefusals && <div style={{ marginBottom: 14 }}><TpAllowlistRefusals summary={q.allowlistRefusals} /></div>}
      {q.boardHeldTotals && (
        <div data-testid="held-checkouts" style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginBottom: 14 }}>
          task checkouts the board holds: {q.boardHeldTotals.count} · {q.boardHeldTotals.at_least ? 'at least ' : ''}{tpBytes(q.boardHeldTotals.bytes)}
        </div>
      )}
      {q.holdsCheckout && !locked && <TpHeldCheckout questionId={q.id} />}
      {q.keptWork && <TpKeptWork questionId={q.id} />}
      {q.interviewNotice.map((line) => <div key={line} data-testid="interview-notice" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', marginBottom: 14 }}>{line}</div>)}
      {q.note && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--sun-4)', marginBottom: 14 }}>⚠ {q.note}</div>}
      {q.opensSettings && onOpenSettings && !locked && (
        <div style={{ marginBottom: 14 }}>
          <Button variant="secondary" size="sm" onClick={onOpenSettings}>Open settings</Button>
        </div>
      )}
      {q.amendable === 'agent_tier' && !locked && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <TpTierAmendment label="Amend target tier (optional)" below={q.amendBelow} value={amendment.to ?? ''}
            onChange={(to) => setAmendment({ ...amendment, to })} />
        </div>
      )}
      {q.amendable === 'tier_description' && !locked && (
        <div style={{ marginBottom: 14 }}>
          <Input label="Amend description (optional)" value={amendment.description ?? ''} placeholder="as proposed"
            onChange={(e) => setAmendment({ description: e.target.value })} />
        </div>
      )}
      {q.amendable === 'add_tier' && !locked && (
        <TpAddTierAmendment proposed={q.proposedTier!} onChange={setAmendment} />
      )}
      {q.amendable === 'interview' && !locked && (
        <TpInterviewAmendment proposed={q.proposedInterview!} onChange={setAmendment} />
      )}
      {q.amendable === 'memory' && !locked && (
        <TpMemoryAmendment candidateId={q.candidateId!} onTranslate={onTranslate} onChange={setAmendment} onDeadAddressee={setDeadAddressee} />
      )}
      {q.amendable === 'row' && !locked && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <TpTierAmendment label="Amend tier (optional)" value={amendment.tier ?? ''}
            onChange={(tier) => setAmendment({ ...amendment, tier })} />
          <Input label="Amend effort (optional)" value={amendment.effort ?? ''} placeholder="as proposed" mono
            onChange={(e) => setAmendment({ ...amendment, effort: e.target.value.trim() })} />
        </div>
      )}
      {answerable && (
        <div style={{ marginBottom: 14 }}>
          <Input label={pickedNeedingComment.length ? `Comment (required to ${pickedNeedingComment.join(' / ')})` : 'Comment (optional)'} multiline rows={2} value={comment} onChange={(e) => setComment(e.target.value)}
            placeholder="why" />
        </div>
      )}
      {refusal && <TpRefusal text={stopping ? `"${stopping.title}" (${stopping.id}) is running, so nothing was changed. Stop this session and drop this work?` : refusal.text} />}
      {items.length > 1 && !locked && (
        <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--tide-4)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 12 }}>
          {answeredCount} of {items.length} answered — sent together on Submit
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {items.map((item, i) => (
          <TpQuestionItemPicker key={i} item={item} value={draft[i]} locked={locked} freeText={q.freeText} onChange={(v) => setItemAnswer(i, v)}
            translated={translatedItems ? translatedItems[i] : null}
            disabled={disabledOptions} />
        ))}
      </div>
      {answerable && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
          <Button variant="primary" disabled={!canSubmit || submitting} onClick={submit}>{stopping ? `Stop "${stopping.title}" and drop this work` : 'Submit'}</Button>
        </div>
      )}
    </Card>
    </div>
  );
}

// Shared scratchpad — pain capture across all triage sections. Free text is
// allowed here by design: human steering information is itself the payload.
function TpScratchpad({ lines, onAdd, onRemove }: {
  lines: TpScratchLine[];
  onAdd: (text: string) => void;
  onRemove: (index: number) => void;
}) {
  const { Button, Input } = window.TidepoolDesignSystem_8a0ead;
  const [open, setOpen] = React.useState(false);
  const [draft, setDraft] = React.useState('');
  const add = () => { if (!TidepoolRules.whyBlank(draft)) { onAdd(TidepoolRules.normalizeText(draft)); setDraft(''); } };
  React.useEffect(() => { lucide.createIcons(); });
  // portal: the tab-switch animation's transform hijacks position:fixed inside the app tree
  return ReactDOM.createPortal(
    <>
      <button onClick={() => setOpen(!open)} aria-label="scratchpad"
        style={{
          position: 'fixed', bottom: 118, right: 'max(16px, calc(50vw - 204px))', zIndex: 30,
          width: 44, height: 44, borderRadius: 'var(--radius-full)', border: 'none', cursor: 'pointer',
          background: open ? 'var(--tide-4)' : 'var(--surface-card)', color: open ? '#fff' : 'var(--tide-4)',
          boxShadow: 'var(--shadow-card)', display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
        <i data-lucide="notebook-pen" style={{ width: 18, height: 18 }}></i>
        {lines.length > 0 && !open && (
          <span style={{ position: 'absolute', top: -4, right: -4, minWidth: 16, height: 16, borderRadius: 999, background: 'var(--sun-4)', color: '#fff', fontFamily: 'var(--font-mono)', fontSize: 10, lineHeight: '16px', padding: '0 4px' }}>{lines.length}</span>
        )}
      </button>
      {open && (
        <div style={{ position: 'fixed', bottom: 170, right: 'max(16px, calc(50vw - 204px))', zIndex: 30, width: 300, background: 'var(--surface-card)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)', boxShadow: 'var(--shadow-card)', padding: 12 }}>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--tide-4)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>scratchpad — "this again?"</div>
          {lines.map((l, i) => (
            <div key={l.id} style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-body)', marginBottom: 6 }}>
              <span style={{ flex: 1 }}>{l.text}</span>
              <button onClick={() => onRemove(i)} aria-label={`remove ${l.text}`} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: 0 }}>×</button>
            </div>
          ))}
          <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end' }}>
            <Input multiline rows={1} placeholder="jot the irritation — triaged at commit" value={draft} onChange={(e) => setDraft(e.target.value)} style={{ flex: 1 }} />
            <Button variant="secondary" size="sm" disabled={!!TidepoolRules.whyBlank(draft)} onClick={add}>Add</Button>
          </div>
        </div>
      )}
    </>,
    document.body
  );
}

// keys are the domain's disposition vocabulary (task / register / discard,
// issue #61) so no translation layer sits between the screen and the commit
// API
const TP_SCRATCH_KINDS = [
  { key: 'task', label: 'task' },
  { key: 'register', label: 'register' },
  { key: 'discard', label: 'discard' },
];

// Decision log workspace grouping (issue #44): the API stays flat and only
// annotates each entry with a resolved `workspace` name (null when neither
// the task nor the board names one) — grouping, sort order, and the
// read/unread fold are all client-side view derivation over that flat list,
// re-run from scratch on every render (nothing about it is persisted).
// 一本道の5段。番号を直に書くと「どの section が何か」が読めなくなる
const S_QUESTIONS = 0;
const S_LOG = 1;
const S_MERGE = 2;
const S_QUEUE = 3;
const S_COMMIT = 4;

// 盤面が返す回答不能の理由(`landing.blocked_by`)を1行の文言にする。判定は盤面側で
// 済んでいるので、ここは描画だけ(ADR 0092 決定4)。"held" とは呼ばない —
// GLOSSARY.md の Held は祖先の未回答 question による導出状態で「question 自身は held の
// 影響を受けない」と定義されており、同じ画面の `hold` 回答とも読み違えられる。
const TP_LANDING_BLOCKED: Record<string, string> = {
  attached_children: 'attached children unsettled',
  live_receivers: 'merge conflict unresolved',
  objections: 'objections await commit',
};

const LOG_READ_BATCH = 8;
const NO_WORKSPACE_LABEL = 'no workspace';

// Groups `data.log` by workspace — an Interview's root and audit rows by that Interview instead (ADR 0273 決定10), sorted groups-with-unread-first (most
// recent unread first), then fully-read groups (most recent entry first).
// Within a group, read and unread entries are each chronological. Human-authored
// entries are read regardless of their id, so the two sets are partitioned by
// the server verdict rather than inferred as two sides of the cursor.
//
// Ordering inside a group is the entry's own id, which ascends with time.
function groupLogEntries(entries: TpLogEntry[]) {
  const byGroup = new Map<string, TpLogEntry[]>();
  entries.forEach((l) => {
    const key = l.interview ? `interview:${l.interview.root_id}` : l.workspace || '';
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key)!.push(l);
  });
  const groups = [...byGroup.entries()].map(([key, groupEntries]) => {
    const sorted = groupEntries.slice().sort((a, b) => a.id - b.id);
    const unreadEntries = sorted.filter((l) => l.unread);
    const readEntries = sorted.filter((l) => !l.unread);
    // ADR 0268 決定6 の印は見出しに: probe の題と実環境の名前
    const interview = groupEntries[0]!.interview;
    return {
      key,
      label: interview ? `interview · ${interview.title} · ${interview.workspace || NO_WORKSPACE_LABEL}` : key || NO_WORKSPACE_LABEL,
      readEntries,
      unreadEntries,
      unreadCount: unreadEntries.length,
      readCount: readEntries.length,
      mostRecentUnread: unreadEntries.length ? Math.max(...unreadEntries.map((l) => l.id)) : null,
      mostRecent: Math.max(...sorted.map((l) => l.id)),
    };
  });
  groups.sort((a, b) => {
    if ((a.unreadCount > 0) !== (b.unreadCount > 0)) return a.unreadCount > 0 ? -1 : 1;
    return a.unreadCount > 0 ? b.mostRecentUnread! - a.mostRecentUnread! : b.mostRecent - a.mostRecent;
  });
  return groups;
}

// Multiple objections on one entry render as a bullet list, matching the
// server's own bundling (renderObjectionPairs in src/triage.ts); a single
// objection keeps its original plain-text look (issue #251).
const objectionBadge = (comments?: string[] | null) =>
  (comments?.length)! > 1 ? comments!.map((c) => `- ${c}`).join('\n') : comments?.[0];

// A `GET /api/log` entry as a LogEntry row — shared by webui/app.tsx's triage log
// and the settings case picker, so the two never drift apart again (#1102).
// ADR 0085: the entry's `objections` (every one ever raised) split by whether it
// belongs to the currently open session — the sole fact `session_id` carries —
// into commit-pending vs. already-bundled. No open session → all bundled.
// biome-ignore lint/correctness/noUnusedVariables: used by webui/app.tsx and webui/settings-screen.tsx — one concatenated bundle
const toLogEntryShape = (e: WireContract['GET /api/log']['entries'][number], openSessionId: number | null) => ({
  taskId: e.task_id, agent: e.actor_id, human: TidepoolRules.writtenByHuman(e.actor_id),
  kind: e.payload.kind === 'completion_reported' ? 'completion' as const : 'decision' as const,
  text: e.payload.kind === 'completion_reported' ? (e.payload.completion_report ?? '(no outcome recorded)') : e.payload.line,
  cause: e.cause ?? undefined,
  causeEntries: e.wrong_memory_entries ?? undefined,
  causeEvidence: e.evidence ?? undefined,
  // 記憶の書き込みの行は触ったエントリへのリンクを持つ(ADR 0252 決定3)
  memoryEntries: e.payload.kind === 'memory_written' ? [...e.payload.created, ...e.payload.invalidated] : undefined,
  pendingObjections: e.objections.filter((o) => o.session_id === openSessionId).map((o) => o.comment),
  bundledObjections: e.objections.filter((o) => o.session_id !== openSessionId).map((o) => o.comment),
  interview: e.interview,
  // 異議しても work の修理子が立たない判断の行(ADR 0301 決定6)
  noWorkRepair: e.no_work_repair,
  allowlistRefusals: e.allowlist_refusals,
});

// The entry keys with a commit-pending objection (ADR 0085): the union of
// this tab's own immediate reflection (`localObjections`, populated the
// moment Object is tapped) and the entries the board says the commit will
// bundle — findings and newer records too, which the skim's rows do not hold. Shared by TriageScreen's
// own nObjections and webui/app.tsx's commit summary — the same count.
function commitPendingObjectionKeys(objectedEntries: WireContract['GET /api/triage']['objected_entries'], localObjections: Record<string, string[]>) {
  return new Set([...Object.keys(localObjections), ...objectedEntries.map(({ entry_id }) => String(entry_id))]);
}

// onAnswer / onObject / onScratchAdd persist immediately (中断安全),
// onDisplayed records the skimmed entries, loadPreview fetches the server's
// staged S3 queue, loadLanding re-reads the landing questions' answerability.
// onCommit always closes the flow.
// biome-ignore lint/correctness/noUnusedVariables: rendered by webui/app.tsx — one concatenated bundle
function TriageScreen({ data, onCommit, loadTreeContext, onAnswer, onObject, onScratchAdd, onDisplayed, loadPreview, loadLanding, onTranslate, onOpenMemoryEntry, onOpenConversation, onOpenSettings }: {
  data: { questions: TpTriageQuestion[]; log: TpLogEntry[]; objectedEntries: WireContract['GET /api/triage']['objected_entries']; scratchpad?: TpScratchLine[] };
  onCommit: (
    answers: Record<string, string[]>,
    objections: Record<string, string[]>,
    scratch: { id: number; text: string; kind: string }[],
  ) => void;
  loadTreeContext: (entry: TpLogEntry) => Promise<string>;
  /** 閉じない答え(ADR 0485 決定2)には、開いたまま読み直したカードを返す。 */
  onAnswer: (q: TpTriageQuestion, answers: string[], amendment?: TpAmendment, comment?: string, stopApproval?: string) => Promise<TpTriageQuestion | undefined>;
  onObject: (entry: TpLogEntry, comment: string) => Promise<void>;
  onScratchAdd: (text: string) => Promise<TpScratchLine>;
  onDisplayed: (entries: TpLogEntry[]) => void;
  loadPreview: () => Promise<QueueScreenTask[]>;
  loadLanding: () => Promise<Record<string, TpLanding>>;
  onTranslate?: TpTranslateFn;
  onOpenMemoryEntry: (id: number) => void;
  onOpenConversation: (rootId: string) => void;
  onOpenSettings: () => void;
}) {
  const { Button, Input, LogEntry, Switch } = window.TidepoolDesignSystem_8a0ead;
  // 着地 question(`landing` を持つ行)は merge 判断ステップの持ち物 — 先頭の質問
  // ステップが数えるのも描くのも一般 question だけ(ADR 0092 決定4)
  const generalQuestions = data.questions.filter((q) => !q.landing);
  const landingQuestions = data.questions.filter((q) => q.landing);
  const nQuestions = generalQuestions.length;
  // no questions overnight → the flow still exists for the log skim; start at the log
  const [section, setSection] = React.useState(nQuestions ? S_QUESTIONS : S_LOG);
  const [answers, setAnswers] = React.useState<Record<string, string[]>>({});
  // 段は入るたびに作り直すので、拒否文はカードでなくここに question id ごとに持つ(#3204)
  const [refusals, setRefusals] = React.useState<Record<string, TpAnswerRefusal>>({});
  const [objections, setObjections] = React.useState<Record<string, string[]>>({});
  const [objecting, setObjecting] = React.useState<number | null>(null);
  const [draft, setDraft] = React.useState('');
  const [scratch, setScratch] = React.useState(data.scratchpad ?? []); // [{ id, text }]
  const [dropped, setDropped] = React.useState<TpScratchLine[]>([]);       // persisted lines removed in-UI → discard at commit
  const [scratchKinds, setScratchKinds] = React.useState<Record<number, string>>({}); // keyed by line id
  const [preview, setPreview] = React.useState<QueueScreenTask[] | null>(null);
  // data.questions はフロー1回分の凍結 snapshot(webui/app.tsx の refresh)なので、
  // 流し読みで打った異議はそこに映らない。merge 判断に入る瞬間に盤面へ回答可否を
  // 訊き直す — 判定は盤面側のまま、UI は今の答えを引くだけ(ADR 0092 決定4/決定5)。
  const [landingNow, setLandingNow] = React.useState<Record<string, TpLanding> | null>(null); // { [questionId]: landing }

  // live answers are one-way: a persisted answer cannot be untapped or replaced
  const answerQ = async (q: TpTriageQuestion, a: string[] | null, amendment?: TpAmendment, comment?: string, stopApproval?: string) => {
    if (!a || answers[q.id]) return;
    setRefusals(({ [q.id]: _, ...rest }) => rest);
    let stillOpen: TpTriageQuestion | undefined;
    try { stillOpen = await onAnswer(q, a, amendment, comment, stopApproval); } catch (err) {
      setRefusals((prev) => ({ ...prev, [q.id]: answerRefusal(err) }));
      return;
    }
    // ADR 0485 決定2: 閉じない答え —— 回答済みにせず、読み直したカードを新しい下書きで描き直す
    if (stillOpen) setReopened((prev) => ({ ...prev, [q.id]: { card: stillOpen, n: (prev[q.id]?.n ?? 0) + 1 } }));
    else setAnswers((prev) => ({ ...prev, [q.id]: a }));
  };
  const [reopened, setReopened] = React.useState<Record<string, { card: TpTriageQuestion; n: number }>>({});
  const shown = (q: TpTriageQuestion) => reopened[q.id]?.card ?? q;

  const addScratch = async (text: string) => {
    let entry: TpScratchLine;
    try { entry = await onScratchAdd(text); } catch { return; }
    setScratch((prev) => [...prev, entry]);
  };
  const removeScratch = (i: number) => {
    const entry = scratch[i];
    setScratch((prev) => prev.filter((_, j) => j !== i));
    // a server-persisted line cannot be unwritten — it is dispositioned as discard at commit
    setDropped((prev) => [...prev, entry!]);
  };

  React.useEffect(() => {
    if (section === S_QUEUE) loadPreview().then(setPreview).catch(() => {});
  }, [section]);
  React.useEffect(() => {
    if (section === S_MERGE) loadLanding().then(setLandingNow).catch(() => {});
  }, [section]);
  // "displayed" is an event: the objection-rate denominator counts only what
  // was actually put in front of the human — an entry reports once it is
  // genuinely in the viewport, not merely because the skim section mounted
  const logListRef = React.useRef<HTMLDivElement | null>(null);
  const displayedSeen = React.useRef(new Set<string>());
  React.useEffect(() => {
    if (section !== S_LOG || !logListRef.current) return;
    const byId = new Map(data.log.filter((l) => l.unread).map((l) => [String(l.id), l]));
    const io = new IntersectionObserver((observed) => {
      const shown: TpLogEntry[] = [];
      for (const o of observed) {
        if (!o.isIntersecting) continue;
        const id = (o.target as HTMLElement).dataset.entryId!;
        if (byId.has(id) && !displayedSeen.current.has(id)) {
          displayedSeen.current.add(id);
          shown.push(byId.get(id)!);
        }
      }
      if (shown.length) onDisplayed(shown);
    }, { threshold: 0.5 });
    logListRef.current.querySelectorAll('[data-entry-id]').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [section]);
  // completion rows carry a tree context behind their own chevron. Row taps
  // always open the same objection path, regardless of entry kind. Per-entry
  // state below is keyed by the entry's own id, so a log refresh can't retarget
  // an objection at a different line, and grouping/reordering can't either.
  // one fold per workspace group (issue #44): how many of a group's read
  // entries are revealed, keyed by group key, growing by LOG_READ_BATCH per
  // tap starting from the most recent (closest to the unread boundary) and
  // working backward. A group with zero unread stays hidden entirely until
  // the section-wide toggle below flips it into view — the one control that
  // makes every workspace reachable; its own read entries still fold same as
  // any other group's, one more tap away.
  const [revealedRead, setRevealedRead] = React.useState<Record<string, number>>({});
  const [showFullyReadWorkspaces, setShowFullyReadWorkspaces] = React.useState(false);
  const allLogGroups = React.useMemo(() => groupLogEntries(data.log), [data.log]);
  const fullyReadGroups = allLogGroups.filter((g) => g.unreadCount === 0);
  // memoized (not a bare .filter() per render): renderedLogEntries below
  // depends on this, and an unstable reference here would defeat that
  // useMemo on every unrelated re-render — including the very re-renders a
  // translation result landing causes (see the note above the fanout effect).
  const logGroups = React.useMemo(
    () => (showFullyReadWorkspaces ? allLogGroups : allLogGroups.filter((g) => g.unreadCount > 0)),
    [allLogGroups, showFullyReadWorkspaces],
  );
  // the log skim's own toggle (one of the 3 switches ADR 0063's table
  // enumerates, issue #47): one switch governs every entry currently
  // rendered in this section — not
  // just unread — keyed by entry id so a fold/reveal never re-requests an
  // entry already translated this session. `renderedLogEntries` mirrors
  // exactly what the two .map calls below actually paint (visible-read +
  // unread, per group), minus the rows with no source text to translate.
  const [logTranslateOn, setLogTranslateOn] = React.useState(false);
  const [logTranslations, setLogTranslations] = React.useState<Record<number, TpTranslation>>({});
  const logTranslateRequested = React.useRef(new Set<number>());
  const renderedLogEntries = React.useMemo(() => {
    const rendered: TpLogEntry[] = [];
    for (const g of logGroups) {
      const revealed = Math.min(revealedRead[g.key] || 0, g.readCount);
      const hiddenCount = g.readCount - revealed;
      rendered.push(...g.readEntries.slice(hiddenCount), ...g.unreadEntries);
    }
    return rendered.filter((entry) => entry.translatable);
  }, [logGroups, revealedRead]);
  // ADR 0063 決定4: the AbortController's lifecycle is the *toggle*
  // (logTranslateOn alone), not the fanout below — deliberately narrower
  // than renderedLogEntries' own deps. Before `logGroups` above was
  // memoized, its identity was unstable across *any* re-render of this
  // component, including the one `setLogTranslations` itself causes when a
  // translation lands; keying the controller to renderedLogEntries too
  // (measured, via browser console instrumentation) turned that instability
  // into a self-sustaining loop: a result arrives → re-render → new
  // renderedLogEntries identity → cleanup aborts whatever is still queued →
  // onAbort deletes its key → re-scan re-queues it → repeat. `logGroups` is
  // fixed now, but the controller's own deps stay narrow regardless — cancel
  // belongs only to "スイッチを戻した", not to every re-render, memoized or
  // not. The fanout effect below reads the current controller via a ref and
  // carries no cleanup of its own — re-running it on a re-render is harmless
  // (it just skips already-requested keys).
  const logTranslateAbort = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    if (!logTranslateOn) return;
    const controller = new AbortController();
    logTranslateAbort.current = controller;
    return () => controller.abort();
  }, [logTranslateOn]);
  // ADR 0296 決定4: the not-yet-requested rows go out as `log_entries` chunks
  // of the server's per-call limit, one request each; a chunk's answer fills
  // its rows (a translated one per event id, any other state the same for
  // all of them), so the progress number below steps per chunk.
  // Toggling off cancels this cycle's not-yet-sent chunks (the controller
  // above) — already-dispatched ones ignore it and run to completion
  // (translateTarget's own gate). The trap: a cancelled chunk's keys must come
  // back out of `logTranslateRequested`, or turning the switch back on never
  // re-requests them and the rows stay on 'loading' forever.
  React.useEffect(() => {
    if (!logTranslateOn || !onTranslate) return;
    const signal = logTranslateAbort.current!.signal;
    const ids = renderedLogEntries.map((entry) => entry.id).filter((k) => !logTranslateRequested.current.has(k));
    for (let at = 0; at < ids.length; at += TRANSLATION_FRAGMENTS_PER_CALL) {
      const chunk = ids.slice(at, at + TRANSLATION_FRAGMENTS_PER_CALL);
      for (const k of chunk) logTranslateRequested.current.add(k);
      runTranslate(onTranslate, { type: 'log_entries', event_ids: chunk },
        (result) => setLogTranslations((prev) => {
          const next = { ...prev };
          for (const k of chunk) next[k] = result;
          if (result.status === 'translated') for (const e of result.entries ?? []) next[e.event_id] = { status: 'translated', text: e.text };
          return next;
        }),
        {
          signal,
          onAbort: () => {
            for (const k of chunk) logTranslateRequested.current.delete(k);
            setLogTranslations((prev) => {
              const next = { ...prev };
              for (const k of chunk) delete next[k];
              return next;
            });
          },
        });
    }
  }, [logTranslateOn, renderedLogEntries]);
  // one switch covers a whole morning's worth of entries — a throttled
  // reading is the same fact for every one of them, so it renders once next
  // to the switch rather than once per row (a real skim can have many
  // unread entries; N identical notes would just be noise).
  const logThrottled = logTranslateOn && Object.values(logTranslations).some((v) => v && v.status === 'throttled');
  // ADR 0063 決定3: one number next to the switch, derived from state the
  // kit already holds — no new wiring. Not a progress bar (it steps a whole
  // chunk at a time, too coarse to read as motion, and it can't distinguish
  // "stalled" from "slow").
  const logTranslateTotal = logTranslateOn
    ? renderedLogEntries.length
    : 0;
  const logTranslateDone = logTranslateOn
    ? renderedLogEntries.filter((entry) => {
        const v = logTranslations[entry.id];
        return v && v.status !== 'loading';
      }).length
    : 0;
  // iOS Safari has no CSS overflow-anchor: revealing an older batch inserts
  // content above the reader's current position, which would otherwise jump
  // the viewport by the inserted height. Captured synchronously in the click
  // handler (before the reveal), applied in the same frame the reveal paints.
  // `<main class="tp-scroll">` (public/index.html) is the actual scrolling
  // element — this list's own div is just a layout container inside it.
  const scrollContainer = () => logListRef.current && logListRef.current.closest('.tp-scroll');
  const pendingScrollFix = React.useRef<{ scrollTop: number; scrollHeight: number } | null>(null);
  React.useLayoutEffect(() => {
    const fix = pendingScrollFix.current;
    pendingScrollFix.current = null;
    const container = scrollContainer();
    if (!fix || !container) return;
    container.scrollTop = fix.scrollTop + (container.scrollHeight - fix.scrollHeight);
  });
  const expandRead = (groupKey: string) => {
    const container = scrollContainer();
    pendingScrollFix.current = container
      ? { scrollTop: container.scrollTop, scrollHeight: container.scrollHeight }
      : null;
    setRevealedRead((prev) => ({ ...prev, [groupKey]: (prev[groupKey] || 0) + LOG_READ_BATCH }));
  };
  const [treeContextOpen, setTreeContextOpen] = React.useState<Record<number, boolean>>({});
  const treeContextCache = React.useRef<Record<number, string>>({});
  // the tree-context expansion's own toggle (one of the 3 switches ADR 0063's
  // table enumerates, issue #47) — one instance per expanded entry (its own
  // on/off + cached result), keyed the same as treeContextOpen.
  const [treeContextTranslateOn, setTreeContextTranslateOn] = React.useState<Record<number, boolean>>({});
  const [treeContextTranslations, setTreeContextTranslations] = React.useState<Record<number, TpTranslation>>({});
  const treeContextTranslateRequested = React.useRef(new Set<number>());
  const toggleObjecting = (k: number) => { setObjecting(objecting === k ? null : k); setDraft(''); };
  const toggleTreeContext = async (k: number, entry: TpLogEntry) => {
    if (treeContextOpen[k]) { setTreeContextOpen((prev) => ({ ...prev, [k]: false })); return; }
    if (treeContextCache.current[k] == null) {
      try {
        treeContextCache.current[k] = await loadTreeContext(entry);
      } catch {
        treeContextCache.current[k] = '(tree context failed to load)';
      }
    }
    setTreeContextOpen((prev) => ({ ...prev, [k]: true }));
  };
  const setTreeContextTranslate = (k: number, entry: TpLogEntry, next: boolean) => {
    setTreeContextTranslateOn((prev) => ({ ...prev, [k]: next }));
    if (!next || !onTranslate || treeContextTranslateRequested.current.has(k)) return;
    treeContextTranslateRequested.current.add(k);
    runTranslate(onTranslate, { type: 'tree_context', task_id: entry.taskId }, (result) =>
      setTreeContextTranslations((prev) => ({ ...prev, [k]: result })));
  };
  const answered = generalQuestions.filter((q) => answers[q.id]).length;
  const nObjections = commitPendingObjectionKeys(data.objectedEntries, objections).size;
  const unread = data.log.filter((l) => l.unread);
  const progress = (section + (section === S_QUESTIONS ? answered / Math.max(1, nQuestions) : 0)) / (S_COMMIT + 1);
  // カードを出すかは盤面が言う(`landing.blocked_by`)。merge 判断に入ったときの読み直しが
  // あればそれを、無ければ凍結 snapshot の注釈を使う。回答済みは locked のまま残す。
  const landingNote = { fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', margin: '0 0 8px', overflowWrap: 'anywhere' } as const;
  const landingOf = (q: TpTriageQuestion) => (landingNow?.[q.id] ?? q.landing)!;
  const landingBlockOf = (q: TpTriageQuestion) => landingOf(q).blocked_by;
  const landingReady = landingQuestions.filter((q) => answers[q.id] || landingBlockOf(q) === null);
  // 保護ブランチを待つ PR と積み残しのある着地は答えられる(hold できる)が、merge は CI が緑になるまで(ADR 0516 決定3)・内容が届くまで拒まれる
  const landingWaits = landingReady.filter((q) => !answers[q.id] && landingWaitText(landingOf(q)));
  const landingWaitNote = (q: TpTriageQuestion) => {
    const { content_left_behind, ...ciWait } = landingOf(q);
    const ci = landingWaitText(ciWait);
    return [
      ci && `this PR ${ci} — merge is refused until the PR's own CI is green`,
      content_left_behind && `${landingWaitText({ content_left_behind })} — merge is refused until it is there`,
    ].filter(Boolean).join(' · ');
  };
  const nLandable = landingReady.length - landingWaits.length;
  const landingBlocked = landingQuestions.filter((q) => !answers[q.id] && landingBlockOf(q) !== null);

  const steps = [
    { step: 'questions', title: `The tide brought ${nQuestions} question${nQuestions === 1 ? '' : 's'}.`, sub: 'answers persist at once; unblocked parents surface at the front on commit.', next: answered === nQuestions ? 'Log skim' : `Log skim (${nQuestions - answered} unanswered)` },
    { step: nQuestions ? 'decision log' : 'decision log · no questions today', title: `${unread.length} decisions made overnight.`, sub: 'silence is consent — tap an entry to object.', next: 'Merge decisions' },
    { step: 'merge decisions', title: `${nLandable} branch${nLandable === 1 ? '' : 'es'} ready to land.`, sub: 'you have read the decisions behind these — merge or hold.', next: 'Queue check' },
    { step: 'queue', title: 'The tide is going out.', sub: 'front-inserted by this session highlighted. read-only — reorder on the Queue screen. applies at commit.', next: 'Wrap up' },
    { step: 'commit', title: 'One last sort.', sub: 'lines you leave unsorted carry over to the next triage.', next: 'Commit' },
  ];
  // 段数の出所は S_COMMIT ひとつ — ラベルに番号を焼き込むと段を足すたびに全部書き直す
  const heads = steps.map((head, i) => ({ ...head, step: `${i + 1} / ${S_COMMIT + 1} — ${head.step}` }));
  const cur = heads[section]!;
  const scratchResolved = () => [
    ...scratch.map((s) => ({ id: s.id, text: s.text, kind: scratchKinds[s.id] || 'task' })),
    ...dropped.map((s) => ({ id: s.id, text: s.text, kind: 'discard' })),
  ];

  return (
    <div key={section} style={{ padding: '20px 16px 28px' }}>
      <div className="tp-rise" style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--tide-4)', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: 8 }}>{cur.step}</div>
      <h1 className="tp-rise" style={{ fontFamily: 'var(--font-display)', fontStyle: 'italic', fontSize: 'var(--text-2xl)', fontWeight: 400, color: 'var(--tide-5)', margin: '0 0 4px', lineHeight: 1.15, animationDelay: '60ms' }}>{cur.title}</h1>
      <p className="tp-rise" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 20px', animationDelay: '120ms' }}>{cur.sub}</p>
      {section === S_QUESTIONS ? <TpSegmentGauge total={nQuestions} filled={answered} /> : <TpWaterline progress={progress} />}
      <div style={{ height: 20 }}></div>

      {section === S_QUESTIONS && (
        <div>
          {generalQuestions.map((q, i) => (
            <div key={q.id} className="tp-rise" style={{ animationDelay: `${180 + i * 90}ms` }}>
              <TpQuestionCard key={`${q.id}-${reopened[q.id]?.n ?? 0}`} q={shown(q)} answer={answers[q.id]} onAnswer={(a, amendment, comment, stopApproval) => answerQ(q, a, amendment, comment, stopApproval)} locked={!!answers[q.id]} refusal={refusals[q.id]} onTranslate={onTranslate} onOpenSettings={onOpenSettings} onOpenConversation={onOpenConversation} />
            </div>
          ))}
        </div>
      )}

      {section === S_LOG && (() => {
        // renders one entry row + its tree-context/objection expansion — shared by
        // every group's revealed-read and unread rows below
        const renderLogRow = (l: TpLogEntry) => {
          const k = l.id;
          const hasTreeContext = l.kind === 'completion' && l.treeContextPresent;
          return (
            <div key={k} data-entry-id={l.unread ? l.id : undefined}>
              <LogEntry
                entry={{
                  ...l,
                  // server-delivered commit-pending + this tab's own immediate
                  // reflection never overlap: `data.log` is a fixed snapshot
                  // for the whole triage flow (App component), so an entry
                  // objected-to in this same load never re-appears from the
                  // server mid-session (issue #371)
                  objection: objectionBadge([...(l.pendingObjections ?? []), ...(objections[k] ?? [])]),
                  bundledObjection: objectionBadge(l.bundledObjections),
                }}
                active={objecting === k}
                onObject={() => toggleObjecting(k)}
                onExpand={hasTreeContext ? () => toggleTreeContext(k, l) : undefined}
                onOpenMemoryEntry={onOpenMemoryEntry}
              />
              {l.allowlistRefusals && <div style={{ padding: '2px 14px 10px' }}><TpAllowlistRefusals summary={l.allowlistRefusals} /></div>}
              {logTranslateOn && logTranslations[k] && logTranslations[k].status !== 'throttled' && (
                <div style={{ padding: '2px 14px 10px', background: 'var(--surface-recessed)' }}>
                  {logTranslations[k].status === 'translated'
                    ? <div style={{ fontSize: 'var(--text-sm)', color: 'var(--tide-5)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{logTranslations[k].text}</div>
                    : <TpTranslationNote result={logTranslations[k]} />}
                </div>
              )}
              {treeContextOpen[k] && (
                <div style={{ padding: '10px 14px 12px', background: 'var(--surface-recessed)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>tree context — {l.taskId}</span>
                    {onTranslate && !l.human && (
                      <Switch label="訳を添える" checked={!!treeContextTranslateOn[k]} onChange={(next) => setTreeContextTranslate(k, l, next)} style={{ marginLeft: 'auto' }} />
                    )}
                  </div>
                  <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', lineHeight: 1.6, color: 'var(--text-body)', overflowX: 'auto' }}>{treeContextCache.current[k]}</pre>
                  {treeContextTranslateOn[k] && treeContextTranslations[k] && (
                    treeContextTranslations[k].status === 'translated'
                      ? <pre style={{ margin: '8px 0 0', paddingTop: 8, borderTop: '1px dashed var(--border-hairline)', whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', lineHeight: 1.6, color: 'var(--tide-5)', overflowX: 'auto' }}>{treeContextTranslations[k].doc}</pre>
                      : <div style={{ marginTop: 8 }}><TpTranslationNote result={treeContextTranslations[k]} /></div>
                  )}
                  {objecting !== k && (
                    <button onClick={() => toggleObjecting(k)} style={{ background: 'none', border: 'none', color: 'var(--coral-4)', fontSize: 'var(--text-xs)', cursor: 'pointer', padding: '8px 0 0', display: 'block' }}>object to this entry…</button>
                  )}
                </div>
              )}
              {objecting === k && l.noWorkRepair && (
                <div style={{ padding: '10px 12px 0', background: 'var(--coral-1)', fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
                  No repair task can land here: objecting raises only attribution and an RCA.
                </div>
              )}
              {objecting === k && (
                <div style={{ padding: '10px 12px', background: 'var(--coral-1)', display: 'flex', gap: 8, alignItems: 'flex-end' }}>
                  <Input multiline rows={2} placeholder="direction — steering, not rollback" value={draft} onChange={(e) => setDraft(e.target.value)} style={{ flex: 1 }} />
                  <Button variant="danger" size="sm" disabled={!!TidepoolRules.whyBlank(draft)} onClick={async () => {
                    // the annotation is persisted the moment it is raised
                    try { await onObject(l, draft); } catch { return; }
                    setObjections({ ...objections, [k]: [...(objections[k] ?? []), draft] });
                    setObjecting(null);
                  }}>Object</Button>
                </div>
              )}
            </div>
          );
        };
        return (
          <div>
            <p style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', margin: '0 0 10px' }}>
              tap an entry to object · use a completion’s chevron to read its tree context
            </p>
            {onTranslate && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                {logTranslateOn && logTranslateTotal > 0 && (
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{logTranslateDone} / {logTranslateTotal}</span>
                )}
                {logThrottled && <TpTranslationNote result={{ status: 'throttled' }} />}
                <Switch label="訳を添える" checked={logTranslateOn} onChange={setLogTranslateOn} />
              </div>
            )}
            {fullyReadGroups.length > 0 && (
              <button onClick={() => setShowFullyReadWorkspaces((v) => !v)}
                style={{ display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer', padding: '0 2px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--tide-4)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                {showFullyReadWorkspaces
                  ? 'hide fully-read groups'
                  : `show ${fullyReadGroups.length} fully-read group${fullyReadGroups.length > 1 ? 's' : ''} too`}
              </button>
            )}
            <div ref={logListRef} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {logGroups.map((g) => {
                const revealed = Math.min(revealedRead[g.key] || 0, g.readCount);
                const hiddenCount = g.readCount - revealed;
                const visibleReadEntries = g.readEntries.slice(hiddenCount);
                const unreadEntries = g.unreadEntries;
                return (
                  <div key={g.key} style={{ background: 'var(--surface-card)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '8px 12px', background: 'var(--surface-recessed)', borderBottom: '1px solid var(--border-hairline)' }}>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', fontWeight: 'var(--weight-semibold)', color: 'var(--text-heading)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{g.label}</span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginLeft: 'auto' }}>
                        {g.unreadCount > 0 ? `${g.unreadCount} unread` : `${g.readCount} read`}
                      </span>
                    </div>
                    {hiddenCount > 0 && (
                      <button onClick={() => expandRead(g.key)}
                        style={{ display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', borderBottom: '1px solid var(--border-hairline)', cursor: 'pointer', padding: '8px 12px', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                        {hiddenCount} more read decision{hiddenCount > 1 ? 's' : ''} — show
                      </button>
                    )}
                    {visibleReadEntries.map(renderLogRow)}
                    {unreadEntries.map(renderLogRow)}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {section === S_MERGE && (
        <div>
          {landingReady.map((q, i) => (
            <div key={q.id} className="tp-rise" style={{ animationDelay: `${180 + i * 90}ms` }}>
              <TpQuestionCard key={`${q.id}-${reopened[q.id]?.n ?? 0}`} q={shown(q)} answer={answers[q.id]} onAnswer={(a, amendment, comment, stopApproval) => answerQ(q, a, amendment, comment, stopApproval)} locked={!!answers[q.id]} refusal={refusals[q.id]} onTranslate={onTranslate} onOpenConversation={onOpenConversation} />
              {landingWaits.includes(q) && (
                <p data-testid={`landing-wait-${q.id}`} style={landingNote}>
                  {landingWaitNote(q)}
                </p>
              )}
              {!answers[q.id] && landingOf(q).conflict_awaits_merge && (
                <p data-testid={`landing-conflict-${q.id}`} style={landingNote}>
                  this PR {LANDING_CONFLICT_COPY}
                </p>
              )}
            </div>
          ))}
          {/* 回答不能な着地 question は件数と理由の1行だけ — 押せば必ず 409 になる
             merge ボタンを出さない。理由は盤面が返した blocked_by をそのまま写す */}
          {Object.keys(TP_LANDING_BLOCKED).map((kind) => {
            const blocked = landingBlocked.filter((q) => landingBlockOf(q) === kind);
            if (blocked.length === 0) return null;
            return (
              <React.Fragment key={kind}>
                <p style={landingNote}>
                  {blocked.length} landing question{blocked.length > 1 ? 's' : ''} not yet answerable — {TP_LANDING_BLOCKED[kind]}
                </p>
                {blocked.filter((q) => landingWaitText(landingOf(q))).map((q) => (
                  <p key={q.id} data-testid={`landing-wait-${q.id}`} style={landingNote}>
                    {q.items[0]!.title} — {landingWaitText(landingOf(q))}
                  </p>
                ))}
                {/* 盤面の blocked_by で拒否文を捨てない(#3204)—— ADR 0371 決定11: 拒否文は conflict の直し方を運ぶ */}
                {blocked.filter((q) => refusals[q.id]).map((q) => (
                  <div key={q.id} data-testid={`landing-refusal-${q.id}`}>
                    <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginBottom: 4, overflowWrap: 'anywhere' }}>{q.id}</div>
                    <TpRefusal text={refusals[q.id]!.text} />
                  </div>
                ))}
              </React.Fragment>
            );
          })}
        </div>
      )}

      {/* the server's staged preview is the truth — this session's front-inserts
         arrive on top, already highlighted. Read-only: nothing touches the queue
         before commit (a mid-session reorder would break the "abandoning triage
         never changes the queue" guarantee), so reorder/front stay on the queue
         screen. */}
      {section === S_QUEUE && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <TpQueueList tasks={preview ?? []} />
        </div>
      )}

      {section === S_COMMIT && (() => {
        // 振り分けと束ねの件数は終端に置く(GLOSSARY.md の Scratchpad / Objection) —
        // どちらもコミットが適用する行為であって、キューの確認ではない
        return (
          <div>
            {nObjections > 0 && (
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', margin: 0 }}>
                {nObjections} objection{nObjections > 1 ? 's' : ''} bundle at commit. For each task, the board groups eligible rows into a work, memory, or routing repair for each kind present. If a repair needs an assignee, a question keeps it pending until you choose who takes it or decline it.
              </p>
            )}
            {scratch.length > 0 && (
              <div style={{ marginTop: 20, background: 'var(--surface-card)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)', padding: 14 }}>
                <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--tide-4)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 10 }}>scratchpad — triage before commit</div>
                {scratch.map((l) => (
                  <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                    <span style={{ flex: '1 1 100%', fontSize: 'var(--text-sm)', color: (scratchKinds[l.id] || 'task') === 'discard' ? 'var(--text-muted)' : 'var(--text-body)', textDecoration: (scratchKinds[l.id] || 'task') === 'discard' ? 'line-through' : 'none' }}>{l.text}</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {TP_SCRATCH_KINDS.map((k) => {
                        const picked = (scratchKinds[l.id] || 'task') === k.key;
                        return (
                          <button key={k.key} onClick={() => setScratchKinds({ ...scratchKinds, [l.id]: k.key })}
                            style={{
                              fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', cursor: 'pointer',
                              color: picked ? '#fff' : 'var(--text-secondary)',
                              background: picked ? (k.key === 'discard' ? 'var(--rock-4)' : 'var(--tide-4)') : 'var(--surface-recessed)',
                              border: 'none', borderRadius: 'var(--radius-full)', padding: '4px 12px',
                            }}>{k.label}</button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      <div style={{ display: 'flex', gap: 8, marginTop: 20 }}>
        {section > (nQuestions ? S_QUESTIONS : S_LOG) && <Button variant="ghost" size="lg" onClick={() => setSection(section - 1)}>Back</Button>}
        <Button variant="primary" size="lg" full onClick={() => (section < S_COMMIT ? setSection(section + 1) : onCommit(answers, objections, scratchResolved()))}>{cur.next}</Button>
      </div>
      <TpScratchpad lines={scratch} onAdd={addScratch} onRemove={removeScratch} />
      {section === S_COMMIT && (
        <p style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textAlign: 'center', marginTop: 12 }}>
          commit applies scratchpad dispositions and advances the read cursor
        </p>
      )}
    </div>
  );
}
