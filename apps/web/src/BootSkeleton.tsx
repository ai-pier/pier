const SKELETON_ROWS = [
  { title: '66%', meta: '44%' },
  { title: '78%', meta: '52%' },
  { title: '58%', meta: '38%' },
  { title: '72%', meta: '48%' },
  { title: '62%', meta: '42%' },
  { title: '70%', meta: '46%' },
] as const;

/**
 * React-side continuation of the inline HTML App Shell skeleton in `index.html`.
 * Shares the exact `.pier-boot-*` classes and geometry so the handoff from raw
 * HTML -> React mount -> auth/role settlement -> real Workspace stays seamless.
 */
export function BootSkeleton({ label = '正在加载工作台…' }: { label?: string }) {
  return (
    <div
      className="pier-boot-shell"
      data-testid="boot-skeleton"
      role="status"
      aria-busy="true"
      aria-label={label}
    >
      <div className="pier-boot-nav" aria-hidden="true">
        <span className="pier-boot-shimmer pier-boot-logo" />
        <span className="pier-boot-shimmer pier-boot-nav-dot" />
        <span className="pier-boot-shimmer pier-boot-nav-dot" />
        <span className="pier-boot-shimmer pier-boot-nav-dot" />
      </div>
      <div className="pier-boot-sidebar" aria-hidden="true">
        <div className="pier-boot-head">
          <span className="pier-boot-shimmer pier-boot-search" />
          <div className="pier-boot-pills">
            <span className="pier-boot-shimmer pier-boot-pill" style={{ width: 54 }} />
            <span className="pier-boot-shimmer pier-boot-pill" style={{ width: 68 }} />
            <span className="pier-boot-shimmer pier-boot-pill" style={{ width: 56 }} />
          </div>
        </div>
        <div className="pier-boot-list">
          {SKELETON_ROWS.map((row, idx) => (
            <div className="pier-boot-row" key={idx}>
              <div className="pier-boot-row-top">
                <span className="pier-boot-shimmer pier-boot-row-icon" />
                <span
                  className="pier-boot-shimmer pier-boot-row-title"
                  style={{ maxWidth: row.title }}
                />
                <span className="pier-boot-shimmer pier-boot-row-time" />
              </div>
              <span className="pier-boot-shimmer pier-boot-row-meta" style={{ width: row.meta }} />
            </div>
          ))}
        </div>
      </div>
      <div className="pier-boot-main" aria-hidden="true">
        <div className="pier-boot-topbar">
          <span className="pier-boot-shimmer" style={{ width: 180, height: 15 }} />
        </div>
        <div className="pier-boot-canvas">
          <span
            className="pier-boot-shimmer"
            style={{ width: '42%', height: 34, borderRadius: 12, alignSelf: 'flex-end' }}
          />
          <span className="pier-boot-shimmer" style={{ width: '76%', height: 14 }} />
          <span className="pier-boot-shimmer" style={{ width: '64%', height: 14 }} />
          <span className="pier-boot-shimmer" style={{ width: '52%', height: 14 }} />
        </div>
      </div>
      <div className="pier-boot-tabbar" aria-hidden="true">
        <span className="pier-boot-shimmer pier-boot-tab" />
        <span className="pier-boot-shimmer pier-boot-tab" />
        <span className="pier-boot-shimmer pier-boot-tab" />
        <span className="pier-boot-shimmer pier-boot-tab" />
      </div>
    </div>
  );
}
