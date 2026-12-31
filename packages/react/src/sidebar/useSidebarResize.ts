import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEventHandler,
  type PointerEventHandler,
} from 'react';

export const DEFAULT_SIDEBAR_WIDTH_STORAGE_KEY = 'ai-pier.sidebar.width.v1';
export const DEFAULT_SIDEBAR_WIDTH = 300;
export const DEFAULT_SIDEBAR_MIN_WIDTH = 240;
export const DEFAULT_SIDEBAR_MAX_WIDTH = 480;
export const DEFAULT_SIDEBAR_MIN_SIBLING_WIDTH = 420;
const DESKTOP_BREAKPOINT = 761;
const KEYBOARD_STEP = 24;

function readStoredWidth(key: string | false): number | undefined {
  if (!key || typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredWidth(key: string | false, width: number | undefined) {
  if (!key || typeof window === 'undefined') return;
  try {
    if (width === undefined) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, String(Math.round(width)));
  } catch {
    /* Ignore storage quota or private-mode restrictions. */
  }
}

function findLayoutContainer(el: HTMLElement | null): HTMLElement | null {
  let current = el?.parentElement ?? null;
  while (current && typeof window !== 'undefined') {
    if (window.getComputedStyle(current).display !== 'contents') {
      return current;
    }
    current = current.parentElement;
  }
  return current;
}

export function resolveSidebarMaxWidth(
  parentWidth: number,
  minWidth: number,
  maxWidth: number,
  minSiblingWidth: number,
): number {
  const safeMax = Math.max(minWidth, Math.round(maxWidth));
  if (!Number.isFinite(parentWidth) || parentWidth <= 0) {
    return safeMax;
  }
  return Math.max(
    minWidth,
    Math.min(safeMax, Math.floor(parentWidth * 0.45), Math.floor(parentWidth - minSiblingWidth)),
  );
}

export function clampSidebarWidth(
  desired: number,
  parentWidth: number,
  minWidth: number,
  maxWidth: number,
  minSiblingWidth: number,
): number {
  const dynamicMax = resolveSidebarMaxWidth(parentWidth, minWidth, maxWidth, minSiblingWidth);
  return Math.max(minWidth, Math.min(dynamicMax, Math.round(desired)));
}

export interface UseSidebarResizeOptions {
  enabled: boolean;
  storageKey?: string | false;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  minSiblingWidth?: number;
}

export function useSidebarResize({
  enabled,
  storageKey = DEFAULT_SIDEBAR_WIDTH_STORAGE_KEY,
  defaultWidth = DEFAULT_SIDEBAR_WIDTH,
  minWidth = DEFAULT_SIDEBAR_MIN_WIDTH,
  maxWidth = DEFAULT_SIDEBAR_MAX_WIDTH,
  minSiblingWidth = DEFAULT_SIDEBAR_MIN_SIBLING_WIDTH,
}: UseSidebarResizeOptions) {
  const asideRef = useRef<HTMLElement | null>(null);
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return window.matchMedia(`(min-width: ${DESKTOP_BREAKPOINT}px)`).matches;
  });
  const [parentWidth, setParentWidth] = useState(0);
  const [preferredWidth, setPreferredWidth] = useState<number | undefined>(() =>
    enabled ? readStoredWidth(storageKey) : undefined,
  );
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    currentWidth: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const mql = window.matchMedia(`(min-width: ${DESKTOP_BREAKPOINT}px)`);
    const update = () => setIsDesktop(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    setPreferredWidth(readStoredWidth(storageKey));
  }, [enabled, storageKey]);

  const active = enabled && isDesktop;

  // Clear any in-flight drag immediately when leaving desktop mode or disabling resize.
  useEffect(() => {
    if (active) return;
    if (dragRef.current) {
      dragRef.current = null;
      setResizing(false);
    }
  }, [active]);

  useLayoutEffect(() => {
    if (!active) return;
    const parent = findLayoutContainer(asideRef.current);
    if (!parent) return;
    const measure = () => setParentWidth(parent.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [active]);

  const dynamicMaxWidth = resolveSidebarMaxWidth(parentWidth, minWidth, maxWidth, minSiblingWidth);
  const effectiveWidth = active
    ? clampSidebarWidth(
        preferredWidth ?? defaultWidth,
        parentWidth,
        minWidth,
        maxWidth,
        minSiblingWidth,
      )
    : undefined;

  const handlePointerDown: PointerEventHandler<HTMLDivElement> = (event) => {
    if (!active || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const measured = Math.round(asideRef.current?.getBoundingClientRect().width ?? 0);
    const startWidth = measured > 0 ? measured : (effectiveWidth ?? defaultWidth);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      currentWidth: startWidth,
      moved: false,
    };
    setResizing(true);
  };

  const handlePointerMove: PointerEventHandler<HTMLDivElement> = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const delta = event.clientX - drag.startX;
    if (!drag.moved && Math.abs(delta) < 1) return;
    drag.moved = true;
    const next = clampSidebarWidth(
      drag.startWidth + delta,
      parentWidth,
      minWidth,
      maxWidth,
      minSiblingWidth,
    );
    drag.currentWidth = next;
    setPreferredWidth(next);
  };

  const finishResize: PointerEventHandler<HTMLDivElement> = (event) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const shouldPersist = drag.moved;
    const finalWidth = drag.currentWidth;
    dragRef.current = null;
    setResizing(false);
    if (shouldPersist) {
      writeStoredWidth(storageKey, finalWidth);
    }
  };

  const resetWidth = () => {
    if (!active) return;
    setPreferredWidth(undefined);
    writeStoredWidth(storageKey, undefined);
  };

  const handleKeyDown: KeyboardEventHandler<HTMLDivElement> = (event) => {
    if (!active) return;
    if (event.key === 'Home') {
      event.preventDefault();
      resetWidth();
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? KEYBOARD_STEP : -KEYBOARD_STEP;
    const measured = Math.round(asideRef.current?.getBoundingClientRect().width ?? 0);
    const base = measured > 0 ? measured : (effectiveWidth ?? defaultWidth);
    const next = clampSidebarWidth(base + delta, parentWidth, minWidth, maxWidth, minSiblingWidth);
    setPreferredWidth(next);
    writeStoredWidth(storageKey, next);
  };

  return {
    asideRef,
    active,
    resizing,
    effectiveWidth,
    minWidth,
    maxWidth: dynamicMaxWidth,
    shouldApplyWidth:
      active &&
      effectiveWidth !== undefined &&
      (preferredWidth !== undefined || effectiveWidth !== defaultWidth),
    handlePointerDown,
    handlePointerMove,
    finishResize,
    resetWidth,
    handleKeyDown,
  };
}
