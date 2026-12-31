import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { Exchange as ExchangeData } from '@ai-pier/core/timeline';
import {
  buildExchangeLayoutIndex,
  computeExchangeWindowRange,
  DEFAULT_FLOW_VIEWPORT_HEIGHT_PX,
  EXCHANGE_MARGIN_BOTTOM_PX,
  EXCHANGE_VIRTUALIZE_THRESHOLD,
  type ExchangeWindowRange,
} from './exchange-window-math.ts';

export interface FlowWindowHandle {
  /** Return the current estimated/measured scrollTop offset for an exchange index. */
  getExchangeOffset(index: number): number | undefined;
  /** Pin an exchange index into the mounted window (e.g. before a programmatic outline jump). */
  pinExchange(index: number | undefined): void;
  /** Number of ResizeObserver measurements observed (diagnostic/test counter). */
  getMeasurementCount(): number;
}

export interface UseExchangeVirtualWindowParams {
  sessionId: string;
  exchanges: readonly ExchangeData[];
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  visible?: boolean;
  followBottom?: boolean;
  isFollowing?: () => boolean;
  onWindowSettled?: () => void;
  pinnedMessageId?: string;
  windowHandleRef?: RefObject<FlowWindowHandle | null>;
}

export interface ExchangeVirtualWindowState {
  range: ExchangeWindowRange;
  registerSlot: (exchangeId: string, index: number, node: HTMLElement | null) => void;
}

interface ScrollAnchorSample {
  exchangeId: string;
  offsetFromViewportTop: number;
  scrollTopAtSample: number;
}

const HYSTERESIS_BUFFER_PX = 320;

