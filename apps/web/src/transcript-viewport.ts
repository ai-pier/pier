export const AUTO_LOAD_TOP_THRESHOLD_PX = 240;
export const NEAR_TRANSCRIPT_END_PX = 32;
export const SCROLLABLE_VIEWPORT_MIN_OVERFLOW_PX = 48;
const WHEEL_EDGE_COOLDOWN_MS = 400;

export interface TranscriptAnchor {
  element?: HTMLElement;
  id?: string;
  offset: number;
  scrollHeight: number;
  scrollTop: number;
}

export interface TranscriptAutoLoadContext {
  hasEarlier: boolean;
  loading: boolean;
  hasError: boolean;
  hasMessages: boolean;
  thresholdPx?: number;
}

export interface TranscriptAutoLoadSyncContext {
  loading: boolean;
  hasError: boolean;
  hasMessages: boolean;
  contentPrepended?: boolean;
}

export interface TranscriptAutoLoadScrollResult {
  follow: boolean;
  scrollable: boolean;
  shouldLoad: boolean;
}

export function nearTranscriptEnd(viewport: HTMLElement) {
  return (
    viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < NEAR_TRANSCRIPT_END_PX
  );
}

export function isTranscriptScrollable(viewport: HTMLElement) {
  return viewport.scrollHeight - viewport.clientHeight > SCROLLABLE_VIEWPORT_MIN_OVERFLOW_PX;
}

/** Keep the first visible message at the same offset when the transcript changes. */
export function visibleAnchor(viewport: HTMLElement): TranscriptAnchor | undefined {
  const edge = viewport.getBoundingClientRect().top;
  let anchor: { element: HTMLElement; id: string; offset: number } | undefined;
  for (const element of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = element.getBoundingClientRect();
    if (!rect.height || rect.bottom <= edge) continue;
    const current = { element, id: element.dataset.messageId!, offset: rect.top - edge };
    if (rect.top > edge) {
      const picked = anchor ?? current;
      return {
        ...picked,
        scrollHeight: viewport.scrollHeight,
        scrollTop: viewport.scrollTop,
      };
    }
    // Open work contains nested steps. Keep the innermost visible entry in place.
    anchor = current;
  }
  if (anchor) {
    return {
      ...anchor,
      scrollHeight: viewport.scrollHeight,
      scrollTop: viewport.scrollTop,
    };
  }
  if (viewport.scrollHeight > 0) {
    return {
      offset: 0,
      scrollHeight: viewport.scrollHeight,
      scrollTop: viewport.scrollTop,
    };
  }
  return undefined;
}

/**
 * Restores the transcript scroll position after DOM or size updates.
 * Returns true when viewport.scrollTop was adjusted programmatically.
 */
export function restoreTranscriptPosition(
  viewport: HTMLElement,
  follow: boolean,
  anchor: TranscriptAnchor | undefined,
): boolean {
  const before = viewport.scrollTop;
  if (follow) {
    const target = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    if (Math.abs(target - before) >= 0.5) {
      viewport.scrollTop = viewport.scrollHeight;
      return viewport.scrollTop !== before;
    }
    return false;
  }
  if (!anchor) return false;
  let current: HTMLElement | null = null;
  if (anchor.element && viewport.contains(anchor.element)) {
    current = anchor.element;
  } else if (anchor.id) {
    current = viewport.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.id)}"]`);
  }
  if (current) {
    const top = current.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const delta = top - anchor.offset;
    if (Math.abs(delta) >= 0.5) {
      viewport.scrollTop = before + delta;
      return viewport.scrollTop !== before;
    }
    return false;
  }
  const heightDelta = viewport.scrollHeight - anchor.scrollHeight;
  if (Math.abs(heightDelta) >= 0.5) {
    viewport.scrollTop = Math.max(0, anchor.scrollTop + heightDelta);
    return viewport.scrollTop !== before;
  }
  return false;
}

/**
 * Coordinates scroll anchoring, initial-bottom protection, upward auto-load
 * single-flight locking, post-load settle frames, and error circuit-breaking.
 */
