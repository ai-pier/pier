export const DEFAULT_THUMB_LOAD_TIMEOUT_MS = 25_000;
export const DEFAULT_FULL_LOAD_TIMEOUT_MS = 45_000;

export class ImageLoadTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Image load timed out after ${timeoutMs}ms`);
    this.name = 'ImageLoadTimeoutError';
  }
}

export function isElementNearViewport(element: HTMLElement, marginPx = 180): boolean {
  if (typeof window === 'undefined' || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  if (vw <= 0 || vh <= 0) return true;
  return (
    rect.bottom >= -marginPx &&
    rect.top <= vh + marginPx &&
    rect.right >= -marginPx &&
    rect.left <= vw + marginPx
  );
}

/**
 * Trigger `onVisible` immediately when `element` is missing, IntersectionObserver is unavailable,
 * or `element` is already intersecting/near the viewport; otherwise observe visibility and layout
 * restoration (`IntersectionObserver` + zero-size `ResizeObserver` guard) so images never stall
 * permanently after `<Activity>` hide/show, virtualized jumps, or late layout settlement.
 */
export function observeImageVisibility(
  element: HTMLElement | null,
  onVisible: () => void,
  marginPx = 180,
): () => void {
  let triggered = false;
  let io: IntersectionObserver | undefined;
  let ro: ResizeObserver | undefined;

  const cleanup = () => {
    io?.disconnect();
    io = undefined;
    ro?.disconnect();
    ro = undefined;
  };

  const fire = () => {
    if (triggered) return;
    triggered = true;
    cleanup();
    onVisible();
  };

  if (
    !element ||
    typeof window === 'undefined' ||
    typeof IntersectionObserver === 'undefined' ||
    isElementNearViewport(element, marginPx)
  ) {
    fire();
    return cleanup;
  }

  io = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting || entry.intersectionRatio > 0)) {
        fire();
      }
    },
    { rootMargin: `${marginPx}px`, threshold: 0 },
  );
  io.observe(element);

  const initialRect = element.getBoundingClientRect();
  if (initialRect.width <= 0 && initialRect.height <= 0 && typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => {
      if (isElementNearViewport(element, marginPx)) {
        fire();
      }
    });
    ro.observe(element);
  }

  return cleanup;
}

export interface TimedAbortHandle {
  readonly signal: AbortSignal;
  didTimeout(): boolean;
  dispose(): void;
}

/** Link a parent cancellation signal and a bounded deadline into one AbortController. */
export function createTimedAbortController(
  parentSignal: AbortSignal,
  timeoutMs: number,
): TimedAbortHandle {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal.reason);
  };
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const clampedMs = Math.max(100, Math.trunc(timeoutMs));
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort(new ImageLoadTimeoutError(clampedMs));
  }, clampedMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * Decode an object URL via an off-DOM `Image` while respecting `signal` so an abort
 * or timeout never leaves a dangling decode promise or leaked image handle.
 */
export function decodeObjectUrlWithAbort(url: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const decoded = new Image();
    let settled = false;

    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error !== undefined) {
        decoded.src = '';
        reject(error);
      } else {
        resolve();
      }
    };

    const onAbort = () => {
      finish(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    decoded.src = url;
    decoded.decode().then(
      () => finish(),
      (err: unknown) => finish(err),
    );
  });
}
