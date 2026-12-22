import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

export interface LongPressHandlers {
  onPointerDown(event: ReactPointerEvent<HTMLElement>): void;
  onPointerMove(event: ReactPointerEvent<HTMLElement>): void;
  onPointerUp(): void;
  onPointerCancel(): void;
}

export interface UseLongPressOptions {
  enabled: boolean;
  delayMs?: number;
  moveThresholdPx?: number;
  onLongPress(): void;
}

const INTERACTIVE_SELECTOR = 'a, button, input, textarea, select, summary, [role="button"]';

function hasActiveTextSelection(): boolean {
  if (typeof window === 'undefined') return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return selection.toString().trim().length > 0;
}

/**
 * Gesture-safe long-press hook for message containers.
 * Cancels immediately on movement > 10px, scroll, pointer release/cancel,
 * or native text selection (`selectionchange`) so scrolling and text selection
 * are never disrupted.
 */
export function useLongPress({
  enabled,
  delayMs = 450,
  moveThresholdPx = 10,
  onLongPress,
}: UseLongPressOptions): LongPressHandlers | undefined {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const originRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const callbackRef = useRef(onLongPress);
  callbackRef.current = onLongPress;

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    originRef.current = null;
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
  }, []);

  useEffect(() => cancel, [cancel]);

  useEffect(() => {
    if (!enabled) cancel();
  }, [enabled, cancel]);

  if (!enabled) return undefined;

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    // Only engage touch/pen long-press (desktop uses hover / focus-within action bar).
    if (event.pointerType === 'mouse' || !event.isPrimary) return;
    if (event.target instanceof Element && event.target.closest(INTERACTIVE_SELECTOR)) return;
    if (hasActiveTextSelection()) return;

    cancel();
    originRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };

    const onScroll = () => cancel();
    const onSelectionChange = () => {
      if (hasActiveTextSelection()) cancel();
    };

    window.addEventListener('scroll', onScroll, true);
    document.addEventListener('selectionchange', onSelectionChange);
    cleanupRef.current = () => {
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('selectionchange', onSelectionChange);
    };

    timerRef.current = setTimeout(() => {
      const blockedBySelection = hasActiveTextSelection();
      cancel();
      if (!blockedBySelection) callbackRef.current();
    }, delayMs);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const origin = originRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > moveThresholdPx) {
      cancel();
    }
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: cancel,
    onPointerCancel: cancel,
  };
}
