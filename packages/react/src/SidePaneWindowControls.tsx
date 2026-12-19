/** Row 1 navigation and window controls for `SidePaneFrame`. */

function PaneIcon({
  path,
  size,
  strokeWidth,
}: {
  path: string;
  size: number;
  strokeWidth: string;
}) {
  return (
    <svg
      aria-hidden="true"
      width={String(size)}
      height={String(size)}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}

/** Drawer-mode "back to conversation" control rendered before the tab strip. */
export function SidePaneBackButton({ isEn, onClose }: { isEn: boolean; onClose: () => void }) {
  return (
    <button
      type="button"
      className="pier-sp-icon-btn pier-sp-back-btn"
      aria-label={isEn ? 'Back to conversation' : '返回对话'}
      title={isEn ? 'Back to conversation' : '返回对话'}
      data-testid="side-pane-back"
      onClick={onClose}
    >
      <PaneIcon size={15} strokeWidth="2" path="M15 18l-6-6 6-6" />
    </button>
  );
}

/** Maximize / restore (docked only) and close controls at the end of Row 1. */
export function SidePaneWindowControls({
  isEn,
  isDocked,
  maximized,
  onToggleMaximized,
  onClose,
}: {
  isEn: boolean;
  isDocked: boolean;
  maximized: boolean;
  onToggleMaximized: () => void;
  onClose: () => void;
}) {
  return (
    <div className="pier-sp-win-controls">
      {isDocked && (
        <button
          type="button"
          className="pier-sp-icon-btn"
          aria-label={
            maximized
              ? isEn
                ? 'Restore side pane'
                : '还原工作台尺寸'
              : isEn
                ? 'Maximize side pane'
                : '最大化工作台'
          }
          title={maximized ? (isEn ? 'Restore' : '还原') : isEn ? 'Maximize' : '最大化'}
          data-testid="side-pane-maximize"
          onClick={onToggleMaximized}
        >
          <PaneIcon
            size={14}
            strokeWidth="1.9"
            path={
              maximized
                ? 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7'
                : 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7'
            }
          />
        </button>
      )}
      <button
        type="button"
        className="pier-sp-icon-btn"
        aria-label={isEn ? 'Close side pane' : '收起工作台'}
        title={isEn ? 'Close' : '收起'}
        data-testid="side-pane-close"
        onClick={onClose}
      >
        <PaneIcon size={15} strokeWidth="2" path="M18 6 6 18M6 6l12 12" />
      </button>
    </div>
  );
}
