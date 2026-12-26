// PROTOTYPE (#5184) — 使い捨て。問い: queue の使用量の行と settings の「自分の分を残す」をどう見せるか。
// 3案を ?variant=A|B|C で切り替える。値は作り物で、盤面には触らない。
const DS = window.TidepoolDesignSystem_8a0ead;
const { Card, Button, Input, Select, FieldRow } = DS;
const H = 3600e3;
const T = (d, hm) => Date.parse(`2026-12-${d}T${hm}:00Z`); // 壁時計として扱う
const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
const when = (t, now) => (t - now > 20 * H ? ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][new Date(t).getUTCDay()] + ' ' : '') + hhmm(t);
const QS = 23, QE = 7;
const inQuiet = (now) => { const h = new Date(now).getUTCHours(); return h >= QS || h < QE; };
const wakeOf = (now) => { const d = new Date(now); const h = d.getUTCHours(); d.setUTCHours(QE, 0, 0, 0); return +d + (h >= QS ? 24 * H : 0); };
const nextQuiet = (now) => { const d = new Date(now); d.setUTCHours(QS, 0, 0, 0); return +d; };

const W = (window, hours, used, resetsAt) => ({ window, len: hours * H, used, resetsAt });
const SCENES = {
  day:    { name: '昼 12:17・week が遅れている', now: T(25, '12:17'),
    anthropic: [W('session', 5, 52, T(25, '15:30')), W('week', 168, 9, T(31, '13:00')), W('fable', 168, 0, T(31, '13:00'))],
    openai: [W('primary', 5, 18, T(25, '16:35')), W('secondary', 168, 25, T(29, '09:28'))] },
  night:  { name: '夜 02:00・起きる前に終わる session', now: T(26, '02:00'),
    anthropic: [W('session', 5, 72, T(26, '04:00')), W('week', 168, 10, T(31, '13:00')), W('fable', 168, 0, T(31, '13:00'))],
    openai: [W('primary', 5, 30, T(26, '05:10')), W('secondary', 168, 27, T(29, '09:28'))] },
  dawn:   { name: '明け方 05:30・朝をまたぐ session', now: T(26, '05:30'),
    anthropic: [W('session', 5, 31, T(26, '10:00')), W('week', 168, 12, T(31, '13:00')), W('fable', 168, 1, T(31, '13:00'))],
    openai: [W('primary', 5, 12, T(26, '10:10')), W('secondary', 168, 29, T(29, '09:28'))] },
  full:   { name: '昼 14:00・session が 100%', now: T(26, '14:00'),
    anthropic: [W('session', 5, 100, T(26, '16:20')), W('week', 168, 18, T(31, '13:00')), W('fable', 168, 1, T(31, '13:00'))],
    openai: [W('primary', 5, 22, T(26, '16:35')), W('secondary', 168, 52, T(29, '09:28'))] },
  idle:   { name: 'idle と観測不能', now: T(26, '09:00'),
    anthropic: [{ window: 'session', idle: true }, W('week', 168, 14, T(31, '13:00')), W('fable', 168, 1, T(31, '13:00'))],
    openai: null },
};
const HAS_KEEP = { 'anthropic:session': 1, 'openai:primary': 1 };

function evaluate(w, now, offset, keep, spend) {
  if (w.idle) return { word: spend ? 'spend-down · next window' : 'idle', tone: spend ? 'free' : 'mute' };
  const start = w.resetsAt - w.len;
  const line = (t) => Math.max(0, Math.min(100, (t - start) / w.len * 100)) - offset;
  const until = when(w.resetsAt, now);
  if (w.used >= 100) return { limit: 100, word: `full until ${until}`, tone: 'stop' };
  if (spend) return { limit: 100, word: `spend-down until ${until}`, tone: 'free' };
  if (keep === 'never') return { limit: 100, word: 'free to 100%', tone: 'free' };
  const wake = wakeOf(now);
  const ahead = keep === 'awake' && inQuiet(now);
  const limit = ahead ? (w.resetsAt <= wake ? 100 : line(wake)) : line(now);
  if (w.used > limit) {
    let resume = Math.min(w.resetsAt, start + (w.used + offset) / 100 * w.len);
    if (keep === 'awake' && !inQuiet(now) && nextQuiet(now) < resume) resume = nextQuiet(now);
    return { limit, word: `waits until ${when(resume, now)}`, tone: 'stop' };
  }
  if (ahead) return { limit, word: limit >= 100 ? 'free to 100%' : `free to ${Math.round(limit)}% until ${hhmm(wake)}`, tone: 'free' };
  return { limit, word: 'on pace', tone: 'mute' };
}
const TONE = { stop: 'var(--coral-4)', free: 'var(--tide-5)', mute: 'var(--text-muted)' };
const mono = { fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' };
const small = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--text-muted)', lineHeight: 1.5 };
const label = { fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.08em' };
const rowBtn = { all: 'unset', boxSizing: 'border-box', width: '100%', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, minHeight: 36 };

function SpendAction({ r, s }) {
  if (r.w.window === 'fable') return <p style={small}>follows week.</p>;
  if (r.keep === 'never') return <p style={small}>already free to 100% — spend-down would change nothing.</p>;
  const what = r.w.idle ? 'the next window' : when(r.w.resetsAt, s.now);
  return <React.Fragment>
    <p style={{ ...small, flex: 1 }}>{r.spend ? 'pace line off. back on its own at the reset.'
      : `go past the pace line, up to 100%. ends ${r.w.idle ? 'with the next window' : what}.`}</p>
    <Button variant="secondary" size="sm" style={{ flexShrink: 0, whiteSpace: 'nowrap' }} onClick={() => s.toggleSpend(r.id)}>{r.spend ? 'cancel spend-down' : 'spend down'}</Button>
  </React.Fragment>;
}
const Detail = ({ r, s }) => <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '2px 0 10px' }}><SpendAction r={r} s={s} /></div>;

