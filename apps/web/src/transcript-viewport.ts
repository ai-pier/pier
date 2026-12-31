import {
  AUTO_LOAD_TOP_THRESHOLD_PX,
  computeRestoredScrollTop,
  isNearEndFromMetrics,
  isScrollableFromMetrics,
  nearTranscriptEnd,
  readViewportMetrics,
  restoreTranscriptPosition,
  visibleAnchor,
  type TranscriptAnchor,
  type ViewportMetrics,
} from './transcript-viewport-metrics.ts';

export {
  AUTO_LOAD_TOP_THRESHOLD_PX,
  NEAR_TRANSCRIPT_END_PX,
  SCROLLABLE_VIEWPORT_MIN_OVERFLOW_PX,
  isTranscriptScrollable,
  nearTranscriptEnd,
  readViewportMetrics,
  restoreTranscriptPosition,
  visibleAnchor,
  type TranscriptAnchor,
  type ViewportMetrics,
} from './transcript-viewport-metrics.ts';

const WHEEL_EDGE_COOLDOWN_MS = 400;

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

export interface TranscriptFrameCommit {
  follow: boolean;
  scrollable: boolean;
  showLatest: boolean;
  shouldLoad: boolean;
}

export type TranscriptDirtyReason = 'scroll' | 'resize' | 'layout';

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
  let frameRaf = 0;
  let dirtyScroll = false;
  let dirtyResize = false;
  let dirtyLayout = false;
  let pendingLayoutCtx: TranscriptAutoLoadSyncContext | null = null;
  let lastReportedScrollable: boolean | undefined;
  let lastReportedShowLatest: boolean | undefined;

  function cancelFrameSync() {
    if (frameRaf) {
      cancelAnimationFrame(frameRaf);
      frameRaf = 0;
    }
    dirtyScroll = false;
    dirtyResize = false;
    dirtyLayout = false;
    pendingLayoutCtx = null;
  }

  function cancelFrames() {
    cancelFrameSync();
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
    lastReportedScrollable = undefined;
    lastReportedShowLatest = undefined;
  }

  function applyLoadingTransitions(
    viewport: HTMLElement | null,
    ctx: TranscriptAutoLoadSyncContext,
  ) {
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
  }

  function commitRestoredPosition(
    viewport: HTMLElement,
    metrics: ViewportMetrics,
    hasMessages: boolean,
  ): { scrollable: boolean; showLatest: boolean } {
    const nextTop = computeRestoredScrollTop(viewport, metrics, follow, anchor);
    let effectiveTop = metrics.scrollTop;
    const moved = nextTop !== undefined;
    if (moved) {
      viewport.scrollTop = nextTop;
      effectiveTop = nextTop;
    }
    if (moved || follow || lastScrollTop === undefined) {
      lastScrollTop = effectiveTop;
    }
    if (!initialPositioned && hasMessages && metrics.clientHeight > 0) {
      initialPositioned = true;
      lastScrollTop = effectiveTop;
    }
    const effectiveMetrics: ViewportMetrics = moved
      ? {
          scrollTop: effectiveTop,
          scrollHeight: metrics.scrollHeight,
          clientHeight: metrics.clientHeight,
        }
      : metrics;
    const scrollable = isScrollableFromMetrics(effectiveMetrics);
    const showLatest = scrollable && !follow && !isNearEndFromMetrics(effectiveMetrics);
    return { scrollable, showLatest };
  }

  function syncLayout(viewport: HTMLElement | null, ctx: TranscriptAutoLoadSyncContext): boolean {
    cancelFrameSync();
    applyLoadingTransitions(viewport, ctx);
    if (!viewport) return false;
    const metrics = readViewportMetrics(viewport);
    const { scrollable, showLatest } = commitRestoredPosition(viewport, metrics, ctx.hasMessages);
    lastReportedScrollable = scrollable;
    lastReportedShowLatest = showLatest;
    return scrollable;
  }

  function syncResize(viewport: HTMLElement | null, hasMessages: boolean): boolean {
    if (!viewport) return false;
    const metrics = readViewportMetrics(viewport);
    const { scrollable, showLatest } = commitRestoredPosition(viewport, metrics, hasMessages);
    lastReportedScrollable = scrollable;
    lastReportedShowLatest = showLatest;
    return scrollable;
  }

  function evaluateScroll(
    viewport: HTMLElement,
    metrics: ViewportMetrics,
    ctx: TranscriptAutoLoadContext,
  ): TranscriptAutoLoadScrollResult {
    const threshold = ctx.thresholdPx ?? AUTO_LOAD_TOP_THRESHOLD_PX;
    const currentTop = metrics.scrollTop;
    const prevTop = lastScrollTop;
    lastScrollTop = currentTop;

    const scrollable = isScrollableFromMetrics(metrics);
    const atEnd = isNearEndFromMetrics(metrics);
    const scrollMoved = prevTop === undefined || Math.abs(currentTop - prevTop) >= 0.5;
    const movedUp = prevTop !== undefined && currentTop < prevTop - 0.5;
    if (atEnd && !awaitingStart && !ctx.loading) {
      follow = true;
    } else if (movedUp) {
      follow = false;
    }
    // Preserve the locked anchor during programmatic scroll echoes or active history loading.
    if (follow) {
      anchor = undefined;
    } else if (scrollMoved && !ctx.loading && !awaitingStart && !settling) {
      anchor = visibleAnchor(viewport, metrics);
    } else if (!anchor) {
      anchor = visibleAnchor(viewport, metrics);
    }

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
      anchor = anchor ?? visibleAnchor(viewport, metrics);
      follow = false;
      armAwaitingStart();
    }

    return { follow, scrollable, shouldLoad };
  }

  function handleScroll(
    viewport: HTMLElement,
    ctx: TranscriptAutoLoadContext,
  ): TranscriptAutoLoadScrollResult {
    const metrics = readViewportMetrics(viewport);
    const result = evaluateScroll(viewport, metrics, ctx);
    lastReportedScrollable = result.scrollable;
    lastReportedShowLatest = result.scrollable && !result.follow;
    return result;
  }

  /**
   * Coalesces scroll, ResizeObserver, and ordinary streaming layout syncs into at most
   * one requestAnimationFrame per frame: single batched read -> compute -> single write.
   */
  function scheduleFrameSync(
    getViewport: () => HTMLElement | null,
    reason: TranscriptDirtyReason,
    getScrollContext: () => TranscriptAutoLoadContext,
    onCommit: (commit: TranscriptFrameCommit) => void,
    layoutCtx?: TranscriptAutoLoadSyncContext,
  ) {
    if (reason === 'scroll') dirtyScroll = true;
    else if (reason === 'resize') dirtyResize = true;
    else {
      dirtyLayout = true;
      if (layoutCtx) {
        pendingLayoutCtx = pendingLayoutCtx
          ? {
              loading: layoutCtx.loading,
              hasError: layoutCtx.hasError,
              hasMessages: layoutCtx.hasMessages,
              contentPrepended: Boolean(
                pendingLayoutCtx.contentPrepended || layoutCtx.contentPrepended,
              ),
            }
          : layoutCtx;
      }
    }

    if (frameRaf) return;
    frameRaf = requestAnimationFrame(() => {
      frameRaf = 0;
      const runScroll = dirtyScroll;
      const runResize = dirtyResize;
      const runLayout = dirtyLayout;
      const layoutState = pendingLayoutCtx;
      dirtyScroll = false;
      dirtyResize = false;
      dirtyLayout = false;
      pendingLayoutCtx = null;

      const viewport = getViewport();
      if (!viewport) return;
      const scrollCtx = getScrollContext();

      if (runLayout && layoutState) {
        applyLoadingTransitions(viewport, layoutState);
      }

      // 1. Batched layout read (once per frame)
      const metrics = readViewportMetrics(viewport);
      let scrollable = isScrollableFromMetrics(metrics);
      let showLatest = scrollable && !follow && !isNearEndFromMetrics(metrics);
      let shouldLoad = false;

      // 2. Process user scroll first so upward scrolling immediately detaches follow
      if (runScroll) {
        const scrollResult = evaluateScroll(viewport, metrics, scrollCtx);
        scrollable = scrollResult.scrollable;
        showLatest = scrollResult.scrollable && !scrollResult.follow;
        shouldLoad = scrollResult.shouldLoad;
      }

      // 3. Process resize / ordinary layout adjustment with a single write if needed
      if ((runResize || runLayout) && !shouldLoad) {
        const hasMessages = layoutState ? layoutState.hasMessages : scrollCtx.hasMessages;
        const committed = commitRestoredPosition(viewport, metrics, hasMessages);
        scrollable = committed.scrollable;
        showLatest = committed.showLatest;
      }

      const indicatorChanged =
        scrollable !== lastReportedScrollable || showLatest !== lastReportedShowLatest;
      lastReportedScrollable = scrollable;
      lastReportedShowLatest = showLatest;

      if (indicatorChanged || shouldLoad) {
        onCommit({ follow, scrollable, showLatest, shouldLoad });
      }
    });
  }

  function handleWheel(
    viewport: HTMLElement,
    deltaY: number,
    ctx: TranscriptAutoLoadContext,
  ): boolean {
    if (deltaY >= 0) return false;
    // Immediately detach bottom-follow on upward wheel intent without waiting for a scroll frame.
    if (follow) {
      follow = false;
    }
    if (viewport.scrollTop > 2) return false;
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
    cancelFrameSync();
    errorPaused = false;
    follow = false;
    anchor = viewport ? visibleAnchor(viewport) : undefined;
    if (viewport) {
      lastScrollTop = viewport.scrollTop;
    }
    armAwaitingStart();
  }

  function jumpToLatest(viewport: HTMLElement | null, behavior: 'auto' | 'smooth' = 'auto') {
    cancelFrameSync();
    follow = true;
    anchor = undefined;
    if (viewport) {
      const metrics = readViewportMetrics(viewport);
      const nextTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
      if (Math.abs(nextTop - metrics.scrollTop) >= 0.5) {
        if (behavior === 'smooth' && typeof viewport.scrollTo === 'function') {
          viewport.scrollTo({ top: nextTop, behavior: 'smooth' });
        } else {
          viewport.scrollTop = nextTop;
        }
      }
      lastScrollTop = nextTop;
      lastReportedShowLatest = false;
    }
  }

  function markProgrammaticJump(viewport: HTMLElement | null) {
    cancelFrameSync();
    if (!viewport) {
      follow = false;
      anchor = undefined;
      return;
    }
    const metrics = readViewportMetrics(viewport);
    follow = isNearEndFromMetrics(metrics);
    anchor = follow ? undefined : visibleAnchor(viewport, metrics);
    lastScrollTop = metrics.scrollTop;
    lastReportedScrollable = isScrollableFromMetrics(metrics);
    lastReportedShowLatest = lastReportedScrollable && !follow;
    scheduleSettle(viewport);
  }

  return {
    reset,
    dispose: cancelFrames,
    isFollowing: () => follow,
    isInitialized: () => initialPositioned,
    syncLayout,
    syncResize,
    scheduleFrameSync,
    handleScroll,
    handleWheel,
    prepareManualLoad,
    jumpToLatest,
    markProgrammaticJump,
  };
}
