import { useEffect, type ReactNode } from 'react';

export interface MobileSheetProps {
  open: boolean;
  onClose: () => void;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  children: ReactNode;
}

export function MobileSheet({ open, onClose, pushOverlayLayer, children }: MobileSheetProps) {
  useEffect(() => {
    if (!open || !pushOverlayLayer) return;
    return pushOverlayLayer(onClose);
  }, [open, onClose, pushOverlayLayer]);

  if (!open) return null;

  return (
    <div
      className="pier-cap-sheet-backdrop"
      data-testid="captain-mobile-sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pier-cap-bottom-sheet"
        role="dialog"
        aria-modal="true"
        data-testid="captain-mobile-sheet"
      >
        <div
          className="pier-cap-sheet-handle-wrap"
          onClick={onClose}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') onClose();
          }}
        >
          <span className="pier-cap-sheet-handle" />
        </div>
        {children}
      </div>
    </div>
  );
}
