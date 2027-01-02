// 会話の一覧と画面(ADR 0552)。画面は、根の task 1つの記録を、未読の線から読む。開いた面の上に重ねるので、閉じれば質問の下書きも triage の進みも元のまま残る。
// 文は、盤面が作った会話の文で出し、無い間は元の記録で出す(ADR 0552 決定4)。押せば、いつでも元の記録が読める。

type TpConversationSummary = WireContract['GET /api/conversations']['conversations'][number];
type TpConversation = WireContract['GET /api/conversations/:id'];
type TpConversationEntry = TpConversation['entries'][number];
type TpConversationBlock = ReturnType<typeof TidepoolRules.conversationBlocks>[number];
type TpConversationMessage = TpConversationBlock['messages'][number];
type TpSession = NonNullable<TpConversationBlock['session']>;
type TpTexts = TpConversation['texts'];
type TpEntryOf<K extends TpConversationEntry['kind']> = Extract<TpConversationEntry, { kind: K }>;

const CONVERSATION_STATE_COPY = { landing_decision: '着地の判断待ち', ended: '終了', in_progress: '進行中' } satisfies Record<TpConversation['state'], string>;
const ENTRY_KIND_COPY = {
  fact: '判明', decision: '決定', finding: '指摘', finding_answer: '指摘への答え', completion: '完了', question: '質問', answer: '回答', line: '記録', premise_breach: '前提の破綻', memory_write: '記憶の書き込み',
  landing: '着地', cancelled: '取りやめ', session_ended: '途中で終了',
} satisfies Record<TpConversationEntry['kind'], string>;
const HANDLING_COPY = { repair: '直す', fixed: '直した', tracked: '別で追う', left: '残す', not_a_problem: '問題でない' } satisfies Record<TpEntryOf<'finding'>['handling'], string>;
const LANDING_RESULT_COPY = {
  merged: 'merge 済み', merge_observed: '盤面の外で merge 済み', close_observed: 'PR は merge されずに閉じた', nothing_to_land: '着地するものなし', landed: '着地済み',
  dropped: '打ち切り', workspace_deleted: 'workspace の登録削除で終了', branch_lost: 'task のブランチを失って終了',
} satisfies Record<TpEntryOf<'landing'>['result'], string>;
const SESSION_CUT_COPY = {
  human: '人間が停止', usage_limit: '使用量の上限', resource: '必要な資源の不足', provider_refusal: 'Provider の拒否', failure: '失敗',
} satisfies Record<TpEntryOf<'session_ended'>['by'], string>;
const OBJECTION_STATUS_COPY = { awaiting_hand_over: '修理へ渡す前', handed_to_repair: '修理へ渡し済み', no_repair: '修理なし' } satisfies Record<import('../src/wire-contract').ObjectionStatus, string>;
const OPERATIONS_MISSING_COPY = {
  not_yet: '操作は session が終わると読めます', no_list: '操作の一覧がありません', unreadable: '操作の記録を読み取れません',
} satisfies Record<Extract<TpConversation['sessions'][number]['operations'], { missing: unknown }>['missing'], string>;
/** 書き手の見出しを持つ種類。ほかは盤面の1行か、人間の吹き出し。途中で終わった session は盤面の1行だが、メモと操作の持ち主を見出しが言う。 */
const ENTRY_HAS_AUTHOR = {
  fact: true, decision: true, finding: true, finding_answer: true, completion: true, question: true, line: true, premise_breach: true, memory_write: true,
  answer: false, landing: false, cancelled: false, session_ended: true,
} satisfies Record<TpConversationEntry['kind'], boolean>;

