export function LogEntry({ entry = {}, onObject, onOpenMemoryEntry, objectionLabels = {}, style, children }) {
  const { kind = 'decision', objection, bundledObjection, cause, causeEntries = [], causeEvidence, memoryEntries = [] } = entry;
  const clickable = !!onObject;
  const causeText = cause === 'uncertain' ? 'cause: not yet determined (uncertain)' : cause ? `cause: ${cause}` : null;
  // memory の帰責は名指された entry へ、記憶の書き込みの行は触った entry へのリンクを添える
  // リンクの間は実際の空白で置く(折り返し位置になる)—— #id は番号の途中で割れない
  const entryLinks = (ids) => ids.map((id) => (
    <React.Fragment key={id}>{' '}<a href={`#memory-entry-${id}`} onClick={(e) => { e.preventDefault(); onOpenMemoryEntry?.(id); }}
      style={{ color: 'var(--tide-4)' }}>{`#${id}`}</a></React.Fragment>
  ));
  // 判定の根拠(ADR 0213 決定4)は異議コメントの下の、帯の幅いっぱいの独立した行に置く(issue #1113)
  const causeNote = causeText && (
    <span style={{ color: 'var(--text-muted)' }}><span>{causeText}</span>{entryLinks(causeEntries)}{causeEvidence && ` — ${causeEvidence}`}</span>
  );
  const band = { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6, padding: '6px 10px', borderRadius: 'var(--radius-xs)', fontSize: 'var(--text-xs)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };
  // 注記の帯は Object 押下面の外に置く(issue #1090)—— role="button" の子孫に
  // interactive な要素を入れない。帯は本文と同じ左端に揃い、行の内容幅いっぱいに置く(issue #1683)。
  return (
    <div
      className="tp-log-entry"
      data-clickable={clickable ? '' : undefined}
      style={{
        padding: '10px 12px',
        background: kind === 'completion' ? 'var(--grass-1)' : undefined,
        borderBottom: '1px solid var(--border-hairline)',
        ...style,
      }}
    >
      <div
        onClick={clickable ? onObject : undefined}
        role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined}
        onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onObject(); } } : undefined}
        style={{ minWidth: 0 }}
      >
        {children}
      </div>
      {memoryEntries.length > 0 && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          <span>entries:</span>{entryLinks(memoryEntries)}
        </div>
      )}
      {(objection || bundledObjection) && (
        <div>
          {objection && (
            <div style={{ ...band, background: 'var(--coral-1)', color: 'var(--coral-4)' }}>
              <span>{objectionLabels.pending ?? 'objection'}: {objection}</span>
              {causeNote}
            </div>
          )}
          {bundledObjection && (
            <div style={{ ...band, background: 'var(--surface-recessed)', color: 'var(--text-muted)' }}>
              <span>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', textTransform: 'uppercase', letterSpacing: '0.06em', marginRight: 6 }}>{objectionLabels.bundled ?? 'bundled'}</span>
                {bundledObjection}
              </span>
              {!objection && causeNote}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
