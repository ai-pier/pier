const SKELETON_ROWS = [
  { title: '64%', meta: '42%' },
  { title: '74%', meta: '48%' },
  { title: '56%', meta: '36%' },
] as const;

const COMPACT_ROWS = [
  { title: '62%', meta: '40%' },
  { title: '52%', meta: '34%' },
] as const;

export function MatterSessionsLoading({
  isEn,
  compact = false,
}: {
  isEn: boolean;
  compact?: boolean;
}) {
  const label = isEn ? 'Loading sessions…' : '正在加载会话…';
  const rows = compact ? COMPACT_ROWS : SKELETON_ROWS;
  return (
    <div
      className={'matter-sessions-loading' + (compact ? ' is-compact' : '')}
      data-testid="matter-sessions-loading"
      role="status"
      aria-busy="true"
      aria-live="polite"
    >
      <span className="matter-sessions-loading-label">{label}</span>
      <div className="matter-sessions-loading-rows" aria-hidden="true">
        {rows.map((row, idx) => (
          <div className="matter-sessions-loading-row" key={idx}>
            <span
              className="matter-sessions-loading-bar matter-sessions-loading-title"
              style={{ width: row.title }}
            />
            <span
              className="matter-sessions-loading-bar matter-sessions-loading-meta"
              style={{ width: row.meta }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