const tpProse = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } as const;
const tpSmallHeading = { fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-secondary)', margin: '10px 0 2px', letterSpacing: 0 } as const;
const tpSecondary = { ...tpProse, fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', marginTop: 4 } as const;
const tpMessageCard = { borderRadius: 'var(--radius-md)', boxShadow: 'var(--shadow-card)', marginBottom: 8 } as const;
const tpList = { margin: 0, paddingLeft: 18, overflowWrap: 'anywhere' } as const;
const tpLinkButton = { background: 'none', border: 'none', padding: 0, color: 'var(--tide-4)', fontFamily: 'var(--font-ui)', fontSize: 'var(--text-xs)', textAlign: 'left', cursor: 'pointer', overflowWrap: 'anywhere' } as const;

const tpConversationState = ({ type, state, waiting_for_answer, cancelled }: Pick<TpConversation, 'type' | 'state' | 'waiting_for_answer' | 'cancelled'>) =>
  // 題は出題の題なので、印が無ければ普通の仕事に見える(ADR 0268 決定6)
  [type === 'interview' && 'interview', CONVERSATION_STATE_COPY[state], waiting_for_answer && '回答待ち', cancelled && '取りやめ'].filter(Boolean).join(' · ');

const hasUnread = ({ unread }: TpConversationSummary) => unread.entries > 0;

/** 会話の一覧の行。0件の種類は盤面が欄を載せないので、ここにも出ない(ADR 0552 決定3)。 */
function TpConversationRows({ conversations, onOpen }: { conversations: TpConversationSummary[]; onOpen: (rootId: string) => void }) {
  const clamped = { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' } as const;
  return (
    <div style={{ background: 'var(--surface-card)', border: '1px solid var(--border-hairline)', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
      {conversations.map((conversation, i) => {
        const { decisions, findings, cautions } = conversation.unread;
        const conclusion = conversation.conclusion_text ?? conversation.conclusion;
        return (
          <button key={conversation.id} type="button" onClick={() => onOpen(conversation.id)}
            style={{ display: 'block', width: '100%', padding: '12px 14px', textAlign: 'left', font: 'inherit', color: 'inherit', background: 'none', border: 'none', borderTop: i > 0 ? '1px solid var(--border-hairline)' : 'none', cursor: 'pointer' }}>
            <div style={{ ...clamped, fontSize: 'var(--text-md)', fontWeight: 600, lineHeight: 1.45, color: 'var(--text-heading)' }}>{conversation.title}</div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginTop: 2, overflowWrap: 'anywhere' }}>{[tpConversationState(conversation), conversation.workspace].filter(Boolean).join(' · ')}</div>
            {conclusion && <div style={{ ...clamped, fontSize: 'var(--text-sm)', lineHeight: 1.55, marginTop: 4 }}>{conclusion}</div>}
            {(decisions || findings || cautions) && (
              <div style={{ display: 'flex', gap: 12, marginTop: 6, fontSize: 'var(--text-xs)', fontWeight: 500, color: 'var(--tide-4)' }}>
                {decisions && <span>決定 {decisions}</span>}
                {findings && <span>指摘 {findings}</span>}
                {cautions && <span style={{ color: 'var(--sun-4)' }}>注意 {cautions}</span>}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** triage の会話の段(ADR 0552 決定3): 未読のある会話を状態ごとに、盤面が並べた順で。既読の会話は、開く操作をした時だけ出す。 */
// biome-ignore lint/correctness/noUnusedVariables: rendered by webui/triage-screen.tsx — one concatenated bundle
function TpConversationList({ conversations, onOpen }: { conversations: TpConversationSummary[]; onOpen: (rootId: string) => void }) {
  const read = conversations.filter((conversation) => !hasUnread(conversation));
  const heading = { ...tpSmallHeading, fontSize: 'var(--text-sm)', margin: '20px 2px 8px' } as const;
  return (
    <div data-testid="conversations">
      {(Object.keys(CONVERSATION_STATE_COPY) as Array<TpConversation['state']>).map((state) => {
        const inState = conversations.filter((conversation) => conversation.state === state && hasUnread(conversation));
        return inState.length > 0 && (
          <section key={state}>
            <h2 style={heading}>{CONVERSATION_STATE_COPY[state]}</h2>
            <TpConversationRows conversations={inState} onOpen={onOpen} />
          </section>
        );
      })}
      {read.length > 0 && (
        <details style={{ marginTop: 20 }}>
          <summary style={{ cursor: 'pointer', padding: '6px 2px', marginBottom: 4, fontSize: 'var(--text-sm)', color: 'var(--tide-4)' }}>既読 {read.length}</summary>
          <TpConversationRows conversations={read} onOpen={onOpen} />
        </details>
      )}
    </div>
  );
}

const tpEntryTime = (iso: string) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 画面に出たが、盤面がまだ記録していない記録。 */
const displayedUnrecorded = new Set<number>();
let displayedSending: Promise<void> | undefined;
/** 走っている報告が終わるのを待つ。 */
// biome-ignore lint/correctness/noUnusedVariables: called by webui/app.tsx — one concatenated bundle
const displayedReported = () => displayedSending ?? Promise.resolve();
/** 表示済みの報告。1度に1つだけ送り、まだ記録されていないものを毎回全部載せて、届くまで送り直す(会話を閉じた後も続ける。送り直しても通らない拒否は、その分をあきらめる)—— 既読の位置は表示済みの一番
 *  大きい id なので、後の id だけが先に届けば、前のものは出たと数えられないまま既読になる(ADR 0552 決定2)。盤面は1つの報告を1つの transaction で書く。 */
function reportDisplayed(ids: number[]) {
  for (const id of ids) displayedUnrecorded.add(id);
  displayedSending ??= sendDisplayed();
}
async function sendDisplayed() {
  while (displayedUnrecorded.size > 0) {
    const batch = [...displayedUnrecorded];
    try {
      await api('/api/triage/displayed', { entry_ids: batch });
    } catch (err) {
      if (!(err instanceof ApiError && err.status >= 400 && err.status < 500)) {
        await new Promise((done) => setTimeout(done, 3000));
        continue;
      }
    }
    for (const id of batch) displayedUnrecorded.delete(id);
  }
  displayedSending = undefined;
}

/** 出ている間だけ focus を中に置き、消えたら元の所へ返す。 */
function useHeldFocus() {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.focus({ preventScroll: true });
    return () => before?.focus({ preventScroll: true });
  }, []);
  return ref;
}

/** 人間の操作を待たない読みを送った後に、それを止めるもの(ページが隠れる、1枚を開く、指が触れる、スクロール)が1つも始まっていないか。 */
type TpUninterrupted = () => boolean;

/** 会話の画面に見えている行(`data-row`)を、上から。閉じた畳みの中の行は入らない。畳みの見出しは、開いていて中の行が1つも見えていない間だけ入る —— 開いた畳みの中身が届いた時に、
 *  その下の行を目印にすると、見出しが画面の上へ逃げる。 */
function tpRowsInView(view: HTMLElement) {
  const { top, bottom } = view.getBoundingClientRect();
  const rows = [...view.querySelectorAll<HTMLElement>('[data-row]')]
    .filter((el) => !el.closest('details:not([open])'))
    .map((el) => ({ el, row: el.dataset.row!, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.bottom > top + 1 && rect.top < bottom);
  return rows
    .filter(({ el }) => el.tagName !== 'SUMMARY' || !rows.some((other) => other.el !== el && el.parentElement!.contains(other.el)))
    .map(({ row, rect }) => ({ row, offset: rect.top - top, height: rect.height }));
}
/** `render` が描き直しても、一番上に見えていた行を同じ高さに保つ。行が無くなれば、その次に見えていた行を使う。頭が上に隠れた行の高さが変わったら、頭を画面の上端に合わせる ——
 *  高さを保つと、読んでいる途中の発言の終わりが画面に入って、読まないまま既読になる(ADR 0552 決定2)。描画と位置合わせは同じ task で終わるので、既読を数える `look` が間に入らない。
 *  ブラウザの scroll anchoring は、この間だけ止め、位置はこちらだけが決める。ほかの時は残す: 画面を回した時に位置を保つのはそれだけである。 */
function tpKeepPlace(view: HTMLElement | null, render: () => void) {
  if (!view) return; // 閉じた後に届いた
  const before = tpRowsInView(view);
  view.style.overflowAnchor = 'none';
  ReactDOM.flushSync(render);
  for (const { row, offset, height } of before) {
    const rect = view.querySelector(`[data-row="${row}"]`)?.getBoundingClientRect();
    if (!rect) continue;
    const wanted = offset < 0 && Math.abs(rect.height - height) >= 1 ? 0 : offset;
    view.scrollTop += rect.top - view.getBoundingClientRect().top - wanted;
    break;
  }
  view.style.overflowAnchor = '';
}

/** 異議を打つかを決めるのに要るもの(ADR 0552 決定6)—— 最初から出し、押して開く1枚では「元の記録」に元の文で出す。`amended` は後の記録が改めた決定で、決めたことの文にだけ取消線を引く。
 *  `findingAbove` は、答えた指摘の文を呼び手が上に出している印。 */
function TpEntryRecord({ entry, amended, findingAbove }: { entry: TpConversationEntry; amended?: boolean; findingAbove?: boolean }) {
  const decided = (text: string) => (amended ? <s>{text}</s> : text);
  const main = { ...tpProse, color: 'var(--text-heading)' } as const;
  switch (entry.kind) {
    case 'fact':
      return <>
        <div style={tpProse}>{entry.fact}</div>
        {/* 人間の判明は、完了の画面の問いへの答え —— どの問いかが無いと読めない */}
        {TidepoolRules.writtenByHuman(entry.actor_id) && entry.answers && entry.answers.length > 0 && <div style={{ ...tpMuted, overflowWrap: 'anywhere' }}>{entry.answers.join(', ')}</div>}
      </>;
    case 'decision':
      return <>
        <div style={{ ...main, fontWeight: 500 }}>{decided(entry.decision)}</div>
        <div style={tpSecondary}>{entry.why}</div>
        {entry.caution && <div style={{ ...tpProse, marginTop: 8, padding: '6px 10px', borderRadius: 'var(--radius-xs)', background: 'var(--sun-1)', color: 'var(--sun-4)', fontSize: 'var(--text-sm)' }}>注意: {entry.caution}</div>}
      </>;
    case 'finding':
      return <>
        <div style={main}>{entry.finding}</div>
        {entry.reason && <div style={tpSecondary}>{entry.reason}</div>}
        {entry.where && <div style={tpSecondary}>→ {entry.where}</div>}
      </>;
    case 'finding_answer':
      return <>
        {!findingAbove && <div style={{ ...tpSecondary, margin: '0 0 2px' }}>{entry.answered_finding.finding}</div>}
        {entry.reason && <div style={main}>{entry.reason}</div>}
        {entry.where && <div style={{ ...tpSecondary, ...(!entry.reason && { marginTop: 0 }) }}>→ {entry.where}</div>}
      </>;
    case 'completion':
      if ('line' in entry) return <div style={main}>{entry.line}</div>;
      return <>
        <div style={{ ...main, fontWeight: 500 }}>{entry.conclusion}</div>
        {entry.not_done.length > 0 && <>
          <div style={tpSmallHeading}>できていないこと</div>
          <ul style={tpList}>{entry.not_done.map((item, i) => <li key={i}>{item}</li>)}</ul>
        </>}
      </>;
    case 'question':
      return <>
        <div style={{ ...main, fontWeight: 500 }}>{entry.title}</div>
        {entry.items.map((item, i) => (
          <div key={i} style={tpSecondary}>{[...(entry.items.length > 1 ? [item.title] : []), item.options.join(' / ')].filter(Boolean).join('\n')}</div>
        ))}
      </>;
    case 'line':
    case 'premise_breach':
    case 'memory_write':
      return <div style={main}>{decided(entry.line)}</div>;
    default:
      return null;
  }
}

/** 完了に付く盤面の印: 門を通っていないことと、盤面がその後に戻した file(ADR 0552 帰結)。「通っていない」は、承認を待つ完了にも、後の完了に代わられた完了にも真。 */
function TpCompletionMarks({ entry }: { entry: TpEntryOf<'completion'> }) {
  const reverted = entry.instruction_files_reverted_by_board;
  const mark = { ...tpProse, marginTop: 8, fontSize: 'var(--text-xs)', color: 'var(--sun-4)' } as const;
  return <>
    {!entry.passed_completion && <div style={mark}>完了の門を通っていません</div>}
    {reverted && <div style={mark}>完了の後に盤面が戻した file: {reverted.paths.join(', ')}</div>}
  </>;
}

/** 押すと開くものの件数と、質問の今の状態。 */
function tpEntryHint(entry: TpConversationEntry): string {
  if (entry.kind === 'decision') return [entry.rejected?.length && `退けた案 ${entry.rejected.length}`, entry.notes?.length && `メモ ${entry.notes.length}件`].filter(Boolean).join(' · ');
  if (entry.kind === 'completion') {
    return [
      'checked' in entry && entry.checked.length > 0 && `確かめたこと ${entry.checked.length}件`,
      entry.commits && entry.commits.length > 0 && `commit ${entry.commits.length}件`,
    ].filter(Boolean).join(' · ');
  }
  if (entry.kind !== 'question') return '';
  if (entry.settled_by_observation) return SETTLED_BY_OBSERVATION_COPY[entry.settled_by_observation];
  return entry.status === 'cancelled' ? '取りやめ' : entry.status === 'done' ? '' : '回答待ち';
}

/** 1件の記録に異議が複数あれば箇条書きにする —— 修理の本文の束ね方(renderObjectionPairs in src/triage.ts)と同じ(issue #251)。 */
const objectionBadge = (comments: string[]) => (comments.length > 1 ? comments.map((comment) => `- ${comment}`).join('\n') : comments[0]);

/** 記録1件の行 —— 会話と、記憶の事例を選ぶ画面が共有する。注記とリンクは LogEntry が押下面の外に出す(#1090)。`onPress` が無ければ押せない。 */
function TpEntryRow({ entry, amended, findingAbove, kindLabel, onPress, onOpenMemoryEntry, style }: {
  entry: TpConversationEntry;
  amended?: boolean;
  findingAbove?: boolean;
  kindLabel: boolean;
  onPress?: () => void;
  onOpenMemoryEntry: (id: number) => void;
  style?: React.CSSProperties;
}) {
  const { LogEntry } = window.TidepoolDesignSystem_8a0ead;
  const objectionsOf = (pending: boolean) => ('objections' in entry
    ? objectionBadge(entry.objections.filter(({ status }) => (status === 'awaiting_hand_over') === pending).map(({ status, comment }) => `${OBJECTION_STATUS_COPY[status]} · ${comment}`))
    : undefined);
  const hint = tpEntryHint(entry);
  return (
    <>
      <LogEntry
        entry={{
          kind: entry.kind === 'completion' ? 'completion' : 'decision',
          objection: objectionsOf(true), bundledObjection: objectionsOf(false),
          ...('objections' in entry && { cause: entry.cause ?? undefined, causeEntries: entry.wrong_memory_entries ?? undefined, causeEvidence: entry.evidence ?? undefined }),
          ...(entry.kind === 'memory_write' && { memoryEntries: [...entry.created, ...entry.invalidated] }),
        }}
        objectionLabels={{ pending: '異議', bundled: '異議' }}
        onObject={onPress}
        onOpenMemoryEntry={onOpenMemoryEntry}
        style={{ borderBottom: 'none', ...style }}
      >
        {kindLabel && <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: entry.kind === 'completion' ? 'var(--grass-4)' : entry.kind === 'question' ? 'var(--sun-4)' : entry.kind === 'fact' ? 'var(--text-secondary)' : 'var(--tide-4)', marginBottom: 2 }}>{ENTRY_KIND_COPY[entry.kind]}</div>}
        <TpEntryRecord entry={entry} amended={amended} findingAbove={findingAbove} />
        {entry.kind === 'completion' && <TpCompletionMarks entry={entry} />}
        {hint && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginTop: 6 }}>{hint}</div>}
      </LogEntry>
      {entry.kind === 'completion' && entry.allowlist_refusals && <div style={{ padding: '0 12px 10px' }}><TpAllowlistRefusals summary={entry.allowlist_refusals} /></div>}
    </>
  );
}

/** 誰が、どの task で、いつ書いたか。`session` があれば、背景色がその session を見分け、名前を押すと走らせた Provider・モデル・effort が出る。 */
function TpEntryAuthor({ entry, icon, taskTitle, session, style }: { entry: TpConversationBlock['first']; icon?: string; taskTitle?: string; session?: TpSession; style?: React.CSSProperties }) {
  const { AgentChip } = window.TidepoolDesignSystem_8a0ead;
  const [opened, setOpened] = React.useState(false);
  const chipBox = { flexShrink: 0, maxWidth: '50%', overflow: 'hidden' } as const;
  const chip = (box?: React.CSSProperties) => <AgentChip name={entry.actor_id} icon={icon} human={TidepoolRules.writtenByHuman(entry.actor_id)} board={entry.actor_id === 'tidepool'} hue={session?.hue} style={box} />;
  return (
    <div style={style}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {session ? <button type="button" aria-expanded={opened} onClick={() => setOpened(!opened)} style={{ ...chipBox, background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>{chip()}</button> : chip(chipBox)}
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>{taskTitle}</span>
        <span style={{ ...tpMuted, flexShrink: 0 }}>{tpEntryTime(entry.created_at)}</span>
      </div>
      {session && opened && <div style={{ ...tpMuted, overflowWrap: 'anywhere', marginTop: 4 }}>{[session.provider, session.model, session.effort].filter(Boolean).join(' · ')}</div>}
    </div>
  );
}

/** メモ1つ。作った文で出しているときは、押すと元の文が下に出る。 */
function TpNote({ label, note, texts }: { label: string; note: { id: number; note: string }; texts: TpTexts }) {
  const [opened, setOpened] = React.useState(false);
  const box = { ...tpProse, display: 'block', width: '100%', margin: '5px 0', padding: '6px 10px', borderRadius: 'var(--radius-xs)', background: 'var(--surface-recessed)', color: 'var(--text-body)' } as const;
  const body = <><span style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-secondary)', marginRight: 6 }}>{label}</span>{texts[note.id]?.note ?? note.note}</>;
  if (!texts[note.id]) return <div style={box}>{body}</div>;
  return (
    <button type="button" aria-expanded={opened} onClick={() => setOpened(!opened)} style={{ ...box, border: 'none', font: 'inherit', textAlign: 'left', cursor: 'pointer' }}>
      {body}
      {opened && <div style={tpSecondary}>{note.note}</div>}
    </button>
  );
}

/** 道具と引数の1行。引数が幅に収まらなければ切って出し、押すと全部出る。 */
function TpOperation({ tool, args, failed }: { tool: string; args: string | null; failed: boolean }) {
  const [opened, setOpened] = React.useState(false);
  const line = { display: 'block', width: '100%', padding: '2px 0', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', lineHeight: 1.6, color: 'var(--text-secondary)', textAlign: 'left' } as const;
  const text = <>{failed && <span style={{ color: 'var(--coral-4)' }}>失敗 </span>}<span style={{ fontWeight: 600 }}>{tool}</span>{args !== null && ` ${args}`}</>;
  if (args === null) return <div style={{ ...line, overflowWrap: 'anywhere' }}>{text}(引数の記録なし)</div>;
  return (
    <button type="button" aria-expanded={opened} onClick={() => setOpened(!opened)}
      style={{ ...line, background: 'none', border: 'none', cursor: 'pointer', ...(opened ? tpProse : { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }) }}>{text}</button>
  );
}

/** session の畳み(ADR 0552 決定7): 決定が基づかない判明の後に、メモと操作を起きた順に。メモと操作は開いている間だけ読み、開くたびと、会話の読み直しで session が変わったたびに読み直す。
 *  裏で session が終われば会話の読みは古くなるので、見出しと断りも、読んだものがあればそこから取る —— 閉じている間に会話が読み直されていれば、そちらが新しい。 */
function TpSessionFold({ rootId, fold, texts, factRow, keepPlace, beginQuietly }: {
  rootId: string;
  fold: NonNullable<TpConversationBlock['fold']>;
  texts: TpTexts;
  factRow: (fact: TpEntryOf<'fact'>) => React.ReactNode;
  keepPlace: (render: () => void) => void;
  beginQuietly: () => TpUninterrupted | null;
}) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const { facts } = fold;
  const id = fold.session?.id;
  const version = JSON.stringify(fold.session);
  const [opened, setOpened] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const [read, setRead] = React.useState<(WireContract['GET /api/conversations/:id/sessions/:session'] & { version: string }) | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const reads = React.useRef({ sent: 0, shown: 0 });
  /** `quiet` が無いのは、人間の操作で起きた読み —— 捨てず、失敗も出す。 */
  const readSteps = (quiet?: TpUninterrupted) => {
    const n = ++reads.current.sent;
    api('GET /api/conversations/:id/sessions/:session', { params: { id: rootId, session: String(id) } })
      .then((session) => {
        if (n < reads.current.shown || (quiet && !quiet())) return;
        reads.current.shown = n;
        keepPlace(() => { setRead({ ...session, version }); setError(null); });
      })
      .catch((err) => { if (!quiet && n > reads.current.shown) keepPlace(() => setError(String(err.message || err))); });
  };
  React.useEffect(() => { if (opened && id !== undefined) readSteps(); }, [opened, attempt]);
  // `fold` は会話の読みが出るたびに新しい。中身がその session に追いつくまで、毎回読み直す
  React.useEffect(() => {
    if (!opened || id === undefined || read?.version === version) return;
    const quiet = beginQuietly();
    if (quiet) readSteps(quiet);
  }, [fold]);
  const session = read && (opened || read.version === version) ? read : fold.session;
  const operations = session?.operations;
  const counted = operations && 'count' in operations ? operations : undefined;
  const label = [
    facts.length > 0 && `${ENTRY_KIND_COPY.fact} ${facts.length}`,
    !!session?.notes && `メモ ${session.notes}`,
    counted ? (counted.count > 0 || counted.cut) && `操作 ${counted.count}${counted.cut ? '以上' : ''}` : operations && '操作 不明',
  ].filter(Boolean).join(' · ');
  const gap = operations && ('missing' in operations ? OPERATIONS_MISSING_COPY[operations.missing] : operations.cut && '操作の記録は上限で切れています');
  return (
    <details data-testid="session-fold" onToggle={(e) => { setOpened(e.currentTarget.open); setError(null); }} style={{ margin: '0 0 8px', fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
      <summary data-row={id && `fold-${id}`} style={{ cursor: 'pointer', padding: '6px 4px' }}>{label}</summary>
      {facts.map(factRow)}
      <div style={{ padding: '0 4px' }}>
        {gap && <div style={{ fontSize: 'var(--text-xs)', marginBottom: 4 }}>{gap}</div>}
        {error !== null ? <><TpRefusal text={error} /><Button variant="secondary" size="sm" onClick={() => { setError(null); setAttempt(attempt + 1); }}>再読み込み</Button></> : fold.session && !read && <div style={{ fontSize: 'var(--text-xs)' }}>読み込み中</div>}
        {read?.steps.map((step) => (step.kind === 'note'
          ? <div key={`note-${step.id}`} data-row={step.id}><TpNote label={`メモ ${step.number}`} note={step} texts={texts} /></div>
          : <div key={`operation-${step.index}`} data-row={`operation-${id}-${step.index}`}><TpOperation tool={step.tool} args={step.args} failed={step.failed} /></div>))}
      </div>
    </details>
  );
}

const tpPanelList = (heading: string, items: string[] | undefined) => items && items.length > 0 && <>
  <h3 style={tpSmallHeading}>{heading}</h3>
  <ul style={tpList}>{items.map((item, i) => <li key={i}>{item}</li>)}</ul>
</>;

/** 発言には最初から出さない、worker の文の欄。 */
function TpEntryFolded({ entry }: { entry: TpConversationEntry }) {
  return <>
    {entry.kind === 'decision' && tpPanelList('退けた案', entry.rejected?.map(({ option, why }) => `${option} — ${why}`))}
    {/* 人間の確かめたことに確信度は無い(#5675) */}
    {entry.kind === 'completion' && 'checked' in entry && tpPanelList('確かめたこと', entry.checked.map(({ check, confidence }) => (confidence ? `${check}(確信度: ${confidence})` : check)))}
    {(entry.kind === 'finding' || entry.kind === 'finding_answer') && entry.repair_instruction && <>
      <h3 style={tpSmallHeading}>修理への指示</h3>
      <div style={tpProse}>{entry.repair_instruction}</div>
    </>}
  </>;
}

/** 押すと開く1枚(ADR 0552 決定8): 最初は出さない欄、元の記録、異議の入力。異議を打てない記録には入力が無い。 */
function TpEntryPanel({ entry, texts, amended, draft, onDraft, onObjected, onClose }: {
  entry: TpConversationEntry;
  texts: TpTexts;
  amended: boolean;
  draft: string;
  onDraft: (text: string) => void;
  onObjected: () => void;
  onClose: () => void;
}) {
  const { Dialog, Input, Button } = window.TidepoolDesignSystem_8a0ead;
  const held = useHeldFocus();
  const [sending, setSending] = React.useState(false);
  const [refusal, setRefusal] = React.useState<string | null>(null);
  // 送る間は閉じない: 断られた理由の出る所が無くなり、開き直せば二重に送れる
  const close = () => { if (!sending) onClose(); };
  // document で聞く: 送る間に無効になったボタンは focus を失い、中の要素には届かない
  React.useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) close(); };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  });
  const send = async () => {
    setSending(true);
    setRefusal(null);
    try {
      await api('/api/triage/objection', { entry_id: entry.id, comment: draft });
    } catch (err) {
      // 断られても、打った文は残す
      setRefusal(String((err as Error).message || err));
      setSending(false);
      return;
    }
    onObjected();
  };
  return (
    <Dialog title={ENTRY_KIND_COPY[entry.kind]} onClose={close}>
      <div ref={held} tabIndex={-1} data-testid="conversation-panel" style={{ outline: 'none', fontSize: 'var(--text-sm)' }}>
        <TpEntryFolded entry={TidepoolRules.spoken(entry, texts)} />
        {entry.kind === 'completion' && tpPanelList('commit', entry.commits === null ? ['読み取れませんでした'] : entry.commits)}
        {'notes' in entry && entry.notes && entry.notes.length > 0 && <>
          <h3 style={tpSmallHeading}>メモ</h3>
          {/* 番号は session ごとなので、前の session のメモはそう言う */}
          {entry.notes.map((note) => <TpNote key={note.id} label={note.worker_spawned_event_id === entry.worker_spawned_event_id ? `メモ ${note.number}` : `前の session のメモ ${note.number}`} note={note} texts={texts} />)}
        </>}
        <h3 style={tpSmallHeading}>元の記録</h3>
        <TpEntryRecord entry={entry} amended={amended} />
        {entry.kind === 'question' && <>
          <div style={tpSecondary}>{entry.context}</div>
          {entry.items.map((item, i) => item.detail && <div key={i} style={tpSecondary}>{item.detail}</div>)}
        </>}
        {/* 文の無い記録は、上の欄がもう元の文 */}
        {texts[entry.id] && <TpEntryFolded entry={entry} />}
        {'objections' in entry && (
          <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border-hairline)' }}>
            {entry.no_work_repair && <div style={{ ...tpSecondary, margin: '0 0 8px' }}>異議を送っても、修理は立ちません。帰責と RCA だけが行われます。</div>}
            <Input label="異議" multiline rows={3} disabled={sending} placeholder="どうしてほしいか" value={draft} onChange={(e) => onDraft(e.target.value)} />
            {refusal && <div style={{ marginTop: 8 }}><TpRefusal text={refusal} /></div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
              <Button variant="danger" size="sm" disabled={sending || !!TidepoolRules.whyBlank(draft)} onClick={send}>異議を送る</Button>
            </div>
          </div>
        )}
        <div style={{ marginTop: 12 }}><Button variant="ghost" size="sm" full disabled={sending} onClick={close}>閉じる</Button></div>
      </div>
    </Dialog>
  );
}

const TpUnreadLine = () => (
  <div data-unread-line="" style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--coral-4)', fontSize: 'var(--text-xs)', fontWeight: 500, margin: '16px 0 8px' }}>
    <span style={{ flex: 1, height: 1, background: 'var(--coral-2)' }}></span>ここから未読<span style={{ flex: 1, height: 1, background: 'var(--coral-2)' }}></span>
  </div>
);

// biome-ignore lint/correctness/noUnusedVariables: rendered by webui/app.tsx — one concatenated bundle
function ConversationScreen({ rootId, icons, drafts, onDraft, onObjected, onOpenConversation, onOpenMemoryEntry, onClose }: {
  rootId: string;
  icons: AppIcons;
  drafts: Record<number, string>;
  onDraft: (entryId: number, text: string) => void;
  onObjected: (entry: TpConversationEntry) => void;
  onOpenConversation: (rootId: string) => void;
  onOpenMemoryEntry: (id: number) => void;
  onClose: () => void;
}) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const held = useHeldFocus();
  // `line` は線を前に引く記録で、開いた時のまま変えない。`unread` は表示済みを報告する記録で、読み直して初めて届いた未読を足す
  const [shown, setShown] = React.useState<{ conversation: TpConversation; blocks: TpConversationBlock[]; amended: ReadonlyMap<number, number[]>; line: number | undefined; unread: ReadonlySet<number> } | null>(null);
  // 失敗した読みより後に送った読みが出るまで残す —— 前の読みの成功は、異議の後の状態が出た印にならない
  const [error, setError] = React.useState<{ read: number; text: string } | null>(null);
  const [pressed, setPressed] = React.useState<number | null>(null);
  const [handingOver, setHandingOver] = React.useState(false);
  // 別の画面か期限が渡している間に押した —— 盤面は判事の答えを待つまで、渡す前のまま出す
  const [handedElsewhere, setHandedElsewhere] = React.useState(false);
  const [handOverRefusal, setHandOverRefusal] = React.useState<string | null>(null);

  const scroller = React.useRef<HTMLDivElement>(null);
  // 送った読みの数と、画面に出た読みの番号 —— 先に送った読みの応答が後から届いても、新しい表示を戻さない
  const reads = React.useRef({ sent: 0, shown: 0 });
  // 人間の操作を待たない読みを止めるもの。`interruptions` は、ページが隠れる・1枚を開く・指が触れる・スクロールが動くのどれかが起きた回数。`placedAt` は位置を戻した所で、その scroll は数えない
  const pauses = React.useRef({ panel: false, touching: false, scrolledAt: -Infinity, interruptions: 0, placedAt: -1 });
  /** 人間の操作を待たない読みを始める。止めている間は null。 */
  const beginQuietly = (): TpUninterrupted | null => {
    const { panel, touching, scrolledAt, interruptions } = pauses.current;
    if (document.visibilityState !== 'visible' || panel || touching || performance.now() - scrolledAt <= 150) return null;
    return () => pauses.current.interruptions === interruptions;
  };
  const keepPlace = (render: () => void) => {
    tpKeepPlace(scroller.current, render);
    pauses.current.placedAt = scroller.current?.scrollTop ?? -1;
  };

  /** `quiet` が無いのは、人間の操作で起きた読み —— 捨てず、失敗も出す。 */
  const load = (quiet?: TpUninterrupted) => {
    const read = ++reads.current.sent;
    return api('GET /api/conversations/:id', { params: { id: rootId } })
      .then((conversation) => {
        if (read < reads.current.shown || (quiet && !quiet())) return conversation;
        reads.current.shown = read;
        const blocks = TidepoolRules.conversationBlocks(conversation);
        const unread = conversation.entries.filter((entry) => entry.unread).map(({ id }) => id);
        keepPlace(() => {
          setShown((prev) => ({
            conversation, blocks, amended: TidepoolRules.amendments(conversation.entries),
            line: prev ? prev.line : TidepoolRules.unreadLineAt(blocks, new Set(unread)),
            unread: new Set([...(prev?.unread ?? []), ...unread]),
          }));
          setError((failed) => (failed && failed.read > read ? failed : null));
        });
        return conversation;
      })
      .catch((err) => { if (!quiet && read > reads.current.shown) setError({ read, text: String(err.message || err) }); });
  };
  /** 人間の操作を待たない読み。止めている間は送らず、失敗も出さない —— 次の回が読む。 */
  const reread = () => {
    const quiet = beginQuietly();
    if (quiet) load(quiet);
  };
  React.useEffect(() => {
    // ADR 0552 決定4: 作れなかった文は、開いた時に1回だけ頼む。できるまでも、できなくても、元の記録で読める
    load().then((opened) => { if (opened?.missing_texts) api('POST /api/conversations/:id/texts', { params: { id: rootId } }).then(reread, () => {}); });
  }, []);
  // アプリ本体の更新には乗せない: あちらは triage の間は止まる
  React.useEffect(() => {
    const view = scroller.current!;
    const closed = new AbortController();
    const { signal } = closed;
    const visibility = () => { if (document.visibilityState === 'visible') reread(); else pauses.current.interruptions++; };
    // pointer でなく touch で数える: 指がスクロールを始めると pointercancel が来て、触れたまま止めた指が見えなくなる
    const lift = (e: TouchEvent) => { pauses.current.touching = e.touches.length > 0; };
    const touch = (e: TouchEvent) => {
      pauses.current.touching = true;
      pauses.current.interruptions++;
      // 離れは触れた要素で聞く: 触れている間に要素が消えると、window には届かない
      for (const type of ['touchend', 'touchcancel'] as const) (e.target as HTMLElement).addEventListener(type, lift, { passive: true, signal });
    };
    const scroll = () => {
      if (view.scrollTop === pauses.current.placedAt) return;
      pauses.current.scrolledAt = performance.now();
      pauses.current.interruptions++;
    };
    const iv = setInterval(reread, 15000);
    document.addEventListener('visibilitychange', visibility, { signal });
    view.addEventListener('scroll', scroll, { passive: true, signal });
    window.addEventListener('touchstart', touch, { passive: true, signal });
    return () => {
      clearInterval(iv);
      closed.abort();
    };
  }, []);
  React.useLayoutEffect(() => { pauses.current.panel = pressed !== null; pauses.current.interruptions++; }, [pressed]);

  const seen = React.useRef(new Set<number>());
  const reported = React.useRef(new Set<number>());
  // 線まで送ってから見始める —— 先に見れば、会話の頭が出たことになる
  React.useLayoutEffect(() => {
    const view = scroller.current;
    if (!view || !shown) return;
    const line = view.querySelector('[data-unread-line]');
    view.scrollTop = line ? view.scrollTop + line.getBoundingClientRect().top - view.getBoundingClientRect().top : view.scrollHeight;
  }, [shown !== null]);
  // ADR 0552 決定2: 見えている画面に終わりが出た記録だけが既読になる。1枚が開いている間は、下の会話は見えていない
  React.useEffect(() => {
    const view = scroller.current;
    if (!view || !shown || pressed !== null) return;
    const messages = shown.blocks.flatMap((block) => block.messages.map((message) => TidepoolRules.messageIds(message).filter((id) => shown.unread.has(id))));
    const look = () => {
      if (document.visibilityState !== 'visible') return;
      const { top, bottom } = view.getBoundingClientRect();
      for (const el of view.querySelectorAll<HTMLElement>('[data-entry-id]')) {
        const end = el.getBoundingClientRect().bottom;
        if (end > top && end <= bottom + 1) seen.current.add(Number(el.dataset.entryId));
      }
      const ids = TidepoolRules.displayedToReport(messages, seen.current).filter((id) => !reported.current.has(id));
      if (ids.length === 0) return;
      for (const id of ids) reported.current.add(id);
      reportDisplayed(ids);
    };
    // ここで直に数えない: 読み直しの描画では、位置を戻すより先に走る。ResizeObserver が、見始めた後の最初の描画で必ず呼ぶ
    view.addEventListener('scroll', look, { passive: true });
    document.addEventListener('visibilitychange', look);
    const resized = new ResizeObserver(look);
    for (const el of [view, ...view.children]) resized.observe(el);
    return () => {
      view.removeEventListener('scroll', look);
      document.removeEventListener('visibilitychange', look);
      resized.disconnect();
    };
  }, [shown, pressed]);

  const conversation = shown?.conversation;
  const waiting = conversation?.entries.reduce((n, entry) => n + ('objections' in entry ? entry.objections.filter(({ status }) => status === 'awaiting_hand_over').length : 0), 0) ?? 0;
  /** ADR 0552 決定13: 書きためた異議をまとめて渡す。盤面は判事の答えを待つので、しばらく掛かる。 */
  const handOver = async () => {
    setHandingOver(true);
    setHandOverRefusal(null);
    setHandedElsewhere(false);
    try {
      const { handed } = await api('POST /api/conversations/:id/hand-over', { params: { id: rootId } });
      setHandedElsewhere(handed === 0);
    } catch (err) {
      setHandOverRefusal(String((err as Error).message || err));
    }
    await load();
    setHandingOver(false);
  };
  const pressedEntry = conversation?.entries.find(({ id }) => id === pressed);
  const taskTitle = (id: string) => conversation?.tasks.find((task) => task.id === id)?.title;

  /** 別の記録へ飛ぶリンク。行の押下面の外に置く(#1090)。 */
  const recordLink = (id: number, text: string, key: React.Key = id, style: React.CSSProperties = { padding: '4px 12px', margin: '-6px 0 8px' }) => (
    <button key={key} type="button" style={{ ...tpLinkButton, display: 'block', fontSize: 'var(--text-sm)', ...style }} onClick={() => {
      const record = scroller.current?.querySelector(`[data-row="${id}"]`);
      // 決定が基づかない判明は畳みの中にある
      const fold = record?.closest('details');
      if (fold) fold.open = true;
      record?.scrollIntoView({ block: 'start' });
      record?.querySelector<HTMLElement>('[role="button"]')?.focus({ preventScroll: true });
    }}>{text}</button>
  );
  const entryRow = (entry: TpConversationEntry, kindLabel: boolean, style: React.CSSProperties) => {
    const said = TidepoolRules.spoken(entry, shown!.conversation.texts);
    return <React.Fragment key={entry.id}>
      <div data-row={entry.id} data-entry-id={shown!.unread.has(entry.id) ? entry.id : undefined}>
        {/* 答えた指摘の文を薄く出し、押すと元の指摘へ飛ぶ(ADR 0557 決定5) */}
        {said.kind === 'finding_answer' && recordLink(said.answered_finding.id, `${said.answered_finding.finding} ↑`, undefined, { ...tpProse, width: '100%', padding: '7px 0 2px', color: 'var(--text-secondary)' })}
        <TpEntryRow entry={said} findingAbove={said.kind === 'finding_answer'} amended={shown!.amended.has(entry.id)} kindLabel={kindLabel} onPress={() => setPressed(entry.id)} onOpenMemoryEntry={onOpenMemoryEntry} style={style} />
      </div>
      {shown!.amended.get(entry.id)?.map((id, i, { length }) => recordLink(id, `改めた決定${length > 1 ? ` ${i + 1} ` : ''}へ ↓`))}
      {entry.kind === 'decision' && entry.amends !== undefined && shown!.amended.has(entry.amends) && recordLink(entry.amends, '元の決定へ ↑')}
      {'objections' in entry && entry.objections.flatMap(({ id, comment, answers }) => answers.map((answer, i) => recordLink(answer,
        `${entry.objections.length > 1 ? `「${comment.length > 16 ? `${comment.slice(0, 16)}…` : comment}」` : '異議'}への答え${answers.length > 1 ? ` ${i + 1} ` : ''}へ ↓`, `${id}-${answer}`)))}
    </React.Fragment>;
  };
  const card = (entry: TpConversationEntry) =>
    entryRow(entry, true, entry.kind === 'fact' ? { padding: '2px 12px', marginBottom: 8 } : { ...tpMessageCard, ...(entry.kind !== 'completion' && { background: 'var(--surface-card)' }) });
  const boardRow = (text: string, id?: number) => <div data-row={id} style={{ ...tpProse, textAlign: 'center', fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', margin: '16px 0' }}>{text}</div>;

  const messageRow = (message: TpConversationMessage) => {
    switch (message.kind) {
      case 'findings':
      case 'finding_answers': {
        const answers = message.kind === 'finding_answers';
        return (
          <div data-testid={answers ? 'finding-answers' : 'findings'} style={{ ...tpMessageCard, background: 'var(--surface-card)', padding: '10px 12px 4px' }}>
            <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: answers ? 'var(--tide-4)' : 'var(--sun-4)' }}>{ENTRY_KIND_COPY[answers ? 'finding_answer' : 'finding']}</div>
            {message.groups.map(({ handling, entries }) => (
              <div key={handling}>
                <h3 style={{ ...tpSmallHeading, marginBottom: 0, ...(handling === 'repair' && { color: 'var(--sun-4)' }) }}>{HANDLING_COPY[handling]} {entries.length}</h3>
                {entries.map((entry, i) => (
                  <React.Fragment key={entry.id}>
                    {entry.id === shown!.line && entry.id !== TidepoolRules.messageIds(message)[0] && <TpUnreadLine />}
                    <div style={i > 0 ? { borderTop: '1px solid var(--border-hairline)' } : undefined}>{entryRow(entry, false, { padding: answers ? '0 0 7px' : '7px 0' })}</div>
                  </React.Fragment>
                ))}
              </div>
            ))}
          </div>
        );
      }
      case 'answer':
        return (
          <div data-row={message.id} style={{ display: 'flex', justifyContent: 'flex-end', margin: '4px 0 12px' }}>
            <div style={{ ...tpProse, maxWidth: '82%', background: 'var(--tide-4)', color: '#fff', borderRadius: 'var(--radius-md)', padding: '9px 13px' }}>
              <div style={{ fontSize: 'var(--text-xs)' }}>{ENTRY_KIND_COPY.answer}</div>
              {message.answers.join('\n')}
              {message.comment && <div style={{ fontSize: 'var(--text-sm)', marginTop: 4 }}>{message.comment}</div>}
            </div>
          </div>
        );
      case 'landing':
        return boardRow([LANDING_RESULT_COPY[message.result], message.pr_number !== undefined && `PR #${message.pr_number}`, tpEntryTime(message.created_at)].filter(Boolean).join(' · '), message.id);
      case 'cancelled':
        return boardRow([ENTRY_KIND_COPY.cancelled, taskTitle(message.task_id), message.reason, tpEntryTime(message.created_at)].filter(Boolean).join(' · '), message.id);
      case 'session_ended':
        return boardRow([`session が${ENTRY_KIND_COPY.session_ended}`, SESSION_CUT_COPY[message.by], message.reason, tpEntryTime(message.created_at)].filter(Boolean).join(' · '), message.id);
      default:
        return card(message);
    }
  };

  const blockRow = ({ key, first, session, fold, messages }: TpConversationBlock) => {
    const spoken = !first.kind || ENTRY_HAS_AUTHOR[first.kind];
    const human = TidepoolRules.writtenByHuman(first.actor_id);
    const lineBefore = (message: TpConversationMessage) => shown?.line !== undefined && TidepoolRules.messageIds(message)[0] === shown.line;
    return (
      <div key={key}>
        {messages[0] && lineBefore(messages[0]) && <TpUnreadLine />}
        {spoken && (
          <TpEntryAuthor entry={first} icon={icons[first.actor_id]} taskTitle={taskTitle(first.task_id)} session={session} style={{ margin: '20px 0 6px' }} />
        )}
        {/* 人間が書いたものは人間の側に寄せる(ADR 0552 帰結) */}
        <div style={spoken ? { [human ? 'marginLeft' : 'marginRight']: 24 } : undefined}>
          {fold && <TpSessionFold rootId={rootId} fold={fold} texts={shown!.conversation.texts} factRow={card} keepPlace={keepPlace} beginQuietly={beginQuietly} />}
          {messages.map((message, i) => (
            <React.Fragment key={TidepoolRules.messageIds(message)[0]}>
              {i > 0 && lineBefore(message) && <TpUnreadLine />}
              {messageRow(message)}
            </React.Fragment>
          ))}
        </div>
      </div>
    );
  };

  return ReactDOM.createPortal(
    <div ref={held} tabIndex={-1} role="dialog" aria-modal="true" aria-label="会話" data-testid="conversation"
      style={{ position: 'fixed', inset: 0, zIndex: 110, outline: 'none', background: 'var(--rock-2)', display: 'flex', justifyContent: 'center' }}>
      {/* 1枚が開いている間は、下の会話に focus も届かせない —— 送る間に会話ごと閉じられなくもなる。React 18 の型に inert は無い */}
      <div {...(pressedEntry && { inert: '' })} style={{ width: '100%', maxWidth: 440, minWidth: 0, display: 'flex', flexDirection: 'column', background: 'var(--surface-page)' }}>
        <header style={{ display: 'flex', alignItems: 'flex-start', gap: 4, padding: '10px 12px 10px 4px', borderBottom: '1px solid var(--border-hairline)' }}>
          <button onClick={onClose} aria-label="会話を閉じる" style={{ flexShrink: 0, width: 40, height: 40, background: 'none', border: 'none', color: 'var(--tide-4)', fontSize: 24, lineHeight: 1, cursor: 'pointer' }}>‹</button>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 'var(--text-sm)', lineHeight: 1.4, overflowWrap: 'anywhere', maxHeight: '2.8em', overflow: 'hidden' }}>{conversation?.title}</h1>
            {conversation && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginTop: 2 }}>
                {tpConversationState(conversation)}
              </div>
            )}
            {/* ADR 0552 決定1: 別の workspace に置かれた根は別の会話で、互いにリンクする */}
            {conversation?.origin && <button style={tpLinkButton} onClick={() => onOpenConversation(conversation.origin!.conversation_id)}>分解元: {conversation.origin.title}</button>}
            {conversation?.placed_roots.map((root) => <div key={root.id}><button style={tpLinkButton} onClick={() => onOpenConversation(root.id)}>別の workspace: {root.title}</button></div>)}
            {error && (
              <div style={{ marginTop: 6 }}>
                <TpRefusal text={error.text} />
                <Button variant="secondary" size="sm" onClick={() => load()}>再読み込み</Button>
              </div>
            )}
          </div>
        </header>
        <div ref={scroller} className="tp-scroll" data-testid="conversation-entries" style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
          <div style={{ padding: '4px 12px 48px', fontSize: 'var(--text-md)', lineHeight: 1.6 }}>
            {shown?.blocks.length === 0 && boardRow('発言なし')}
            {shown?.blocks.map(blockRow)}
          </div>
        </div>
        {(waiting > 0 || handOverRefusal) && (
          <footer style={{ padding: '10px 12px', borderTop: '1px solid var(--border-hairline)' }}>
            {handedElsewhere && <div style={{ ...tpSecondary, margin: '0 0 8px' }}>すでに修理へ渡しているところです</div>}
            {handOverRefusal && <div style={{ marginBottom: 8 }}><TpRefusal text={handOverRefusal} /></div>}
            <Button variant="primary" size="lg" full disabled={handingOver || waiting === 0} onClick={handOver}>{handingOver ? '修理へ渡しています' : `修理へ渡す(${waiting}件)`}</Button>
          </footer>
        )}
      </div>
      {pressedEntry && (
        <TpEntryPanel key={pressedEntry.id} entry={pressedEntry} texts={shown!.conversation.texts} amended={shown!.amended.has(pressedEntry.id)} draft={drafts[pressedEntry.id] ?? ''}
          onDraft={(text) => onDraft(pressedEntry.id, text)}
          onClose={() => setPressed(null)}
          onObjected={() => {
            onObjected(pressedEntry);
            setHandedElsewhere(false);
            setPressed(null);
            load();
          }} />
      )}
    </div>,
    document.body,
  );
}
