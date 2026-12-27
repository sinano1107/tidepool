// TODO queue — ordering + manual intervention live here, plus "your tasks" (human list)

// 行が持つ契約は QueueItem が受け取る形 + この画面が読む並びのフラグ —— コンポーネント
// 側は正本から引き、写しを書かない。集合ごとのサーバ型の移送は issue #352 が持つ。
type QueueScreenTask = NonNullable<import('../design-system/components/board/QueueItem').QueueItemProps['task']> & {
  id: string;
  /** 行の見出し —— 常にある。 */
  title: string;
  /** 子が open なので枠が飛ばす行(行の位置は保たれる)。 */
  blocked?: boolean;
  skipped?: boolean;
  /** skipped の後に出す理由 —— 塞ぐ根の種類(ADR 0413 決定3・4)か、待っている相手(ADR 0528 決定8)。 */
  skipReason?: string;
  /** held の行の待っているもの —— 理由のある held(issue の版の承認 question)だけがキューに載る。 */
  heldReason?: string;
  frontInserted?: boolean;
  flash?: boolean;
};
interface QueueScreenDrag {
  id: string;
  index: number;
  projected: number;
  startY: number;
  /** 引く行の高さ + gap —— 他の行が空けるずれ。 */
  shift: number;
  /** 押した時点の各行の上端と高さ(tasks の順)。skipped の行は2段以上で高さが違うので、行き先は行数でなく位置で決める。 */
  rects: { top: number; height: number }[];
}
interface TpQueueListProps {
  tasks: QueueScreenTask[];
  /** 省略時は並べ替え不能(triage のプレビューがこの形で使う)。 */
  onReorder?: (next: QueueScreenTask[], id: string) => void;
  onFront?: (id: string) => void;
  headId?: string | null;
}

