import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';

export interface RailMoreViewsMenuState {
  open: boolean;
  setOpen(next: boolean | ((prev: boolean) => boolean)): void;
  style: CSSProperties | undefined;
  buttonRef: RefObject<HTMLButtonElement | null>;
  menuRef: RefObject<HTMLDivElement | null>;
}

/** Open state, dismissal and anchoring for the rail "More views" popover. */
export function useRailMoreViewsMenu(secondaryCount: number): RailMoreViewsMenuState {
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties | undefined>(undefined);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!secondaryCount && open) setOpen(false);
  }, [secondaryCount, open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onResize = () => setOpen(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !buttonRef.current || typeof window === 'undefined') return;
    const rect = buttonRef.current.getBoundingClientRect();
    if (window.innerWidth <= 760) {
      setStyle({ top: `${Math.round(rect.bottom + 6)}px`, right: '8px' });
    } else {
      const bottom = Math.max(12, window.innerHeight - rect.bottom);
      setStyle({ left: `${Math.round(rect.right + 8)}px`, bottom: `${Math.round(bottom)}px` });
    }
  }, [open]);

  return { open, setOpen, style, buttonRef, menuRef };
}
