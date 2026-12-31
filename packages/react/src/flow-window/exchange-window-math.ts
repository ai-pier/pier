import type { Exchange as ExchangeData } from '@ai-pier/core/timeline';

export const EXCHANGE_VIRTUALIZE_THRESHOLD = 24;
export const DEFAULT_FLOW_VIEWPORT_HEIGHT_PX = 900;
export const DEFAULT_FLOW_OVERSCAN_PX = 900;
export const MAX_MOUNTED_EXCHANGES = 28;
export const MIN_LEADING_EXCHANGES = 10;
export const MIN_TRAILING_EXCHANGES = 6;
export const EXCHANGE_MARGIN_BOTTOM_PX = 44;

/** Return how many earlier exchanges were prepended ahead of `prevFirstId`, or 0 if not a prepend. */
export function findPrependedExchangeCount(
  prevFirstId: string | undefined,
  exchanges: readonly ExchangeData[],
): number {
  if (!prevFirstId || exchanges.length === 0 || exchanges[0]?.id === prevFirstId) return 0;
  for (let i = 1; i < exchanges.length; i += 1) {
    if (exchanges[i]?.id === prevFirstId) return i;
  }
  return 0;
}

export interface ExchangeLayoutIndex {
  readonly offsets: readonly number[];
  readonly heights: readonly number[];
  readonly totalHeight: number;
}

export interface ExchangeWindowRange {
  readonly virtualized: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly topSpacerPx: number;
  readonly bottomSpacerPx: number;
  readonly totalHeight: number;
}

/**
 * Deterministic structural height estimate for an unmeasured exchange (including inter-exchange
 * margin). Intentionally independent of global running averages so measuring newly mounted items
 * never shifts `topSpacerPx` for unmounted exchanges above the viewport.
 */
export function estimateExchangeHeight(exchange: ExchangeData): number {
  let textChars = 0;
  for (const m of exchange.prompt) textChars += m.text.length;
  for (const m of exchange.answer) textChars += m.text.length;
  let workBlocks = 0;
  for (const entry of exchange.content) {
    if (entry.kind === 'work') workBlocks += 1;
  }
  const structural =
    112 +
    Math.min(720, Math.round(textChars / 5.5)) +
    workBlocks * 44 +
    exchange.images.length * 160;
  return Math.max(96, Math.min(1280, structural));
}

/**
 * Build cumulative vertical offsets for all exchanges in O(E) time.
 * Measured heights include inter-exchange bottom margin (44px for non-terminal exchanges).
 */
export function buildExchangeLayoutIndex(
  exchanges: readonly ExchangeData[],
  measuredHeights: ReadonlyMap<string, number>,
): ExchangeLayoutIndex {
  const count = exchanges.length;
  const offsets = new Array<number>(count);
  const heights = new Array<number>(count);

  let y = 0;
  for (let i = 0; i < count; i += 1) {
    const ex = exchanges[i]!;
    offsets[i] = y;
    const measured = measuredHeights.get(ex.id);
    const height =
      measured !== undefined && measured > 20 && Number.isFinite(measured)
        ? measured
        : estimateExchangeHeight(ex);
    heights[i] = height;
    y += height;
  }
  return { offsets, heights, totalHeight: y };
}