// Reorderable queue list — pointer-driven drag & drop with tidal FLIP animations.
// Reused by QueueScreen and the triage queue-check step.
function TpQueueList({ tasks, onReorder, onFront, headId }: TpQueueListProps) {
  const gap = 6;
  const { QueueItem } = window.TidepoolDesignSystem_8a0ead;
  const itemEls = React.useRef(new Map<string, HTMLDivElement>());
  const lastTops = React.useRef(new Map<string, number>());
  const skipFlip = React.useRef(false);
  const drag = React.useRef<QueueScreenDrag | null>(null);
  const [draggingId, setDraggingId] = React.useState<string | null>(null);
  const orderKey = tasks.map((t) => t.id).join('|');
  const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const setRef = (id: string) => (el: HTMLDivElement | null) => { if (el) itemEls.current.set(id, el); else itemEls.current.delete(id); };
  const clearStyles = (el: HTMLElement) => { el.style.transition = ''; el.style.transform = ''; el.style.zIndex = ''; el.style.filter = ''; el.style.pointerEvents = ''; };

  // FLIP on order change — animates move-to-front, front-inserts, drag commits.
  React.useLayoutEffect(() => {
    const tops = new Map<string, number>();
    tasks.forEach((t) => {
      const el = itemEls.current.get(t.id);
      if (el) tops.set(t.id, el.getBoundingClientRect().top);
    });
    if (skipFlip.current) {
      // visuals already match final order (drag transforms) — clear silently
      itemEls.current.forEach(clearStyles);
      skipFlip.current = false;
    } else if (!reduced()) {
      tasks.forEach((t) => {
        const el = itemEls.current.get(t.id);
        const last = lastTops.current.get(t.id);
        const top = tops.get(t.id);
        if (!el || last === undefined || top === undefined) return;
        const dy = last - top;
        if (Math.abs(dy) < 1) return;
        el.style.transition = 'none';
        el.style.transform = `translateY(${dy}px)`;
        el.getBoundingClientRect();
        el.style.transition = 'transform 420ms var(--ease-tidal)';
        el.style.transform = '';
        el.addEventListener('transitionend', () => clearStyles(el), { once: true });
      });
    }
    lastTops.current = tops;
  }, [orderKey]);

  const applyShifts = (d: QueueScreenDrag) => {
    tasks.forEach((t, j) => {
      if (j === d.index) return;
      const el = itemEls.current.get(t.id);
      if (!el) return;
      const off = j > d.index && j <= d.projected ? -d.shift : j < d.index && j >= d.projected ? d.shift : 0;
      el.style.transition = 'transform 260ms var(--ease-tidal)';
      el.style.transform = off ? `translateY(${off}px)` : '';
    });
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>, index: number, id: string) => {
    if (!onReorder || (e.target as Element).closest('button') || e.button > 0 || drag.current) return;
    const el = itemEls.current.get(id);
    if (!el) return;
    e.preventDefault();
    const rects = tasks.map((t) => {
      const r = itemEls.current.get(t.id)!.getBoundingClientRect();
      return { top: r.top, height: r.height };
    });
    const d = { id, index, projected: index, startY: e.clientY, shift: rects[index]!.height + gap, rects };
    drag.current = d;
    setDraggingId(id);
    el.style.zIndex = '5';
    el.style.transition = 'none';
    el.style.filter = 'drop-shadow(0 6px 14px rgba(23,33,30,0.22))';
    // rows sliding under the cursor mid-drag must not take hover
    itemEls.current.forEach((other, oid) => { if (oid !== id) other.style.pointerEvents = 'none'; });

    const onMove = (ev: PointerEvent) => {
      const dy = ev.clientY - d.startY;
      el.style.transform = `translateY(${dy}px) scale(1.02)`;
      // 引く行の進む側の縁が越えた行の中点の数だけ動く(等しい高さなら、従来の半行で1つ動く閾値と同じ)
      const self = d.rects[d.index]!;
      const mid = (r: { top: number; height: number }) => r.top + r.height / 2;
      const p = dy >= 0
        ? d.index + d.rects.filter((r, j) => j > d.index && mid(r) < self.top + self.height + dy).length
        : d.index - d.rects.filter((r, j) => j < d.index && mid(r) > self.top + dy).length;
      if (p !== d.projected) { d.projected = p; applyShifts(d); }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      // 落ちる位置の行が空けた場所へ —— 下へは、その行の下端に引く行の下端を揃える
      const self = d.rects[d.index]!;
      const target = d.rects[d.projected]!;
      const settle = d.projected > d.index ? target.top + target.height - self.height - self.top : target.top - self.top;
      el.style.transition = 'transform 300ms var(--ease-tidal), filter 300ms var(--ease-tidal)';
      el.style.transform = settle ? `translateY(${settle}px)` : '';
      el.style.filter = '';
      setTimeout(() => {
        drag.current = null;
        setDraggingId(null);
        if (d.projected === d.index) {
          itemEls.current.forEach(clearStyles);
        } else {
          const next = tasks.slice();
          // d.index は tasks の実在位置なので splice は必ず1件返す
          const moved = next.splice(d.index, 1)[0]!;
          next.splice(d.projected, 0, moved);
          skipFlip.current = true;
          onReorder(next, d.id);
        }
      }, reduced() ? 0 : 310);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap }}>
      {tasks.map((t, i) => (
        <div
          key={t.id}
          ref={setRef(t.id)}
          onPointerDown={(e) => onPointerDown(e, i, t.id)}
          title={t.blocked ? 'blocked — the slot skips this row until its children finish' : undefined}
          style={{
            touchAction: onReorder ? 'none' : undefined,
            cursor: onReorder ? (draggingId === t.id ? 'grabbing' : 'grab') : undefined,
            userSelect: 'none', position: 'relative',
            // derived-blocked rows hold their queue position (the slot skips
            // them until the children finish) — hiding them would let the
            // displayed order lie about where a drop actually lands
            opacity: t.blocked ? 0.55 : undefined,
          }}
        >
          {/* only the head row's button is "run now" (an immediate-poll trigger, issue #82 follow-up)
             — every other row's button is pure reordering, color-coded distinctly so the two never look alike.
             isHead is an id match against the true queue head, not a position computation: the triage
             preview renders this same list without a headId, and a position match would crown its first row. */}
          <QueueItem position={i + 1} task={t} skipped={t.skipped} skipReason={t.skipReason} heldReason={t.heldReason} frontInserted={t.frontInserted} flash={t.flash} isHead={t.id === headId} draggable={!!onReorder} onFront={onFront ? () => onFront(t.id) : undefined} />
        </div>
      ))}
    </div>
  );
}

interface QueueScreenProps {
  data: {
    /** 色も行も meta もサーバが導いた答えをそのまま描く(ADR 0068 決定1)。 */
    slot: AppSlot;
    /** 最後の poll の失敗の meta(本文 · いつ)。行の文言は固定。 */
    pollFailureMeta?: string;
    /** 最後の issue 展開の一時的失敗の meta(本文 · task · いつ)。行の文言は固定。 */
    issueExpansionFailureMeta?: string;
    queue: QueueScreenTask[];
    humanTasks: Array<{ id: string; title: string; blocking: string | null; waiting?: string }>;
    providerUsage?: import('../src/wire-contract').ProviderUsage[];
    running: boolean;
  };
  paused: boolean;
  onTogglePause: () => void;
  /** Provider → 窓ごとに独立 —— null は未武装、キーが無い窓(fable など)は対象外。 */
  spendDown: import('../src/wire-contract').WireContract['GET /api/pause']['spendDown'];
  onSpendDown: (provider: string, window: string, armed: boolean) => void;
  onFront: (id: string) => void;
  onDoneHuman: (id: string) => void;
  onReorder: (next: QueueScreenTask[], id: string) => void;
}