// A: 文字だけの1行。押すと下に開く
function QueueA({ s }) {
  return <Card padding="10px 12px"><div style={{ ...label, marginBottom: 6 }}>provider usage</div>
    {s.providers.map((p) => <div key={p.name} style={{ marginTop: 8 }}>
      <div style={{ ...mono, color: 'var(--text-body)' }}>{p.name}{!p.rows && <span style={{ color: TONE.stop }}> · can't read usage</span>}</div>
      {p.rows?.map((r) => <div key={r.id}>
        <button style={{ ...rowBtn, ...mono }} aria-expanded={s.open === r.id} onClick={() => s.setOpen(s.open === r.id ? null : r.id)}>
          <span style={{ width: 78 }}>{r.w.window}</span><span style={{ width: 42, textAlign: 'right' }}>{r.w.idle ? '—' : `${r.w.used}%`}</span>
          <span style={{ flex: 1, color: TONE[r.e.tone] }}>{r.e.word}</span><span style={{ color: 'var(--rock-3)' }}>{s.open === r.id ? '▾' : '▸'}</span>
        </button>{s.open === r.id && <Detail r={r} s={s} />}</div>)}
    </div>)}</Card>;
}
// B: 目盛りつきの棒。塗りが使用率、縦線が今使ってよい上限
function QueueB({ s }) {
  return <Card padding="12px"><div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
    {s.providers.map((p) => <div key={p.name}><div style={label}>{p.name}{!p.rows && <span style={{ color: TONE.stop, textTransform: 'none' }}> · can't read usage</span>}</div>
      {p.rows?.map((r) => { const stop = r.e.tone === 'stop'; return <div key={r.id}>
        <button style={{ ...rowBtn, display: 'block', padding: '7px 0' }} aria-expanded={s.open === r.id} onClick={() => s.setOpen(s.open === r.id ? null : r.id)}>
          <div style={{ ...mono, display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}><span>{r.w.window} {r.w.idle ? '' : `${r.w.used}%`}</span><span style={{ color: TONE[r.e.tone] }}>{r.e.word}</span></div>
          <div style={{ position: 'relative', height: 6, borderRadius: 3, background: 'var(--rock-2)' }}>
            {!r.w.idle && <div style={{ position: 'absolute', inset: 0, right: 'auto', width: `${r.w.used}%`, borderRadius: 3, background: stop ? 'var(--coral-4)' : 'var(--tide-4)' }} />}
            {!r.w.idle && r.e.limit < 100 && <div style={{ position: 'absolute', top: -3, height: 12, width: 2, left: `${Math.max(0, r.e.limit)}%`, background: 'var(--text-body)' }} />}
          </div></button>{s.open === r.id && <Detail r={r} s={s} />}</div>; })}
    </div>)}</div></Card>;
}
// C: Provider ごとに1文。いま効いている窓だけを言い、窓の一覧は開いた時だけ
function QueueC({ s }) {
  return <Card padding="4px 12px">{s.providers.map((p, i) => {
    const rows = p.rows?.filter((r) => r.w.window !== 'fable');
    const lead = rows?.find((r) => r.e.tone === 'stop') ?? rows?.find((r) => r.e.tone === 'free') ?? rows?.[0];
    const text = !p.rows ? "stopped · can't read usage" : lead.e.tone === 'stop' ? `stopped · ${lead.w.window} ${lead.e.word}` : lead.e.tone === 'free' ? `running · ${lead.w.window} ${lead.e.word}` : 'running · on pace';
    const tone = !p.rows ? 'stop' : lead.e.tone; const open = s.open?.startsWith(p.name);
    return <div key={p.name} style={{ borderTop: i ? '1px solid var(--rock-2)' : 0 }}>
      <button style={{ ...rowBtn, minHeight: 44 }} aria-expanded={!!open} onClick={() => p.rows && s.setOpen(open ? null : p.name)}>
        <span style={{ width: 8, height: 8, borderRadius: 4, background: TONE[tone === 'mute' ? 'free' : tone] }} />
        <span style={{ fontSize: 'var(--text-sm)', width: 74 }}>{p.name}</span><span style={{ flex: 1, fontSize: 'var(--text-xs)', color: TONE[tone] }}>{text}</span><span style={{ color: 'var(--rock-3)' }}>{open ? '▾' : '▸'}</span></button>
      {open && p.rows.map((r) => <div key={r.id} style={{ padding: '6px 0 6px 16px' }}>
        <div style={{ ...mono, display: 'flex', gap: 8 }}><span style={{ flex: 1 }}>{r.w.window} {r.w.idle ? '' : `${r.w.used}%`}</span><span style={{ color: TONE[r.e.tone] }}>{r.e.word}</span></div>
        <Detail r={r} s={s} /></div>)}</div>; })}</Card>;
}
const KEEP = { always: 'the board never spends your share.', awake: `the board works ahead in quiet hours (${QS}:00–0${QE}:00). your share is there when you wake up.`, never: 'the board may use the whole window, so your own sessions can stop until it resets. the longer window still holds its pace.' };
const Seg = ({ v, set }) => <div role="radiogroup" style={{ display: 'flex', border: '1px solid var(--rock-3)', borderRadius: 8, overflow: 'hidden' }}>{Object.keys(KEEP).map((k) => <button key={k} role="radio" aria-checked={v === k} onClick={() => set(k)} style={{ all: 'unset', cursor: 'pointer', flex: 1, textAlign: 'center', padding: '9px 0', ...mono, background: v === k ? 'var(--tide-5)' : 'transparent', color: v === k ? '#fff' : 'var(--text-body)' }}>{k}</button>)}</div>;
const SHORT = [['anthropic', 'session'], ['openai', 'primary']];
const OFFSETS = ['anthropic:session', 'anthropic:week', 'anthropic:fable', 'openai:primary', 'openai:secondary'];
const Offsets = ({ s, keys }) => <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>{keys.map((k) => <Input key={k} mono label={k.replace(':', ' · ')} value={String(s.offsets[k])} onChange={(e) => s.setOffset(k, e.target.value)} />)}</div>;
// A: 切り替えボタン。選んだ値の説明だけ出す
const SettingsA = ({ s }) => <Card style={{ display: 'flex', flexDirection: 'column', gap: 14 }}><span style={label}>pace</span>
  {SHORT.map(([p, w]) => { const id = `${p}:${w}`; return <div key={id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 'var(--text-sm)' }}>keep my share of {p} {w}</span><Seg v={s.keep[id]} set={(v) => s.setKeep(id, v)} /><p style={small}>{KEEP[s.keep[id]]}</p></div>; })}
  <span style={{ fontSize: 'var(--text-sm)' }}>my share, in points</span><Offsets s={s} keys={OFFSETS} /></Card>;
// B: 3つの説明を並べて読んで選ぶ
const SettingsB = ({ s }) => <Card style={{ display: 'flex', flexDirection: 'column', gap: 16 }}><span style={label}>pace</span>
  {SHORT.map(([p, w]) => { const id = `${p}:${w}`; return <div key={id}><div style={{ fontSize: 'var(--text-sm)', marginBottom: 4 }}>keep my share of {p} {w}</div>{Object.entries(KEEP).map(([k, d]) => <label key={k} style={{ display: 'flex', gap: 10, padding: '7px 0', cursor: 'pointer' }}><input type="radio" name={id} checked={s.keep[id] === k} onChange={() => s.setKeep(id, k)} style={{ accentColor: 'var(--tide-5)' }} /><span><span style={mono}>{k}</span><p style={small}>{d}</p></span></label>)}</div>; })}
  <Offsets s={s} keys={OFFSETS} /></Card>;
// C: 窓ごとに1行、pt と keep を横に並べる
const SettingsC = ({ s }) => <Card style={{ display: 'flex', flexDirection: 'column', gap: 10 }}><span style={label}>pace</span>
  {OFFSETS.map((id) => <div key={id} style={{ display: 'grid', gridTemplateColumns: '1.2fr 0.7fr 1fr', gap: 8, alignItems: 'center' }}><span style={mono}>{id.replace(':', ' ')}</span><Input mono value={String(s.offsets[id])} onChange={(e) => s.setOffset(id, e.target.value)} />
    {HAS_KEEP[id] ? <Select value={s.keep[id]} options={Object.keys(KEEP)} onChange={(e) => s.setKeep(id, e.target.value)} /> : <span style={{ ...small, textAlign: 'center' }}>always</span>}</div>)}
  <p style={small}>points kept for you, and when to keep them. awake: {KEEP.awake} never: {KEEP.never}</p></Card>;

const VARIANTS = { B: ['採用: 棒グラフ', QueueB, SettingsA], A: ['文字だけの行', QueueA, SettingsA], C: ['Provider ごとに1文', QueueC, SettingsC] };
function App() {
  const q = new URLSearchParams(location.search);
  const [v, setV] = React.useState(VARIANTS[q.get('variant')] ? q.get('variant') : 'B');
  const [scene, setSceneRaw] = React.useState(SCENES[q.get('scene')] ? q.get('scene') : 'dawn');
  const [open, setOpen] = React.useState(null);
  const [spend, setSpend] = React.useState({});
  const [keep, setKeepRaw] = React.useState({ 'anthropic:session': 'awake', 'openai:primary': 'always' });
  const [offsets, setOffsets] = React.useState({ 'anthropic:session': 0, 'anthropic:week': 0, 'anthropic:fable': 10, 'openai:primary': 10, 'openai:secondary': 0 });
  const go = (d) => { const k = Object.keys(VARIANTS); pick(k[(k.indexOf(v) + d + k.length) % k.length]); };
  const pick = (n) => { setV(n); setOpen(null); try { const u = new URL(location); u.searchParams.set('variant', n); history.replaceState(null, '', u); } catch {} };
  React.useEffect(() => { const f = (e) => { if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName)) return; if (e.key === 'ArrowLeft') go(-1); if (e.key === 'ArrowRight') go(1); }; addEventListener('keydown', f); return () => removeEventListener('keydown', f); });
  const sc = SCENES[scene];
  const providers = ['anthropic', 'openai'].map((name) => ({ name, rows: sc[name]?.map((w) => { const id = `${name}:${w.window}`; const k = HAS_KEEP[id] ? keep[id] : 'always'; const sp = !!spend[w.window === 'fable' ? 'anthropic:week' : id]; return { id, w, keep: k, spend: sp, e: evaluate(w, sc.now, Number(offsets[id]) || 0, k, sp) }; }) }));
  const s = { now: sc.now, providers, open, setOpen, keep, offsets, setKeep: (id, x) => { setKeepRaw({ ...keep, [id]: x }); if (x === 'never') setSpend({ ...spend, [id]: false }); }, setOffset: (id, x) => setOffsets({ ...offsets, [id]: x }), toggleSpend: (id) => setSpend({ ...spend, [id]: !spend[id] }) };
  const [name, Q, S] = VARIANTS[v];
  return <div style={{ maxWidth: 440, margin: '0 auto', padding: '16px 16px 130px' }}>
    <div style={{ ...small, marginBottom: 6 }}>試作 · 値は作り物 · 今は {hhmm(sc.now)}</div>
    <select aria-label="場面" value={scene} onChange={(e) => { setSceneRaw(e.target.value); setOpen(null); setSpend({}); }} style={{ width: '100%', padding: 9, marginBottom: 18, fontSize: 16 }}>{Object.entries(SCENES).map(([k, x]) => <option key={k} value={k}>{x.name}</option>)}</select>
    <h2 style={{ fontSize: 'var(--text-md)', margin: '0 0 8px' }}>queue</h2><Q s={s} />
    <h2 style={{ fontSize: 'var(--text-md)', margin: '26px 0 8px' }}>settings</h2><S s={s} />
    <div style={{ position: 'fixed', bottom: 16, left: '50%', transform: 'translateX(-50%)', background: '#111', color: '#fff', borderRadius: 999, display: 'flex', alignItems: 'center', boxShadow: '0 4px 16px rgba(0,0,0,.35)', fontSize: 14, whiteSpace: 'nowrap' }}>
      <button aria-label="前の案" onClick={() => go(-1)} style={{ all: 'unset', cursor: 'pointer', padding: '13px 18px' }}>←</button><span>{v}({name})</span><button aria-label="次の案" onClick={() => go(1)} style={{ all: 'unset', cursor: 'pointer', padding: '13px 18px' }}>→</button></div>
  </div>;
}
ReactDOM.createRoot ? ReactDOM.createRoot(document.getElementById('root')).render(<App />) : ReactDOM.render(<App />, document.getElementById('root'));
