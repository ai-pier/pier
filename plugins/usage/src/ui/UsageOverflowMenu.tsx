import { useEffect, useId, useRef, useState } from 'react';
import { MoreIcon } from './icons.tsx';

export interface OverflowMenuItem {
  testid: string;
  label: string;
  disabled?: boolean;
  pending?: boolean;
  onSelect(): void;
}

/**
 * Compact "more" menu for secondary dashboard actions (rescan, exports).
 * Closes on outside interaction and Escape; roving keyboard focus stays simple
 * and deterministic for both mouse and touch.
 */
export function UsageOverflowMenu({
  items,
  label,
  triggerTestid = 'usage-more-menu-btn',
}: {
  items: readonly OverflowMenuItem[];
  label: string;
  triggerTestid?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className="pu-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="pier-usage-icon-btn pu-menu-trigger"
        data-testid={triggerTestid}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreIcon size={18} />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          className="pu-menu-pop"
          data-testid="usage-more-menu"
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const buttons = [
                ...(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ??
                  []),
              ];
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === 'ArrowDown'
                  ? (index + 1) % buttons.length
                  : (index - 1 + buttons.length) % buttons.length;
              buttons[next]?.focus();
            }
          }}
        >
          {items.map((item) => (
            <button
              key={item.testid}
              type="button"
              role="menuitem"
              className="pu-menu-item"
              data-testid={item.testid}
              disabled={item.disabled || item.pending}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