export function findExchangeIndexAtOffset(offsets: readonly number[], targetY: number): number {
  const count = offsets.length;
  if (count === 0) return 0;
  if (targetY <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! <= targetY) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Compute the bounded mounted exchange slice `[startIndex, endIndex)` for the current viewport.
 *
 * - Below `EXCHANGE_VIRTUALIZE_THRESHOLD`, renders all exchanges directly with zero spacers.
 * - Caps mounted exchanges at `MAX_MOUNTED_EXCHANGES` so 1,000+ message threads keep DOM O(viewport).
 * - Guarantees pinned target exchanges (outline jumps, active anchors) and streaming tail exchanges
 *   when `followBottom` is true stay mounted cleanly.
 */
export function computeExchangeWindowRange(params: {
  count: number;
  layout: ExchangeLayoutIndex;
  scrollTop: number;
  viewportHeight: number;
  overscanPx?: number;
  pinnedIndex?: number;
  followBottom?: boolean;
}): ExchangeWindowRange {
  const { count, layout, scrollTop, viewportHeight, pinnedIndex, followBottom } = params;
  if (count === 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeight: 0,
    };
  }
  if (count <= EXCHANGE_VIRTUALIZE_THRESHOLD) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: count,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeight: layout.totalHeight,
    };
  }

  const safeViewport = viewportHeight > 0 ? viewportHeight : DEFAULT_FLOW_VIEWPORT_HEIGHT_PX;
  const overscan = Math.max(
    params.overscanPx ?? DEFAULT_FLOW_OVERSCAN_PX,
    Math.round(safeViewport * 1.15),
  );
  const safeScrollTop = Math.max(0, scrollTop);

  let startIndex: number;
  let endIndex: number;

  if (pinnedIndex !== undefined && pinnedIndex >= 0 && pinnedIndex < count) {
    const half = Math.floor(MAX_MOUNTED_EXCHANGES / 2);
    startIndex = Math.max(0, pinnedIndex - half);
    endIndex = Math.min(count, startIndex + MAX_MOUNTED_EXCHANGES);
    if (endIndex - startIndex < MAX_MOUNTED_EXCHANGES) {
      startIndex = Math.max(0, endIndex - MAX_MOUNTED_EXCHANGES);
    }
  } else if (followBottom) {
    const bottomWindowCount = Math.min(count, Math.max(10, Math.min(18, MAX_MOUNTED_EXCHANGES)));
    const visibleStart = findExchangeIndexAtOffset(
      layout.offsets,
      Math.max(0, layout.totalHeight - safeViewport - overscan),
    );
    endIndex = count;
    startIndex = Math.max(0, Math.min(visibleStart, count - bottomWindowCount));
    if (endIndex - startIndex > MAX_MOUNTED_EXCHANGES) {
      startIndex = endIndex - MAX_MOUNTED_EXCHANGES;
    }
  } else {
    const visibleFirst = findExchangeIndexAtOffset(layout.offsets, safeScrollTop);
    const visibleLast = findExchangeIndexAtOffset(layout.offsets, safeScrollTop + safeViewport);
    const pixelFirst = findExchangeIndexAtOffset(
      layout.offsets,
      Math.max(0, safeScrollTop - overscan),
    );
    const pixelLast = findExchangeIndexAtOffset(
      layout.offsets,
      safeScrollTop + safeViewport + overscan,
    );
    startIndex = Math.min(pixelFirst, Math.max(0, visibleFirst - MIN_LEADING_EXCHANGES));
    endIndex = Math.min(count, Math.max(pixelLast + 1, visibleLast + 1 + MIN_TRAILING_EXCHANGES));
    if (endIndex - startIndex > MAX_MOUNTED_EXCHANGES) {
      const center = findExchangeIndexAtOffset(layout.offsets, safeScrollTop + safeViewport / 2);
      const half = Math.floor(MAX_MOUNTED_EXCHANGES / 2);
      startIndex = Math.max(0, center - half);
      endIndex = Math.min(count, startIndex + MAX_MOUNTED_EXCHANGES);
      if (endIndex - startIndex < MAX_MOUNTED_EXCHANGES) {
        startIndex = Math.max(0, endIndex - MAX_MOUNTED_EXCHANGES);
      }
    }
  }

  const topSpacerPx = Math.max(0, layout.offsets[startIndex] ?? 0);
  const endOffset =
    endIndex < count ? (layout.offsets[endIndex] ?? layout.totalHeight) : layout.totalHeight;
  const bottomSpacerPx = Math.max(0, layout.totalHeight - endOffset);

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx,
    bottomSpacerPx,
    totalHeight: layout.totalHeight,
  };
}
