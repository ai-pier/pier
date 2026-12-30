import { useEffect, useRef, type ReactNode } from 'react';

export interface BriefingMenuProps {
  open: boolean;
  onClose(): void;
  align?: 'left' | 'right';
  testId?: string;
  children: ReactNode;
}

/**
 * Lightweight anchored popover menu for overflow (`···`) and inline pickers.
 * Handles click-outside and Escape dismissal without native HTML select elements.
 */
export function BriefingMenu({
  open,
  onClose,
  align = 'right',
  testId,
  children,
}: BriefingMenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const node = ref.current;
      if (!node) return;
      const anchor = node.parentElement;
      if (anchor && anchor.contains(event.target as Node)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div ref={ref} role="menu" className={`pier-briefing-popover is-${align}`} data-testid={testId}>
      {children}
    </div>
  );
}