export function useExchangeVirtualWindow({
  sessionId,
  exchanges,
  scrollContainerRef,
  containerRef,
  visible = true,
  followBottom = false,
  isFollowing,
  onWindowSettled,
  pinnedMessageId,
  windowHandleRef,
}: UseExchangeVirtualWindowParams): ExchangeVirtualWindowState {
  const heightsRef = useRef<{ sessionId: string; width: number; map: Map<string, number> }>({
    sessionId,
    width: 0,
    map: new Map(),
  });
  if (heightsRef.current.sessionId !== sessionId) {
    heightsRef.current = { sessionId, width: 0, map: new Map() };
  }

  const [heightEpoch, setHeightEpoch] = useState(0);
  const [explicitPinnedIndex, setExplicitPinnedIndex] = useState<number | undefined>(undefined);
  // Only updated when crossing the mounted window hysteresis threshold — zero React renders on intra-buffer scroll!
  const [windowAnchor, setWindowAnchor] = useState<{ scrollTop: number; height: number }>({
    scrollTop: 0,
    height: DEFAULT_FLOW_VIEWPORT_HEIGHT_PX,
  });
  const windowAnchorRef = useRef(windowAnchor);
  windowAnchorRef.current = windowAnchor;
  const latestViewportRef = useRef<{ sessionId: string; scrollTop: number; height: number } | null>(
    null,
  );
  if (latestViewportRef.current && latestViewportRef.current.sessionId !== sessionId) {
    latestViewportRef.current = null;
  }

  const measurementCountRef = useRef(0);
  const slotElementsRef = useRef(new Map<HTMLElement, { id: string; index: number }>());
  const idToElementRef = useRef(new Map<string, HTMLElement>());
  const pendingAnchorRef = useRef<ScrollAnchorSample | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const pendingFlushRafRef = useRef(0);
  const isFollowingRef = useRef(isFollowing);
  isFollowingRef.current = isFollowing;
  const onWindowSettledRef = useRef(onWindowSettled);
  onWindowSettledRef.current = onWindowSettled;
  const effectiveFollow = isFollowing ? isFollowing() : followBottom;
  const followBottomRef = useRef(effectiveFollow);
  followBottomRef.current = effectiveFollow;
  const readFollowBottom = useCallback(
    () => (isFollowingRef.current ? isFollowingRef.current() : followBottomRef.current),
    [],
  );
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const totalExchangesRef = useRef(exchanges.length);
  totalExchangesRef.current = exchanges.length;

  useEffect(() => {
    setExplicitPinnedIndex(undefined);
    pendingAnchorRef.current = null;
    latestViewportRef.current = null;
    setWindowAnchor((cur) => (cur.scrollTop === 0 ? cur : { scrollTop: 0, height: cur.height }));
  }, [sessionId]);

  const pinnedIndex = useMemo(() => {
    if (explicitPinnedIndex !== undefined) return explicitPinnedIndex;
    if (!pinnedMessageId) return undefined;
    for (let i = 0; i < exchanges.length; i += 1) {
      const ex = exchanges[i]!;
      if (
        ex.id === pinnedMessageId ||
        ex.prompt.some((m) => m.id === pinnedMessageId) ||
        ex.answer.some((m) => m.id === pinnedMessageId) ||
        ex.images.some((m) => m.id === pinnedMessageId) ||
        ex.content.some(
          (entry) =>
            (entry.kind === 'answer' && entry.message.id === pinnedMessageId) ||
            (entry.kind === 'work' && entry.steps.some((s) => s.id === pinnedMessageId)),
        )
      ) {
        return i;
      }
    }
    return undefined;
  }, [exchanges, explicitPinnedIndex, pinnedMessageId]);
  const pinnedIndexRef = useRef(pinnedIndex);
  pinnedIndexRef.current = pinnedIndex;

  const virtualizationActive =
    Boolean(scrollContainerRef) && exchanges.length > EXCHANGE_VIRTUALIZE_THRESHOLD;

  const layout = useMemo(
    () =>
      virtualizationActive
        ? buildExchangeLayoutIndex(exchanges, heightsRef.current.map)
        : { offsets: [], heights: [], totalHeight: 0 },
    // heightEpoch triggers recomputation after ResizeObserver records updated heights.
    [virtualizationActive, exchanges, heightEpoch],
  );
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const readLiveViewport = useCallback((): { scrollTop: number; height: number } | null => {
    const scroller = scrollContainerRef?.current;
    if (scroller && scroller.clientHeight > 0 && scroller.clientWidth > 0) {
      const containerTop = containerRef.current?.offsetTop ?? 0;
      const sample = {
        scrollTop: Math.max(0, scroller.scrollTop - containerTop),
        height: scroller.clientHeight,
      };
      latestViewportRef.current = { sessionId, ...sample };
      return sample;
    }
    const cached = latestViewportRef.current;
    if (cached && cached.sessionId === sessionId) {
      return { scrollTop: cached.scrollTop, height: cached.height };
    }
    return null;
  }, [scrollContainerRef, containerRef, sessionId]);

  const prevModeRef = useRef({
    sessionId,
    follow: effectiveFollow,
    pinned: pinnedIndex !== undefined,
  });
  const exitedFollow =
    prevModeRef.current.sessionId === sessionId && prevModeRef.current.follow && !effectiveFollow;
  const exitedPin =
    prevModeRef.current.sessionId === sessionId &&
    prevModeRef.current.pinned &&
    pinnedIndex === undefined;
  const needsAnchorSync =
    (exitedFollow || exitedPin) &&
    virtualizationActive &&
    pinnedIndex === undefined &&
    !effectiveFollow;
  const activeAnchor = needsAnchorSync ? (readLiveViewport() ?? windowAnchor) : windowAnchor;
  const anchorScrollTop = activeAnchor.scrollTop;
  const anchorHeight = activeAnchor.height;

  const range = useMemo<ExchangeWindowRange>(() => {
    if (!virtualizationActive) {
      return {
        virtualized: false,
        startIndex: 0,
        endIndex: exchanges.length,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeight: 0,
      };
    }
    return computeExchangeWindowRange({
      count: exchanges.length,
      layout,
      scrollTop: anchorScrollTop,
      viewportHeight: anchorHeight,
      pinnedIndex,
      followBottom: effectiveFollow && pinnedIndex === undefined,
    });
  }, [
    virtualizationActive,
    exchanges.length,
    layout,
    anchorScrollTop,
    anchorHeight,
    pinnedIndex,
    effectiveFollow,
  ]);
  const rangeRef = useRef(range);
  rangeRef.current = range;

  // Synchronously flush windowAnchor when detaching from followBottom or releasing a jump pin
  // so stale scrollTop: 0 (or pre-jump scrollTop) never collapses the mounted window to top.
  useLayoutEffect(() => {
    const prev = prevModeRef.current;
    const isPinned = pinnedIndex !== undefined;
    prevModeRef.current = { sessionId, follow: effectiveFollow, pinned: isPinned };
    const leftFollow = prev.sessionId === sessionId && prev.follow && !effectiveFollow;
    const leftPin = prev.sessionId === sessionId && prev.pinned && !isPinned;
    if (
      (!leftFollow && !leftPin) ||
      effectiveFollow ||
      isPinned ||
      !virtualizationActive ||
      !visible
    ) {
      return;
    }
    const nextAnchor = readLiveViewport();
    if (!nextAnchor) return;
    setWindowAnchor((cur) =>
      Math.abs(cur.scrollTop - nextAnchor.scrollTop) < 1 && cur.height === nextAnchor.height
        ? cur
        : nextAnchor,
    );
  }, [sessionId, effectiveFollow, pinnedIndex, virtualizationActive, visible, readLiveViewport]);

  useEffect(() => {
    if (!windowHandleRef) return;
    windowHandleRef.current = {
      getExchangeOffset: (index: number) => {
        const curLayout = layoutRef.current;
        if (index < 0 || index >= curLayout.offsets.length) return undefined;
        const containerTop = containerRef.current?.offsetTop ?? 0;
        return containerTop + curLayout.offsets[index]!;
      },
      pinExchange: (index: number | undefined) => {
        setExplicitPinnedIndex(index);
      },
      getMeasurementCount: () => measurementCountRef.current,
    };
    return () => {
      windowHandleRef.current = null;
    };
  }, [windowHandleRef, containerRef]);

  const captureAnchor = useCallback((scroller: HTMLDivElement): ScrollAnchorSample | null => {
    const scrollerTop = scroller.getBoundingClientRect().top;
    let best: { id: string; index: number; offset: number } | null = null;
    for (const [el, meta] of slotElementsRef.current) {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= scrollerTop) continue;
      if (!best || meta.index < best.index) {
        best = { id: meta.id, index: meta.index, offset: rect.top - scrollerTop };
      }
    }
    if (!best) return null;
    return {
      exchangeId: best.id,
      offsetFromViewportTop: best.offset,
      scrollTopAtSample: scroller.scrollTop,
    };
  }, []);

  // Exact single-anchor drift compensation whenever the virtual slice shifts while scrolled up.
  // Slot heights are collected asynchronously by the shared ResizeObserver (zero forced reflow).
  useLayoutEffect(() => {
    const saved = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    if (!visible || !range.virtualized) return;
    const scroller = scrollContainerRef?.current;
    if (!scroller || scroller.clientHeight <= 0) return;

    const currentlyFollowing = readFollowBottom();
    if (saved && !currentlyFollowing && pinnedIndex === undefined) {
      const anchorEl = idToElementRef.current.get(saved.exchangeId);
      if (anchorEl && scroller.contains(anchorEl)) {
        const currentOffset =
          anchorEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        const userScrollDelta = scroller.scrollTop - saved.scrollTopAtSample;
        const expectedOffset = saved.offsetFromViewportTop - userScrollDelta;
        const drift = currentOffset - expectedOffset;
        if (Math.abs(drift) >= 0.25 && Math.abs(drift) < 6000) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + drift);
        }
      }
    }
    if (!currentlyFollowing && pinnedIndex === undefined) {
      onWindowSettledRef.current?.();
    }
  }, [
    visible,
    range.virtualized,
    range.startIndex,
    range.endIndex,
    range.topSpacerPx,
    pinnedIndex,
    scrollContainerRef,
    readFollowBottom,
  ]);

  // Scroll & container-resize tracking; completely disabled below threshold or when hidden!
  useEffect(() => {
    const scroller = scrollContainerRef?.current;
    if (!scroller || !visible || !virtualizationActive) return;
    let rafId = 0;

    const readViewport = () => {
      rafId = 0;
      if (!visibleRef.current) return;
      if (scroller.clientHeight <= 0 || scroller.clientWidth <= 0) return;
      const containerTop = containerRef.current?.offsetTop ?? 0;
      const nextScrollTop = Math.max(0, scroller.scrollTop - containerTop);
      const nextHeight = scroller.clientHeight;
      const nextWidth = scroller.clientWidth;
      // Record real-time viewport before any early return so followBottom true->false transitions
      // always know the live scroll position instead of falling back to stale scrollTop: 0.
      latestViewportRef.current = {
        sessionId,
        scrollTop: nextScrollTop,
        height: nextHeight,
      };
      if (heightsRef.current.width > 0 && Math.abs(heightsRef.current.width - nextWidth) >= 16) {
        heightsRef.current.width = nextWidth;
        heightsRef.current.map.clear();
        setHeightEpoch((n) => n + 1);
      } else if (heightsRef.current.width === 0) {
        heightsRef.current.width = nextWidth;
      }

      const curRange = rangeRef.current;
      const curLayout = layoutRef.current;
      const count = totalExchangesRef.current;
      const currentlyFollowing = readFollowBottom();

      // While an exchange is pinned (e.g. during outline jump scrollIntoView), keep windowAnchor
      // synced with the jumped scrollTop so releasing the pin stays seamlessly on the target.
      if (pinnedIndexRef.current !== undefined) {
        setWindowAnchor((prev) =>
          Math.abs(prev.scrollTop - nextScrollTop) < 16 && prev.height === nextHeight
            ? prev
            : { scrollTop: nextScrollTop, height: nextHeight },
        );
        return;
      }

      const curAnchor = windowAnchorRef.current;
      let anchorMismatched = false;
      if (!currentlyFollowing && curRange.virtualized) {
        const anchorRange = computeExchangeWindowRange({
          count,
          layout: curLayout,
          scrollTop: curAnchor.scrollTop,
          viewportHeight: curAnchor.height,
          pinnedIndex: undefined,
          followBottom: false,
        });
        anchorMismatched =
          anchorRange.startIndex !== curRange.startIndex ||
          anchorRange.endIndex !== curRange.endIndex;
      }

      if (curRange.virtualized && !anchorMismatched) {
        const mountedTop = curLayout.offsets[curRange.startIndex] ?? 0;
        const mountedBottom =
          curRange.endIndex < count
            ? (curLayout.offsets[curRange.endIndex] ?? curLayout.totalHeight)
            : curLayout.totalHeight;
        const topSafe =
          curRange.startIndex === 0 || mountedTop <= nextScrollTop - HYSTERESIS_BUFFER_PX;
        const bottomSafe =
          curRange.endIndex >= count ||
          mountedBottom >= nextScrollTop + nextHeight + HYSTERESIS_BUFFER_PX;
        if (topSafe && bottomSafe) {
          return;
        }
      }

      const nextRange = computeExchangeWindowRange({
        count,
        layout: curLayout,
        scrollTop: nextScrollTop,
        viewportHeight: nextHeight,
        pinnedIndex: undefined,
        followBottom: currentlyFollowing,
      });
      const rangeChanged =
        nextRange.startIndex !== curRange.startIndex || nextRange.endIndex !== curRange.endIndex;
      if (!anchorMismatched && !rangeChanged) {
        return;
      }
      if (!currentlyFollowing && rangeChanged) {
        pendingAnchorRef.current = captureAnchor(scroller);
      }
      setWindowAnchor({ scrollTop: nextScrollTop, height: nextHeight });
    };

    const scheduleRead = () => {
      if (rafId !== 0 || !visibleRef.current) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(readViewport);
      } else {
        readViewport();
      }
    };

    readViewport();
    scroller.addEventListener('scroll', scheduleRead, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleRead) : undefined;
    resizeObserver?.observe(scroller);

    return () => {
      scroller.removeEventListener('scroll', scheduleRead);
      resizeObserver?.disconnect();
      if (rafId !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [
    scrollContainerRef,
    containerRef,
    visible,
    virtualizationActive,
    sessionId,
    captureAnchor,
    readFollowBottom,
  ]);

  // Single shared ResizeObserver for mounted exchange slots; disconnected immediately when hidden.
  useEffect(() => {
    if (!visible || !virtualizationActive || typeof ResizeObserver === 'undefined') {
      observerRef.current?.disconnect();
      observerRef.current = null;
      return;
    }

    const observer = new ResizeObserver((entries) => {
      if (!visibleRef.current) return;
      const scroller = scrollContainerRef?.current;
      if (!scroller || scroller.clientHeight <= 0 || scroller.clientWidth <= 0) return;

      const map = heightsRef.current.map;
      let changed = false;

      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const meta = slotElementsRef.current.get(el);
        if (!meta) continue;
        const rawHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        if (rawHeight <= 0 || !Number.isFinite(rawHeight)) continue;
        measurementCountRef.current += 1;
        const margin = meta.index < totalExchangesRef.current - 1 ? EXCHANGE_MARGIN_BOTTOM_PX : 0;
        const measured = rawHeight + margin;
        const prev = map.get(meta.id);
        if (prev !== undefined && Math.abs(prev - measured) < 0.5) continue;
        map.set(meta.id, measured);
        changed = true;
      }

      if (changed && pendingFlushRafRef.current === 0) {
        const flushHeights = () => {
          pendingFlushRafRef.current = 0;
          const activeScroller = scrollContainerRef?.current;
          if (activeScroller && !readFollowBottom() && pinnedIndexRef.current === undefined) {
            pendingAnchorRef.current = captureAnchor(activeScroller);
          }
          setHeightEpoch((n) => n + 1);
        };
        if (typeof requestAnimationFrame === 'function') {
          pendingFlushRafRef.current = requestAnimationFrame(flushHeights);
        } else {
          flushHeights();
        }
      }
    });

    observerRef.current = observer;
    for (const el of slotElementsRef.current.keys()) {
      observer.observe(el);
    }

    return () => {
      observer.disconnect();
      observerRef.current = null;
      if (pendingFlushRafRef.current !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingFlushRafRef.current);
        pendingFlushRafRef.current = 0;
      }
    };
  }, [
    visible,
    virtualizationActive,
    scrollContainerRef,
    containerRef,
    sessionId,
    captureAnchor,
    readFollowBottom,
  ]);

  const registerSlot = useCallback(
    (exchangeId: string, index: number, node: HTMLElement | null) => {
      if (node) {
        slotElementsRef.current.set(node, { id: exchangeId, index });
        idToElementRef.current.set(exchangeId, node);
        observerRef.current?.observe(node);
      } else {
        const existing = idToElementRef.current.get(exchangeId);
        if (existing) {
          observerRef.current?.unobserve(existing);
          slotElementsRef.current.delete(existing);
          idToElementRef.current.delete(exchangeId);
        }
      }
    },
    [],
  );

  return { range, registerSlot };
}
