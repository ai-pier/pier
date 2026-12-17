const EMBED_AUTO_LOAD_THRESHOLD_PX = 240;
const EMBED_NEAR_END_PX = 32;
const EMBED_SCROLLABLE_MIN_OVERFLOW_PX = 48;
const EMBED_WHEEL_EDGE_COOLDOWN_MS = 400;

interface EmbedTranscriptAnchor {
  element?: HTMLElement;
  id?: string;
  offset: number;
  scrollHeight: number;
  scrollTop: number;
}

function embedNearEnd(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < EMBED_NEAR_END_PX;
}

function embedIsScrollable(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.clientHeight > EMBED_SCROLLABLE_MIN_OVERFLOW_PX;
}

function embedVisibleAnchor(viewport: HTMLElement): EmbedTranscriptAnchor | undefined {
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

function embedRestorePosition(
  viewport: HTMLElement,
  follow: boolean,
  anchor: EmbedTranscriptAnchor | undefined,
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

export function createEmbedAutoLoadGuard() {
  let follow = true;
  let anchor: EmbedTranscriptAnchor | undefined;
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

  function syncLayout(
    viewport: HTMLElement | null,
    ctx: { loading: boolean; hasError: boolean; hasMessages: boolean; contentPrepended?: boolean },
  ): boolean {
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
    const moved = embedRestorePosition(viewport, follow, anchor);
    if (moved || follow || lastScrollTop === undefined) {
      lastScrollTop = viewport.scrollTop;
    }
    if (!initialPositioned && ctx.hasMessages && viewport.clientHeight > 0) {
      initialPositioned = true;
      lastScrollTop = viewport.scrollTop;
    }
    return embedIsScrollable(viewport);
  }

  function syncResize(viewport: HTMLElement | null, hasMessages: boolean): boolean {
    if (!viewport) return false;
    const moved = embedRestorePosition(viewport, follow, anchor);
    if (moved || follow || lastScrollTop === undefined) {
      lastScrollTop = viewport.scrollTop;
    }
    if (!initialPositioned && hasMessages && viewport.clientHeight > 0) {
      initialPositioned = true;
      lastScrollTop = viewport.scrollTop;
    }
    return embedIsScrollable(viewport);
  }

  function handleScroll(
    viewport: HTMLElement,
    ctx: { hasEarlier: boolean; loading: boolean; hasError: boolean; hasMessages: boolean },
  ): { scrollable: boolean; shouldLoad: boolean } {
    const currentTop = viewport.scrollTop;
    const prevTop = lastScrollTop;
    lastScrollTop = currentTop;

    const scrollable = embedIsScrollable(viewport);
    const atEnd = embedNearEnd(viewport);
    const movedUp = prevTop !== undefined && currentTop < prevTop - 0.5;
    if (atEnd) {
      follow = true;
    } else if (movedUp) {
      follow = false;
    }
    anchor = follow ? undefined : embedVisibleAnchor(viewport);

    if (errorPaused && currentTop > EMBED_AUTO_LOAD_THRESHOLD_PX) {
      errorPaused = false;
    }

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
      currentTop <= EMBED_AUTO_LOAD_THRESHOLD_PX;

    if (shouldLoad) {
      anchor = embedVisibleAnchor(viewport);
      follow = false;
      armAwaitingStart();
    }

    return { scrollable, shouldLoad };
  }

  function handleWheel(
    viewport: HTMLElement,
    deltaY: number,
    ctx: { hasEarlier: boolean; loading: boolean; hasError: boolean; hasMessages: boolean },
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
    if (performance.now() - lastSettledAt < EMBED_WHEEL_EDGE_COOLDOWN_MS) return false;
    anchor = embedVisibleAnchor(viewport);
    follow = false;
    lastScrollTop = viewport.scrollTop;
    armAwaitingStart();
    return true;
  }

  function prepareManualLoad(viewport: HTMLElement | null) {
    errorPaused = false;
    follow = false;
    anchor = viewport ? embedVisibleAnchor(viewport) : undefined;
    if (viewport) {
      lastScrollTop = viewport.scrollTop;
    }
    armAwaitingStart();
  }

  return {
    reset,
    dispose: cancelFrames,
    syncLayout,
    syncResize,
    handleScroll,
    handleWheel,
    prepareManualLoad,
  };
}