export function createTranscriptAutoLoadGuard() {
  let follow = true;
  let anchor: TranscriptAnchor | undefined;
  let initialPositioned = false;
  let lastScrollTop: number | undefined;
  let awaitingStart = false;
  let settling = false;
  let prevLoading = false;
  let prevHasError = false;
  let errorPaused = false;
  let lastSettledAt = 0;
  let settleRaf = 0;
  let awaitingRaf1 = 0;
  let awaitingRaf2 = 0;

  function cancelFrames() {
    if (settleRaf) {
      cancelAnimationFrame(settleRaf);
      settleRaf = 0;
    }
    if (awaitingRaf1) {
      cancelAnimationFrame(awaitingRaf1);
      awaitingRaf1 = 0;
    }
    if (awaitingRaf2) {
      cancelAnimationFrame(awaitingRaf2);
      awaitingRaf2 = 0;
    }
  }

  function clearAwaitingStart() {
    awaitingStart = false;
    if (awaitingRaf1) {
      cancelAnimationFrame(awaitingRaf1);
      awaitingRaf1 = 0;
    }
    if (awaitingRaf2) {
      cancelAnimationFrame(awaitingRaf2);
      awaitingRaf2 = 0;
    }
  }

  function armAwaitingStart() {
    clearAwaitingStart();
    awaitingStart = true;
    awaitingRaf1 = requestAnimationFrame(() => {
      awaitingRaf1 = 0;
      awaitingRaf2 = requestAnimationFrame(() => {
        awaitingRaf2 = 0;
        awaitingStart = false;
      });
    });
  }

  function scheduleSettle(viewport: HTMLElement | null) {
    if (settleRaf) cancelAnimationFrame(settleRaf);
    settling = true;
    settleRaf = requestAnimationFrame(() => {
      settleRaf = 0;
      settling = false;
      lastSettledAt = performance.now();
      if (viewport) {
        lastScrollTop = viewport.scrollTop;
      }
    });
  }

  function reset() {
    cancelFrames();
    follow = true;
    anchor = undefined;
    initialPositioned = false;
    lastScrollTop = undefined;
    awaitingStart = false;
    settling = false;
    prevLoading = false;
    prevHasError = false;
    errorPaused = false;
    lastSettledAt = 0;
  }

  function syncLayout(viewport: HTMLElement | null, ctx: TranscriptAutoLoadSyncContext): boolean {
    if (ctx.loading) {
      clearAwaitingStart();
      errorPaused = false;
    } else if (prevLoading && !ctx.loading) {
      clearAwaitingStart();
      if (ctx.hasError) errorPaused = true;
      scheduleSettle(viewport);
    } else if (!prevHasError && ctx.hasError) {
      clearAwaitingStart();
      errorPaused = true;
    } else if (!ctx.hasError) {
      errorPaused = false;
    }
    prevLoading = ctx.loading;
    prevHasError = ctx.hasError;

    if (ctx.contentPrepended) {
      clearAwaitingStart();
      scheduleSettle(viewport);
    }

    if (!viewport) return false;
    const moved = restoreTranscriptPosition(viewport, follow, anchor);
    if (moved || follow || lastScrollTop === undefined) {
      lastScrollTop = viewport.scrollTop;
    }
    if (!initialPositioned && ctx.hasMessages && viewport.clientHeight > 0) {
      initialPositioned = true;
      lastScrollTop = viewport.scrollTop;
    }
    return isTranscriptScrollable(viewport);
  }

  function syncResize(viewport: HTMLElement | null, hasMessages: boolean): boolean {
    if (!viewport) return false;
    const moved = restoreTranscriptPosition(viewport, follow, anchor);
    if (moved || follow || lastScrollTop === undefined) {
      lastScrollTop = viewport.scrollTop;
    }
    if (!initialPositioned && hasMessages && viewport.clientHeight > 0) {
      initialPositioned = true;
      lastScrollTop = viewport.scrollTop;
    }
    return isTranscriptScrollable(viewport);
  }

  function handleScroll(
    viewport: HTMLElement,
    ctx: TranscriptAutoLoadContext,
  ): TranscriptAutoLoadScrollResult {
    const threshold = ctx.thresholdPx ?? AUTO_LOAD_TOP_THRESHOLD_PX;
    const currentTop = viewport.scrollTop;
    const prevTop = lastScrollTop;
    lastScrollTop = currentTop;

    const scrollable = isTranscriptScrollable(viewport);
    const atEnd = nearTranscriptEnd(viewport);
    const movedUp = prevTop !== undefined && currentTop < prevTop - 0.5;
    if (atEnd) {
      follow = true;
    } else if (movedUp) {
      follow = false;
    }
    anchor = follow ? undefined : visibleAnchor(viewport);

    if (errorPaused && currentTop > threshold) {
      errorPaused = false;
    }

    const nearTop = currentTop <= threshold;
    const shouldLoad =
      initialPositioned &&
      ctx.hasMessages &&
      ctx.hasEarlier &&
      !ctx.loading &&
      !awaitingStart &&
      !settling &&
      !errorPaused &&
      !follow &&
      scrollable &&
      movedUp &&
      nearTop;

    if (shouldLoad) {
      anchor = visibleAnchor(viewport);
      follow = false;
      armAwaitingStart();
    }

    return { follow, scrollable, shouldLoad };
  }

  function handleWheel(
    viewport: HTMLElement,
    deltaY: number,
    ctx: TranscriptAutoLoadContext,
  ): boolean {
    if (deltaY >= 0 || viewport.scrollTop > 2) return false;
    if (
      !initialPositioned ||
      !ctx.hasMessages ||
      !ctx.hasEarlier ||
      ctx.loading ||
      awaitingStart ||
      settling ||
      errorPaused
    ) {
      return false;
    }
    if (performance.now() - lastSettledAt < WHEEL_EDGE_COOLDOWN_MS) return false;
    anchor = visibleAnchor(viewport);
    follow = false;
    lastScrollTop = viewport.scrollTop;
    armAwaitingStart();
    return true;
  }

  function prepareManualLoad(viewport: HTMLElement | null) {
    errorPaused = false;
    follow = false;
    anchor = viewport ? visibleAnchor(viewport) : undefined;
    if (viewport) {
      lastScrollTop = viewport.scrollTop;
    }
    armAwaitingStart();
  }

  function jumpToLatest(viewport: HTMLElement | null) {
    follow = true;
    anchor = undefined;
    if (viewport) {
      restoreTranscriptPosition(viewport, true, undefined);
      lastScrollTop = viewport.scrollTop;
    }
  }

  function markProgrammaticJump(viewport: HTMLElement | null) {
    follow = viewport ? nearTranscriptEnd(viewport) : false;
    anchor = viewport && !follow ? visibleAnchor(viewport) : undefined;
    if (viewport) {
      lastScrollTop = viewport.scrollTop;
      scheduleSettle(viewport);
    }
  }

  return {
    reset,
    dispose: cancelFrames,
    isFollowing: () => follow,
    syncLayout,
    syncResize,
    handleScroll,
    handleWheel,
    prepareManualLoad,
    jumpToLatest,
    markProgrammaticJump,
  };
}
