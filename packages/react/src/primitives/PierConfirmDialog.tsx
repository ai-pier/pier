import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { PierTheme } from './shared.ts';

export interface PierConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  tone?: 'default' | 'warning' | 'danger';
  busy?: boolean;
  theme?: PierTheme;
  testId?: string;
  onConfirm(): void;
  onCancel(): void;
}

export function PierConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  tone = 'default',
  busy = false,
  theme,
  testId = 'pier-confirm-dialog',
  onConfirm,
  onCancel,
}: PierConfirmDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!busy) onCancel();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = [cancelRef.current, confirmRef.current].filter(
          (node): node is HTMLButtonElement => Boolean(node && !node.disabled),
        );
        if (focusables.length < 2) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [open, busy, onCancel]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="pier-confirm-backdrop"
      role="presentation"
      data-pier-select-root=""
      data-pier-ui=""
      data-pier-theme={theme}
      data-pier-floating-overlay="modal"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <section
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className={`pier-confirm-card is-${tone}`}
        data-testid={testId}
      >
        <div className="pier-confirm-handle" aria-hidden="true" />
        <div>
          <h2 id={titleId} className="pier-confirm-title">
            {title}
          </h2>
          <p id={descriptionId} className="pier-confirm-desc">
            {description}
          </p>
        </div>
        <div className="pier-confirm-actions">
          <button
            ref={cancelRef}
            type="button"
            className="pier-confirm-btn is-cancel"
            data-testid={`${testId}-cancel`}
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={`pier-confirm-btn is-confirm is-${tone}`}
            data-testid={`${testId}-confirm`}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