/** 停止ではないが pickup を待たせている失敗の1行(後始末の行と同じ「行 + いつ」の形)。 */
function FailureRow({ label, line, meta }: { label: string; line: string; meta: string }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 14 }}>
      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--coral-4)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{label}</span>
      <span style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-sm)', color: 'var(--text-body)' }}>{line}</span>
      <span style={{ flexBasis: '100%', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{meta}</span>
    </div>
  );
}

// biome-ignore lint/correctness/noUnusedVariables: rendered by webui/app.tsx — one concatenated bundle
function QueueScreen({ data, paused, onTogglePause, spendDown, onSpendDown, onFront, onDoneHuman, onReorder }: QueueScreenProps) {
  const { Card, Button, IdChip } = window.TidepoolDesignSystem_8a0ead;
  // 行の中身はサーバが導いた slot をそのまま描く。盤面全体の停止は行に降りない ——
  // 面が1回言う(ADR 0068 決定7)。Pause は行を作り直さない — 停止の並び順はサーバの
  // 列挙が持ち(ADR 0068 決定1)、この画面はその答えをそのまま描く。`paused` がここに
  // 残るのは pause ボタン・波線・文字色といった pause の操作面のためである。
  const slot = data.slot;
  const providerUsage = data.providerUsage ?? [];
  // 観測の無い Provider でも arm 済みの窓は描く —— 次の窓に結んだ arm は失効しないので、
  // 見えないと人間が取り消せないまま残る(ADR 0260 決定3・5)
  const shownProviders = [...new Set([
    ...providerUsage.map((usage) => usage.provider),
    ...Object.keys(spendDown).filter((provider) => Object.values(spendDown[provider] ?? {}).some(Boolean)),
  ])];
  // the true queue head, by id — not a rendered-position computation, so a
  // sliced view (Triage's previewQueue) never mislabels it (issue #82 follow-up)
  const headId = data.queue[0]?.id ?? null;
  // arm がどの窓に当たっているか: 結んだ窓の reset か、次に開く窓か(ADR 0260 決定3)
  const spendDownText = (spend: { resetsAt: string | null }) => spend.resetsAt
    ? `spend-down · until ${new Date(spend.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : 'spend-down · armed for next window';
  const spendDownButton = (provider: string, window: string, spend: { resetsAt: string | null } | null | undefined, armLabel: string) => (
    <Button variant="secondary" size="sm" aria-label={`${spend ? 'cancel spend-down' : armLabel} ${provider} ${window}`} onClick={() => onSpendDown(provider, window, !spend)}>
      {spend ? 'cancel' : armLabel}
    </Button>
  );
  React.useEffect(() => { lucide.createIcons(); });
  return (
    <div style={{ padding: '20px 16px' }}>
      <h1 style={{ fontSize: 'var(--text-xl)', margin: '0 0 2px' }}>Queue</h1>
      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 16px' }}>FIFO · new roots append · children follow their parent · reorder never resets · concurrency=1</p>

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 10, minHeight: 30 }}>
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: slot.color, textTransform: 'uppercase', letterSpacing: '0.08em' }}>slot</span>
        {slot.taskId && (
          <IdChip id={slot.taskId} />
        )}
        <span style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-sm)', color: !paused && !data.running ? 'var(--text-muted)' : 'var(--text-body)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{slot.line}</span>
        <button onClick={onTogglePause} aria-pressed={paused}
          aria-label={paused ? 'resume pickup' : 'pause pickup'}
          title={paused ? 'resume pickup — fires an immediate poll' : 'pause pickup — running task finishes, nothing new starts'}
          style={{
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
            width: 28, height: 28,
            color: paused ? '#fff' : 'var(--tide-4)',
            background: paused ? 'var(--tide-4)' : 'var(--surface-card)',
            border: 'none', borderRadius: 'var(--radius-full)', padding: 0,
            boxShadow: paused ? 'var(--shadow-primary)' : 'var(--shadow-card)', cursor: 'pointer',
            transition: 'background 120ms var(--ease-tidal), color 120ms var(--ease-tidal)',
          }}>
          <span key={paused ? 'play' : 'pause'} style={{ display: 'inline-flex', width: 13, height: 13 }}>
            <i data-lucide={paused ? 'play' : 'pause'} style={{ width: 13, height: 13 }}></i>
          </span>
        </button>
        {/* meta always drops to its own row (issue #396) — placed after the
           button in DOM order so row 1 is slot/IdChip/line/button and only
           meta (flexBasis 100%) wraps to row 2; before the button it would
           itself fill row 2, pushing the button into a stray row 3. Guarded
           because an empty meta (a running task with no assignee) would still
           claim the row and its gap, pushing the waterline down for nothing */}
        {slot.meta && <span style={{ flexBasis: '100%', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{slot.meta}</span>}
      </div>
      {/* waterline — dashed while paused: the tide level holds, nothing flows */}
      <div style={{
        height: 2, borderRadius: 1, marginBottom: 14,
        background: paused
          ? 'repeating-linear-gradient(90deg, var(--rock-3) 0 8px, transparent 8px 14px)'
          : slot.color,
      }}></div>
      {data.pollFailureMeta && <FailureRow label="poll" line="last poll failed · the next poll retries" meta={data.pollFailureMeta} />}
      {data.issueExpansionFailureMeta && (
        <FailureRow label="issues" line="last issue read failed · tasks that read GitHub sit out until one succeeds" meta={data.issueExpansionFailureMeta} />
      )}

      {shownProviders.length > 0 && (
        <Card data-testid="provider-usage" style={{ padding: '10px 12px', marginBottom: 14 }}>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>
            provider usage
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {shownProviders.map((provider) => {
              const usage = providerUsage.find((candidate) => candidate.provider === provider);
              return (
              <div key={provider} data-testid={`provider-usage-${provider}`}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-body)' }}>{provider}</span>
                  {usage && <span style={{ fontSize: 'var(--text-xs)', color: usage.status === 'observed' ? 'var(--tide-5)' : 'var(--coral-4)' }}>{usage.status}</span>}
                  {usage?.plan && <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{usage.plan}</span>}
                  {usage?.observedAt && <span style={{ marginLeft: 'auto', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>observed {new Date(usage.observedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
                </div>
                {usage?.reason && <div style={{ marginTop: 3, fontSize: 'var(--text-xs)', color: 'var(--coral-4)' }}>{usage.reason}</div>}
                {usage?.windows.map((window) => {
                  // Spend-down (ADR 0143 / 0260): 入口は既知の組の窓の行と、下の idle の行だけ —— キーの集合はサーバが返す
                  const spend = spendDown[provider]?.[window.window];
                  return (
                    <div key={`${window.window}:${window.model ?? ''}`} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: window.throttled ? 'var(--coral-4)' : spend ? 'var(--text-body)' : 'var(--text-muted)' }}>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        {window.window}{window.model ? ` · ${window.model}` : ''} · {window.usedPercent ?? '?'}% · {spend
                          ? spendDownText(spend)
                          : `offset ${window.offset}pt · ${window.throttled ? `paced${window.resumesAt ? ` until ${new Date(window.resumesAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}` : 'on pace'}`}
                      </span>
                      {spend !== undefined && spendDownButton(provider, window.window, spend, 'spend down')}
                    </div>
                  );
                })}
                {/* Idle の窓(観測に現れない既知の組)にも次に開く窓への入口を置く(ADR 0260 決定3)。観測済みでない
                   Provider には arm 済みの窓の行(取り消し)だけを足し、arm の入口は足さない */}
                {Object.entries(spendDown[provider] ?? {})
                  .filter(([name, spend]) => (usage?.status === 'observed' || spend) && !usage?.windows.some((window) => window.window === name))
                  .map(([name, spend]) => (
                    <div key={name} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: spend ? 'var(--text-body)' : 'var(--text-muted)' }}>
                      <span style={{ flex: 1, minWidth: 0 }}>{name} · {spend ? spendDownText(spend) : 'idle'}</span>
                      {spendDownButton(provider, name, spend, 'spend down next window')}
                    </div>
                  ))}
              </div>
              );
            })}
          </div>
        </Card>
      )}

      <div style={{ marginBottom: 28 }}>
        <TpQueueList tasks={data.queue} onReorder={onReorder} onFront={onFront} headId={headId} />
      </div>

      <h2 style={{ fontSize: 'var(--text-lg)', margin: '0 0 2px' }}>Your tasks</h2>
      <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', margin: '0 0 12px' }}>outside the queue — you have your own scheduler</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {data.humanTasks.length === 0 && <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', margin: 0 }}>none.</p>}
        {data.humanTasks.map((t) => (
          <Card key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px' }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{t.id}</span>
            <span style={{ flex: 1, fontSize: 'var(--text-sm)', fontWeight: 500, color: 'var(--text-heading)' }}>
              {t.title}
              {t.waiting && <span style={{ display: 'block', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', fontWeight: 400, color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{t.waiting}</span>}
            </span>
            {t.blocking && <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--sun-4)' }}>blocks {t.blocking}</span>}
            <Button variant="secondary" size="sm" onClick={() => onDoneHuman(t.id)} aria-label={`done ${t.id}`}>Done</Button>
          </Card>
        ))}
      </div>
    </div>
  );
}
