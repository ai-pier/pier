import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import type { PierLocale, PierTheme } from './primitives/shared.ts';

export type PierSheetSnap = 'auto' | 'full';

export interface PierSheetProps {
  /** Controlled visibility. The host owns this state (and any history entry). */
  open: boolean;
  /** Requested visibility change from Esc, the backdrop or the close button. */
  onOpenChange: (open: boolean) => void;
  /** Visible heading; also the accessible name of the dialog. */
  title?: string;
  /** `auto` sizes to content (capped below the viewport), `full` fills the viewport. */
  snap?: PierSheetSnap;
  className?: string;
  testId?: string;
  theme?: PierTheme;
  locale?: PierLocale;
  /** Accessible name used when no `title` is provided. */
  ariaLabel?: string;
  children: ReactNode;
}

/**
 * Bottom sheet built on the native modal `<dialog>`: the top layer, inert
 * background and focus containment come from the platform, focus returns to
 * the opener on close. The sheet never touches `window.history`; hosts that
 * map sheets to navigation entries do so in their own navigation stack and
 * drive `open` from it.
 */
export function PierSheet({
  open,
  onOpenChange,
  title,
  snap = 'auto',
  className,
  testId,
  theme,
  locale = 'zh',
  ariaLabel,
  children,
}: PierSheetProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressStartedOnBackdrop = useRef(false);
  const openRef = useRef(open);
  const onOpenChangeRef = useRef(onOpenChange);
  const titleId = useId();
  const isEn = locale === 'en';

  useLayoutEffect(() => {
    openRef.current = open;
    onOpenChangeRef.current = onOpenChange;
  }, [open, onOpenChange]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  // The platform may close a modal dialog without a cancelable `cancel` event
  // (e.g. repeated Esc without user activation). Report it so `open` stays
  // the single source of truth instead of silently diverging from the DOM.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onClose = () => {
      if (openRef.current) onOpenChangeRef.current(false);
    };
    dialog.addEventListener('close', onClose);
    return () => dialog.removeEventListener('close', onClose);
  }, []);

  const requestClose = () => onOpenChange(false);
  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    // Keep the dialog controlled: the host decides whether `open` flips.
    event.preventDefault();
    requestClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className={'pier-sheet' + (className ? ' ' + className : '')}
      data-pier-ui=""
      data-pier-theme={theme}
      data-snap={snap}
      data-testid={testId}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : ariaLabel}
      onCancel={onCancel}
      onPointerDown={(event) => {
        pressStartedOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        // The panel fills the dialog box, so only backdrop hits target the
        // dialog itself. Require the press to start there too, so a drag that
        // begins inside the sheet and ends outside never dismisses it.
        const onBackdrop = event.target === event.currentTarget && pressStartedOnBackdrop.current;
        pressStartedOnBackdrop.current = false;
        if (onBackdrop) requestClose();
      }}
    >
      <div className="pier-sheet-panel">
        <div className="pier-sheet-handle" aria-hidden="true" data-testid="pier-sheet-handle" />
        <header className="pier-sheet-header">
          {title && (
            <h2 id={titleId} className="pier-sheet-title">
              {title}
            </h2>
          )}
          <button
            type="button"
            className="pier-sheet-close"
            aria-label={isEn ? 'Close' : '关闭'}
            data-testid="pier-sheet-close"
            onClick={requestClose}
          >
            <svg
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </header>
        <div className="pier-sheet-body">{children}</div>
      </div>
    </dialog>
  );
}
