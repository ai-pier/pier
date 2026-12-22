import { useEffect, useMemo, useRef, type PointerEvent as ReactPointerEvent } from 'react';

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

export interface LongPressPointerInput {
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;
  clientX: number;
  clientY: number;
  isInteractiveTarget?: boolean;
}

export interface LongPressControllerOptions {
  delayMs?: number;
  moveThresholdPx?: number;
  onLongPress(): void;
  hasTextSelection?: () => boolean;
  attachExternalListeners?: (cancel: () => void) => () => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface LongPressController {
  pointerDown(input: LongPressPointerInput): void;
  pointerMove(input: Pick<LongPressPointerInput, 'pointerId' | 'clientX' | 'clientY'>): void;
  pointerUp(): void;
  pointerCancel(): void;
  cancel(): void;
  isPending(): boolean;
}

export const INTERACTIVE_SELECTOR = 'a, button, input, textarea, select, summary, [role="button"]';

export function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR));
}

function defaultHasTextSelection(): boolean {
  if (typeof window === 'undefined') return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return selection.toString().trim().length > 0;
}

function defaultAttachExternalListeners(
  cancel: () => void,
  hasTextSelection: () => boolean,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }
  const onScroll = () => cancel();
  const onSelectionChange = () => {
    if (hasTextSelection()) cancel();
  };
  window.addEventListener('scroll', onScroll, true);
  document.addEventListener('selectionchange', onSelectionChange);
  return () => {
    window.removeEventListener('scroll', onScroll, true);
    document.removeEventListener('selectionchange', onSelectionChange);
  };
}

/**
 * Pure gesture-safe long-press state machine.
 * Cancels immediately on multi-touch (second finger / non-primary pointerdown),
 * movement > 10px, scroll, pointer release/cancel, or non-empty text selection.
 */
export function createLongPressController({
  delayMs = 450,
  moveThresholdPx = 10,
  onLongPress,
  hasTextSelection = defaultHasTextSelection,
  attachExternalListeners,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
}: LongPressControllerOptions): LongPressController {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let origin: { x: number; y: number; pointerId: number } | null = null;
  let cleanupExternal: (() => void) | null = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    origin = null;
    if (cleanupExternal) {
      cleanupExternal();
      cleanupExternal = null;
    }
  };

  const pointerDown = (input: LongPressPointerInput) => {
    // Any non-primary pointer or second concurrent finger cancels an active long-press immediately.
    if (!input.isPrimary || (origin !== null && origin.pointerId !== input.pointerId)) {
      cancel();
      return;
    }
    // Only engage touch/pen long-press (desktop uses hover / focus-within action bar).
    if (input.pointerType === 'mouse') return;
    if (input.isInteractiveTarget) return;
    if (hasTextSelection()) return;

    cancel();
    origin = { x: input.clientX, y: input.clientY, pointerId: input.pointerId };
    cleanupExternal = attachExternalListeners
      ? attachExternalListeners(cancel)
      : defaultAttachExternalListeners(cancel, hasTextSelection);

    timer = setTimer(() => {
      const blockedBySelection = hasTextSelection();
      cancel();
      if (!blockedBySelection) onLongPress();
    }, delayMs);
  };

  const pointerMove = (input: Pick<LongPressPointerInput, 'pointerId' | 'clientX' | 'clientY'>) => {
    if (!origin || origin.pointerId !== input.pointerId) return;
    if (Math.hypot(input.clientX - origin.x, input.clientY - origin.y) > moveThresholdPx) {
      cancel();
    }
  };

  return {
    pointerDown,
    pointerMove,
    pointerUp: cancel,
    pointerCancel: cancel,
    cancel,
    isPending: () => timer !== null,
  };
}

/**
 * React hook wrapper over `createLongPressController`.
 */
export function useLongPress({
  enabled,
  delayMs = 450,
  moveThresholdPx = 10,
  onLongPress,
}: UseLongPressOptions): LongPressHandlers | undefined {
  const callbackRef = useRef(onLongPress);
  callbackRef.current = onLongPress;

  const controller = useMemo(
    () =>
      createLongPressController({
        delayMs,
        moveThresholdPx,
        onLongPress: () => callbackRef.current(),
      }),
    [delayMs, moveThresholdPx],
  );

  useEffect(() => () => controller.cancel(), [controller]);

  useEffect(() => {
    if (!enabled) controller.cancel();
  }, [enabled, controller]);

  if (!enabled) return undefined;

  return {
    onPointerDown: (event) =>
      controller.pointerDown({
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        isPrimary: event.isPrimary,
        clientX: event.clientX,
        clientY: event.clientY,
        isInteractiveTarget: isInteractiveTarget(event.target),
      }),
    onPointerMove: (event) =>
      controller.pointerMove({
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
      }),
    onPointerUp: () => controller.pointerUp(),
    onPointerCancel: () => controller.pointerCancel(),
  };
}
