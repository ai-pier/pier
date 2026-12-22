import { Icon } from './Icon.tsx';
import type { QuickPromoteToastState } from './quick-promote-controller.ts';

export function QuickPromoteToast({
  toast,
  isEn,
  onOpenMatter,
  onUndo,
  onDismiss,
}: {
  toast: QuickPromoteToastState;
  isEn: boolean;
  onOpenMatter(matterId: string): void;
  onUndo(): void;
  onDismiss(): void;
}) {
  const message = isEn
    ? `Promoted to Matter Lead "${toast.matterTitle}"`
    : `已升格为事项主控「${toast.matterTitle}」`;

  return (
    <div
      key={toast.id}
      className="matter-quick-promote-toast"
      role="status"
      aria-live="polite"
      data-testid="matter-quick-promote-toast"
      data-matter-id={toast.matterId}
    >
      <span className="matter-quick-promote-toast-icon" aria-hidden="true">
        <Icon name="check" size={14} />
      </span>
      <p className="matter-quick-promote-toast-msg" data-testid="matter-quick-promote-toast-msg">
        {message}
      </p>
      <div className="matter-quick-promote-toast-actions">
        <button
          type="button"
          className="matter-quick-promote-toast-btn is-primary"
          data-testid="matter-quick-promote-open"
          disabled={toast.undoing}
          onClick={() => {
            onDismiss();
            onOpenMatter(toast.matterId);
          }}
        >
          {isEn ? 'Open Matter' : '打开事项'}
        </button>
        <button
          type="button"
          className="matter-quick-promote-toast-btn"
          data-testid="matter-quick-promote-undo"
          disabled={toast.undoing}
          onClick={onUndo}
        >
          {toast.undoing ? (isEn ? 'Undoing…' : '撤销中…') : isEn ? 'Undo' : '撤销'}
        </button>
        <button
          type="button"
          className="matter-quick-promote-toast-close"
          data-testid="matter-quick-promote-close"
          aria-label={isEn ? 'Dismiss' : '关闭'}
          title={isEn ? 'Dismiss' : '关闭'}
          disabled={toast.undoing}
          onClick={onDismiss}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
    </div>
  );
}
